/**
 * Pure core of the automation findings inbox: identity (fingerprinting),
 * recurrence (upsert), acknowledgement, and pruning. Automations report
 * `attentionItems` on every run; the hard problem is that a recurring
 * finding (e.g. "Certificate expiring in N days") must collapse into one
 * entry that gets bumped, not appended fresh every run. No fs, no
 * Electron, no DOM — pure data in, pure data out.
 */
(function () {
'use strict';

/**
 * Normalise a finding summary for fingerprinting: lowercase, collapse
 * whitespace, fold ISO dates and time/quantity expressions to a single
 * placeholder so "expiring in 12 days" and "expiring in 11 days" hash the
 * same, and strip trailing punctuation.
 *
 * Only time/quantity digit runs are folded — NOT every digit run. An
 * earlier version folded everything, which also collapsed genuinely
 * different findings ("Port 8080 is unreachable" / "Port 9090 is
 * unreachable") into one fingerprint, silently swallowing the second
 * outage. Full unit words ("day"/"days", "hour"/"hours", ...) fold at any
 * magnitude; abbreviations ("12d", "36h") are capped at 3 digits so a 4+
 * digit token that merely happens to touch a unit letter (e.g. a bare
 * "8080s") is never mistaken for one.
 * @param {string} summary
 * @returns {string}
 */
function normalizeSummary(summary) {
  var s = typeof summary === 'string' ? summary : '';
  s = s.toLowerCase();
  // ISO date/datetime, e.g. 2026-08-30 or 2026-08-30t12:00:00.000z
  s = s.replace(/\d{4}-\d{2}-\d{2}(t[\d:.,+-]*z?)?/g, 'n');
  // Full time-unit words, any magnitude: "12 days", "5day", "36 hours".
  s = s.replace(/\d+\s*(?:second|minute|hour|day|week|month|year)s?\b/g, 'n');
  // Common abbreviations, capped at 3 digits: "12d", "36h", "5w" — but not
  // a 4+ digit run like "8080s" (a port/code, not a countdown).
  s = s.replace(/\b\d{1,3}\s?[smhdwy]\b/g, 'n');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/[.,;:!?]+$/, '');
  return s;
}

/**
 * FNV-1a hash, hex-encoded. Deterministic, dependency-free.
 * @param {string} str
 * @returns {string}
 */
function fnv1aHex(str) {
  var hash = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash >>> 0).toString(16);
}

/**
 * Stable fingerprint for a finding within an automation+agent. Prefers an
 * explicit `item.key` (a stable business identifier the automation
 * controls); falls back to hashing the normalised summary so recurring
 * "N days left" style findings collapse together.
 * @param {string} automationId
 * @param {string} agentId
 * @param {{ key?: string, summary?: string }} item
 * @returns {string}
 */
function fingerprintFinding(automationId, agentId, item) {
  var aId = automationId || '';
  var gId = agentId || '';
  var it = item && typeof item === 'object' ? item : {};
  var suffix;
  if (typeof it.key === 'string' && it.key.trim() !== '') {
    suffix = it.key;
  } else {
    suffix = fnv1aHex(normalizeSummary(it.summary));
  }
  return aId + ':' + gId + ':' + suffix;
}

/**
 * Return `now` (an ISO string or Date) as an ISO string, defaulting to the
 * current time when neither is given.
 * @param {string|Date} now
 * @returns {string}
 */
function toIso(now) {
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'string') return now;
  return new Date().toISOString();
}

/**
 * Coerce a possibly-missing/malformed store into a valid `{ version: 1,
 * findings: [] }` shape. Never mutates the input.
 * @param {*} store
 * @returns {{ version: 1, findings: Array }}
 */
function normalizeStore(store) {
  if (!store || typeof store !== 'object' || !Array.isArray(store.findings)) {
    return { version: 1, findings: [] };
  }
  return { version: 1, findings: store.findings.slice() };
}

var idCounter = 0;

/**
 * Generate a unique-within-process finding id without `crypto`.
 * @returns {string}
 */
function nextId() {
  idCounter = (idCounter + 1) % 0xffffff;
  var ts = Date.now().toString(16);
  var rand = Math.floor(Math.random() * 0xffff).toString(16);
  return 'fnd_' + ts + idCounter.toString(16) + rand;
}

/**
 * The option id an automation recommends, or null unless it is exactly one of the question's own options.
 * @param {*} id
 * @param {Array<{id: *}>} options
 */
function recommendedOption(id, options) {
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  var match = options.find(function (o) { return o && o.id != null && String(o.id) === String(id); });
  return match ? match.id : null;
}

/**
 * Normalise an `item.decision` payload into the stored shape, or return
 * `null` when absent/malformed.
 * @param {*} decision
 * @returns {{ prompt: (string|null), options: Array, freeText: boolean, recommended: * }|null}
 */
function normalizeDecision(decision) {
  if (!decision || typeof decision !== 'object') return null;
  var options = Array.isArray(decision.options) ? decision.options.map(function (o) {
    var opt = o && typeof o === 'object' ? o : {};
    return {
      id: opt.id != null ? opt.id : null,
      label: opt.label != null ? opt.label : null,
      hint: opt.hint != null ? opt.hint : null,
    };
  }) : [];
  return {
    prompt: typeof decision.prompt === 'string' ? decision.prompt : null,
    options: options,
    freeText: !!decision.freeText,
    recommended: recommendedOption(decision.recommended, options),
  };
}

// The question a finding asks: its own words, or the summary when it has none. `f` is a finding, or the item for one.
function questionText(f) {
  var own = String((f && f.decision && f.decision.prompt) || '').trim();
  return own || String((f && f.summary) || '').trim();
}

// How much of what two texts say is the same words: 1 for all of it, 0 for none.
function alike(one, other) {
  var words = function (text) { return new Set(String(text).toLowerCase().match(/\p{L}{3,}/gu) || []); };
  var a = words(one), b = words(other);
  if (!a.size && !b.size) return 1;
  var shared = Array.from(a).filter(function (w) { return b.has(w); }).length;
  return shared / (a.size + b.size - shared);
}

// Whether a decision is a different question from the one it would replace, not the same one reworded: other choices,
// mostly other words, or choices that now say something else entirely. (Agents reword every run, so any smaller change
// would bring answered questions back for ever.)
function asksSomethingElse(old, item, after) {
  var before = old.decision;
  if (!after || !before) return !!after;
  var ids = function (d) { return d.options.map(function (o) { return String(o.id); }).sort().join('\n'); };
  if (ids(before) !== ids(after)) return true;
  var labels = function (d) { return d.options.map(function (o) { return o.label || ''; }).join(' '); };
  return alike(questionText(old), questionText({ decision: after, summary: item.summary })) < 0.4 || alike(labels(before), labels(after)) === 0;
}

/**
 * Whether a finding carries a question that is still waiting: not answered, and not closed without an answer. The
 * closing is kept on the question itself, so it can never be taken for the closing of whatever is asked next.
 */
function isWaiting(f) {
  return !!(f && f.decision && !f.resolution && !f.decision.closedAt);
}

/** Whether a finding still needs the user: not marked done, or a question still waiting. */
function isOpen(f) {
  return !!f && (!f.acknowledgedAt || isWaiting(f));
}

var STILL_ASKED_MS = 7 * 24 * 60 * 60 * 1000;
var MAX_ANSWER = 4000; // characters typed by the user; anything longer could not be passed on whole

/**
 * Whether one answer still belongs to the question the user was looking at: unanswered, not replaced since, and
 * (when it picks an option) one of its options.
 * @param {{ version: 1, findings: Array }} store
 * @param {string} id
 * @param {{ choiceId?: string, text?: string }} choice
 * @param {*} asked the finding as it was on the card: { summary, decision }
 */
function canAnswer(store, id, choice, asked) {
  var f = normalizeStore(store).findings.find(function (one) { return one.id === id; });
  if (!isWaiting(f) || !asked || !asked.decision) return false;
  var question = function (q) { return JSON.stringify([questionText(q), (Array.isArray(q.decision.options) ? q.decision.options : []).map(function (o) { return [o && o.id, (o && o.label) || null]; })]); };
  if (question(f) !== question(asked)) return false;
  if (choice.text != null && (typeof choice.text !== 'string' || choice.text.length > MAX_ANSWER)) return false;
  return choice.choiceId == null ? !!choice.text : f.decision.options.some(function (o) { return o && o.id === choice.choiceId; });
}

/**
 * Upsert a batch of reported findings into `store`, keyed by fingerprint.
 * A fingerprint match refreshes the mutable fields and bumps `occurrences`
 * while preserving `firstSeenAt`, `acknowledgedAt` and any answer. An
 * unanswered question is replaced by the newest one asked, so its options and
 * recommendation always belong together. One whose answer has been collected, or that was closed without one,
 * reopens only for a different question: automations start each run afresh
 * and would otherwise ask the same thing for ever. A miss creates a
 * new entry. `item.decision` requires a
 * non-empty `item.key` — a decision fingerprinted off the summary hash
 * would orphan its answer the moment the agent rewords the summary, so a
 * decision without a key is logged and dropped rather than stored. Pure —
 * does not mutate `store` or `entries`.
 * @param {{ version: 1, findings: Array }} store
 * @param {Array<{ automationId, automationName, agentId, agentName, item, runStartedAt, sessionId, cwd, profileId }>} entries
 * @param {string|Date} now
 * @returns {{ store: { version: 1, findings: Array }, newFindings: Array }}
 */
function upsertFindings(store, entries, now) {
  var nowIso = toIso(now);
  var base = normalizeStore(store);
  var findings = base.findings.slice();
  var list = Array.isArray(entries) ? entries : [];
  var newFindings = [];

  for (var i = 0; i < list.length; i++) {
    var entry = list[i] || {};
    var item = entry.item && typeof entry.item === 'object' ? entry.item : {};
    var fp = fingerprintFinding(entry.automationId, entry.agentId, item);
    var idx = -1;
    for (var j = 0; j < findings.length; j++) {
      if (findings[j].fingerprint === fp) { idx = j; break; }
    }

    if (idx === -1) {
      // Never create a finding from an empty/whitespace-only summary — a
      // malformed or unvalidated attention item (e.g. upstream shape drift)
      // must not become a permanently blank inbox row.
      var resolvedSummary = typeof item.summary === 'string' ? item.summary : '';
      if (resolvedSummary.trim() === '') continue;
      var hasKey = typeof item.key === 'string' && item.key.trim() !== '';
      var decision = null;
      if (item.decision != null) {
        if (!hasKey) {
          console.warn('[findings-store] item.decision requires a non-empty item.key (summary-hash fingerprints would orphan the answer on reword); dropping decision for: ' + resolvedSummary);
        } else {
          decision = normalizeDecision(item.decision);
        }
      }
      var created = {
        id: nextId(),
        fingerprint: fp,
        automationId: entry.automationId || null,
        automationName: entry.automationName || null,
        agentId: entry.agentId || null,
        agentName: entry.agentName || null,
        summary: resolvedSummary,
        detail: item.detail != null ? item.detail : null,
        runStartedAt: entry.runStartedAt || null,
        sessionId: entry.sessionId || null,
        cwd: entry.cwd || null,
        profileId: entry.profileId != null ? entry.profileId : null,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        occurrences: 1,
        acknowledgedAt: null,
        decision: decision,
        resolution: null,
      };
      findings.push(created);
      newFindings.push(created);
    } else {
      var existing = findings[idx];
      var asked = existing.decision || (typeof item.key === 'string' && item.key.trim() !== '') ? normalizeDecision(item.decision) : null;
      var settled = !!(existing.resolution ? existing.resolution.deliveredAt : existing.decision && existing.decision.closedAt);
      var reopened = settled && asksSomethingElse(existing, item, asked);
      var current = asked && (reopened || !existing.decision || isWaiting(existing)) ? asked : existing.decision;
      // A question worded by its summary keeps that wording when only the summary moves on.
      if (current && current === existing.decision && !String(current.prompt || '').trim() && item.summary && item.summary !== existing.summary) {
        current = Object.assign({}, current, { prompt: questionText(existing) });
      }
      if (current === asked && asked && !reopened && existing.decision && questionText(existing) === questionText({ decision: asked, summary: item.summary }) && existing.decision.timesAsked) {
        asked.timesAsked = existing.decision.timesAsked;
      }
      var updated = Object.assign({}, existing, {
        automationName: entry.automationName || existing.automationName,
        agentName: entry.agentName || existing.agentName,
        summary: item.summary || existing.summary,
        detail: item.detail != null ? item.detail : existing.detail,
        runStartedAt: entry.runStartedAt || existing.runStartedAt,
        sessionId: entry.sessionId || existing.sessionId,
        cwd: entry.cwd || existing.cwd,
        profileId: entry.profileId != null ? entry.profileId : existing.profileId,
        lastSeenAt: nowIso,
        occurrences: existing.occurrences + 1,
        decision: current,
        acknowledgedAt: reopened ? null : existing.acknowledgedAt,
        resolution: reopened ? null : existing.resolution,
      });
      if (reopened) newFindings.push(updated);
      findings[idx] = updated;
      // A recurring finding stays acknowledged (acknowledgedAt is never
      // cleared here unless a new question reopened it), so it never
      // re-enters newFindings on a repeat upsert. An answer is carried
      // forward whatever the summary says: the fingerprint is key-based
      // whenever a decision exists, so a reworded summary on recurrence must
      // never orphan an already-answered decision.
    }
  }

  return { store: { version: 1, findings: findings }, newFindings: newFindings };
}

// Done with, whatever it was. A question still waiting is closed without an answer, so nothing goes to the automation.
function done(f, nowIso) {
  return Object.assign({}, f, { acknowledgedAt: nowIso }, isWaiting(f) ? { decision: Object.assign({}, f.decision, { closedAt: nowIso }) } : {});
}

/**
 * Mark a single finding acknowledged by id: it leaves the sticky note, and a question still waits. Pure — returns a
 * new store; a missing id leaves the store unchanged (a fresh, but equal, store).
 * @param {{ version: 1, findings: Array }} store
 * @param {string} id
 * @param {string|Date} now
 * @returns {{ version: 1, findings: Array }}
 */
function acknowledgeFinding(store, id, now) {
  var nowIso = toIso(now);
  var base = normalizeStore(store);
  var findings = base.findings.map(function (f) {
    if (f.id === id) return Object.assign({}, f, { acknowledgedAt: nowIso });
    return f;
  });
  return { version: 1, findings: findings };
}

/**
 * Mark findings done, closing any question without an answer, as the user was shown them: one that has been answered, closed or reported again
 * since is left alone. Pure.
 * @param {{ version: 1, findings: Array }} store
 * @param {Array<{ id: string, seenAt: string }>} shown  seenAt: the finding's lastSeenAt as shown
 * @param {string|Date} now
 * @returns {{ store: { version: 1, findings: Array }, ids: Array<string> }}
 */
function clearFindings(store, shown, now) {
  var nowIso = toIso(now);
  var base = normalizeStore(store);
  var seenAt = new Map((Array.isArray(shown) ? shown : []).filter(Boolean).map(function (s) { return [s.id, s.seenAt]; }));
  var ids = [];
  var findings = base.findings.map(function (f) {
    if (!isOpen(f) || !seenAt.has(f.id) || seenAt.get(f.id) !== f.lastSeenAt) return f;
    ids.push(f.id);
    return done(f, nowIso);
  });
  return { store: { version: 1, findings: findings }, ids: ids };
}

/**
 * Mark a single finding resolved by id, recording the chosen option and/or
 * free text. Answering a question also acknowledges it, so it leaves the list. Pure — returns a new store; a missing id leaves the store
 * unchanged (a fresh, but equal, store).
 * @param {{ version: 1, findings: Array }} store
 * @param {string} id
 * @param {{ choiceId?: string, text?: string }} choice
 * @param {string|Date} now
 * @returns {{ version: 1, findings: Array }}
 */
function resolveFinding(store, id, choice, now) {
  var nowIso = toIso(now);
  var base = normalizeStore(store);
  var c = choice && typeof choice === 'object' ? choice : {};
  var findings = base.findings.map(function (f) {
    if (f.id !== id) return f;
    return Object.assign({}, f, {
      acknowledgedAt: f.acknowledgedAt || nowIso,
      resolution: {
        choiceId: c.choiceId != null ? c.choiceId : null,
        text: c.text != null ? c.text : null,
        resolvedAt: nowIso,
        // Stamped once the answer has actually been handed to the automation
        // (see markResolutionsDelivered). Until then the resolution is
        // pending delivery and must not be pruned away.
        deliveredAt: null,
      },
    });
  });
  return { version: 1, findings: findings };
}

/**
 * Put an automation's recommendations on questions it asked earlier. `recommendations` is untrusted
 * ({ key: optionId }): only this agent's unanswered questions, and only their own options, take one.
 * Pure — returns a new store.
 * @param {{ version: 1, findings: Array }} store
 * @param {string} automationId
 * @param {string} agentId
 * @param {*} recommendations
 * @returns {{ version: 1, findings: Array }}
 */
function applyRecommendations(store, automationId, agentId, recommendations) {
  var base = normalizeStore(store);
  if (!recommendations || typeof recommendations !== 'object' || Array.isArray(recommendations)) return base;
  var byFingerprint = new Map(Object.keys(recommendations).map(function (key) {
    return [fingerprintFinding(automationId, agentId, { key: key }), recommendations[key]];
  }));
  base.findings = base.findings.map(function (f) {
    if (!isWaiting(f) || !byFingerprint.has(f.fingerprint)) return f;
    var pick = recommendedOption(byFingerprint.get(f.fingerprint), f.decision.options || []);
    return pick === null ? f : Object.assign({}, f, { decision: Object.assign({}, f.decision, { recommended: pick }) });
  });
  return base;
}

/**
 * Answer many questions with what their automation recommends. An answer counts only while its question is
 * open, still recommends the very option the user was shown, and hasn't been reported again since. Pure.
 * @param {{ version: 1, findings: Array }} store
 * @param {Array<{ id: string, choiceId: *, seenAt: string }>} answers  seenAt: the finding's lastSeenAt as shown
 * @param {string|Date} now
 * @returns {{ store: { version: 1, findings: Array }, ids: Array<string> }}
 */
function resolveRecommended(store, answers, now) {
  var next = normalizeStore(store);
  var ids = [];
  (Array.isArray(answers) ? answers : []).forEach(function (a) {
    var f = a && next.findings.find(function (one) { return one.id === a.id; });
    if (!isWaiting(f) || f.decision.recommended == null || f.decision.recommended !== a.choiceId || f.lastSeenAt !== a.seenAt) return;
    next = resolveFinding(next, f.id, { choiceId: a.choiceId }, now);
    ids.push(f.id);
  });
  return { store: next, ids: ids };
}

/**
 * Count that these questions were put back to their automation for a recommendation, so it isn't asked for ever.
 * Pure.
 * @param {{ version: 1, findings: Array }} store
 * @param {Array<string>} ids
 * @returns {{ version: 1, findings: Array }}
 */
function markQuestionsAsked(store, ids) {
  var base = normalizeStore(store);
  base.findings = base.findings.map(function (f) {
    if (!f.decision || ids.indexOf(f.id) === -1) return f;
    return Object.assign({}, f, { decision: Object.assign({}, f.decision, { timesAsked: (f.decision.timesAsked || 0) + 1 }) });
  });
  return base;
}

/**
 * Stamp `resolution.deliveredAt` on the given finding ids — called once the
 * resolutions block built from them has been injected into an automation's
 * prompt, so the same answer is never replayed on a later run.
 *
 * Delivery is at-most-once by design: the stamp lands at spawn, so a run
 * that dies before reading its prompt does not get the answer re-offered.
 * The alternative (stamp on successful completion) would replay every
 * answer on any crashed run, which is the worse failure — an automation
 * re-actioning decisions it already carried out.
 *
 * Only findings that carry an as-yet-undelivered resolution are touched.
 * Pure — returns a new store.
 * @param {{ version: 1, findings: Array }} store
 * @param {Array<string>} ids
 * @param {string|Date} now
 * @returns {{ version: 1, findings: Array }}
 */
function markResolutionsDelivered(store, ids, now) {
  var nowIso = toIso(now);
  var base = normalizeStore(store);
  var wanted = Array.isArray(ids) ? ids : [];
  if (!wanted.length) return base;
  var findings = base.findings.map(function (f) {
    if (wanted.indexOf(f.id) === -1) return f;
    if (!f.resolution || f.resolution.deliveredAt) return f;
    return Object.assign({}, f, {
      resolution: Object.assign({}, f.resolution, { deliveredAt: nowIso }),
    });
  });
  return { version: 1, findings: findings };
}

/**
 * When a finding stopped needing the user's attention: either they dismissed
 * it (`acknowledgedAt`) or they answered its decision and that answer has
 * been delivered to the automation (`resolution.deliveredAt`). Findings with
 * neither are never pruned, and nor is an answer the automation has yet to collect. Returns null when the finding is still live.
 * @param {{acknowledgedAt?: string|null, resolution?: {deliveredAt?: string|null}|null}} f
 * @returns {string|null}
 */
function settledAt(f) {
  if (!f || (f.resolution && !f.resolution.deliveredAt)) return null;
  if (f.acknowledgedAt) return f.acknowledgedAt;
  if (f.resolution && f.resolution.deliveredAt) return f.resolution.deliveredAt;
  return null;
}

/**
 * Evict from `list` down to `cap` entries, oldest-settled first (by
 * `settledAt` ascending, tie-broken by `lastSeenAt` ascending). Unsettled
 * findings — neither acknowledged nor answered-and-delivered — are never
 * eviction candidates, so `list` can remain over `cap` when there aren't
 * enough settled entries to evict. Findings with an unresolved decision are
 * likewise never candidates, even if acknowledged: an unanswered question
 * must stay collectable from the inbox. Nor is a question closed without an answer that was
 * raised in the last week, or the next run would only ask it again.
 * @param {Array} list
 * @param {number} cap
 * @param {number} nowMs
 * @returns {Array}
 */
function evictOldestAcknowledgedFirst(list, cap, nowMs) {
  if (list.length <= cap) return list;
  var kept = list.slice();
  while (kept.length > cap) {
    var candidateIdx = -1;
    for (var i = 0; i < kept.length; i++) {
      if (!settledAt(kept[i])) continue;
      if (isWaiting(kept[i])) continue;
      if (kept[i].decision && kept[i].decision.closedAt && nowMs - new Date(kept[i].lastSeenAt).getTime() < STILL_ASKED_MS) continue;
      if (candidateIdx === -1) { candidateIdx = i; continue; }
      var a = kept[i], b = kept[candidateIdx];
      var aAck = new Date(settledAt(a)).getTime();
      var bAck = new Date(settledAt(b)).getTime();
      if (aAck !== bAck) {
        if (aAck < bAck) candidateIdx = i;
      } else if (new Date(a.lastSeenAt).getTime() < new Date(b.lastSeenAt).getTime()) {
        candidateIdx = i;
      }
    }
    if (candidateIdx === -1) break; // nothing left to evict — all remaining are unsettled
    kept.splice(candidateIdx, 1);
  }
  return kept;
}

/**
 * Prune `store`: drop settled findings older than `ackMaxAgeDays` (by
 * `lastSeenAt`), then enforce per-automation and global caps, evicting
 * oldest-settled first and then oldest `lastSeenAt`. Unsettled findings —
 * neither acknowledged nor answered-and-delivered — are never pruned, even
 * over cap; findings with an unresolved decision are protected the same
 * way, acknowledged or not. Pure — returns a new store.
 * @param {{ version: 1, findings: Array }} store
 * @param {string|Date} now
 * @param {{ perAutomation?: number, global?: number, ackMaxAgeDays?: number }} [caps]
 * @returns {{ version: 1, findings: Array }}
 */
function pruneFindings(store, now, caps) {
  var c = caps && typeof caps === 'object' ? caps : {};
  var perAutomation = typeof c.perAutomation === 'number' ? c.perAutomation : 100;
  var global = typeof c.global === 'number' ? c.global : 500;
  var ackMaxAgeDays = typeof c.ackMaxAgeDays === 'number' ? c.ackMaxAgeDays : 30;
  var nowMs = new Date(toIso(now)).getTime();
  var maxAgeMs = ackMaxAgeDays * 24 * 60 * 60 * 1000;

  var base = normalizeStore(store);
  var findings = base.findings.filter(function (f) {
    if (isWaiting(f)) return true;
    if (!settledAt(f)) return true;
    var lastSeenMs = new Date(f.lastSeenAt).getTime();
    if (isNaN(lastSeenMs)) return true;
    return (nowMs - lastSeenMs) <= maxAgeMs;
  });

  var byAutomation = Object.create(null);
  var order = [];
  findings.forEach(function (f) {
    var key = f.automationId || '';
    if (!byAutomation[key]) { byAutomation[key] = []; order.push(key); }
    byAutomation[key].push(f);
  });
  var afterPerAutomation = [];
  order.forEach(function (key) {
    afterPerAutomation = afterPerAutomation.concat(evictOldestAcknowledgedFirst(byAutomation[key], perAutomation, nowMs));
  });

  var afterGlobal = evictOldestAcknowledgedFirst(afterPerAutomation, global, nowMs);

  return { version: 1, findings: afterGlobal };
}

/**
 * Acknowledge every currently-unacknowledged finding, optionally scoped to
 * one automation. Pure — returns a new store.
 * @param {{ version: 1, findings: Array }} store
 * @param {{ automationId?: string }|null} filter
 * @param {string|Date} now
 * @returns {{ version: 1, findings: Array }}
 */
function acknowledgeAll(store, filter, now) {
  var nowIso = toIso(now);
  var base = normalizeStore(store);
  var automationId = filter && typeof filter === 'object' ? filter.automationId : null;
  var findings = base.findings.map(function (f) {
    if (f.acknowledgedAt) return f;
    if (automationId && f.automationId !== automationId) return f;
    return Object.assign({}, f, { acknowledgedAt: nowIso });
  });
  return { version: 1, findings: findings };
}

/**
 * List findings, newest `lastSeenAt` first, optionally filtered to only
 * unacknowledged findings. `openOnly` keeps findings that are unacknowledged
 * or carry a question still waiting (acknowledging does not close a
 * question, clearFindings does); `automationId` scopes the list to one automation so the
 * automation page need not pull the whole store over IPC.
 * @param {{ version: 1, findings: Array }} store
 * @param {{ unacknowledgedOnly?: boolean, openOnly?: boolean, automationId?: string }} [opts]
 * @returns {Array}
 */
function listFindings(store, opts) {
  var base = normalizeStore(store);
  var o = opts && typeof opts === 'object' ? opts : {};
  var list = base.findings.slice();
  if (o.automationId) {
    list = list.filter(function (f) { return f.automationId === o.automationId; });
  }
  if (o.unacknowledgedOnly) {
    list = list.filter(function (f) { return !f.acknowledgedAt; });
  }
  if (o.openOnly) {
    list = list.filter(isOpen);
  }
  list.sort(function (a, b) {
    return new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime();
  });
  return list;
}

var api = {
  fingerprintFinding: fingerprintFinding,
  upsertFindings: upsertFindings,
  isWaiting: isWaiting,
  isOpen: isOpen,
  acknowledgeFinding: acknowledgeFinding,
  clearFindings: clearFindings,
  resolveFinding: resolveFinding,
  applyRecommendations: applyRecommendations,
  resolveRecommended: resolveRecommended,
  canAnswer: canAnswer,
  questionText: questionText,
  markQuestionsAsked: markQuestionsAsked,
  markResolutionsDelivered: markResolutionsDelivered,
  acknowledgeAll: acknowledgeAll,
  pruneFindings: pruneFindings,
  listFindings: listFindings,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (typeof window !== 'undefined') {
  window.FindingsStore = api;
}

})();
