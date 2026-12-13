// Pure helpers for extra plan-usage windows (e.g. the Fable weekly allowance).
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PlanLimitWindows = api;
})(typeof window !== 'undefined' ? window : null, function () {
  var KEY = 'seven_day_overage_included';
  var LABEL_KEYS = ['label', 'display_name', 'model_display_name', 'name'];

  function fableWindow(data) {
    if (!data || typeof data !== 'object') return null;
    var slot = data[KEY];
    if (!slot || typeof slot !== 'object') return null;
    if (typeof slot.utilization !== 'number' || !isFinite(slot.utilization)) return null;
    var label = 'Fable';
    for (var i = 0; i < LABEL_KEYS.length; i++) {
      var v = slot[LABEL_KEYS[i]];
      if (typeof v === 'string' && v.trim()) { label = v.trim().slice(0, 24); break; }
    }
    return { key: KEY, label: label, slot: slot };
  }

  return { fableWindow: fableWindow };
});
