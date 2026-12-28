const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const {
  REMOTE_TOKEN_ENV_NAME,
  buildAppServerArgs,
  CodexRpcClient,
  CodexAppServerService
} = require('../lib/codex-app-server');

test('app-server auth uses a loopback listener and passes only the token digest on argv', () => {
  const token = 'super-secret-capability';
  const args = buildAppServerArgs(4567, token);

  assert.deepStrictEqual(args, [
    'app-server',
    '--listen', 'ws://127.0.0.1:4567',
    '--ws-auth', 'capability-token',
    '--ws-token-sha256', crypto.createHash('sha256').update(token).digest('hex')
  ]);
  assert.strictEqual(args.join(' ').includes(token), false);

});

test('RPC client initializes once and correlates app-server responses', async () => {
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.sent = [];
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
  }

  const socket = new FakeSocket();
  const client = new CodexRpcClient(socket, { requestTimeoutMs: 100 });
  const initializing = client.initialize({ name: 'claudes', title: 'Claudes', version: '1.2.3' });

  assert.deepStrictEqual(socket.sent[0], {
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'claudes', title: 'Claudes', version: '1.2.3' },
      capabilities: { experimentalApi: false, requestAttestation: false }
    }
  });
  socket.emit('message', JSON.stringify({ id: 1, result: { userAgent: 'codex-cli' } }));
  await initializing;
  assert.deepStrictEqual(socket.sent[1], { method: 'initialized' });

  const pending = client.request('model/list', { includeHidden: false });
  assert.deepStrictEqual(socket.sent[2], { id: 2, method: 'model/list', params: { includeHidden: false } });
  socket.emit('message', JSON.stringify({ id: 2, result: { data: [], nextCursor: null } }));
  assert.deepStrictEqual(await pending, { data: [], nextCursor: null });
});

test('RPC client preserves the app-server error code for classified recovery', async () => {
  class FakeSocket extends EventEmitter {
    send(raw) {
      const message = JSON.parse(raw);
      this.emit('message', JSON.stringify({
        id: message.id,
        error: { code: -32600, message: 'no rollout found for thread id 0198f064-8ec4-7a21-82db-0cc0f67c9612' }
      }));
    }
  }

  const client = new CodexRpcClient(new FakeSocket(), { requestTimeoutMs: 100 });
  await assert.rejects(client.request('thread/read', {}), (error) => {
    assert.equal(error.code, -32600);
    assert.match(error.message, /no rollout found/i);
    return true;
  });
});

test('managed service registers a fresh claim, resumes verified threads, and publishes sanitized live state', async () => {
  const threadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const token = 'a-main-owned-capability-token';
  const spawnCalls = [];
  const socketCalls = [];
  const stateEvents = [];

  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.sent = [];
    }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      if (msg.method === 'initialize') this.emit('message', JSON.stringify({ id: msg.id, result: {} }));
      if (msg.method === 'model/list') {
        this.emit('message', JSON.stringify({ id: msg.id, result: {
          data: [{
            id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol',
            description: 'Frontier coding', hidden: false, isDefault: true,
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }],
            serviceTiers: [{ id: 'priority', name: 'Priority', description: 'Fast' }],
            defaultServiceTier: null,
            path: 'must-not-pass-through'
          }], nextCursor: null
        } }));
      }
      if (msg.method === 'thread/read') {
        this.emit('message', JSON.stringify({ id: msg.id, result: {
          thread: { id: threadId, cwd: 'D:/safe/project' }
        } }));
      }
      if (msg.method === 'thread/resume') {
        this.emit('message', JSON.stringify({ id: msg.id, result: {
          thread: { id: threadId, status: { type: 'idle' }, cwd: msg.params.cwd },
          model: 'gpt-5.6-sol', reasoningEffort: 'high', serviceTier: 'priority',
          approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' }
        } }));
      }
    }
    close() { this.emit('close'); }
  }

  const socket = new FakeSocket();
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false,
    kill() { this.killed = true; }
  });
  const service = new CodexAppServerService({
    command: 'codex.cmd',
    token,
    version: '1.9.63',
    platform: 'win32',
    allocatePort: async () => 4567,
    spawnProcess: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      return child;
    },
    createSocket: (url, options) => {
      socketCalls.push({ url, options });
      return socket;
    },
    onState: (state) => stateEvents.push(state)
  });

  const catalog = await service.getCatalog();
  assert.deepStrictEqual(catalog, [{
    id: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', description: 'Frontier coding',
    isDefault: true, defaultReasoningEffort: 'high',
    supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }],
    serviceTiers: [{ id: 'priority', name: 'Priority', description: 'Fast' }],
    defaultServiceTier: null
  }]);
  assert.strictEqual(spawnCalls[0].args.join(' ').includes(token), false);
  assert.strictEqual(spawnCalls[0].options.shell, true);
  assert.deepStrictEqual(socketCalls[0], {
    url: 'ws://127.0.0.1:4567',
    options: { headers: { Authorization: 'Bearer ' + token } }
  });

  const prepared = await service.prepareThread({ cwd: 'D:/safe/project' });
  assert.match(prepared.claimId, /^[a-f0-9]{32}$/);
  assert.deepStrictEqual(prepared, {
    mode: 'fresh',
    claimId: prepared.claimId,
    remoteUrl: 'ws://127.0.0.1:4567',
    remoteTokenEnvName: REMOTE_TOKEN_ENV_NAME
  });
  assert.strictEqual(socket.sent.some((message) => message.method === 'thread/start'), false);

  const resumed = await service.prepareThread({ cwd: 'd:\\SAFE\\project', threadId });
  assert.deepStrictEqual(resumed, {
    mode: 'resume',
    threadId,
    remoteUrl: 'ws://127.0.0.1:4567',
    remoteTokenEnvName: REMOTE_TOKEN_ENV_NAME
  });
  socket.emit('message', JSON.stringify({
    method: 'thread/tokenUsage/updated',
    params: { threadId, tokenUsage: { last: { totalTokens: 2500 }, modelContextWindow: 10000 } }
  }));
  assert.deepStrictEqual(service.getThreadState(threadId).context, {
    usedTokens: 2500, modelContextWindow: 10000, percent: 25
  });
  assert.deepStrictEqual(stateEvents.at(-1), service.getThreadState(threadId));
  assert.strictEqual(JSON.stringify(stateEvents).includes('D:/safe/project'), false);

  service.stop();
  assert.strictEqual(child.killed, true);
});

test('resume refuses a thread owned by a different working directory', async () => {
  const threadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const methods = [];
  class FakeSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; }
    send(raw) {
      const msg = JSON.parse(raw);
      methods.push(msg.method);
      if (msg.method === 'initialize') this.emit('message', JSON.stringify({ id: msg.id, result: {} }));
      if (msg.method === 'thread/read') {
        this.emit('message', JSON.stringify({
          id: msg.id,
          result: { thread: { id: threadId, cwd: 'D:/someone-elses-project' } }
        }));
      }
      if (msg.method === 'thread/resume') {
        this.emit('message', JSON.stringify({ id: msg.id, result: {
          thread: { id: threadId, cwd: msg.params.cwd, status: { type: 'idle' } },
          model: 'gpt-5.6-sol', reasoningEffort: 'high', serviceTier: null,
          approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' }
        } }));
      }
    }
    close() { this.emit('close'); }
  }
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false,
    kill() { this.killed = true; }
  });
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token', platform: 'win32',
    allocatePort: async () => 4567,
    spawnProcess: () => child,
    createSocket: () => new FakeSocket()
  });

  await assert.rejects(
    service.prepareThread({ cwd: 'D:/safe/project', threadId }),
    /working directory/i
  );
  assert.strictEqual(methods.includes('thread/resume'), false);
  service.stop();
});

test('fresh claimed thread is adopted live without resume or bridge fallback', async () => {
  const claimedThreadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const unrelatedThreadId = '0198f064-8ec4-7a21-82db-0cc0f67c9613';
  const requests = [];
  const events = [];
  const cancelledTimers = [];
  let unavailableCount = 0;
  const claimTimer = { unref() {} };
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    platform: 'win32',
    spawnProcess: () => new EventEmitter(),
    createSocket: () => new EventEmitter(),
    randomBytes: (size) => Buffer.alloc(size, 1),
    setTimeout: () => claimTimer,
    clearTimeout: (timer) => cancelledTimers.push(timer),
    onState: (state) => {
      if (state.threadId === claimedThreadId) events.push(['state', state]);
    },
    onThreadClaimed: (claim) => events.push(['claim', claim]),
    onUnavailable: () => { unavailableCount++; }
  });
  service.client = {
    request(method, params) {
      requests.push({ method, params });
      const error = new Error('no rollout found for thread id ' + claimedThreadId);
      error.code = -32600;
      return Promise.reject(error);
    }
  };
  service.remoteUrl = 'ws://127.0.0.1:4567';

  const prepared = await service.prepareThread({ cwd: 'D:/safe/project' });
  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: unrelatedThreadId, cwd: 'D:/other/project', status: { type: 'idle' } } }
  });
  assert.deepStrictEqual(requests, []);

  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: claimedThreadId, cwd: 'D:/SAFE/project', status: { type: 'active' } } }
  });
  assert.deepStrictEqual(requests, []);
  assert.deepStrictEqual(cancelledTimers, [claimTimer]);
  assert.deepStrictEqual(events.map(([type]) => type), ['claim', 'state']);
  assert.deepStrictEqual(events[0][1], { claimId: prepared.claimId, threadId: claimedThreadId });
  assert.equal(events[1][1].status, 'running');
  assert.equal(unavailableCount, 0);
  assert.equal(service.unavailable, false);

  await service.handleNotification({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: claimedThreadId,
      tokenUsage: { last: { totalTokens: 39597 }, modelContextWindow: 258400 }
    }
  });
  assert.deepStrictEqual(events.map(([type]) => type), ['claim', 'state', 'state']);
  assert.deepStrictEqual(events[2][1].context, {
    usedTokens: 39597,
    modelContextWindow: 258400,
    percent: 15.3
  });
  assert.equal(unavailableCount, 0);
  assert.equal(service.unavailable, false);
});

test('missing rollout resume intent recovers as fresh but other read failures remain errors', async () => {
  const threadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const methods = [];
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    platform: 'win32',
    spawnProcess: () => new EventEmitter(),
    createSocket: () => new EventEmitter(),
    randomBytes: (size) => Buffer.alloc(size, 7)
  });
  service.remoteUrl = 'ws://127.0.0.1:4567';
  service.client = {
    request(method) {
      methods.push(method);
      const error = new Error('thread/read failed: No rollout found for thread id ' + threadId);
      error.code = -32600;
      return Promise.reject(error);
    }
  };

  assert.deepStrictEqual(await service.prepareThread({ cwd: 'D:/safe/project', threadId }), {
    mode: 'fresh',
    claimId: '07070707070707070707070707070707',
    remoteUrl: 'ws://127.0.0.1:4567',
    remoteTokenEnvName: REMOTE_TOKEN_ENV_NAME
  });
  assert.deepStrictEqual(methods, ['thread/read']);
  service.client.request = (method, params) => Promise.resolve({
    thread: { id: params.threadId, cwd: params.cwd, status: { type: 'idle' } },
    model: 'gpt-5.6-sol', reasoningEffort: 'high', serviceTier: null,
    approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' }
  });
  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: threadId, cwd: 'D:/safe/project', status: { type: 'idle' } } }
  });

  const notLoaded = new Error('thread not loaded: ' + threadId);
  notLoaded.code = -32600;
  service.client.request = () => Promise.reject(notLoaded);
  const recoveredNotLoaded = await service.prepareThread({ cwd: 'D:/safe/project', threadId });
  assert.strictEqual(recoveredNotLoaded.mode, 'fresh');
  assert.match(recoveredNotLoaded.claimId, /^[0-9a-f]{32}$/);

  service.client.request = () => Promise.reject(new Error('Codex app-server request timed out'));
  await assert.rejects(
    service.prepareThread({ cwd: 'D:/safe/project', threadId }),
    /timed out/i
  );

  const unrelated = new Error('invalid request');
  unrelated.code = -32600;
  service.client.request = () => Promise.reject(unrelated);
  await assert.rejects(
    service.prepareThread({ cwd: 'D:/safe/project', threadId }),
    /invalid request/i
  );
});

test('thread started broadcasts claim fresh launches by normalized cwd in FIFO order', async () => {
  const firstThreadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const secondThreadId = '0198f064-8ec4-7a21-82db-0cc0f67c9613';
  const unrelatedThreadId = '0198f064-8ec4-7a21-82db-0cc0f67c9614';
  const expiredThreadId = '0198f064-8ec4-7a21-82db-0cc0f67c9615';
  const claims = [];
  const expiredClaims = [];
  const states = [];
  let now = 1000;
  let randomByte = 1;
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    platform: 'win32',
    spawnProcess: () => new EventEmitter(),
    createSocket: () => new EventEmitter(),
    now: () => now,
    randomBytes: (size) => Buffer.alloc(size, randomByte++),
    claimTtlMs: 100,
    onThreadClaimed: (claim) => claims.push(claim),
    onClaimExpired: (claim) => expiredClaims.push(claim),
    onState: (state) => states.push(state)
  });
  service.client = {
    request(method, params) {
      return Promise.resolve({
        thread: {
          id: params.threadId,
          cwd: params.cwd,
          status: { type: params.threadId === secondThreadId ? 'active' : 'idle' }
        },
        model: 'gpt-5.6-sol', reasoningEffort: 'high', serviceTier: null,
        approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' }
      });
    }
  };
  service.remoteUrl = 'ws://127.0.0.1:4567';

  const first = await service.prepareThread({ cwd: 'D:/safe/project' });
  let secondSettled = false;
  const secondPromise = service.prepareThread({ cwd: 'd:\\SAFE\\project\\.' })
    .then((prepared) => { secondSettled = true; return prepared; });
  const expired = await service.prepareThread({ cwd: 'D:/expired/project' });
  await Promise.resolve();
  assert.equal(secondSettled, false, 'same-cwd fresh launches must serialize until the prior claim settles');

  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: unrelatedThreadId, cwd: 'D:/other/project', status: { type: 'idle' }, preview: 'private' } }
  });
  assert.deepStrictEqual(claims, []);
  assert.strictEqual(JSON.stringify(states).includes('D:/other/project'), false);
  assert.strictEqual(JSON.stringify(states).includes('private'), false);

  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: firstThreadId, cwd: 'D:/SAFE/project', status: { type: 'idle' } } }
  });
  const second = await secondPromise;
  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: secondThreadId, cwd: 'd:\\safe\\project', status: { type: 'active' } } }
  });
  now = 1101;
  await service.handleNotification({
    method: 'thread/started',
    params: { thread: { id: expiredThreadId, cwd: 'D:/expired/project', status: { type: 'idle' } } }
  });

  assert.deepStrictEqual(claims, [
    { claimId: first.claimId, threadId: firstThreadId },
    { claimId: second.claimId, threadId: secondThreadId }
  ]);
  assert.notStrictEqual(expired.claimId, first.claimId);
  assert.deepStrictEqual(expiredClaims, [{ claimId: expired.claimId, reason: 'timeout' }]);
  assert.equal(service.getThreadState(firstThreadId).status, 'idle');
  assert.equal(service.getThreadState(secondThreadId).status, 'running');
  assert.equal(service.getThreadState(expiredThreadId).status, 'idle');
});

test('preparation liveness rejects a claim released by bridge failure before attach', async () => {
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    platform: 'linux',
    spawnProcess: () => new EventEmitter(),
    createSocket: () => new EventEmitter(),
    randomBytes: (size) => Buffer.alloc(size, 1),
    onClaimExpired: () => {}
  });
  service.client = {};
  service.remoteUrl = 'ws://127.0.0.1:4567';

  const prepared = await service.prepareThread({ cwd: '/repo' });
  assert.equal(service.isPreparationActive(prepared), true);

  service.markUnavailable(true);
  assert.equal(service.isPreparationActive(prepared), false);
});

test('fresh claim timeout publishes expiry and blocks late same-cwd misattribution until restart', async () => {
  let scheduled;
  const expired = [];
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    platform: 'linux',
    spawnProcess: () => new EventEmitter(),
    createSocket: () => new EventEmitter(),
    randomBytes: (size) => Buffer.alloc(size, expired.length + 1),
    setTimeout: (fn) => { scheduled = fn; return { unref() {} }; },
    clearTimeout: () => {},
    onClaimExpired: (claim) => expired.push(claim)
  });
  service.client = {};
  service.remoteUrl = 'ws://127.0.0.1:4567';

  const first = await service.prepareThread({ cwd: '/repo' });
  const secondPromise = service.prepareThread({ cwd: '/repo' });
  scheduled();

  assert.deepStrictEqual(expired, [{ claimId: first.claimId, reason: 'timeout' }]);
  await assert.rejects(secondPromise, /restart Claudes/i);
  await assert.rejects(service.prepareThread({ cwd: '/repo' }), /restart Claudes/i);
  service.stop();
});

test('unexpected app-server exit disables the bridge instead of changing its endpoint', async () => {
  let spawnCount = 0;
  let unavailableCount = 0;
  class FakeSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') this.emit('message', JSON.stringify({ id: msg.id, result: {} }));
      if (msg.method === 'model/list') this.emit('message', JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } }));
    }
    close() { this.emit('close'); }
  }
  let child;
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    allocatePort: async () => 4567 + spawnCount,
    spawnProcess: () => {
      spawnCount++;
      child = Object.assign(new EventEmitter(), { killed: false, kill() { this.killed = true; } });
      return child;
    },
    createSocket: () => new FakeSocket(),
    onUnavailable: () => { unavailableCount++; }
  });

  await service.getCatalog();
  child.emit('exit', 1);
  await assert.rejects(service.getCatalog(), /unavailable/i);
  assert.strictEqual(spawnCount, 1);
  assert.strictEqual(unavailableCount, 1);
});

test('stopping during asynchronous startup prevents a late app-server child spawn', async () => {
  let releasePort;
  let spawnCount = 0;
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    allocatePort: () => new Promise((resolve) => { releasePort = resolve; }),
    spawnProcess: () => { spawnCount++; return new EventEmitter(); },
    createSocket: () => new EventEmitter()
  });
  const pending = service.ensureStarted();
  service.stop();
  releasePort(4567);
  await assert.rejects(pending, /stopp/i);
  assert.equal(spawnCount, 0);
});

test('Windows service shutdown terminates only the owned app-server process tree', () => {
  const calls = [];
  let directKillCount = 0;
  const child = {
    pid: 4321,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill() { directKillCount++; }
  };
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token',
    platform: 'win32',
    spawnProcess: () => child,
    createSocket: () => new EventEmitter(),
    execFileSync: (file, args, options) => {
      calls.push({ file, args, options });
    }
  });

  service.child = child;
  service.stop();

  assert.deepStrictEqual(calls, [{
    file: 'taskkill.exe',
    args: ['/PID', '4321', '/T', '/F'],
    options: { windowsHide: true, stdio: 'ignore' }
  }]);
  assert.equal(directKillCount, 0);
});

test('server input requests cannot satisfy an in-flight client RPC with the same id', async () => {
  const socket = new EventEmitter();
  socket.send = () => {};
  const threadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const states = [];
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token', spawnProcess() {}, createSocket() {},
    onState: (state) => states.push(state)
  });
  const client = new CodexRpcClient(socket, { onNotification: (msg) => service.handleNotification(msg) });
  const pending = client.request('model/list', {});
  for (const method of [
    'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
    'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request'
  ]) {
    socket.emit('message', JSON.stringify({ id: 1, method, params: { threadId, command: 'private' } }));
  }
  socket.emit('message', JSON.stringify({ id: 1, result: { data: [] } }));
  assert.deepStrictEqual(await pending, { data: [] });
  assert.deepStrictEqual(states.map(s => s.status), Array(5).fill('needs-input'));
  assert.equal(JSON.stringify(states).includes('private'), false);
});

test('a compaction without a server timestamp still signals a new context baseline', () => {
  const threadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const service = new CodexAppServerService({
    token: 'a-main-owned-capability-token', spawnProcess() {}, createSocket() {},
    now: () => 12345
  });
  service.handleNotification({ method: 'thread/compacted', params: { threadId } });
  assert.equal(service.getThreadState(threadId).compactedAt, 12345);
});

test('a message goes to the conversation it names, and only an answer from Codex says it did not', async () => {
  const id = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const service = new CodexAppServerService({ token: 'a-main-owned-capability-token', spawnProcess() {}, createSocket() {} });
  const input = [{ type: 'text', text: 'hi', text_elements: [] }];
  const calls = [];
  let answer = async () => ({});
  assert.deepStrictEqual(await service.sendMessage(id, input), { ok: false, why: 'offline' });
  service.client = { request: (method, params) => { calls.push([method, params]); return answer(); } };
  assert.deepStrictEqual(await service.sendMessage(id, input), { ok: true });
  // Nothing about the model, folder or permissions, so the conversation keeps its own.
  assert.deepStrictEqual(calls, [['turn/start', { threadId: id, input }]]);
  answer = async () => { throw Object.assign(new Error('thread not found'), { code: -32600 }); };
  assert.deepStrictEqual(await service.sendMessage(id, input), { ok: false, why: 'refused', detail: 'thread not found' });
  answer = async () => { throw new Error('timed out'); };
  assert.deepStrictEqual(await service.sendMessage(id, input), { ok: false, why: 'unsure' });
  service.handleNotification({ method: 'item/commandExecution/requestApproval', id: 1, params: { threadId: id } });
  assert.deepStrictEqual(await service.sendMessage(id, input), { ok: false, why: 'waiting' });
  assert.strictEqual(calls.length, 3);
  await assert.rejects(service.sendMessage('nope', input));
  await assert.rejects(service.sendMessage(id, []));
});

test('a picked model goes with a message, and compacting or reviewing never cuts off work', async () => {
  const id = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const service = new CodexAppServerService({ token: 'a-main-owned-capability-token', spawnProcess() {}, createSocket() {} });
  const calls = [];
  service.client = { request: async (method, params) => { calls.push([method, params]); return {}; } };
  const input = [{ type: 'text', text: 'hi', text_elements: [] }];
  await service.sendMessage(id, input, { model: 'm', effort: 'low', sandbox: 'danger' });
  await service.runCommand(id, 'compact', '');
  await service.runCommand(id, 'review', '');
  await service.runCommand(id, 'review', 'the parser');
  assert.deepStrictEqual(calls.splice(0), [
    ['turn/start', { threadId: id, input, model: 'm', effort: 'low' }],
    ['thread/compact/start', { threadId: id }],
    ['review/start', { threadId: id, target: { type: 'uncommittedChanges' } }],
    ['review/start', { threadId: id, target: { type: 'custom', instructions: 'the parser' } }]
  ]);
  service.handleNotification({ method: 'thread/status/changed', params: { threadId: id, status: { type: 'active', activeFlags: [] } } });
  assert.deepStrictEqual(await service.runCommand(id, 'compact', ''), { ok: false, why: 'busy' });
  assert.deepStrictEqual(await service.runCommand(id, 'review', ''), { ok: false, why: 'busy' });
  await assert.rejects(service.runCommand('nope', 'compact', ''));
  assert.strictEqual(calls.length, 0);
});

test("Codex's list has its commands, its models and each skill once, the folder's own ahead of another by that name", () => {
  const { codexCommands } = require('../lib/codex-app-server');
  const skill = (name, scope, more) => ({ name, scope, path: 'C:\\' + scope + '\\' + name, description: 'Long\n words', enabled: true, ...more });
  const list = codexCommands({ data: [{ skills: [
    skill('docs', 'user'), skill('docs', 'repo'), skill('off', 'user', { enabled: false }), skill('compact', 'repo'), skill('bad name', 'user'), null,
    skill('pdf:pdf', 'user', { interface: { shortDescription: 'Read PDFs' } })
  ] }] }, [{ id: 'gpt', description: 'd', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'l' }, { reasoningEffort: 'high', description: 'h' }] }]);
  const terminal = list.filter((c) => c.terminal);
  assert.ok(terminal.some((c) => c.name === 'status') && terminal.every((c) => c.description && !c.path && !c.project));
  list.splice(list.length - terminal.length);
  assert.ok(!list.some((c) => c.terminal));
  assert.deepStrictEqual(list.map((c) => [c.name, c.project, c.path || '']), [['compact', false, ''], ['new', false, ''], ['clear', false, ''], ['review', false, ''], ['model', false, ''], ['docs', true, 'C:\\repo\\docs'], ['pdf:pdf', false, 'C:\\user\\pdf:pdf']]);
  assert.deepStrictEqual(list.slice(5).map((c) => c.description), ['Long words', 'Read PDFs']);
  assert.deepStrictEqual(list[4].choices[0].choices.map((e) => [e.name, e.usual]), [['low', false], ['high', true]]);
  assert.deepStrictEqual(codexCommands(null, []).filter((c) => !c.terminal).map((c) => c.name), ['compact', 'new', 'clear', 'review']);
});

test("a folder's chats are listed with their names, or how they began", async () => {
  const id = '0198f064-8ec4-7a21-82db-0cc0f67c9612';
  const service = new CodexAppServerService({ token: 'a-main-owned-capability-token', spawnProcess() {}, createSocket() {}, platform: 'win32' });
  assert.deepStrictEqual(await service.listThreads('C:/w'), []);
  let asked;
  service.client = { request: async (method, params) => { asked = [method, params.cwd]; return { data: [{ id, name: null, preview: 'Fix\n the  bug', updatedAt: 5 }, { id, name: 'Named', preview: 'x' }, { id: '../x' }, null] }; } };
  assert.deepStrictEqual(await service.listThreads('C:/w'), [{ id, title: 'Fix the bug', at: 5000 }, { id, title: 'Named', at: 0 }]);
  assert.deepStrictEqual(asked, ['thread/list', 'C:\\w']);
});

test('a new chat is only ever the one its own terminal started', async () => {
  const claimed = [];
  const service = new CodexAppServerService({ token: 'a-main-owned-capability-token', spawnProcess() {}, createSocket() {}, platform: 'win32', onThreadClaimed: (c) => claimed.push(c.threadId) });
  service.ensureStarted = async () => ({ request: async () => { throw Object.assign(new Error('no rollout found for thread id'), { code: -32600 }); } });
  const id = (n) => '0198f064-8ec4-7a21-82db-0cc0f67c961' + n;
  const started = (n, more) => service.handleNotification({ method: 'thread/started', params: { thread: { id: id(n), cwd: 'C:\\w', status: { type: 'idle' }, ...more } } });
  const one = await service.prepareThread({ cwd: 'C:\\w' });
  started(1, { ephemeral: true });          // the hidden one that writes titles
  started(2, { forkedFromId: id(9) });
  started(3, { parentThreadId: id(9) });
  assert.deepStrictEqual(claimed, []);
  started(4, { ephemeral: false, forkedFromId: null, parentThreadId: null });
  assert.deepStrictEqual(claimed, [id(4)]);
  assert.strictEqual(one.mode, 'fresh');
  // Given up before its terminal started: the next one isn't held up, or told the project is stuck.
  const two = await service.prepareThread({ cwd: 'C:\\w' });
  service.releaseFreshClaim(two.claimId);
  assert.strictEqual((await service.prepareThread({ cwd: 'C:\\w' })).mode, 'fresh');
  service.stop();
  await assert.rejects(service.prepareThread({ cwd: 'C:\\w', threadId: id(5), mustExist: true }));
});

test('another chat starting in the folder just after a fresh column was given one means nobody can say which is its own', async () => {
  let clock = 1000, n = 0;
  const claims = [], id = (d) => '019fb86e-000' + d + '-7202-bf7c-258981429c4a';
  const service = new CodexAppServerService({ token: 'a-main-owned-capability-token', platform: 'win32', spawnProcess: () => new EventEmitter(), createSocket: () => new EventEmitter(), randomBytes: (size) => Buffer.alloc(size, ++n), now: () => clock, setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, onThreadClaimed: (c) => claims.push([c.threadId, !!c.unsure]) });
  service.client = { request: () => Promise.reject(new Error('unused')) };
  service.remoteUrl = 'ws://127.0.0.1:4567';
  const starts = (threadId, cwd = 'd:/Repo/App', more = {}) => service.handleNotification({ method: 'thread/started', params: { thread: { id: threadId, cwd, status: { type: 'idle' }, ...more } } });
  await service.prepareThread({ cwd: 'D:\\repo\\app' });
  starts(id(1));
  starts(id(2), 'D:/other');
  starts(id(3), 'D:/repo/app', { parentThreadId: id(1) });
  assert.deepStrictEqual(claims, [[id(1), false]], 'another folder and a helper say nothing about it');
  starts(id(4), 'D:/REPO/app');
  starts(id(5), 'D:/repo/app');
  assert.deepStrictEqual(claims.slice(1), [[id(1), true]], 'told once');
  await service.prepareThread({ cwd: 'D:/repo/app' });
  starts(id(6), 'D:/repo/app');
  clock += 60000;
  starts(id(7), 'D:/repo/app');
  assert.deepStrictEqual(claims.slice(2), [[id(6), false]], 'a while later it is somebody starting a new chat');
  clock += 60000;
  await service.prepareThread({ cwd: 'D:/repo/app' });
  starts(id(1));
  await service.prepareThread({ cwd: 'D:/repo/app' });
  starts(id(2)); starts(id(2));
  assert.deepStrictEqual(claims.slice(3), [[id(1), false], [id(2), false]], 'two columns and two chats is as it should be');
  starts(id(3));
  assert.deepStrictEqual(claims.slice(5), [[id(1), true], [id(2), true]], 'one more than there were columns, so either could have the wrong one');
});
