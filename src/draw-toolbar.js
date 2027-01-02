// src/draw-toolbar.js — contextual sub-toolbar below the top bar.
//
// Re-clicking the active mode button toggles this bar. It shows colours and line
// styles for Draw and Shapes, fill and corners for Shapes, snapping for Select and
// the sketch and plan commands for CAD. The row scrolls sideways when it is too long.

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
import { togglePartPanel } from './cad/part-panel.js';
import { iconButton } from './icons.js';

const LINE_STYLES = [
  { key: 'solid', label: 'Solid', title: 'Solid line' },
  { key: 'dashed', label: 'Dashed', title: 'Dashed line' },
  { key: 'dotted', label: 'Dotted', title: 'Dotted line' },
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

function group(label, ...children) {
  const box = el('div', 'sub-group');
  if (label) box.appendChild(el('span', 'sub-label', label));
  box.append(...children);
  return box;
}

const tool = (active, ...rest) => iconButton(`tool${active ? ' active' : ''}`, ...rest);

function input(type, cls, title, props, onInput) {
  const i = Object.assign(document.createElement('input'), { type, className: cls, title, ...props });
  i.setAttribute('aria-label', title);
  i.addEventListener('input', () => onInput(i.value));
  return i;
}

const isColor = (value) => /^#[0-9a-f]{6}$/i.test(value);

function colorGroups() {
  const current = (getDrawColor() || '').toLowerCase();
  const swatches = SWATCHES.map((s) => {
    const sw = el('button', 'swatch' + (s.value.toLowerCase() === current ? ' active' : ''));
    sw.style.background = s.value;
    sw.title = s.name;
    sw.setAttribute('aria-label', s.name);
    sw.addEventListener('click', () => { setDrawColor(s.value); render(_mode); });
    return sw;
  });
  const picker = input('color', 'sub-picker', 'Another colour', { value: isColor(getDrawColor()) ? getDrawColor() : '#111111' },
    (value) => { setDrawColor(value); render(_mode); });
  const lines = LINE_STYLES.map((s) => tool(getLineStyle() === s.key, s.key, s.label, s.title,
    () => { setLineStyle(s.key); render(_mode); }));
  return [group('Colour', ...swatches, picker), group('Line', ...lines)];
}

function shapeGroups() {
  const none = tool(getShapeFill() === 'none', 'close', 'No fill', 'Only the outline', () => { setShapeFill('none'); render(_mode); });
  const picker = input('color', 'sub-picker', 'Fill colour', { value: isColor(getShapeFill()) ? getShapeFill() : '#1565c0' },
    (value) => { setShapeFill(value); render(_mode); });
  const opacity = input('range', 'sub-range', 'How solid the fill is', { min: '0', max: '100', value: String(Math.round(getFillOpacity() * 100)) },
    (value) => setFillOpacity(Number(value) / 100));
  const corners = input('range', 'sub-range', 'How round the corners of rectangles are', { min: '0', max: '40', value: String(getCornerRadius()) },
    (value) => setCornerRadius(Number(value)));
  return [group('Fill', none, picker, opacity), group('Round corners', corners)];
}

function selectGroups() {
  const toggle = (iconName, label, title, get, set) => tool(get() === 'on', iconName, label, title,
    () => { set(get() === 'on' ? 'off' : 'on'); render(_mode); });
  return [group('Snap',
    toggle('align', 'Align', 'Align moves & resizes to other objects', getSnapMove, setSnapMove),
    toggle('straighten', 'Straighten', 'Snap a dragged corner so that a nearly straight line becomes horizontal or vertical', getSnapNodeOrtho, setSnapNodeOrtho))];
}

// CAD mode: constraint & dimension commands acting on the current CAD
// selection (tap entities in CAD mode to select), plus the sketch panel. What a
// plan is made with comes first: on a phone the rest is reached by scrolling.
function cadGroups(feedback) {
  // The side panels share one place.
  const panel = (toggle) => () => {
    [toggleCadPanel, togglePlanPanel, togglePartPanel].filter((t) => t !== toggle).forEach((t) => t(false));
    toggle();
  };
  const cmd = (iconName, label, title, fn, data = {}) => {
    const btn = tool(false, iconName, label, title, () => { feedback.textContent = fn() || ''; });
    Object.assign(btn.dataset, data);
    return btn;
  };
  const constrain = (iconName, label, title, type = iconName) => cmd(iconName, label, title, () => applyConstraint(type));
  const download = (iconName, label, title, format) => {
    const btn = tool(false, iconName, label, title, async () => {
      btn.disabled = true;
      feedback.textContent = '';
      feedback.textContent = (await exportPlan(format)) || '';
      btn.disabled = false;
    });
    return btn;
  };

  return [
    group('',
      cmd('open', 'Open plan', 'Go on drawing in an existing plan: a scan, photo, PDF or saved plan', panel(togglePlanPanel)),
      cmd('scan', 'Scan', 'Show or hide the picture under the plan', toggleScan, { scan: '' }),
      cmd('wall', 'Walls', 'Make the selected lines walls, or all lines if none are selected', toggleWalls),
      cmd('door', 'Door', 'Put a door in a wall: tap the wall, or draw along it', () => startOpening('door'), { opening: 'door' }),
      cmd('window', 'Window', 'Put a window in a wall: tap the wall, or draw along it', () => startOpening('window'), { opening: 'window' })),
    group('',
      cmd('measure', 'Dimension', 'Give a length, a distance between two points, a radius or an angle its real size. Takes 3500, 3,5 m or 350 cm', () => addDimension())),
    group('',
      constrain('horizontal', 'Horizontal', 'Make the selected lines horizontal'),
      constrain('vertical', 'Vertical', 'Make the selected lines vertical'),
      constrain('perpendicular', 'Right angle', 'Make two selected lines perpendicular'),
      constrain('parallel', 'Parallel', 'Make two selected lines parallel'),
      constrain('equal', 'Equal', 'The same length for lines, or radius for circles'),
      constrain('join', 'Join', 'Merge two points, or put a point on a line', 'coincident'),
      constrain('lock', 'Lock', 'Hold the selected points in place, or let go of them', 'fix')),
    group('',
      download('file', 'DXF', 'Download the plan as DXF, for any CAD program', 'dxf'),
      download('file', 'DWG', 'Download the plan as DWG, for AutoCAD', 'dwg'),
      download('cube', '3D', 'Show the plan in 3D, in a new tab', '3d')),
    group('',
      cmd('part', 'Part', 'Give the outline a thickness, and download it as STEP, STL or 3MF', panel(togglePartPanel))),
    group('',
      cmd('details', 'Details', 'Parameters, constraints and whether the sketch is fully constrained', panel(toggleCadPanel))),
  ];
}

// The elements are re-created on every render, so the single module-level
// onCadChanged subscription looks them up by id each time.
function _updateCadStatus() {
  const status = document.getElementById('cad-toolbar-status');
  if (status) _updateCadStatusEl(status);
  const placing = getPlacing();
  const hint = document.getElementById('cad-toolbar-hint');
  if (hint) hint.textContent = placing.hint;
  // Whatever a command complained about has been dealt with, or left behind.
  const feedback = document.querySelector('#sub-toolbar .cad-feedback');
  if (feedback) feedback.textContent = '';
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
  const say = (text, cls = '') => {
    status.textContent = text;
    status.className = `cad-toolbar-status ${cls}`;
  };
  if (sketch.isEmpty()) { say(''); return; }
  if (!getSolveStatus().ok) { say('⚠ conflict', 'bad'); return; }
  const dof = sketch.degreesOfFreedom();
  if (dof <= 0) say('✓ fully constrained', 'good');
  else say(`${dof} DOF`);
}
onCadChanged(_updateCadStatus);

function render(mode) {
  const bar = document.getElementById('sub-toolbar');
  if (!bar) return;
  const before = bar.dataset.mode === mode ? bar.querySelector('.sub-row') : null;
  const scrolled = before ? before.scrollLeft : 0;
  bar.dataset.mode = mode;
  const row = el('div', 'sub-row');
  bar.replaceChildren(row);
  if (mode === 'cad') {
    // Messages get a line of their own, so that they show however far the row is scrolled.
    const hint = el('div', 'sub-message');
    hint.id = 'cad-toolbar-hint';
    const feedback = el('div', 'sub-message cad-feedback');
    feedback.setAttribute('role', 'status');
    const status = el('span', 'cad-toolbar-status');
    status.id = 'cad-toolbar-status';
    row.append(...cadGroups(feedback), status);
    bar.append(hint, feedback);
    _updateCadStatus();
  } else if (mode === 'select') {
    row.append(...selectGroups());
  } else {
    row.append(...colorGroups(), ...(mode === 'shapes' ? shapeGroups() : []));
  }
  row.scrollLeft = scrolled;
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
  _mode = null;
}
