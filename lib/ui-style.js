// Experimental "modern" UI style: an opt-in visual layer (styles-modern.css)
// switched by html[data-style="modern"]. Pure helpers, shared by the renderer
// and tests.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UiStyle = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  var MODERN = 'modern';
  var CLASSIC = 'classic';

  // Anything but an explicit 'modern' is the classic look, so a missing or
  // unknown config value never changes how the app looks.
  function normaliseUiStyle(value) {
    return value === MODERN ? MODERN : CLASSIC;
  }

  // Colours for the native window-controls overlay (Windows/Linux), matched to
  // the toolbar background of each theme and style.
  function titleBarOverlayColors(visual, style) {
    var light = visual === 'light';
    if (normaliseUiStyle(style) === MODERN) {
      return light
        ? { color: '#eef0f4', symbolColor: '#1d1f24' }
        : { color: '#13131f', symbolColor: '#e6e6ef' };
    }
    return light
      ? { color: '#e8ecf1', symbolColor: '#1f2328' }
      : { color: '#16213e', symbolColor: '#e0e0e0' };
  }

  // Terminal cursor and selection colours for the modern style (coral accent).
  // Background, foreground and the ANSI palette are left to the base theme.
  function modernTerminalColors(visual) {
    return visual === 'light'
      ? { cursor: '#c15f3c', cursorAccent: '#ffffff', selectionBackground: '#f6d5c8', selectionForeground: '#1d1f24' }
      : { cursor: '#d97757', cursorAccent: '#1a1a2e', selectionBackground: '#5c3b32', selectionForeground: '#f2f2f7' };
  }

  return { MODERN: MODERN, CLASSIC: CLASSIC, normaliseUiStyle: normaliseUiStyle, titleBarOverlayColors: titleBarOverlayColors, modernTerminalColors: modernTerminalColors };
});
