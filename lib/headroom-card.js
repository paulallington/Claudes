// Pure rule for what the sidebar Headroom card shows: 'hidden' | 'install' | 'controls'.
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.HeadroomCard = api;
})(typeof window !== 'undefined' ? window : null, function () {
  function headroomCardMode(s) {
    s = s || {};
    // A running, starting or stalled proxy keeps its Stop/Restart reachable even with the toggle off.
    if (s.installed && (s.running || s.busy || s.stalled)) return 'controls';
    if (!s.useHeadroom) return 'hidden';
    if (!s.installed) return s.probed ? 'install' : 'hidden';
    return 'controls';
  }
  return { headroomCardMode: headroomCardMode };
});
