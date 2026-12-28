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

  // Every form Claudes has ever written this command in (buildHookCommand in main.js), and nothing looser:
  // another program on this PC can have a /hook address and a token header of its own. The first form had
  // no token, so it only counts in a group that still carries the old label.
  var OURS = /^curl -s(?: --max-time 2)? -X POST http:\/\/127\.0\.0\.1:(\d{1,5})\/hook -d @- -H "Content-Type: application\/json"( -H "X-Auth-Token: [a-f0-9]{64}"(?: \|\| exit 0)?)?$/;
  function portOf(command) { var m = OURS.exec(command || ''); return m ? Number(m[1]) : 0; }

  // Is this one command ours? A group can hold somebody else's command beside ours, so it's always
  // asked of the command and never of the group.
  function isClaudesCommand(h, g, sentinel) {
    var m = h && h.type === 'command' && typeof h.command === 'string' && OURS.exec(h.command);
    return !!m && (!!m[2] || (!!g && g.matcher === sentinel));
  }
  // Every command of ours in these settings.
  function claudesCommands(data, sentinel) {
    var found = [];
    if (!data || !data.hooks || typeof data.hooks !== 'object') return found;
    Object.keys(data.hooks).forEach(function (ev) {
      if (!Array.isArray(data.hooks[ev])) return;
      data.hooks[ev].forEach(function (g) {
        if (g && Array.isArray(g.hooks)) g.hooks.forEach(function (h) { if (isClaudesCommand(h, g, sentinel)) found.push(h.command); });
      });
    });
    return found;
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
        return rest.length > 0;
      });
      if (removed === before) return;
      if (kept.length) data.hooks[ev] = kept; else delete data.hooks[ev];
    });
    return removed;
  }

  // Takes the old label off our commands. Claude Code filters on it, so nothing in the group ran. If
  // somebody else's command is in the group too, ours moves out and theirs stays exactly as it was:
  // switching theirs on isn't ours to do.
  function dropSentinel(data, sentinel) {
    var migrated = 0;
    Object.keys(data.hooks).forEach(function (ev) {
      if (!Array.isArray(data.hooks[ev])) return;
      data.hooks[ev].slice().forEach(function (g) {
        if (!g || g.matcher !== sentinel || !hasClaudesCommand(g, sentinel)) return;
        var ours = g.hooks.filter(function (h) { return isClaudesCommand(h, g, sentinel); });
        if (ours.length === g.hooks.length) delete g.matcher;
        else {
          g.hooks = g.hooks.filter(function (h) { return ours.indexOf(h) === -1; });
          data.hooks[ev].push({ hooks: ours });
        }
        migrated++;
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
  // Settings in a shape we don't know are somebody's all the same, so it stops and changes nothing.
  function connectClaudesHooks(data, wanted, o) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('settings.json is not in a form Claudes can add to');
    if (data.hooks != null && (typeof data.hooks !== 'object' || Array.isArray(data.hooks))) throw new Error('the hooks in settings.json are not in a form Claudes can add to');
    if (!data.hooks) data.hooks = {};
    var odd = o.events.filter(function (ev) { return data.hooks[ev] != null && !Array.isArray(data.hooks[ev]); });
    if (odd.length) throw new Error('settings.json has ' + odd.join(', ') + ' hooks in a form Claudes can\'t add to');
    var r = repointClaudesHooks(data, wanted, o), added = 0;
    o.events.forEach(function (ev) {
      if (!Array.isArray(data.hooks[ev])) data.hooks[ev] = [];
      if (data.hooks[ev].some(function (g) { return hasClaudesCommand(g, o.sentinel); })) return;
      data.hooks[ev].push({ hooks: [{ type: 'command', command: wanted }] });
      added++;
    });
    return { added: added, migrated: r.migrated, removed: r.removedLegacy };
  }

  return { devHookPolicy: devHookPolicy, hasClaudesCommand: hasClaudesCommand, removeClaudesHooks: removeClaudesHooks, connectClaudesHooks: connectClaudesHooks, repointClaudesHooks: repointClaudesHooks, claudesCommands: claudesCommands, portOf: portOf };
});
