// src/cad/cad-menu.js — a floating context menu next to the current CAD
// selection (the CAD-mode sibling of equation-menu.js): tap sketch geometry
// and the relevant constraint/dimension actions pop up right there, instead
// of only living in the sub-toolbar.
//
// Content-aware: one line offers H/V toggles + a length dimension; two lines
// add perpendicular/parallel/equal and an angle dimension; circles offer
// radius/equal; points offer fix/merge/distance; a point + a line offers
// point-on-line. H, V and Fix act as toggles (active chip = constraint
// present; clicking again removes it). Constraint errors flash in the menu.

import { getCanvas } from '../canvas.js';
import { getMode } from '../modes.js';
import {
  getCadSelection, selectionDetails, applyConstraint, removeAxisFromSelection,
  toggleWalls, editWallThickness, cycleWallLine,
  startOpening, editOpeningWidth, editOpeningPosition, cycleOpeningKind, flipDoor, endName,
  addDimension, deleteCadSelection, clearCadSelection, onCadChanged, formatValue, scenePoint, sceneRadius,
} from './cad-mode.js';
import { KINDS } from './openings.js';
import { iconButton } from '../icons.js';
import { topEdge } from '../layout.js';

let menuEl = null;
let onAfterRender = null;
let msgTimer = null;

function button(iconName, label, title, handler, className = '') {
  return iconButton(`chip ${className}`, iconName, label, title, (e) => {
    e.stopPropagation();
    handler();
  });
}

// Flash a validation message (e.g. "Select exactly two lines.") in the menu.
function flash(text) {
  if (!menuEl || !text) return;
  let msg = menuEl.querySelector('.cm-msg');
  if (!msg) {
    msg = document.createElement('div');
    msg.className = 'cm-msg';
    menuEl.appendChild(msg);
  }
  msg.textContent = text;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { if (msg.parentNode) msg.remove(); positionMenu(); }, 2500);
  positionMenu();
}

// Run a command that returns null | error-string. On success the selection
// clears and the menu closes itself via the change event; on error it stays
// open and shows why.
function run(fn) {
  const err = fn();
  if (err) flash(err);
}

// Scene-space bounding box of the selected geometry.
function selectionBounds(d) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  d.points.forEach((p) => grow(p.x, p.y));
  d.lines.forEach((l) => {
    const a = scenePoint(l.p1);
    const b = scenePoint(l.p2);
    if (a) grow(a.x, a.y);
    if (b) grow(b.x, b.y);
  });
  d.circles.forEach((c) => {
    const ctr = scenePoint(c.c);
    if (ctr) {
      grow(ctr.x - sceneRadius(c), ctr.y - sceneRadius(c));
      grow(ctr.x + sceneRadius(c), ctr.y + sceneRadius(c));
    }
  });
  d.openings.forEach((p) => p.box.forEach((c) => grow(c.x / d.sketch.mmPerPx, c.y / d.sketch.mmPerPx)));
  return minX === Infinity ? null : { minX, minY, maxX, maxY };
}

function positionMenu() {
  const canvas = getCanvas();
  if (!canvas || !menuEl) return;
  const d = selectionDetails();
  const bb = selectionBounds(d);
  if (!bb) return;
  const t = canvas.viewportTransform || [1, 0, 0, 1, 0, 0];
  const canvasRect = canvas.upperCanvasEl.getBoundingClientRect();
  const sx = (x) => canvasRect.left + x * t[0] + t[4];
  const sy = (y) => canvasRect.top + y * t[3] + t[5];
  const left = sx(bb.minX);
  const above = sy(bb.minY) - menuEl.offsetHeight - 12;
  const top = above > topEdge() + 4 ? above : Math.min(sy(bb.maxY) + 12, window.innerHeight - menuEl.offsetHeight - 8);
  const maxLeft = window.innerWidth - menuEl.offsetWidth - 8;
  menuEl.style.left = `${Math.max(8, Math.min(left, maxLeft))}px`;
  menuEl.style.top = `${top}px`;
}

function hideMenu() {
  const canvas = getCanvas();
  if (canvas && onAfterRender) canvas.off('after:render', onAfterRender);
  onAfterRender = null;
  clearTimeout(msgTimer);
  if (menuEl) {
    menuEl.remove();
    menuEl = null;
  }
}

// What is selected, in words — the menu's little context label.
function selectionLabel(d) {
  const parts = [];
  if (d.lines.length) parts.push(`${d.lines.length} line${d.lines.length > 1 ? 's' : ''}`);
  if (d.circles.length) parts.push(`${d.circles.length} circle${d.circles.length > 1 ? 's' : ''}`);
  if (d.points.length) parts.push(`${d.points.length} point${d.points.length > 1 ? 's' : ''}`);
  return parts.join(' + ');
}

// The menu for selected doors and windows.
function openingButtons(row, placed) {
  const [{ opening: o, wall, fits }, ...others] = placed;
  const one = !others.length;
  row.appendChild(button(one ? KINDS[o.kind].icon : '', one ? KINDS[o.kind].label : `${placed.length} openings`,
    'Door, window, sliding door, garage door or plain opening. Click to change.', () => run(cycleOpeningKind)));
  row.appendChild(button('width', one ? o.width : 'Width', 'Width of the opening', () => run(() => editOpeningWidth())));
  if (one) {
    row.appendChild(button('', o.from === 'mid' ? 'In the middle' : `${o.gap} from ${endName(wall, o.from)}`,
      'Place along the wall', () => run(() => editOpeningPosition())));
  }
  if (placed.every((p) => p.opening.kind === 'door')) {
    row.appendChild(button('flip', 'Hinges', 'Hang the door on the other side', () => run(() => flipDoor('hinge'))));
    row.appendChild(button('swing', 'Swing', 'Let the door open the other way', () => run(() => flipDoor('swing'))));
  }
  if (one && !fits) flash('This does not fit in its wall any more. Move it, or make it narrower.');
}

function buildMenu() {
  const d = selectionDetails();
  const nLines = d.lines.length;
  const nCircles = d.circles.length;
  const nPoints = d.points.length;

  menuEl = document.createElement('div');
  menuEl.id = 'cad-menu';
  const row = document.createElement('div');
  row.className = 'cm-row';
  menuEl.appendChild(row);

  if (d.openings.length) {
    document.body.appendChild(menuEl);
    openingButtons(row, d.openings);
    row.appendChild(button('remove', 'Delete', 'Delete (Del)', () => deleteCadSelection(), 'danger'));
    row.appendChild(button('close', '', 'Close (Esc)', () => clearCadSelection(), 'plain'));
    return;
  }

  const label = document.createElement('span');
  label.className = 'cm-label';
  label.textContent = selectionLabel(d);
  row.appendChild(label);

  // H / V — toggles on any selection of lines.
  if (nLines) {
    row.appendChild(button('horizontal', 'Horizontal', d.allHorizontal ? 'Remove horizontal constraint' : 'Make horizontal',
      () => run(() => (d.allHorizontal ? removeAxisFromSelection('horizontal') : applyConstraint('horizontal'))),
      d.allHorizontal ? 'active' : ''));
    row.appendChild(button('vertical', 'Vertical', d.allVertical ? 'Remove vertical constraint' : 'Make vertical',
      () => run(() => (d.allVertical ? removeAxisFromSelection('vertical') : applyConstraint('vertical'))),
      d.allVertical ? 'active' : ''));
  }

  // Pairwise line constraints.
  if (nLines === 2 && !nCircles && !nPoints) {
    row.appendChild(button('perpendicular', 'Perpendicular', 'Make perpendicular', () => run(() => applyConstraint('perpendicular'))));
    row.appendChild(button('parallel', 'Parallel', 'Make parallel', () => run(() => applyConstraint('parallel'))));
  }
  if ((nLines >= 2 && !nCircles) || (nCircles >= 2 && !nLines)) {
    row.appendChild(button('equal', 'Equal', nCircles ? 'Equal radius' : 'Equal length', () => run(() => applyConstraint('equal'))));
  }

  // Coincidence: merge two points, or stick a point onto a line.
  if (nPoints === 2 && !nLines && !nCircles) {
    row.appendChild(button('join', 'Join', 'Merge into one point (coincident)', () => run(() => applyConstraint('coincident'))));
  }
  if (nPoints === 1 && nLines === 1 && !nCircles) {
    row.appendChild(button('join', 'Put on line', 'Put the point on the line', () => run(() => applyConstraint('coincident'))));
  }

  // Fix — toggle on any selection of points.
  if (nPoints) {
    row.appendChild(button('lock', d.allFixed ? 'Unlock' : 'Lock', d.allFixed ? 'Unfix point(s)' : 'Fix point(s) in place',
      () => run(() => applyConstraint('fix')), d.allFixed ? 'active' : ''));
  }

  // Dimensions — labelled with the current measured value.
  if (nLines === 1 && !nCircles && !nPoints) {
    const len = d.sketch.lineLength(d.lines[0]);
    row.appendChild(button('measure', d.sketch.mmPerPx ? formatValue(len) : 'Length', 'Dimension: length (number or expression)', () => run(() => addDimension())));
  } else if (nPoints === 2 && !nLines && !nCircles) {
    const [p, q] = d.points;
    const dist = Math.hypot(q.x - p.x, q.y - p.y);
    row.appendChild(button('measure', d.sketch.mmPerPx ? formatValue(dist) : 'Distance', 'Dimension: distance between the points', () => run(() => addDimension())));
  } else if (nCircles === 1 && !nLines && !nPoints) {
    row.appendChild(button('measure', d.sketch.mmPerPx ? `R${formatValue(d.circles[0].r)}` : 'Radius', 'Dimension: radius', () => run(() => addDimension())));
  } else if (nLines === 2 && !nCircles && !nPoints) {
    row.appendChild(button('angle', `${formatValue(d.measuredAngle)}°`, 'Dimension: angle between the lines', () => run(() => addDimension())));
  }

  // Walls — a toggle, and for walls their thickness and where the line is in them.
  if (nLines && !nCircles && !nPoints) {
    row.appendChild(button('wall', 'Wall', d.walls ? 'Make this a plain line again' : 'Make this a wall',
      () => run(toggleWalls), d.walls ? 'active' : ''));
    if (d.walls) {
      row.appendChild(button('width', d.walls.expr || 'differs', 'Wall thickness', () => run(() => editWallThickness())));
      const where = { inside: 'inside of wall', middle: 'middle of wall', outside: 'outside of wall', side: 'one side of wall' };
      row.appendChild(button('', `Line: ${where[d.walls.line] || 'differs'}`,
        'What the line, and so its length, is measured along. Click to change.', () => run(cycleWallLine)));
      if (nLines === 1) {
        row.appendChild(button('door', 'Door', 'Put a door here in the wall', () => run(() => startOpening('door'))));
        row.appendChild(button('window', 'Window', 'Put a window here in the wall', () => run(() => startOpening('window'))));
      }
    }
  }

  row.appendChild(button('remove', 'Delete', 'Delete what is selected (Del)', () => deleteCadSelection(), 'danger'));
  row.appendChild(button('close', '', 'Close (Esc)', () => clearCadSelection(), 'plain'));

  document.body.appendChild(menuEl);
}

// Re-evaluate on every CAD change: selection edited, mode switched, solve run.
function refresh() {
  const canvas = getCanvas();
  if (!canvas) return;
  const hasSelection = getCadSelection().length > 0;
  if (getMode() !== 'cad' || !hasSelection) {
    hideMenu();
    return;
  }
  hideMenu();
  buildMenu();
  positionMenu();
  onAfterRender = positionMenu; // stay glued through pan/zoom
  canvas.on('after:render', onAfterRender);
}

export function initCadMenu() {
  onCadChanged(refresh);
}
