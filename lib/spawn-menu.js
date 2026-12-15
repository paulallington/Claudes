'use strict';

// Pure helpers for the Spawn options menu (agent switch, effort row, footer).
(function () {
  function norm(agent) { return agent === 'codex' ? 'codex' : 'claude'; }
  function name(agent) { return norm(agent) === 'codex' ? 'Codex' : 'Claude'; }

  function initialAgent(defaultAgent, codexPresent) {
    return codexPresent ? norm(defaultAgent) : 'claude';
  }
  function effortKind(endpointId) {
    return endpointId ? 'local' : 'cloud';
  }
  function makeDefaultLabel(agent, defaultAgent) {
    return norm(agent) === norm(defaultAgent) ? '' : 'Make ' + name(agent) + ' default';
  }
  function projectDefaultText(defaultAgent) {
    return 'Project default \u00b7 ' + name(defaultAgent);
  }
  function spawnLabel(agent) {
    return '+ Spawn ' + name(agent);
  }

  function buttonText(agent, tags) {
    var t = Array.isArray(tags) ? tags : [];
    return ['Spawn ' + name(agent)].concat(t).join(' · ');
  }

  var APPROVAL_TAGS = { 'read-only': 'read-only', 'full-access': 'full access', 'yolo': 'yolo' };
  function codexTags(opts, defaultApproval) {
    var o = opts || {};
    var tags = [];
    if (o.approval && o.approval !== defaultApproval && APPROVAL_TAGS[o.approval]) tags.push(APPROVAL_TAGS[o.approval]);
    if (o.model) tags.push(o.model);
    if (typeof o.worktree === 'string' && o.worktree.trim()) tags.push('worktree');
    return tags;
  }

  var api = { buttonText: buttonText, codexTags: codexTags, initialAgent: initialAgent, effortKind: effortKind, makeDefaultLabel: makeDefaultLabel,
    projectDefaultText: projectDefaultText, spawnLabel: spawnLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.SpawnMenu = api;
})();
