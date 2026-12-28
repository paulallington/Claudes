'use strict';

const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  isUuid,
  createThreadState,
  reduceThreadNotification
} = require('./codex-thread-state');

const REMOTE_TOKEN_ENV_NAME = 'CLAUDES_CODEX_BRIDGE_TOKEN';

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function buildAppServerArgs(port, token) {
  if (!validPort(port)) throw new Error('invalid Codex app-server port');
  if (typeof token !== 'string' || token.length < 16) throw new Error('invalid Codex app-server token');
  return [
    'app-server',
    '--listen', 'ws://127.0.0.1:' + port,
    '--ws-auth', 'capability-token',
    '--ws-token-sha256', crypto.createHash('sha256').update(token).digest('hex')
  ];
}

class CodexRpcClient {
  constructor(socket, options) {
    options = options || {};
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.requestTimeoutMs = options.requestTimeoutMs || 15000;
    this.onNotification = typeof options.onNotification === 'function' ? options.onNotification : function () {};
    this.initializePromise = null;
    socket.on('message', (raw) => this.handleMessage(raw));
    socket.on('close', () => this.rejectAll(new Error('Codex app-server connection closed')));
    socket.on('error', () => { /* close or request timeout carries the user-facing failure */ });
  }

  handleMessage(raw) {
    var message;
    try {
      var value = raw && raw.data !== undefined ? raw.data : raw;
      message = JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value));
    } catch {
      return;
    }
    // Server requests have an independent id space and can overlap our RPCs.
    if (message && !message.method && message.id !== undefined && this.pending.has(message.id)) {
      var entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        var detail = typeof message.error.message === 'string' ? message.error.message : 'Codex app-server request failed';
        var rpcError = new Error(detail);
        if (typeof message.error.code === 'number' && Number.isFinite(message.error.code)) {
          rpcError.code = message.error.code;
        }
        entry.reject(rpcError);
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (message && typeof message.method === 'string') this.onNotification(message);
  }

  rejectAll(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  send(message) {
    this.socket.send(JSON.stringify(message));
  }

  request(method, params) {
    var id = this.nextId++;
    return new Promise((resolve, reject) => {
      var timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Codex app-server request timed out'));
      }, this.requestTimeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      this.send({ id: id, method: method, params: params });
    });
  }

  notify(method) {
    this.send({ method: method });
  }

  initialize(clientInfo) {
    if (this.initializePromise) return this.initializePromise;
    this.initializePromise = this.request('initialize', {
      clientInfo: clientInfo,
      capabilities: { experimentalApi: false, requestAttestation: false }
    }).then((result) => {
      this.notify('initialized');
      return result;
    });
    return this.initializePromise;
  }
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    var server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      var address = server.address();
      server.close((err) => err ? reject(err) : resolve(address.port));
    });
  });
}

function waitForSocketOpen(socket, timeoutMs) {
  if (socket.readyState === 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    var settled = false;
    var timer = setTimeout(() => finish(new Error('Codex app-server connection timed out')), timeoutMs);
    if (timer.unref) timer.unref();
    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('open', onOpen);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }
    function finish(error) {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve();
    }
    function onOpen() { finish(); }
    function onError(error) { finish(error || new Error('Codex app-server connection failed')); }
    function onClose() { finish(new Error('Codex app-server connection closed during startup')); }
    socket.once('open', onOpen);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function delay(ms) {
  return new Promise((resolve) => {
    var timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function sanitizeText(value, max) {
  return typeof value === 'string' && value.length <= max ? value : '';
}

function sanitizeCatalogModel(model) {
  if (!model || model.hidden === true) return null;
  var id = sanitizeText(model.model || model.id, 120);
  if (!id) return null;
  var efforts = Array.isArray(model.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts.map((option) => ({
        reasoningEffort: sanitizeText(option && option.reasoningEffort, 40),
        description: sanitizeText(option && option.description, 500)
      })).filter((option) => option.reasoningEffort)
    : [];
  var tiers = Array.isArray(model.serviceTiers)
    ? model.serviceTiers.map((tier) => ({
        id: sanitizeText(tier && tier.id, 80),
        name: sanitizeText(tier && tier.name, 120),
        description: sanitizeText(tier && tier.description, 500)
      })).filter((tier) => tier.id)
    : [];
  return {
    id: id,
    displayName: sanitizeText(model.displayName, 160) || id,
    description: sanitizeText(model.description, 1000),
    isDefault: model.isDefault === true,
    defaultReasoningEffort: sanitizeText(model.defaultReasoningEffort, 40) || null,
    supportedReasoningEfforts: efforts,
    serviceTiers: tiers,
    defaultServiceTier: sanitizeText(model.defaultServiceTier, 80) || null
  };
}

function sameWorkingDirectory(left, right, platform) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  var paths = platform === 'win32' ? path.win32 : path.posix;
  var a = paths.normalize(paths.resolve(left));
  var b = paths.normalize(paths.resolve(right));
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeWorkingDirectory(cwd, platform) {
  var paths = platform === 'win32' ? path.win32 : path.posix;
  var normalized = paths.normalize(paths.resolve(cwd));
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isMissingRolloutError(error) {
  if (!error || error.code !== -32600 || typeof error.message !== 'string') return false;
  if (/\bno rollout found for thread id\b/i.test(error.message)) return true;
  var notLoaded = /^thread not loaded:\s*([0-9a-f-]+)$/i.exec(error.message.trim());
  return !!(notLoaded && isUuid(notLoaded[1]));
}

function terminateOwnedProcess(child, platform, execFileSyncImpl) {
  if (!child || child.killed) return;
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  if (child.signalCode !== null && child.signalCode !== undefined) return;
  if (platform === 'win32' && Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      (execFileSyncImpl || execFileSync)(
        'taskkill.exe',
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' }
      );
      return;
    } catch {
      // The process may have exited between the state check and taskkill.
    }
  }
  try { child.kill(); } catch { /* already exited */ }
}

// Codex's server doesn't list these: they belong to its terminal. All in 0.180.0, and checked on screen before one is run.
var TERMINAL_ONLY = {
  status: "Show this chat's settings and usage", permissions: 'Choose what Codex is allowed to do', plan: 'Switch to plan mode', goal: 'Set or see the goal for a long task',
  diff: 'Show the git diff, with new files', init: 'Write an AGENTS.md for this folder', mcp: 'List MCP tools', plugins: 'Browse plugins', skills: 'Manage skills', hooks: 'See and manage hooks',
  fork: 'Fork this chat', side: 'Start a side conversation', rename: 'Rename this chat', copy: 'Copy the last reply', export: 'Export this chat', mention: 'Mention a file',
  agents: 'Open the agent command centre', ps: 'List background terminals', stop: 'Stop all background terminals', cd: 'Change folder', usage: 'See your account usage', memories: 'Set up memory',
  config: 'Change Codex settings', experimental: 'Turn on experimental features', theme: 'Change the theme', statusline: 'Choose what the status line shows', title: 'Choose what the terminal title shows',
  keymap: 'Change keyboard shortcuts', ide: "Include your editor's open files", voice: 'Start or stop voice', app: 'Carry on in the desktop app', import: 'Import from Claude Code', feedback: 'Send feedback'
};

/** Codex's skills, models and commands as the message box lists them: [{ name, description, hint, project, path?, choices?, terminal? }]. */
function codexCommands(skills, models) {
  function line(value) { return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : ''; }
  var out = [
    { name: 'compact', description: 'Shorten the conversation so far to free up room', hint: '', project: false },
    { name: 'new', description: 'Start a new chat in this column', hint: '', project: false },
    { name: 'clear', description: 'The same as /new', hint: '', project: false },
    { name: 'review', description: 'Review your uncommitted changes, or say what to review', hint: '[what to review]', project: false }
  ];
  if (models.length) out.push({
    name: 'model', description: 'Choose the model and how hard it thinks, from your next message', hint: '', project: false,
    choices: models.filter(function (m) { return m.supportedReasoningEfforts.length; }).map(function (m) {
      return {
        name: m.id, description: m.description, choices: m.supportedReasoningEfforts.map(function (e) {
          return { name: e.reasoningEffort, description: e.description, usual: e.reasoningEffort === m.defaultReasoningEffort };
        })
      };
    })
  });
  var entries = skills && Array.isArray(skills.data) ? skills.data : [];
  var all = entries.reduce(function (list, e) { return list.concat(e && Array.isArray(e.skills) ? e.skills : []); }, []);
  // The folder's own skill wins over another by the same name, and no skill can stand in for a command above.
  all.sort(function (a, b) { return (b && b.scope === 'repo') - (a && a.scope === 'repo'); }).forEach(function (s) {
    if (!s || s.enabled === false || typeof s.path !== 'string' || !/^[\w:.-]{1,100}$/.test(s.name) || out.some(function (c) { return c.name === s.name; })) return;
    out.push({ name: s.name, description: line((s.interface && s.interface.shortDescription) || s.shortDescription || s.description), hint: '', project: s.scope === 'repo', path: s.path });
  });
  Object.keys(TERMINAL_ONLY).forEach(function (name) {
    if (!out.some(function (c) { return c.name === name; })) out.push({ name: name, description: TERMINAL_ONLY[name], hint: '', project: false, terminal: true });
  });
  return out;
}

class CodexAppServerService {
  constructor(options) {
    options = options || {};
    this.command = options.command || 'codex';
    this.token = options.token;
    this.version = options.version || '0.0.0';
    this.platform = options.platform || process.platform;
    this.allocatePort = options.allocatePort || allocateLoopbackPort;
    this.spawnProcess = options.spawnProcess;
    this.execFileSync = options.execFileSync;
    this.createSocket = options.createSocket;
    this.onState = typeof options.onState === 'function' ? options.onState : function () {};
    this.onUnavailable = typeof options.onUnavailable === 'function' ? options.onUnavailable : function () {};
    this.onThreadClaimed = typeof options.onThreadClaimed === 'function' ? options.onThreadClaimed : function () {};
    this.onClaimExpired = typeof options.onClaimExpired === 'function' ? options.onClaimExpired : function () {};
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.randomBytes = typeof options.randomBytes === 'function' ? options.randomBytes : crypto.randomBytes;
    this.schedule = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    this.cancelSchedule = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    this.claimTtlMs = options.claimTtlMs || 15000;
    this.connectTimeoutMs = options.connectTimeoutMs || 5000;
    this.retryDelayMs = options.retryDelayMs || 100;
    this.requestTimeoutMs = options.requestTimeoutMs || 15000;
    this.child = null;
    this.socket = null;
    this.client = null;
    this.remoteUrl = null;
    this.startPromise = null;
    this.threadStates = new Map();
    this.freshClaims = [];
    this.lastClaimed = new Map(); // folder -> the chats fresh columns there have just been given: one more than there were columns, and any of them may be the wrong one
    this.blockedFreshCwds = new Set();
    this.unavailable = false;
    this.stopping = false;
    if (typeof this.spawnProcess !== 'function') throw new Error('spawnProcess is required');
    if (typeof this.createSocket !== 'function') throw new Error('createSocket is required');
    if (typeof this.token !== 'string' || this.token.length < 16) throw new Error('invalid Codex app-server token');
  }

  async ensureStarted() {
    if (this.unavailable) throw new Error('Codex bridge unavailable until app restart');
    if (this.client) return this.client;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start().catch((error) => {
      this.stop();
      throw error;
    }).finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async start() {
    if (this.stopping) throw new Error('Codex app-server startup stopped');
    var port = await this.allocatePort();
    if (this.stopping) throw new Error('Codex app-server startup stopped');
    this.remoteUrl = 'ws://127.0.0.1:' + port;
    this.child = this.spawnProcess(this.command, buildAppServerArgs(port, this.token), {
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
      shell: this.platform === 'win32'
    });
    if (!this.child || typeof this.child.on !== 'function') throw new Error('Codex app-server failed to spawn');
    this.child.once('exit', () => this.markUnavailable(true));

    var deadline = Date.now() + this.connectTimeoutMs;
    var lastError = null;
    while (Date.now() < deadline) {
      if (this.stopping) throw new Error('Codex app-server startup stopped');
      if (this.unavailable) throw new Error('Codex app-server exited during startup');
      var socket = this.createSocket(this.remoteUrl, {
        headers: { Authorization: 'Bearer ' + this.token }
      });
      try {
        await waitForSocketOpen(socket, Math.max(1, deadline - Date.now()));
        this.socket = socket;
        this.client = new CodexRpcClient(socket, {
          requestTimeoutMs: this.requestTimeoutMs,
          onNotification: (message) => this.handleNotification(message)
        });
        await this.client.initialize({ name: 'claudes', title: 'Claudes', version: this.version });
        socket.once('close', () => this.markUnavailable(false));
        return this.client;
      } catch (error) {
        lastError = error;
        try { socket.close(); } catch { /* already closed */ }
        if (Date.now() < deadline) await delay(this.retryDelayMs);
      }
    }
    throw lastError || new Error('Codex app-server did not become ready');
  }

  justClaimed(cwd) {
    return (this.lastClaimed.get(cwd) || []).filter((one) => this.now() - one.at < 2 * this.claimTtlMs);
  }

  handleNotification(message) {
    var params = message && message.params;
    if (message && message.method === 'thread/started') {
      var thread = params && params.thread;
      if (!thread || !isUuid(thread.id)) return;
      this.pruneFreshClaims();
      // A new chat in a terminal is none of these: a fork, a helper's own chat, or the hidden one that writes titles.
      if (typeof thread.cwd === 'string' && thread.cwd && !thread.ephemeral && !thread.forkedFromId && !thread.parentThreadId) {
        var cwd = normalizeWorkingDirectory(thread.cwd, this.platform);
        var claimIndex = this.freshClaims.findIndex((claim) => claim.cwd === cwd && !claim.adoptingThreadId);
        if (claimIndex !== -1) {
          var claim = this.freshClaims[claimIndex];
          var claimedState = this.threadStates.get(thread.id) || createThreadState(thread.id);
          claimedState = reduceThreadNotification(claimedState, {
            method: 'thread/status/changed',
            params: { threadId: thread.id, status: thread.status }
          });
          this.threadStates.set(thread.id, claimedState);
          this.settleFreshClaim(claimIndex, false);
          this.lastClaimed.set(cwd, [...this.justClaimed(cwd), { claimId: claim.claimId, threadId: thread.id, at: this.now() }]);
          this.onThreadClaimed({ claimId: claim.claimId, threadId: thread.id });
          this.onState(this.getThreadState(thread.id));
          return;
        }
        var given = this.justClaimed(cwd);
        if (!given.some((one) => one.threadId === thread.id)) {
          this.lastClaimed.delete(cwd);
          given.forEach((one) => this.onThreadClaimed({ claimId: one.claimId, threadId: one.threadId, unsure: true }));
        }
      }

      var startedState = this.threadStates.get(thread.id) || createThreadState(thread.id);
      startedState = reduceThreadNotification(startedState, {
        method: 'thread/status/changed',
        params: { threadId: thread.id, status: thread.status }
      });
      this.threadStates.set(thread.id, startedState);
      if (this.freshClaims.some((claim) => claim.adoptingThreadId === thread.id)) return;
      this.onState(this.getThreadState(thread.id));
      return;
    }
    if (!params || !isUuid(params.threadId)) return;
    var previous = this.threadStates.get(params.threadId) || createThreadState(params.threadId);
    var next = reduceThreadNotification(previous, message, this.now());
    if (next === previous) return;
    this.threadStates.set(params.threadId, next);
    if (this.freshClaims.some((claim) => claim.adoptingThreadId === params.threadId)) return;
    this.onState(this.getThreadState(params.threadId));
  }

  seedThreadState(result, publish) {
    var thread = result && result.thread;
    if (!thread || !isUuid(thread.id)) throw new Error('Codex app-server returned an invalid thread id');
    var state = this.threadStates.get(thread.id) || createThreadState(thread.id);
    state = reduceThreadNotification(state, {
      method: 'thread/settings/updated',
      params: {
        threadId: thread.id,
        threadSettings: {
          model: result.model,
          effort: result.reasoningEffort,
          serviceTier: result.serviceTier,
          approvalPolicy: result.approvalPolicy,
          sandboxPolicy: result.sandbox
        }
      }
    });
    state = reduceThreadNotification(state, {
      method: 'thread/status/changed',
      params: { threadId: thread.id, status: thread.status }
    });
    this.threadStates.set(thread.id, state);
    if (publish !== false) this.onState(this.getThreadState(thread.id));
    return thread.id;
  }

  async getCatalog() {
    var client = await this.ensureStarted();
    var models = [];
    var cursor = null;
    for (var page = 0; page < 20; page++) {
      var params = { includeHidden: false };
      if (cursor) params.cursor = cursor;
      var result = await client.request('model/list', params);
      var data = result && Array.isArray(result.data) ? result.data : [];
      for (const raw of data) {
        var model = sanitizeCatalogModel(raw);
        if (model) models.push(model);
      }
      cursor = result && typeof result.nextCursor === 'string' ? result.nextCursor : null;
      if (!cursor) break;
    }
    return models;
  }

  /** What "/" offers in a Codex column for one folder: its skills, and the commands that work without the terminal. */
  async listCommands(cwd) {
    if (!this.client) return null;
    var found = await Promise.all([this.client.request('skills/list', { cwds: [cwd] }), this.getCatalog()]);
    return codexCommands(found[0], found[1]);
  }

  /** The latest chats Codex has for a folder: [{ id, title, at }]. */
  async listThreads(cwd) {
    if (!this.client) return [];
    var paths = this.platform === 'win32' ? path.win32 : path.posix;
    var got = await this.client.request('thread/list', { cwd: paths.normalize(cwd), limit: 30, sortKey: 'updated_at', useStateDbOnly: true });   // its index: reading every chat takes 100 times as long
    return (got && Array.isArray(got.data) ? got.data : []).filter(function (t) { return t && isUuid(t.id); }).map(function (t) {
      return { id: t.id, title: String(t.name || t.preview || '').replace(/\s+/g, ' ').trim().slice(0, 80), at: (Number(t.updatedAt) || 0) * 1000 };
    });
  }

  async prepareThread(options) {
    options = options || {};
    if (typeof options.cwd !== 'string' || !options.cwd) throw new Error('invalid Codex thread cwd');
    var client = await this.ensureStarted();
    if (options.threadId !== undefined && options.threadId !== null) {
      if (!isUuid(options.threadId)) throw new Error('invalid Codex thread id');
      var read;
      try {
        read = await client.request('thread/read', { threadId: options.threadId, includeTurns: false });
      } catch (error) {
        if (isMissingRolloutError(error) && !options.mustExist) return this.prepareFreshThread(options.cwd);
        throw error;
      }
      var stored = read && read.thread;
      if (!stored || stored.id !== options.threadId || !sameWorkingDirectory(stored.cwd, options.cwd, this.platform)) {
        throw new Error('Codex thread working directory does not match this project');
      }
      var result = await client.request('thread/resume', { threadId: options.threadId, cwd: options.cwd });
      var threadId = this.seedThreadState(result);
      return {
        mode: 'resume',
        threadId: threadId,
        remoteUrl: this.remoteUrl,
        remoteTokenEnvName: REMOTE_TOKEN_ENV_NAME
      };
    }

    return this.prepareFreshThread(options.cwd);
  }

  async prepareFreshThread(cwd) {
    var normalizedCwd = normalizeWorkingDirectory(cwd, this.platform);
    while (true) {
      if (this.stopping || this.unavailable) throw new Error('Codex bridge unavailable until app restart');
      if (this.blockedFreshCwds.has(normalizedCwd)) {
        throw new Error('A Codex attach timed out for this project; restart Claudes before retrying');
      }
      this.pruneFreshClaims();
      var prior = this.freshClaims.find((claim) => claim.cwd === normalizedCwd);
      if (!prior) break;
      await prior.settled;
    }
    var now = this.now();
    var claimId = this.randomBytes(16).toString('hex');
    var settle;
    var claim = {
      claimId: claimId,
      cwd: normalizedCwd,
      expiresAt: now + this.claimTtlMs,
      settled: new Promise((resolve) => { settle = resolve; }),
      settle: () => settle()
    };
    this.freshClaims.push(claim);
    claim.timer = this.schedule(() => {
      var index = this.freshClaims.indexOf(claim);
      if (index !== -1 && !claim.adoptingThreadId) this.settleFreshClaim(index, true);
    }, this.claimTtlMs);
    if (claim.timer && claim.timer.unref) claim.timer.unref();
    return {
      mode: 'fresh',
      claimId: claimId,
      remoteUrl: this.remoteUrl,
      remoteTokenEnvName: REMOTE_TOKEN_ENV_NAME
    };
  }

  /** A new chat was got ready for a terminal that won't start after all. */
  releaseFreshClaim(claimId) {
    var index = this.freshClaims.findIndex((claim) => claim.claimId === claimId);
    if (index !== -1) this.settleFreshClaim(index, false);
  }

  settleFreshClaim(index, expired) {
    var claim = this.freshClaims.splice(index, 1)[0];
    if (!claim) return null;
    if (claim.timer) this.cancelSchedule(claim.timer);
    claim.settle();
    if (expired) {
      this.blockedFreshCwds.add(claim.cwd);
      this.onClaimExpired({ claimId: claim.claimId, reason: 'timeout' });
    }
    return claim;
  }

  pruneFreshClaims() {
    var now = this.now();
    for (var i = this.freshClaims.length - 1; i >= 0; i--) {
      if (!this.freshClaims[i].adoptingThreadId && this.freshClaims[i].expiresAt <= now) {
        this.settleFreshClaim(i, true);
      }
    }
  }

  releaseFreshClaims(notify) {
    while (this.freshClaims.length) {
      var claim = this.settleFreshClaim(this.freshClaims.length - 1, false);
      if (notify) this.onClaimExpired({ claimId: claim.claimId, reason: 'unavailable' });
    }
  }

  isPreparationActive(prepared) {
    if (this.stopping || this.unavailable || !prepared || prepared.remoteUrl !== this.remoteUrl) return false;
    if (prepared.mode === 'fresh') {
      return this.freshClaims.some((claim) => claim.claimId === prepared.claimId);
    }
    return prepared.mode === 'resume' && isUuid(prepared.threadId);
  }

  /**
   * Give one conversation a message, the way its own terminal does. It joins work already under way.
   * Permissions and folder are left out, so the conversation keeps the ones it has. So is the model, unless
   * `use` names one: Codex then keeps to it for the messages after.
   * @param {{ model: string, effort: string }} [use]
   * @returns {Promise<{ ok: boolean, why?: string, detail?: string }>} why: 'waiting', 'offline' or 'refused' if it
   *   didn't go, and 'unsure' if no answer came back
   */
  async sendMessage(threadId, input, use) {
    if (!Array.isArray(input) || !input.length) throw new Error('invalid Codex message');
    return this.ask(threadId, 'turn/start', use ? { input: input, model: use.model, effort: use.effort } : { input: input });
  }

  /** Compact a conversation, or review its folder. Either would cut off work under way, so it has to be idle. */
  async runCommand(threadId, name, words) {
    var state = this.threadStates.get(threadId);
    if (state && state.status === 'running') return { ok: false, why: 'busy' };
    if (name === 'compact') return this.ask(threadId, 'thread/compact/start', {});
    if (name === 'review') return this.ask(threadId, 'review/start', { target: words ? { type: 'custom', instructions: words } : { type: 'uncommittedChanges' } });
    throw new Error('invalid Codex command');
  }

  async ask(threadId, method, params) {
    if (!isUuid(threadId)) throw new Error('invalid Codex thread id');
    var state = this.threadStates.get(threadId);
    if (state && state.status === 'needs-input') return { ok: false, why: 'waiting' };
    if (!this.client) return { ok: false, why: 'offline' };
    try {
      await this.client.request(method, Object.assign({ threadId: threadId }, params));
      return { ok: true };
    } catch (error) {
      // Only an answer from Codex says it didn't go. Silence or a lost connection doesn't.
      return error.code === undefined ? { ok: false, why: 'unsure' } : { ok: false, why: 'refused', detail: error.message.slice(0, 200) };
    }
  }

  getThreadState(threadId) {
    if (!isUuid(threadId)) return null;
    var state = this.threadStates.get(threadId);
    return state ? JSON.parse(JSON.stringify(state)) : null;
  }

  markUnavailable(childAlreadyExited) {
    if (this.stopping || this.unavailable) return;
    this.unavailable = true;
    var socket = this.socket;
    var child = this.child;
    this.socket = null;
    this.client = null;
    this.child = null;
    this.releaseFreshClaims(true);
    if (socket) { try { socket.close(); } catch { /* already closed */ } }
    if (!childAlreadyExited) terminateOwnedProcess(child, this.platform, this.execFileSync);
    this.onUnavailable();
  }

  stop() {
    this.stopping = true;
    var socket = this.socket;
    var child = this.child;
    this.socket = null;
    this.client = null;
    this.child = null;
    this.remoteUrl = null;
    this.releaseFreshClaims(false);
    if (socket) { try { socket.close(); } catch { /* already closed */ } }
    terminateOwnedProcess(child, this.platform, this.execFileSync);
  }
}

module.exports = {
  REMOTE_TOKEN_ENV_NAME,
  buildAppServerArgs,
  CodexRpcClient,
  CodexAppServerService,
  allocateLoopbackPort,
  sanitizeCatalogModel,
  codexCommands,
  sameWorkingDirectory
};
