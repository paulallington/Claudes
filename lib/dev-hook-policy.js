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

  // Mutates `data` in place: strips Claudes groups from removed events, heals the
  // legacy sentinel matcher on tool events, and points every Claudes command at
  // `wanted`. Returns the change counts.
  function repointClaudesHooks(data, wanted, o) {
    var changed = 0, migrated = 0, removedLegacy = 0;
    if (!data || !data.hooks) return { changed: 0, migrated: 0, removedLegacy: 0 };
    var isOurs = o.isClaudesHookGroup;
    (o.removedEvents || []).forEach(function (ev) {
      var groups = data.hooks[ev];
      if (!Array.isArray(groups)) return;
      var kept = groups.filter(function (g) {
        if (isOurs(g)) { removedLegacy++; return false; }
        return true;
      });
      if (kept.length) data.hooks[ev] = kept; else delete data.hooks[ev];
    });
    Object.keys(data.hooks).forEach(function (ev) {
      var groups = data.hooks[ev];
      if (!Array.isArray(groups)) return;
      groups.forEach(function (g) {
        if (!isOurs(g)) return;
        if (g.matcher === o.sentinel && o.toolNameMatcherEvents.has(ev)) {
          delete g.matcher;
          migrated++;
        }
        if (!Array.isArray(g.hooks)) return;
        g.hooks.forEach(function (h) {
          if (h && h.type === 'command' && typeof h.command === 'string' && h.command !== wanted) {
            h.command = wanted;
            changed++;
          }
        });
      });
    });
    return { changed: changed, migrated: migrated, removedLegacy: removedLegacy };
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

  return { devHookPolicy: devHookPolicy, repointClaudesHooks: repointClaudesHooks, hooksPointAtPort: hooksPointAtPort };
});
