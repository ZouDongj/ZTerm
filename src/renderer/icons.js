// ZTerm - inline SVG icon registry (browser global + CommonJS dual export, node:test friendly)
//
// WHY THIS EXISTS
// ---------------
// Text/emoji glyphs (⊞ ⚡ ⚙ 📁 ...) rendered inconsistently across font stacks
// and showed up as tofu boxes on some systems. Every UI icon is therefore an
// inline SVG built from this registry: 24x24 Lucide-style path data, stroked
// with currentColor so icons inherit the surrounding text color tier.
(function installIcons(root) {
  'use strict';

  // name -> inner SVG markup (Lucide-style paths, 24x24 viewBox)
  const ICONS = {
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    'folder-plus': '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    'arrow-up': '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
    'arrow-down': '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
    'arrow-up-down': '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
    key: '<path d="m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    'rotate-cw': '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    command: '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
    maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
    'external-link': '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    'chevron-right': '<path d="m9 18 6-6-6-6"/>',
    'chevron-down': '<path d="m6 9 6 6 6-6"/>',
    // Neutral outline server (SSH connections) — replaces the old yellow block
    server: '<rect x="4" y="3" width="16" height="7" rx="2"/><rect x="4" y="14" width="16" height="7" rx="2"/><path d="M7.5 6.5h.01M7.5 17.5h.01M12 6.5h5M12 17.5h5"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    pencil: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
    // Row-trailing "open" indicator for the session selector
    'enter-arrow': '<path d="M19 5v9H5m4-4-4 4 4 4"/>',
    'folder-open': '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
    // Collected from the hand-written inline SVGs that used to duplicate
    // these shapes (menu popup, overlays, search fields, SFTP header, dock rows)
    'chevron-left': '<polyline points="15 18 9 12 15 6"/>',
    pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a3 3 0 0 0-6 0v4.76z"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    // Top-right menu button (three dots), collected from tabs.js
    'more-vertical': '<circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/>',
    palette: '<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
    highlighter: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
    keyboard: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10"/>',
    // Window controls (minus/square + the existing x; restore reuses copy's
    // overlapping rectangles). The minus dash is longer than stock Lucide
    // (M4..20 vs M5..19): window-control glyphs need the optical weight of
    // the native caption buttons, not icon-grid proportions.
    minus: '<path d="M4 12h16"/>',
    square: '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  };

  // Solid (filled) variants on the same 24x24 grid: Material-style paths for
  // glyphs that must stay legible at small row sizes (SFTP listing rows, dock
  // toggle). Rendered with fill="currentColor" and no stroke.
  const FILLED_ICONS = {
    'folder-filled': '<path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>',
    'file-filled': '<path d="M6 2c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6H6zm7 7V3.5L18.5 9H13z"/>',
  };

  // Two-tone object glyphs (terminals, hosts, folders, files, search, settings
  // nav): each entry pairs a low-opacity currentColor tint plate
  // (fill-opacity .14-.18) with full-opacity outline and interior strokes/dots
  // in currentColor. Drawing low-alpha details over an opaque same-color base
  // fails under SVG source-over compositing (alpha adds instead of cutting
  // grooves), whereas a translucent plate keeps interior contrast crisp across
  // all dark surfaces without hardcoding a background color or duplicate mask
  // IDs. Thin-line glyphs stay for micro controls (chevrons, close, <14px).
  const DUOTONE_ICONS = {
    terminal: '<rect x="2.5" y="4" width="19" height="16" rx="3" fill-opacity=".16" stroke="currentColor" stroke-width="1.65"/>' +
      '<path d="M7 9.2 10.5 12 7 14.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M12.5 15h4.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" fill-opacity=".18" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" fill-opacity=".14" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>' +
      '<path d="M14 2v5a1 1 0 0 0 1 1h5" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M8 13h8M8 16.5h5.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
    search: '<circle cx="10.5" cy="10.5" r="7" fill-opacity=".16" stroke="currentColor" stroke-width="1.75"/>' +
      '<path d="m20.5 20.5-4.8-4.8" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>',
    plus: '<rect x="3" y="3" width="18" height="18" rx="5" fill-opacity=".16" stroke="currentColor" stroke-width="1.5"/>' +
      '<path d="M12 8v8M8 12h8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    palette: '<path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.12a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2Z" fill-opacity=".16" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>' +
      '<circle cx="7.5" cy="11.5" r="1.25"/><circle cx="9.8" cy="7.3" r="1.25"/><circle cx="14.5" cy="7.3" r="1.25"/><circle cx="17.2" cy="10.8" r="1.25"/>',
    highlighter: '<path d="m14.8 3.6 5.6 5.6-8.4 8.4-5.6-5.6Z" fill-opacity=".16" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>' +
      '<path d="M6.4 12 3.5 17.5 6.5 20.5 12 17.6" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M10.5 20.5h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    keyboard: '<rect x="2" y="5" width="20" height="14" rx="2.5" fill-opacity=".16" stroke="currentColor" stroke-width="1.65"/>' +
      '<circle cx="6.3" cy="9.6" r="1.05"/><circle cx="10.1" cy="9.6" r="1.05"/><circle cx="13.9" cy="9.6" r="1.05"/><circle cx="17.7" cy="9.6" r="1.05"/>' +
      '<path d="M7.5 14.6h9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    zap: '<path d="M13 2 3.5 13.5h7.5L10 22l10.5-11.5H13Z" fill-opacity=".18" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
    server: '<rect x="3" y="3" width="18" height="7.5" rx="2" fill-opacity=".16" stroke="currentColor" stroke-width="1.65"/>' +
      '<rect x="3" y="13.5" width="18" height="7.5" rx="2" fill-opacity=".16" stroke="currentColor" stroke-width="1.65"/>' +
      '<circle cx="7" cy="6.75" r="1.15"/>' +
      '<circle cx="7" cy="17.25" r="1.15"/>' +
      '<path d="M11.2 6.75h6.3M11.2 17.25h6.3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  };

  // Build an inline SVG string for `name` at `size` px. Stroked entries match
  // the hand-written inline SVGs in renderer.html (24x24 viewBox, fill="none",
  // stroke="currentColor"); entries in FILLED_ICONS render solid with
  // fill="currentColor" and stroke="none". Object glyphs in DUOTONE_ICONS use
  // the filled treatment from 14px up; below that the line version stays
  // legible. Unknown names return '' so callers can embed the result directly
  // without breaking markup.

  // Purpose-drawn small glyphs (16-unit grid, full opacity, no downscaled
  // 24-grid detail). The settings gear is six teeth, tip r6.55 / valley r5.80,
  // 1.5 stroke and an open r2.7 hub, so it survives 12-14px anti-aliasing.
  // The plus uses equal 1.6px arms at full opacity on a bare 16-unit grid,
  // avoiding the duotone plus' outer container plate at the 14px add-tab size.
  const SMALL_ICONS = {
    settingsSmall: {
      viewBox: '0 0 16 16',
      stroke: 1.5,
      body: '<path d="M6.53 1.62A6.55 6.55 0 0 1 9.47 1.62L9.7 2.45A5.8 5.8 0 0 1 11.96 3.76L12.79 3.53A6.55 6.55 0 0 1 14.26 6.08L13.65 6.7A5.8 5.8 0 0 1 13.65 9.3L14.26 9.92A6.55 6.55 0 0 1 12.79 12.47L11.96 12.24A5.8 5.8 0 0 1 9.7 13.55L9.47 14.38A6.55 6.55 0 0 1 6.53 14.38L6.3 13.55A5.8 5.8 0 0 1 4.04 12.24L3.21 12.47A6.55 6.55 0 0 1 1.74 9.92L2.35 9.3A5.8 5.8 0 0 1 2.35 6.7L1.74 6.08A6.55 6.55 0 0 1 3.21 3.53L4.04 3.76A5.8 5.8 0 0 1 6.3 2.45Z"/><circle cx="8" cy="8" r="2.7"/>',
    },
    plusSmall: {
      viewBox: '0 0 16 16',
      stroke: 1.6,
      body: '<path d="M8 3v10M3 8h10"/>',
    },
  };

  function iconSvg(name, size = 14) {
    const small = SMALL_ICONS[name];
    if (small) {
      return '<svg width="' + size + '" height="' + size + '" viewBox="' + small.viewBox + '" fill="none" stroke="currentColor" stroke-width="' + small.stroke + '" stroke-linecap="round" stroke-linejoin="round">' + small.body + '</svg>';
    }
    const duo = DUOTONE_ICONS[name];
    if (duo && size >= 14) {
      return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="currentColor" stroke="none">' + duo + '</svg>';
    }
    const filled = FILLED_ICONS[name];
    if (filled) {
      return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="currentColor" stroke="none">' + filled + '</svg>';
    }
    const body = ICONS[name];
    if (!body) return '';
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
  }

  const api = { iconSvg, ICONS, FILLED_ICONS, DUOTONE_ICONS };
  root.Icons = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : this));
