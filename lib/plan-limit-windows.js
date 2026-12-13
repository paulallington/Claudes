// Pure helpers for extra plan-usage windows (model-scoped weekly limits, e.g. Fable).
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PlanLimitWindows = api;
})(typeof window !== 'undefined' ? window : null, function () {
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  // Every kind:'weekly_scoped' entry in data.limits that names a model.
  function scopedModelWindows(data) {
    var out = [];
    if (!data || typeof data !== 'object' || !Array.isArray(data.limits)) return out;
    for (var i = 0; i < data.limits.length; i++) {
      var e = data.limits[i];
      if (!e || typeof e !== 'object' || e.kind !== 'weekly_scoped') continue;
      var m = e.scope && typeof e.scope === 'object' ? e.scope.model : null;
      var name = m && typeof m === 'object' ? m.display_name : null;
      if (typeof name !== 'string' || !name.trim()) continue;
      var label = name.trim().slice(0, 24);
      var util = num(e.percent_precise);
      if (util === null) util = num(e.percent);
      if (util === null) continue;
      var lc = label.toLowerCase();
      if (lc === 'opus' && data.seven_day_opus && typeof data.seven_day_opus === 'object') continue;
      if (lc === 'sonnet' && data.seven_day_sonnet && typeof data.seven_day_sonnet === 'object') continue;
      out.push({ label: label, slot: { utilization: util, resets_at: typeof e.resets_at === 'string' ? e.resets_at : null } });
    }
    return out;
  }

  return { scopedModelWindows: scopedModelWindows };
});
