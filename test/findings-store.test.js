const test = require('node:test');
const assert = require('node:assert/strict');
const { fingerprintFinding, upsertFindings, acknowledgeFinding, resolveFinding, markResolutionsDelivered, acknowledgeAll, pruneFindings, listFindings } = require('../lib/findings-store');


test('upsertFindings collapses a recurring "N days" finding into one entry, bumping occurrences', () => {
  var store = { version: 1, findings: [] };
  var entry1 = {
    automationId: 'auto_1', automationName: 'Cert check', agentId: 'agent_1', agentName: 'Watcher',
    item: { summary: 'Certificate expiring in 12 days' },
    runStartedAt: '2026-08-01T00:00:00.000Z', sessionId: 'sess_1', cwd: '/proj', profileId: null,
  };
  var r1 = upsertFindings(store, [entry1], '2026-08-01T00:00:00.000Z');
  assert.equal(r1.store.findings.length, 1);
  assert.equal(r1.store.findings[0].occurrences, 1);
  assert.equal(r1.newFindings.length, 1);

  var entry2 = Object.assign({}, entry1, { item: { summary: 'Certificate expiring in 11 days' }, runStartedAt: '2026-08-02T00:00:00.000Z' });
  var r2 = upsertFindings(r1.store, [entry2], '2026-08-02T00:00:00.000Z');
  assert.equal(r2.store.findings.length, 1);
  assert.equal(r2.store.findings[0].occurrences, 2);
  assert.equal(r2.store.findings[0].summary, 'Certificate expiring in 11 days');
  assert.equal(r2.store.findings[0].firstSeenAt, '2026-08-01T00:00:00.000Z');
  assert.equal(r2.store.findings[0].lastSeenAt, '2026-08-02T00:00:00.000Z');
  assert.equal(r2.newFindings.length, 0);
});

test('digit folding is narrowed to time/quantity expressions: a countdown still collapses, but distinct ports do not', () => {
  // Countdown direction: "N days" folds to the same fingerprint regardless of N.
  var fpDays12 = fingerprintFinding('auto_1', 'agent_1', { summary: 'Certificate expiring in 12 days' });
  var fpDays11 = fingerprintFinding('auto_1', 'agent_1', { summary: 'Certificate expiring in 11 days' });
  assert.equal(fpDays12, fpDays11, 'a countdown in full-word days should still collapse to one fingerprint');

  // Abbreviated units fold the same way ("12d" / "5d"), but a 4+ digit token
  // directly touching a unit letter (no genuine time expression) must not.
  var fp12d = fingerprintFinding('auto_1', 'agent_1', { summary: 'Cache expires in 12d' });
  var fp5d = fingerprintFinding('auto_1', 'agent_1', { summary: 'Cache expires in 5d' });
  assert.equal(fp12d, fp5d, 'abbreviated day counts should still collapse to one fingerprint');

  // Distinct-outage direction: different port numbers must stay distinct —
  // this is the real bug: they used to fold to "port n is unreachable" and
  // silently swallow the second outage.
  var fpPort8080 = fingerprintFinding('auto_1', 'agent_1', { summary: 'Port 8080 is unreachable' });
  var fpPort9090 = fingerprintFinding('auto_1', 'agent_1', { summary: 'Port 9090 is unreachable' });
  assert.notEqual(fpPort8080, fpPort9090, 'different port numbers must produce distinct fingerprints');

  // A bare 4-digit token immediately followed by a unit letter (e.g. "8080s")
  // must not be mistaken for an abbreviated time expression.
  var fp8080s = fingerprintFinding('auto_1', 'agent_1', { summary: 'Saw error 8080s during rollout' });
  var fp9090s = fingerprintFinding('auto_1', 'agent_1', { summary: 'Saw error 9090s during rollout' });
  assert.notEqual(fp8080s, fp9090s, 'a bare 4+ digit token touching a unit letter must not fold');

  // Same class of bug: PR numbers must stay distinct.
  var fpPr1234 = fingerprintFinding('auto_1', 'agent_1', { summary: 'PR #1234 needs review' });
  var fpPr5678 = fingerprintFinding('auto_1', 'agent_1', { summary: 'PR #5678 needs review' });
  assert.notEqual(fpPr1234, fpPr5678, 'different PR numbers must produce distinct fingerprints');

  // An ISO date must still fold, unaffected by the narrowing.
  var fpIso1 = fingerprintFinding('auto_1', 'agent_1', { summary: 'Certificate expires on 2026-09-15' });
  var fpIso2 = fingerprintFinding('auto_1', 'agent_1', { summary: 'Certificate expires on 2026-10-20' });
  assert.equal(fpIso1, fpIso2, 'an ISO date should still fold to one fingerprint');
});

test('upsertFindings treats a second, different port outage as a genuinely new finding', () => {
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Port 8080 is unreachable' } },
  ], '2026-08-01T00:00:00.000Z');
  assert.equal(r1.newFindings.length, 1);

  var r2 = upsertFindings(r1.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Port 9090 is unreachable' } },
  ], '2026-08-02T00:00:00.000Z');
  assert.equal(r2.store.findings.length, 2, 'both ports should be recorded as separate findings');
  assert.equal(r2.newFindings.length, 1, 'the second port outage must fire as a new finding, not a silent recurrence');
});

test('an explicit item.key wins over the summary hash, so two totally different summaries with the same key collapse', () => {
  var entryA = {
    automationId: 'auto_1', agentId: 'agent_1',
    item: { key: 'disk-full:/var', summary: 'Disk /var is 91% full' },
  };
  var entryB = {
    automationId: 'auto_1', agentId: 'agent_1',
    item: { key: 'disk-full:/var', summary: 'Disk /var is now completely full, immediate action required' },
  };
  var r1 = upsertFindings({ version: 1, findings: [] }, [entryA], '2026-08-01T00:00:00.000Z');
  var r2 = upsertFindings(r1.store, [entryB], '2026-08-02T00:00:00.000Z');
  assert.equal(r2.store.findings.length, 1);
  assert.equal(r2.store.findings[0].occurrences, 2);
  assert.equal(r2.store.findings[0].summary, 'Disk /var is now completely full, immediate action required');
  assert.equal(fingerprintFinding('auto_1', 'agent_1', entryA.item), fingerprintFinding('auto_1', 'agent_1', entryB.item));
});

test('acknowledgeFinding survives a later recurrence and the recurrence stays out of newFindings', () => {
  var entry = {
    automationId: 'auto_1', agentId: 'agent_1',
    item: { summary: 'Certificate expiring in 12 days' },
  };
  var r1 = upsertFindings({ version: 1, findings: [] }, [entry], '2026-08-01T00:00:00.000Z');
  var id = r1.store.findings[0].id;
  var acked = acknowledgeFinding(r1.store, id, '2026-08-01T12:00:00.000Z');
  assert.equal(acked.findings[0].acknowledgedAt, '2026-08-01T12:00:00.000Z');

  var entry2 = Object.assign({}, entry, { item: { summary: 'Certificate expiring in 11 days' } });
  var r2 = upsertFindings(acked, [entry2], '2026-08-02T00:00:00.000Z');
  assert.equal(r2.store.findings[0].acknowledgedAt, '2026-08-01T12:00:00.000Z');
  assert.equal(r2.store.findings[0].occurrences, 2);
  assert.equal(r2.newFindings.length, 0);
});

test('a genuinely different summary produces a distinct fingerprint and is not merged', () => {
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Certificate expiring in 12 days' } },
  ], '2026-08-01T00:00:00.000Z');
  var r2 = upsertFindings(r1.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Disk usage is critically high' } },
  ], '2026-08-02T00:00:00.000Z');
  assert.equal(r2.store.findings.length, 2);
  assert.equal(r2.newFindings.length, 1);
});

test('pruneFindings drops acknowledged findings whose lastSeenAt is older than ackMaxAgeDays', () => {
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Old resolved issue' } },
  ], '2026-01-01T00:00:00.000Z');
  var id = r1.store.findings[0].id;
  var acked = acknowledgeFinding(r1.store, id, '2026-01-01T00:00:00.000Z');
  var pruned = pruneFindings(acked, '2026-08-01T00:00:00.000Z', { ackMaxAgeDays: 30 });
  assert.equal(pruned.findings.length, 0);
});

test('pruneFindings enforces the per-automation cap by evicting the oldest-acknowledged finding first', () => {
  var store = { version: 1, findings: [] };
  var r = upsertFindings(store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding one' } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding two' } },
  ], '2026-08-02T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding three' } },
  ], '2026-08-03T00:00:00.000Z');
  var oneId = r.store.findings.find(f => f.summary === 'finding one').id;
  var twoId = r.store.findings.find(f => f.summary === 'finding two').id;
  var acked = acknowledgeFinding(r.store, oneId, '2026-08-01T01:00:00.000Z');
  acked = acknowledgeFinding(acked, twoId, '2026-08-02T01:00:00.000Z');

  var pruned = pruneFindings(acked, '2026-08-04T00:00:00.000Z', { perAutomation: 2, ackMaxAgeDays: 3650 });
  assert.equal(pruned.findings.length, 2);
  assert.ok(!pruned.findings.some(f => f.summary === 'finding one'), 'oldest-acknowledged finding should be evicted first');
  assert.ok(pruned.findings.some(f => f.summary === 'finding two'));
  assert.ok(pruned.findings.some(f => f.summary === 'finding three'));
});

test('pruneFindings enforces the global cap across automations the same way as the per-automation cap', () => {
  var store = { version: 1, findings: [] };
  var r = upsertFindings(store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding one' } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_2', agentId: 'agent_1', item: { summary: 'finding two' } },
  ], '2026-08-02T00:00:00.000Z');
  var oneId = r.store.findings.find(f => f.summary === 'finding one').id;
  var acked = acknowledgeFinding(r.store, oneId, '2026-08-01T01:00:00.000Z');

  var pruned = pruneFindings(acked, '2026-08-04T00:00:00.000Z', { perAutomation: 100, global: 1, ackMaxAgeDays: 3650 });
  assert.equal(pruned.findings.length, 1);
  assert.equal(pruned.findings[0].summary, 'finding two');
});

test('pruneFindings never evicts unacknowledged findings, even when they alone exceed the cap', () => {
  var store = { version: 1, findings: [] };
  var r = upsertFindings(store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding one' } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding two' } },
  ], '2026-08-02T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding three' } },
  ], '2026-08-03T00:00:00.000Z');

  var pruned = pruneFindings(r.store, '2026-08-04T00:00:00.000Z', { perAutomation: 1, global: 1, ackMaxAgeDays: 3650 });
  assert.equal(pruned.findings.length, 3);
});

test('a missing, empty, or malformed store never throws and behaves like an empty store', () => {
  assert.doesNotThrow(() => upsertFindings(undefined, [], '2026-08-01T00:00:00.000Z'));
  assert.doesNotThrow(() => upsertFindings(null, [], '2026-08-01T00:00:00.000Z'));
  assert.doesNotThrow(() => upsertFindings({}, [], '2026-08-01T00:00:00.000Z'));
  assert.doesNotThrow(() => upsertFindings({ findings: 'not-an-array' }, [], '2026-08-01T00:00:00.000Z'));
  assert.doesNotThrow(() => acknowledgeFinding(undefined, 'fnd_x', '2026-08-01T00:00:00.000Z'));
  assert.doesNotThrow(() => pruneFindings(undefined, '2026-08-01T00:00:00.000Z', {}));
  assert.doesNotThrow(() => listFindings(undefined));

  var r = upsertFindings(null, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'first finding' } },
  ], '2026-08-01T00:00:00.000Z');
  assert.equal(r.store.findings.length, 1);
  assert.deepEqual(listFindings(malformed()), []);

  function malformed() { return { version: 1, findings: null }; }
});

test('listFindings returns findings sorted by lastSeenAt descending, optionally filtered to unacknowledged only', () => {
  var store = { version: 1, findings: [] };
  var r = upsertFindings(store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'older finding' } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'newer finding' } },
  ], '2026-08-03T00:00:00.000Z');
  var olderId = r.store.findings.find(f => f.summary === 'older finding').id;

  var all = listFindings(r.store);
  assert.deepEqual(all.map(f => f.summary), ['newer finding', 'older finding']);

  var acked = acknowledgeFinding(r.store, olderId, '2026-08-01T01:00:00.000Z');
  var unacked = listFindings(acked, { unacknowledgedOnly: true });
  assert.deepEqual(unacked.map(f => f.summary), ['newer finding']);
});

test('acknowledgeAll acknowledges only the given automation when a filter is passed, and everything when filter is null', () => {
  var store = { version: 1, findings: [] };
  var r = upsertFindings(store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding a' } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_2', agentId: 'agent_1', item: { summary: 'finding b' } },
  ], '2026-08-01T00:00:00.000Z');

  var scoped = acknowledgeAll(r.store, { automationId: 'auto_1' }, '2026-08-02T00:00:00.000Z');
  var a = scoped.findings.find(f => f.summary === 'finding a');
  var b = scoped.findings.find(f => f.summary === 'finding b');
  assert.equal(a.acknowledgedAt, '2026-08-02T00:00:00.000Z');
  assert.equal(b.acknowledgedAt, null);

  var all = acknowledgeAll(scoped, null, '2026-08-03T00:00:00.000Z');
  assert.ok(all.findings.every(f => f.acknowledgedAt));
  // already-acknowledged 'finding a' keeps its original acknowledgedAt
  assert.equal(all.findings.find(f => f.summary === 'finding a').acknowledgedAt, '2026-08-02T00:00:00.000Z');
});

test('resolveFinding records a choiceId and text with a resolvedAt timestamp', () => {
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'deploy-approval', summary: 'Approve deploy to prod?', decision: { prompt: 'Approve?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] } } },
  ], '2026-08-01T00:00:00.000Z');
  var id = r1.store.findings[0].id;
  assert.equal(r1.store.findings[0].resolution, null);

  var resolved = resolveFinding(r1.store, id, { choiceId: 'yes', text: 'Approved by Paul' }, '2026-08-02T00:00:00.000Z');
  assert.deepEqual(resolved.findings[0].resolution, {
    choiceId: 'yes',
    text: 'Approved by Paul',
    resolvedAt: '2026-08-02T00:00:00.000Z',
    deliveredAt: null,
  });
});

test('resolveFinding on a missing id leaves the store unchanged', () => {
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding one' } },
  ], '2026-08-01T00:00:00.000Z');
  var resolved = resolveFinding(r1.store, 'fnd_does_not_exist', { choiceId: 'yes' }, '2026-08-02T00:00:00.000Z');
  assert.deepEqual(resolved.findings, r1.store.findings);
});

test('upsertFindings stores decision on creation when item.key is present', () => {
  var decision = { prompt: 'Restart the service?', options: [{ id: 'restart', label: 'Restart', hint: 'safe' }], freeText: true };
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'svc-restart', summary: 'Service is unhealthy', decision: decision } },
  ], '2026-08-01T00:00:00.000Z');
  assert.deepEqual(r.store.findings[0].decision, {
    prompt: 'Restart the service?',
    options: [{ id: 'restart', label: 'Restart', hint: 'safe' }],
    freeText: true,
    recommended: null,
  });
  assert.equal(r.store.findings[0].resolution, null);
});

test('upsertFindings preserves decision and resolution across a recurrence keyed by item.key', () => {
  var decision = { prompt: 'Restart the service?', options: [{ id: 'restart', label: 'Restart' }] };
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'svc-restart', summary: 'Service is unhealthy', decision: decision } },
  ], '2026-08-01T00:00:00.000Z');
  var id = r1.store.findings[0].id;
  var resolved = resolveFinding(r1.store, id, { choiceId: 'restart' }, '2026-08-01T06:00:00.000Z');

  var r2 = upsertFindings(resolved, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'svc-restart', summary: 'Service is unhealthy again', decision: decision } },
  ], '2026-08-02T00:00:00.000Z');

  assert.equal(r2.store.findings.length, 1);
  assert.equal(r2.store.findings[0].occurrences, 2);
  assert.deepEqual(r2.store.findings[0].decision, r1.store.findings[0].decision);
  assert.equal(r2.store.findings[0].resolution.choiceId, 'restart');
  assert.equal(r2.store.findings[0].resolution.resolvedAt, '2026-08-01T06:00:00.000Z');
});

test('upsertFindings with no decision on a recurring finding stays backwards compatible', () => {
  var r1 = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Certificate expiring in 12 days' } },
  ], '2026-08-01T00:00:00.000Z');
  assert.equal(r1.store.findings[0].decision, null);
  assert.equal(r1.store.findings[0].resolution, null);

  var r2 = upsertFindings(r1.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Certificate expiring in 11 days' } },
  ], '2026-08-02T00:00:00.000Z');
  assert.equal(r2.store.findings[0].decision, null);
  assert.equal(r2.store.findings[0].resolution, null);
  assert.equal(r2.store.findings[0].occurrences, 2);
});

test('item.decision without item.key is dropped and logged, but the finding is still created', () => {
  var warnCalls = [];
  var originalWarn = console.warn;
  console.warn = function (msg) { warnCalls.push(msg); };
  try {
    var r = upsertFindings({ version: 1, findings: [] }, [
      { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Approve deploy to prod?', decision: { prompt: 'Approve?', options: [] } } },
    ], '2026-08-01T00:00:00.000Z');
    assert.equal(r.store.findings.length, 1);
    assert.equal(r.store.findings[0].decision, null);
    assert.equal(warnCalls.length, 1);
  } finally {
    console.warn = originalWarn;
  }
});

test('pruneFindings never evicts an unresolved decision, even acknowledged and over cap', () => {
  var decision = { prompt: 'Approve?', options: [{ id: 'yes', label: 'Yes' }] };
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'decision-1', summary: 'Decision one', decision: decision } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding two' } },
  ], '2026-08-02T00:00:00.000Z');
  var decisionId = r.store.findings.find(f => f.summary === 'Decision one').id;
  var twoId = r.store.findings.find(f => f.summary === 'finding two').id;

  // Acknowledge both, so both are otherwise eviction-eligible under a cap of 1.
  var acked = acknowledgeFinding(r.store, decisionId, '2026-08-01T01:00:00.000Z');
  acked = acknowledgeFinding(acked, twoId, '2026-08-02T01:00:00.000Z');

  var pruned = pruneFindings(acked, '2026-08-04T00:00:00.000Z', { perAutomation: 1, ackMaxAgeDays: 3650 });
  assert.ok(pruned.findings.some(f => f.summary === 'Decision one'), 'unresolved decision must survive the cap eviction');
  assert.equal(pruned.findings.length, 1, 'the non-decision acknowledged finding is still evicted to respect the cap');
  assert.equal(pruned.findings[0].summary, 'Decision one');
});

test('pruneFindings never age-drops an unresolved decision, but does drop it once resolved and stale', () => {
  var decision = { prompt: 'Approve?', options: [{ id: 'yes', label: 'Yes' }] };
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'decision-1', summary: 'Decision one', decision: decision } },
  ], '2026-01-01T00:00:00.000Z');
  var id = r.store.findings[0].id;
  var acked = acknowledgeFinding(r.store, id, '2026-01-01T00:00:00.000Z');

  var prunedUnresolved = pruneFindings(acked, '2026-08-01T00:00:00.000Z', { ackMaxAgeDays: 30 });
  assert.equal(prunedUnresolved.findings.length, 1, 'unresolved decision survives age-based pruning');

  var resolved = resolveFinding(acked, id, { choiceId: 'yes' }, '2026-01-01T00:00:00.000Z');
  assert.equal(pruneFindings(resolved, '2026-08-01T00:00:00.000Z', { ackMaxAgeDays: 30 }).findings.length, 1, 'the automation has yet to collect the answer');
  var delivered = markResolutionsDelivered(resolved, [id], '2026-01-01T01:00:00.000Z');
  var prunedResolved = pruneFindings(delivered, '2026-08-01T00:00:00.000Z', { ackMaxAgeDays: 30 });
  assert.equal(prunedResolved.findings.length, 0, 'a resolved decision is prunable like any other acknowledged finding');
});

test('pruneFindings still evicts acknowledged findings normally when no decision is involved', () => {
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding one' } },
  ], '2026-08-01T00:00:00.000Z');
  r = upsertFindings(r.store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'finding two' } },
  ], '2026-08-02T00:00:00.000Z');
  var oneId = r.store.findings.find(f => f.summary === 'finding one').id;
  var twoId = r.store.findings.find(f => f.summary === 'finding two').id;
  var acked = acknowledgeFinding(r.store, oneId, '2026-08-01T01:00:00.000Z');
  acked = acknowledgeFinding(acked, twoId, '2026-08-02T01:00:00.000Z');

  var pruned = pruneFindings(acked, '2026-08-04T00:00:00.000Z', { perAutomation: 1, ackMaxAgeDays: 3650 });
  assert.equal(pruned.findings.length, 1);
  assert.equal(pruned.findings[0].summary, 'finding two');
});

test('upsertFindings never creates a finding from an empty or whitespace-only summary', () => {
  // Defends against callers that pass through malformed items (e.g. a
  // string-shaped attentionItems array coerced upstream, or a missing
  // summary field) without validating shape first — an empty summary must
  // never reach the store as a blank, unreadable inbox row.
  var store = { version: 1, findings: [] };
  var r = upsertFindings(store, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: '' } },
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: '   ' } },
    { automationId: 'auto_1', agentId: 'agent_1', item: {} },
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'a real finding' } },
  ], '2026-08-01T00:00:00.000Z');
  assert.equal(r.store.findings.length, 1);
  assert.equal(r.store.findings[0].summary, 'a real finding');
  assert.equal(r.newFindings.length, 1);
});

test('resolveFinding records the answer as not yet delivered', () => {
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'k1', summary: 'Approve?', decision: { prompt: 'Approve?', options: [{ id: 'yes', label: 'Yes' }] } } },
  ], '2026-08-01T00:00:00.000Z');
  var id = r.store.findings[0].id;

  var resolved = resolveFinding(r.store, id, { choiceId: 'yes' }, '2026-08-02T00:00:00.000Z');
  assert.equal(resolved.findings[0].resolution.resolvedAt, '2026-08-02T00:00:00.000Z');
  assert.equal(resolved.findings[0].resolution.deliveredAt, null);
});

test('markResolutionsDelivered stamps only the named, still-undelivered resolutions', () => {
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'k1', summary: 'One?', decision: { prompt: 'One?', options: [{ id: 'a', label: 'A' }] } } },
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'k2', summary: 'Two?', decision: { prompt: 'Two?', options: [{ id: 'b', label: 'B' }] } } },
  ], '2026-08-01T00:00:00.000Z');
  var ids = r.store.findings.map(function (f) { return f.id; });
  var resolved = resolveFinding(resolveFinding(r.store, ids[0], { choiceId: 'a' }, '2026-08-02T00:00:00.000Z'), ids[1], { choiceId: 'b' }, '2026-08-02T00:00:00.000Z');

  var delivered = markResolutionsDelivered(resolved, [ids[0]], '2026-08-03T00:00:00.000Z');
  assert.equal(delivered.findings[0].resolution.deliveredAt, '2026-08-03T00:00:00.000Z');
  assert.equal(delivered.findings[1].resolution.deliveredAt, null, 'an id not named must not be stamped');

  // Re-stamping must not move an existing deliveredAt.
  var again = markResolutionsDelivered(delivered, [ids[0]], '2026-08-09T00:00:00.000Z');
  assert.equal(again.findings[0].resolution.deliveredAt, '2026-08-03T00:00:00.000Z');
});

test('markResolutionsDelivered ignores ids with no resolution, and an empty id list', () => {
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { summary: 'Plain finding, never a question' } },
  ], '2026-08-01T00:00:00.000Z');
  var id = r.store.findings[0].id;

  assert.equal(markResolutionsDelivered(r.store, [id], '2026-08-03T00:00:00.000Z').findings[0].resolution, null);
  assert.equal(markResolutionsDelivered(r.store, [], '2026-08-03T00:00:00.000Z').findings.length, 1);
});

test('pruneFindings ages out a delivered answer but never one still awaiting delivery', () => {
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'delivered', summary: 'Answered and handed over', decision: { prompt: 'Q?', options: [{ id: 'a', label: 'A' }] } } },
    { automationId: 'auto_1', agentId: 'agent_1', item: { key: 'undelivered', summary: 'Answered but not yet handed over', decision: { prompt: 'Q?', options: [{ id: 'a', label: 'A' }] } } },
  ], '2026-01-01T00:00:00.000Z');
  var ids = r.store.findings.map(function (f) { return f.id; });
  var resolved = resolveFinding(resolveFinding(r.store, ids[0], { choiceId: 'a' }, '2026-01-02T00:00:00.000Z'), ids[1], { choiceId: 'a' }, '2026-01-02T00:00:00.000Z');
  var delivered = markResolutionsDelivered(resolved, [ids[0]], '2026-01-02T00:00:00.000Z');

  // Well past ackMaxAgeDays for both.
  var pruned = pruneFindings(delivered, '2026-08-01T00:00:00.000Z');
  var keys = pruned.findings.map(function (f) { return f.fingerprint.split(':').pop(); });
  assert.deepEqual(keys, ['undelivered'], 'a delivered answer is settled and ages out; an undelivered one must survive');
});

test('pruneFindings still protects an unanswered decision over cap', () => {
  var entries = [];
  for (var i = 0; i < 5; i++) {
    entries.push({ automationId: 'auto_1', agentId: 'agent_1', item: { key: 'q' + i, summary: 'Question ' + i, decision: { prompt: 'Q?', options: [{ id: 'a', label: 'A' }] } } });
  }
  var r = upsertFindings({ version: 1, findings: [] }, entries, '2026-01-01T00:00:00.000Z');
  var acked = acknowledgeAll(r.store, null, '2026-01-02T00:00:00.000Z');

  var pruned = pruneFindings(acked, '2026-08-01T00:00:00.000Z', { perAutomation: 1, global: 1 });
  assert.equal(pruned.findings.length, 5, 'acknowledging an unanswered question must not make it evictable');
});

test('listFindings can scope to one automation and to open findings (unacknowledged, or a decision still unanswered)', () => {
  var decision = { prompt: 'Chase?', options: [{ id: 'yes', label: 'Yes' }] };
  var r = upsertFindings({ version: 1, findings: [] }, [
    { automationId: 'auto_1', agentId: 'a', item: { summary: 'plain unacked' } },
    { automationId: 'auto_1', agentId: 'a', item: { summary: 'acked, no decision' } },
    { automationId: 'auto_1', agentId: 'a', item: { key: 'k1', summary: 'acked, decision pending', decision: decision } },
    { automationId: 'auto_1', agentId: 'a', item: { key: 'k2', summary: 'acked, decision answered', decision: decision } },
    { automationId: 'auto_2', agentId: 'a', item: { summary: 'other automation' } },
  ], '2026-08-01T00:00:00.000Z');
  var store = r.store;
  var idOf = function (s) { return store.findings.find(f => f.summary === s).id; };
  ['acked, no decision', 'acked, decision pending', 'acked, decision answered'].forEach(function (s) {
    store = acknowledgeFinding(store, idOf(s), '2026-08-01T01:00:00.000Z');
  });
  store = resolveFinding(store, idOf('acked, decision answered'), { choiceId: 'yes' }, '2026-08-01T02:00:00.000Z');

  var scoped = listFindings(store, { automationId: 'auto_1' }).map(f => f.summary).sort();
  assert.deepEqual(scoped, ['acked, decision answered', 'acked, decision pending', 'acked, no decision', 'plain unacked']);

  var open = listFindings(store, { automationId: 'auto_1', openOnly: true }).map(f => f.summary).sort();
  assert.deepEqual(open, ['acked, decision pending', 'plain unacked']);

  var openAll = listFindings(store, { openOnly: true }).map(f => f.summary).sort();
  assert.deepEqual(openAll, ['acked, decision pending', 'other automation', 'plain unacked']);
});

test('done closes a waiting question without an answer, and it comes back only for a different question', () => {
  const { isOpen, clearFindings } = require('../lib/findings-store');
  const { promptBlocks } = require('../lib/findings-resolution-injection');
  const ask = (prompt, options) => [{ automationId: 'a', agentId: 'g', item: { key: 'k', summary: 'Newsletters pile up', decision: { prompt, options: options || [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }] } } }];
  const first = upsertFindings(null, ask('Shall I archive the newsletters?'), '2026-01-01T00:00:00.000Z').store;
  const id = first.findings[0].id;
  const closed = clearFindings(first, [{ id, seenAt: first.findings[0].lastSeenAt }], '2026-01-02T00:00:00.000Z').store;
  assert.equal(isOpen(closed.findings[0]), false);
  assert.equal(closed.findings[0].resolution, null);
  assert.deepEqual(listFindings(closed, { openOnly: true }), []);
  assert.equal(promptBlocks(closed, 'a', 'g', ['g']).text, '', 'nothing is said to the automation');

  const again = upsertFindings(closed, ask('Shall I archive the newsletters now?'), '2026-01-03T00:00:00.000Z');
  assert.equal(isOpen(again.store.findings[0]), false);
  assert.equal(again.newFindings.length, 0);
  const other = upsertFindings(again.store, ask('Delete the whole mailbox label instead?', [{ id: 'del', label: 'Delete' }]), '2026-01-04T00:00:00.000Z');
  assert.equal(isOpen(other.store.findings[0]), true);
  assert.equal('closedAt' in other.store.findings[0].decision, false);
  assert.equal(other.newFindings.length, 1);

  // Closed ones can be pruned like anything else that is finished with; waiting ones never are.
  assert.equal(pruneFindings(closed, '2026-06-01T00:00:00.000Z').findings.length, 0);
  assert.equal(pruneFindings(first, '2026-06-01T00:00:00.000Z').findings.length, 1);

  // Many at once, only as they were shown.
  assert.deepEqual(clearFindings(first, [{ id, seenAt: 'earlier' }, null, { id: 'nope' }], '2026-01-02T00:00:00.000Z').ids, []);
  const cleared = clearFindings(first, [{ id, seenAt: first.findings[0].lastSeenAt }], '2026-01-02T00:00:00.000Z');
  assert.deepEqual([cleared.ids, isOpen(cleared.store.findings[0])], [[id], false]);
  assert.deepEqual(clearFindings(cleared.store, [{ id, seenAt: first.findings[0].lastSeenAt }], '2026-01-05T00:00:00.000Z').ids, []);
  const answered = resolveFinding(first, id, { choiceId: 'y' }, '2026-01-02T00:00:00.000Z');
  assert.deepEqual(clearFindings(answered, [{ id, seenAt: first.findings[0].lastSeenAt }], '2026-01-05T00:00:00.000Z').store, answered);
  // One already acknowledged can still be closed.
  const acked = acknowledgeFinding(first, id, '2026-01-02T00:00:00.000Z');
  assert.equal(isOpen(acked.findings[0]), true);
  assert.deepEqual(clearFindings(acked, [{ id, seenAt: first.findings[0].lastSeenAt }], '2026-01-05T00:00:00.000Z').ids, [id]);
  // "All done" still leaves a waiting question alone.
  assert.equal(isOpen(acknowledgeAll(first, null, '2026-01-02T00:00:00.000Z').findings[0]), true);
});

test('a closed question neither hides a different one nor comes back by itself', () => {
  const { isOpen, isWaiting, clearFindings } = require('../lib/findings-store');
  const ask = (key, summary, prompt, options) => ({ automationId: 'a', agentId: 'g', item: { key, summary, decision: { prompt, options: options || [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }] } } });
  const close = (store, id, at) => clearFindings(store, [{ id, seenAt: store.findings.find(f => f.id === id).lastSeenAt }], at).store;

  // Its wording came from the summary, which a report without a question then changes.
  let store = upsertFindings(null, [ask('k', 'Shall I archive the newsletters')], '2026-01-01T00:00:00.000Z').store;
  store = close(store, store.findings[0].id, '2026-01-02T00:00:00.000Z');
  store = upsertFindings(store, [{ automationId: 'a', agentId: 'g', item: { key: 'k', summary: 'Delete that whole mailbox label instead' } }], '2026-01-03T00:00:00.000Z').store;
  assert.equal(isOpen(store.findings[0]), false);
  store = upsertFindings(store, [ask('k', 'Delete that whole mailbox label instead')], '2026-01-04T00:00:00.000Z').store;
  assert.equal(isOpen(store.findings[0]), true);

  // An older version replaces an unanswered question whole and keeps everything else it doesn't know about.
  store = close(store, store.findings[0].id, '2026-01-05T00:00:00.000Z');
  store.findings[0] = Object.assign({}, store.findings[0], { decision: { prompt: 'Something new', options: [], freeText: true, recommended: null } });
  assert.equal(isWaiting(JSON.parse(JSON.stringify(store)).findings[0]), true);

  // Too many waiting questions never push out one just closed, or the next run would ask it again.
  const many = Array.from({ length: 6 }, (_, i) => ask('k' + i, 'Item ' + i, 'Question ' + i + '?'));
  let full = upsertFindings(null, many, '2026-01-01T00:00:00.000Z').store;
  full = close(full, full.findings[0].id, '2026-01-02T00:00:00.000Z');
  for (const day of ['03', '04']) {
    const at = '2026-01-' + day + 'T00:00:00.000Z';
    full = pruneFindings(upsertFindings(full, many, at).store, at, { perAutomation: 5, global: 5 });
    assert.deepEqual([full.findings.length, full.findings.filter(isOpen).length], [6, 5]);
  }
  assert.equal(pruneFindings(full, '2026-01-20T00:00:00.000Z', { perAutomation: 5 }).findings.length, 5, 'but one no longer asked can go');

  // One that comes back gets a fresh chance of a recommendation.
  store = upsertFindings(null, [ask('k', 'Newsletters', 'Archive them?')], '2026-01-01T00:00:00.000Z').store;
  store.findings[0].decision.timesAsked = 2;
  store = close(store, store.findings[0].id, '2026-01-02T00:00:00.000Z');
  store = upsertFindings(store, [ask('k', 'Newsletters', 'Archive them?', [{ id: 'all', label: 'All' }])], '2026-01-03T00:00:00.000Z').store;
  assert.deepEqual([isOpen(store.findings[0]), store.findings[0].decision.timesAsked], [true, undefined]);
});

test('the sidebar counts open items by the same rule', () => {
  const { isOpen } = require('../lib/findings-store');
  const { openItemCount, openItemCounts } = require('../lib/automation-sidebar-view');
  const d = { options: [] };
  [{}, { acknowledgedAt: 'x' }, { acknowledgedAt: 'x', decision: d }, { acknowledgedAt: 'x', decision: { options: [], closedAt: 'x' } }, { acknowledgedAt: 'x', decision: d, resolution: {} }, { decision: d }].forEach(function (f) {
    const one = Object.assign({ automationId: 'a' }, f);
    assert.equal(openItemCount([one], 'a'), isOpen(one) ? 1 : 0, JSON.stringify(f));
    assert.equal(openItemCounts([one]).a || 0, isOpen(one) ? 1 : 0, JSON.stringify(f));
  });
});
