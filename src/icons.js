// src/icons.js — the app's own line icons, and buttons made of an icon and a name.
//
// Emoji look different on every device and can't take a colour, so all icons are drawn
// here on the same 24 x 24 grid. They inherit the text colour.

const SHAPES = {
  boards: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M12.5 9H18M12.5 13H18"/>',
  draw: '<path d="M4 20l1.2-4.6L16.6 4a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8z"/><path d="M14.5 6.1l3.4 3.4"/>',
  select: '<path d="M5 3.5l14 7.2-6 1.9-2.7 5.9z"/><path d="M13.5 13.5l5 5.5"/>',
  shapes: '<rect x="3.5" y="3.5" width="10" height="10" rx="1.5"/><circle cx="15.5" cy="15.5" r="5"/>',
  cad: '<path d="M4 20V4l16 16z"/><path d="M8 16v-3l3 3z"/>',
  voice: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  undo: '<path d="M8.5 5L4 9.5 8.5 14"/><path d="M4 9.5h10a5.5 5.5 0 0 1 0 11h-3"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
  read: '<path d="M4 8V5.5a1.5 1.5 0 0 1 1.5-1.5H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M8.5 9h7M12 9v7"/>',
  area: '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="3.2 2.8"/><path d="M9 12h6M12 9v6"/>',
  plot: '<path d="M4 4v16h16"/><path d="M7 15c3 0 3-8 6-8s2.5 5 6 5"/>',
  clear: '<path d="M9 20H20M5.2 14.8l8.6-9.3a1.8 1.8 0 0 1 2.6 0l3.5 3.3a1.8 1.8 0 0 1 0 2.5L12 20H8.5l-3.3-2.7a1.8 1.8 0 0 1 0-2.5zM9.3 10.5l6 5.7"/>',
  image: '<path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M4 17v3h16v-3"/>',
  fix: '<path d="M14.5 6.5a4.5 4.5 0 0 1 5.8-1.9l-2.9 2.9.4 2.1 2.1.4 2-2a4.5 4.5 0 0 1-6.2 5.2L9 20a2.1 2.1 0 0 1-3-3l6.8-6.7a4.5 4.5 0 0 1 1.7-3.8z" transform="translate(-1.5 -.5)"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  all: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  history: '<path d="M4 5v4.5h4.5"/><path d="M4.5 9.5A8 8 0 1 1 4 13"/><path d="M12 8v4.5l3 2"/>',
  rename: '<path d="M4 20h16M6 16l.8-3.2L15 4.6a1.5 1.5 0 0 1 2.1 0l.4.4a1.5 1.5 0 0 1 0 2.1L9.2 15.2z"/>',
  remove: '<path d="M4.5 7h15M9 7V4.5h6V7M6.5 7l.9 13h9.2l.9-13M10 11v5.5M14 11v5.5"/>',
  open: '<path d="M3.5 18.5v-13h6l2 2.5h7V11"/><path d="M3.5 18.5L6.5 11h15l-3 7.5z"/>',
  scan: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 16l5-5 4.5 4.5 2.5-2.5 5 4.5"/><circle cx="15.5" cy="9" r="1.3"/>',
  wall: '<path d="M3.5 5h17v14h-17zM3.5 9.7h17M3.5 14.3h17M12 5v4.7M8 9.7v4.6M16 9.7v4.6M12 14.3V19"/>',
  door: '<path d="M3 20h4M17 20h4M7 20V6"/><path d="M7 6a13 13 0 0 1 10 14" stroke-dasharray="2.5 2.5"/>',
  window: '<rect x="4.5" y="4" width="15" height="16" rx="1"/><path d="M12 4v16M4.5 12h15"/>',
  garage: '<path d="M4 20V9l8-5 8 5v11M7.5 20v-8h9v8M7.5 16h9"/>',
  opening: '<path d="M3 9h5v6H3M21 9h-5v6h5"/><path d="M8 12h8" stroke-dasharray="2 2"/>',
  measure: '<path d="M3.5 8.5h17v7h-17zM7.5 8.5v3M11 8.5v4M14.5 8.5v3M18 8.5v3" transform="rotate(-35 12 12)"/>',
  width: '<path d="M4 5v14M20 5v14M7 12h10M9.5 9L7 12l2.5 3M14.5 9l2.5 3-2.5 3"/>',
  angle: '<path d="M19 19H4L15 5"/><path d="M12.5 19a8 8 0 0 0-3.3-6.5"/>',
  horizontal: '<path d="M3 12h18M3 9v6M21 9v6"/>',
  vertical: '<path d="M12 3v18M9 3h6M9 21h6"/>',
  perpendicular: '<path d="M12 4v16M4 20h16M12 15h5v5"/>',
  parallel: '<path d="M8 20L13 4M13 20l5-16" transform="translate(-1)"/>',
  equal: '<path d="M5 9h14M5 15h14"/>',
  join: '<path d="M4 20l6.3-6.3M20 20l-6.3-6.3M12 9.5V3"/><circle cx="12" cy="12" r="2.5"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  file: '<path d="M6 3.5h8l4.5 4.5v12.5H6zM14 3.5V8h4.5M12 11v6M9.5 14.5L12 17l2.5-2.5"/>',
  cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/>',
  part: '<path d="M3.5 14.5l7-4h10l-7 4zM3.5 14.5V18h10v-3.5M13.5 18l7-4v-3.5M12 7.5v-5M9.5 5L12 2.5 14.5 5"/>',
  details: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  flip: '<path d="M12 4v16" stroke-dasharray="2.5 2.5"/><path d="M8.5 8L3.5 16h5zM15.5 8l5 8h-5z"/>',
  swing: '<path d="M4 12h16" stroke-dasharray="2.5 2.5"/><path d="M8 8.5l8-5v5zM8 15.5l8 5v-5z"/>',
  solid: '<path d="M3 12h18"/>',
  dashed: '<path d="M3 12h18" stroke-dasharray="4.5 3.5"/>',
  dotted: '<path d="M4 12h17" stroke-dasharray=".1 4" stroke-width="2.5"/>',
  align: '<path d="M12 3v18" stroke-dasharray="2.5 2.5"/><rect x="5" y="6" width="14" height="4" rx="1"/><rect x="8" y="14" width="8" height="4" rx="1"/>',
  straighten: '<path d="M5 5v14h14"/><circle cx="5" cy="19" r="2"/><circle cx="5" cy="5" r="1.5"/><circle cx="19" cy="19" r="1.5"/>',
  smaller: '<path d="M4 18l4.5-12L13 18M5.7 14h5.6M16 12h5"/>',
  larger: '<path d="M4 18l4.5-12L13 18M5.7 14h5.6M16 12h5M18.5 9.5v5"/>',
  copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5v-3a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/>',
  front: '<path d="M12 20V8M7 12.5L12 7.5l5 5M5 4h14"/>',
  back: '<path d="M12 4v12M7 11.5l5 5 5-5M5 20h14"/>',
  solve: '<path d="M4 9h7M4 14h7M15 8l5 7M20 8l-5 7"/>',
  steps: '<path d="M4 19h5v-5h5V9h6V4"/>',
  camera: '<path d="M4 8h3.5L9 5.5h6L16.5 8H20v11H4z"/><circle cx="12" cy="13" r="3.2"/>',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = SHAPES[name] || '';
  return svg;
}

// Give a button its icon and its name. Without a name the title is what it is called.
export function setButton(btn, iconName, name) {
  const parts = iconName ? [icon(iconName)] : [];
  if (iconName) btn.dataset.icon = iconName;
  if (name) {
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = name;
    parts.push(label);
  } else if (btn.title) {
    btn.setAttribute('aria-label', btn.title);
  }
  btn.replaceChildren(...parts);
}

// `cls`: "tool" (icon over name, in the bars) or "chip" (icon beside name, in menus and panels).
export function iconButton(cls, iconName, name, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  if (title) btn.title = title;
  setButton(btn, iconName, name);
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

// The buttons written in index.html: <button data-icon="draw">Draw</button>
export function initIcons() {
  document.querySelectorAll('button[data-icon]').forEach((btn) => {
    setButton(btn, btn.dataset.icon, btn.textContent.trim());
  });
}
