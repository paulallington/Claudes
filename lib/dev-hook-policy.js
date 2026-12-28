// Pure policy + rewrite core for Claude hook management in ~/.claude/settings.json.
// An unpackaged (dev) run must not re-point the installed app's hooks unless the
// developer opts in with CLAUDES_DEV_HOOKS=1; then it restores them on quit.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DevHookPolicy = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function devHookPolicy(opts) {
    var o = opts || {};
    if (o.isPackaged) return { syncOnListen: true, allowWrite: true, restoreOnQuit: false };
    var optIn = !!(o.env && o.env.CLAUDES_DEV_HOOKS === '1');
    return { syncOnListen: optIn, allowWrite: optIn, restoreOnQuit: optIn };
  }

  // Is this one command ours? By the address and the token header, or by the address alone in a group
  // that still carries the old label. A group can hold somebody else's command beside ours, so it's
  // always asked of the command and never of the group.
  function isClaudesCommand(h, g, sentinel) {
    return !!h && h.type === 'command' && typeof h.command === 'string' &&
      /127\.0\.0\.1:\d+\/hook/.test(h.command) &&
      (/X-Auth-Token:/i.test(h.command) || (!!g && g.matcher === sentinel));
  }
  function hasClaudesCommand(g, sentinel) {
    return !!g && Array.isArray(g.hooks) && g.hooks.some(function (h) { return isClaudesCommand(h, g, sentinel); });
  }

  // Takes our commands out of these events, in place, and returns how many. A group goes only when
  // nothing is left in it, and an event only when its last group went.
  function removeClaudesHooks(data, events, sentinel) {
    var removed = 0;
    if (!data || !data.hooks) return removed;
    events.forEach(function (ev) {
      var groups = data.hooks[ev];
      if (!Array.isArray(groups)) return;
      var before = removed;
      var kept = groups.filter(function (g) {
        if (!hasClaudesCommand(g, sentinel)) return true;
        var rest = g.hooks.filter(function (h) { return !isClaudesCommand(h, g, sentinel); });
        removed += g.hooks.length - rest.length;
        g.hooks = rest;
        if (g.matcher === sentinel) delete g.matcher;
        return rest.length > 0;
      });
      if (removed === before) return;
      if (kept.length) data.hooks[ev] = kept; else delete data.hooks[ev];
    });
    return removed;
  }

  // Takes the old label off every group that has it. Claude Code filters on it, so nothing in the group ran.
  function dropSentinel(data, sentinel) {
    var migrated = 0;
    Object.keys(data.hooks).forEach(function (ev) {
      if (!Array.isArray(data.hooks[ev])) return;
      data.hooks[ev].forEach(function (g) {
        if (g && g.matcher === sentinel) { delete g.matcher; migrated++; }
      });
    });
    return migrated;
  }

  // Mutates `data` in place: strips Claudes commands from removed events, takes the old label off,
  // and points every Claudes command at `wanted`. Returns the change counts.
  function repointClaudesHooks(data, wanted, o) {
    if (!data || !data.hooks) return { changed: 0, migrated: 0, removedLegacy: 0 };
    var changed = 0;
    var removedLegacy = removeClaudesHooks(data, o.removedEvents || [], o.sentinel);
    // Before the label goes, because an old command may only be known by it.
    Object.keys(data.hooks).forEach(function (ev) {
      if (!Array.isArray(data.hooks[ev])) return;
      data.hooks[ev].forEach(function (g) {
        if (!g || !Array.isArray(g.hooks)) return;
        g.hooks.forEach(function (h) {
          if (isClaudesCommand(h, g, o.sentinel) && h.command !== wanted) { h.command = wanted; changed++; }
        });
      });
    });
    return { changed: changed, migrated: dropSentinel(data, o.sentinel), removedLegacy: removedLegacy };
  }

  // What Connect does: our command once in each of `events`, and nowhere in `removedEvents`.
  function connectClaudesHooks(data, wanted, o) {
    if (!data.hooks) data.hooks = {};
    var r = repointClaudesHooks(data, wanted, o), added = 0;
    o.events.forEach(function (ev) {
      if (!Array.isArray(data.hooks[ev])) data.hooks[ev] = [];
      if (data.hooks[ev].some(function (g) { return hasClaudesCommand(g, o.sentinel); })) return;
      data.hooks[ev].push({ hooks: [{ type: 'command', command: wanted }] });
      added++;
    });
    return { added: added, migrated: r.migrated, removed: r.removedLegacy };
  }

  // True when at least one Claudes hook command in `data` targets 127.0.0.1:<port>/hook,
  // i.e. this instance still owns the hooks.
  function hooksPointAtPort(data, port, isClaudesHookGroup) {
    if (!data || !data.hooks || typeof data.hooks !== 'object' || !port) return false;
    var needle = '127.0.0.1:' + port + '/hook';
    return Object.keys(data.hooks).some(function (ev) {
      var groups = data.hooks[ev];
      if (!Array.isArray(groups)) return false;
      return groups.some(function (g) {
        if (!g || !Array.isArray(g.hooks) || !isClaudesHookGroup(g)) return false;
        return g.hooks.some(function (h) {
          if (!h || typeof h.command !== 'string') return false;
          // Port only: the token rotates per launch, and only this instance can be bound to the port.
          return h.command.indexOf(needle) !== -1;
        });
      });
    });
  }

  return { devHookPolicy: devHookPolicy, hasClaudesCommand: hasClaudesCommand, removeClaudesHooks: removeClaudesHooks, connectClaudesHooks: connectClaudesHooks, repointClaudesHooks: repointClaudesHooks, hooksPointAtPort: hooksPointAtPort };
});
