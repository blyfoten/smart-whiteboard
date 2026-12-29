// src/draw-toolbar.js — contextual sub-toolbar below the top bar.
//
// Re-clicking the active Draw or Shapes mode button toggles this bar. It shows
// colour swatches + a picker (both modes), and for Shapes also fill colour /
// opacity and corner radius.

import {
  getDrawColor, setDrawColor,
  getShapeFill, setShapeFill,
  getFillOpacity, setFillOpacity,
  getCornerRadius, setCornerRadius,
  getLineStyle, setLineStyle,
  getSnapMove, setSnapMove,
  getSnapNodeOrtho, setSnapNodeOrtho,
} from './draw-settings.js';
import {
  applyConstraint, addDimension, toggleWalls, getSketch, getSolveStatus, onCadChanged,
  startOpening, getPlacing, toggleScan,
} from './cad/cad-mode.js';
import { toggleCadPanel } from './cad/cad-panel.js';
import { exportPlan } from './cad/plan-export.js';
import { togglePlanPanel } from './cad/open-plan.js';

const LINE_STYLES = [
  { key: 'solid', label: '—', title: 'Solid line' },
  { key: 'dashed', label: '– –', title: 'Dashed line' },
  { key: 'dotted', label: '· · ·', title: 'Dotted line' },
];

const SWATCHES = [
  { name: 'Black', value: '#111111' },
  { name: 'Red', value: '#e53935' },
  { name: 'Green', value: '#2e7d32' },
  { name: 'Blue', value: '#1565c0' },
];

let _mode = null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function colorRow() {
  const group = el('div', 'sub-group');
  group.appendChild(el('span', 'sub-label', 'Color'));
  const current = (getDrawColor() || '').toLowerCase();
  SWATCHES.forEach((s) => {
    const sw = el('button', 'swatch' + (s.value.toLowerCase() === current ? ' active' : ''));
    sw.style.background = s.value;
    sw.title = s.name;
    sw.addEventListener('click', () => { setDrawColor(s.value); render(_mode); });
    group.appendChild(sw);
  });
  const picker = document.createElement('input');
  picker.type = 'color';
  picker.className = 'sub-picker';
  picker.title = 'Custom colour';
  picker.value = /^#[0-9a-f]{6}$/i.test(getDrawColor()) ? getDrawColor() : '#111111';
  picker.addEventListener('input', () => { setDrawColor(picker.value); render(_mode); });
  group.appendChild(picker);

  group.appendChild(el('span', 'sub-label', 'Line'));
  LINE_STYLES.forEach((s) => {
    const chip = el('button', 'sub-chip' + (getLineStyle() === s.key ? ' active' : ''), s.label);
    chip.title = s.title;
    chip.addEventListener('click', () => { setLineStyle(s.key); render(_mode); });
    group.appendChild(chip);
  });
  return group;
}

function shapeRow() {
  const group = el('div', 'sub-group');

  group.appendChild(el('span', 'sub-label', 'Fill'));
  const none = el('button', 'sub-chip' + (getShapeFill() === 'none' ? ' active' : ''), 'None');
  none.addEventListener('click', () => { setShapeFill('none'); render(_mode); });
  group.appendChild(none);

  const fillPicker = document.createElement('input');
  fillPicker.type = 'color';
  fillPicker.className = 'sub-picker';
  fillPicker.title = 'Fill colour';
  fillPicker.value = /^#[0-9a-f]{6}$/i.test(getShapeFill()) ? getShapeFill() : '#1565c0';
  fillPicker.addEventListener('input', () => { setShapeFill(fillPicker.value); render(_mode); });
  group.appendChild(fillPicker);

  const opacity = document.createElement('input');
  opacity.type = 'range';
  opacity.min = '0'; opacity.max = '100'; opacity.value = String(Math.round(getFillOpacity() * 100));
  opacity.className = 'sub-range';
  opacity.title = 'Fill opacity';
  opacity.addEventListener('input', () => setFillOpacity(Number(opacity.value) / 100));
  group.appendChild(opacity);

  group.appendChild(el('span', 'sub-label', 'Corners'));
  const corners = document.createElement('input');
  corners.type = 'range';
  corners.min = '0'; corners.max = '40'; corners.value = String(getCornerRadius());
  corners.className = 'sub-range';
  corners.title = 'Rounded-rectangle corner radius';
  corners.addEventListener('input', () => setCornerRadius(Number(corners.value)));
  group.appendChild(corners);

  return group;
}

// A small on/off toggle chip bound to a getter/setter ('on'/'off').
function toggleChip(label, title, get, set) {
  const chip = el('button', 'sub-chip' + (get() === 'on' ? ' active' : ''), label);
  chip.title = title;
  chip.addEventListener('click', () => { set(get() === 'on' ? 'off' : 'on'); render(_mode); });
  return chip;
}

function selectRow() {
  const group = el('div', 'sub-group');
  group.appendChild(el('span', 'sub-label', 'Snap'));
  group.appendChild(toggleChip('Align', 'Align moves & resizes to other objects', getSnapMove, setSnapMove));
  group.appendChild(toggleChip('⟂ Nodes', 'Snap a dragged node so a near-straight segment becomes horizontal/vertical', getSnapNodeOrtho, setSnapNodeOrtho));
  return group;
}

// CAD mode: constraint & dimension commands acting on the current CAD
// selection (tap entities in CAD mode to select), plus the sketch panel.
function cadRow() {
  const group = el('div', 'sub-group');
  const feedback = el('span', 'cad-feedback');

  const cmd = (label, title, fn) => {
    const chip = el('button', 'sub-chip', label);
    chip.title = title;
    chip.addEventListener('click', () => {
      const err = fn();
      feedback.textContent = err || '';
    });
    group.appendChild(chip);
    return chip;
  };

  group.appendChild(el('span', 'sub-label', 'Constrain'));
  cmd('▬ H', 'Make selected line(s) horizontal', () => applyConstraint('horizontal'));
  cmd('▮ V', 'Make selected line(s) vertical', () => applyConstraint('vertical'));
  cmd('⟂', 'Make two selected lines perpendicular', () => applyConstraint('perpendicular'));
  cmd('∥', 'Make two selected lines parallel', () => applyConstraint('parallel'));
  cmd('=', 'Equal length (lines) or radius (circles)', () => applyConstraint('equal'));
  cmd('⌖', 'Coincident: merge two points, or stick a point on a line', () => applyConstraint('coincident'));
  cmd('📌', 'Fix/unfix selected point(s) in place', () => applyConstraint('fix'));

  group.appendChild(el('span', 'sub-label', 'Dimension'));
  cmd('📏', 'Dimension: line length, point distance, circle radius, or angle between two lines — accepts parameter expressions', () => addDimension());

  group.appendChild(el('span', 'sub-label', 'Plan'));
  cmd('📂 Open plan', 'Go on drawing in an existing plan: a scan, photo, PDF or saved plan', () => togglePlanPanel());
  cmd('🖼️ Scan', 'Show or hide the picture under the plan', toggleScan).dataset.scan = '';
  cmd('🧱 Walls', 'Make the selected lines walls, or all lines if none are selected', toggleWalls);
  cmd('🚪 Door', 'Put a door in a wall: tap the wall, or draw along it', () => startOpening('door')).dataset.opening = 'door';
  cmd('🪟 Window', 'Put a window in a wall: tap the wall, or draw along it', () => startOpening('window')).dataset.opening = 'window';
  const download = (label, title, format) => {
    const chip = el('button', 'sub-chip', label);
    chip.title = title;
    chip.addEventListener('click', async () => {
      if (chip.disabled) return;
      chip.disabled = true;
      feedback.textContent = '';
      feedback.textContent = (await exportPlan(format)) || '';
      chip.disabled = false;
    });
    group.appendChild(chip);
  };
  download('⬇ DXF', 'Download the plan as DXF, for any CAD program', 'dxf');
  download('⬇ DWG', 'Download the plan as DWG, for AutoCAD', 'dwg');
  download('🏠 3D', 'Show the plan in 3D, in a new tab', '3d');

  const panelBtn = el('button', 'sub-chip', 'ƒx Sketch');
  panelBtn.title = 'Parameters, constraints & solve status';
  panelBtn.addEventListener('click', () => toggleCadPanel());
  group.appendChild(panelBtn);

  // Live solve/DOF status so over-/fully-constrained is visible at a glance.
  const status = el('span', 'cad-toolbar-status');
  status.id = 'cad-toolbar-status';
  _updateCadStatusEl(status);
  group.appendChild(status);
  const hint = el('span', 'cad-feedback');
  hint.id = 'cad-toolbar-hint';
  group.appendChild(hint);
  group.appendChild(feedback);
  updateScanChip(group);
  return group;
}

// The status span is re-created on every toolbar render, so the single
// module-level onCadChanged subscription looks it up by id each time.
function _updateCadStatus() {
  const status = document.getElementById('cad-toolbar-status');
  if (status) _updateCadStatusEl(status);
  const placing = getPlacing();
  const hint = document.getElementById('cad-toolbar-hint');
  if (hint) hint.textContent = placing.hint;
  updateScanChip(document);
  document.querySelectorAll('#sub-toolbar [data-opening]').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.opening === placing.kind);
  });
}

function updateScanChip(root) {
  const chip = root.querySelector('[data-scan]');
  const { scan } = getSketch();
  if (!chip) return;
  chip.hidden = !scan;
  chip.classList.toggle('active', !!scan && !scan.hidden);
}

function _updateCadStatusEl(status) {
  const sketch = getSketch();
  if (sketch.isEmpty()) { status.textContent = ''; return; }
  const s = getSolveStatus();
  if (!s.ok) { status.textContent = '⚠ conflict'; status.style.color = '#c92a2a'; return; }
  const dof = sketch.degreesOfFreedom();
  status.style.color = dof <= 0 ? '#2b8a3e' : '#666';
  status.textContent = dof <= 0 ? '✓ fully constrained' : `${dof} DOF`;
}
onCadChanged(_updateCadStatus);

function render(mode) {
  const bar = document.getElementById('sub-toolbar');
  if (!bar) return;
  bar.innerHTML = '';
  if (mode === 'select') {
    bar.appendChild(selectRow());
    return;
  }
  if (mode === 'cad') {
    bar.appendChild(cadRow());
    return;
  }
  bar.appendChild(colorRow());
  if (mode === 'shapes') bar.appendChild(shapeRow());
}

export function isSubToolbarOpen() {
  const bar = document.getElementById('sub-toolbar');
  return !!bar && !bar.classList.contains('hidden');
}

// Open the bar (or re-render it for `mode` if already open).
export function showSubToolbar(mode) {
  const bar = document.getElementById('sub-toolbar');
  if (!bar) return;
  _mode = mode;
  render(mode);
  bar.classList.remove('hidden');
  const container = document.getElementById('container');
  if (container) container.classList.add('subbar-open');
}

// Toggle the bar for a mode. Returns true if it ended up open.
export function toggleSubToolbar(mode) {
  if (isSubToolbarOpen() && _mode === mode) {
    hideSubToolbar();
    return false;
  }
  showSubToolbar(mode);
  return true;
}

export function hideSubToolbar() {
  const bar = document.getElementById('sub-toolbar');
  if (bar) bar.classList.add('hidden');
  const container = document.getElementById('container');
  if (container) container.classList.remove('subbar-open');
  _mode = null;
}
