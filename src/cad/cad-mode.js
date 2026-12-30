// src/cad/cad-mode.js — the CAD interaction mode: parametric sketching on the
// whiteboard, Fusion/SolveSpace-style but hand-drawn.
//
// The flow reuses the smart-shape pipeline: a freehand stroke is classified
// (shape-classifier.js), but instead of becoming a plain Fabric shape it is
// converted into sketch entities (sketch.js) — lines get shared endpoint
// points, rectangles become four constrained lines, circles a centre + radius.
// Auto-constraints are inferred (H/V from the classifier's axis snap,
// coincidence by drawing near an existing point, point-on-line by ending a
// stroke on a line). The solver (solver.js) then keeps everything consistent:
// dragging a point in Select mode, editing a dimension, or changing a
// parameter re-solves the sketch and the Fabric rendering follows.
//
// The sketch model is the source of truth; every Fabric object here is a
// disposable rendering (excludeFromExport + _noHistory), rebuilt after each
// change. Undo works on sketch snapshots pushed as composite history steps.
//
// In CAD mode the canvas stays in drawing mode: strokes sketch, while a click
// (the "stray dot" a tap leaves) selects entities/dimensions for the toolbar's
// constraint buttons. Point-dragging happens in Select mode (or held Space).

import { Line as FabricLine, Circle as FabricCircle, Path as FabricPath, FabricText, FabricImage } from 'fabric';
import { classifyStroke, pathToPoints, MIN_SIZE } from '../shape-classifier.js';
import { pointerSlop } from '../pointer.js';
import { Sketch } from './sketch.js';
import { solveSketch } from './solver.js';
import { isLiteral } from './expr.js';
import { wallsOf, wallCandidates, outerLines, planLayout, namesOf, roomAt, OUTER_WALL, INNER_WALL } from './walls.js';
import { KINDS, MIN_WIDTH, MAX_WIDTH, alongWall, openingsOf, placeFor, snapPlace, symbolOf } from './openings.js';
import {
  suspend as historySuspend,
  pushComposite,
  onAfterUndo,
} from '../history.js';

const COLOR = {
  entity: '#0b7285',
  selected: '#e8590c',
  pointFill: '#ffffff',
  fixedFill: '#0b7285',
  dim: '#9c36b5',
  glyph: '#868e96',
  wall: 'rgba(73, 80, 87, 0.28)',
  opening: '#1864ab',
  lost: '#e03131',
  room: '#495057',
};

const SCAN_OPACITY = 0.4;
const POINT_R = 4;
const HIT_POINT = 18;   // px: click-select radius for points
const HIT_EDGE = 16;    // px: click-select distance for lines/circles
const HIT_DIM = 24;     // px: click radius for dimension labels
const SNAP_MERGE = 14;  // px: endpoint drawn near an existing point merges
const HIT_WALL = 40;    // px: how far beside a wall a door may be put with the pen
const SNAP_ONLINE = 10; // px: endpoint drawn near an existing line sticks to it

// Priority nudge (in normalized-distance units) for targets that are small or
// float above the geometry, so they win a near-tie against a line underneath.
const BIAS = { dim: 0.25, point: 0.35, entity: 0, opening: 0.3, room: 0 };

let _canvas = null;
let _getMode = () => 'draw';
let _sketch = new Sketch();
let _selection = [];     // [{ kind: 'point'|'entity'|'dim'|'opening', id, at (where it was tapped) }]
let _placing = null;     // the kind of opening the next tap or stroke on a wall puts there
let _hint = '';          // what the toolbar says about that
let _status = { ok: true, maxResidual: 0 };
let _fxObjects = [];     // every Fabric object currently rendered for the sketch
let _scan = null;        // the picture under the sketch: { src, element, object }
let _dragBefore = null;  // sketch snapshot at the start of a point drag
let _dragMarkers = [];   // point markers being dragged (one, or a multi-selection)
const _listeners = [];

// --- change notification (toolbar chip + panel subscribe) ---

export function onCadChanged(cb) {
  _listeners.push(cb);
}

function emitChanged() {
  _listeners.forEach((cb) => {
    try { cb(); } catch (e) { /* ignore */ }
  });
}

export function getSketch() {
  return _sketch;
}

export function getSolveStatus() {
  return _status;
}

export function getCadSelection() {
  return _selection.slice();
}

export function getPlacing() {
  return { kind: _placing, hint: _hint };
}

// --- units ---
//
// The sketch is in millimetres once it has a scale; the board is in pixels.
// Everything that draws, hit-tests or takes input goes through these four, and
// nothing else in this file may mix the two.

function unitsPerPx() {
  return _sketch.mmPerPx || 1;
}

// A sketch point's position on the board, or null when there is no such point.
export function scenePoint(id) {
  const p = _sketch.point(id);
  const u = unitsPerPx();
  return p ? { x: p.x / u, y: p.y / u } : null;
}

export function sceneRadius(e) {
  return e.r / unitsPerPx();
}

function toSketch(p) {
  const u = unitsPerPx();
  return { x: p.x * u, y: p.y * u };
}

// --- solving & undo ---

function solve(pins) {
  _status = solveSketch(_sketch, pins ? { pins } : {});
  return _status;
}

// Push one undo step that restores the sketch to `beforeJSON` (and optionally
// re-adds Fabric objects, e.g. the original ink stroke of a recognition).
function pushSketchUndo(beforeJSON, extraUndo) {
  pushComposite((c) => {
    _sketch = Sketch.fromJSON(beforeJSON);
    _selection = [];
    solve();
    render();
    if (extraUndo) extraUndo(c);
    emitChanged();
  });
}

// --- rendering (model -> Fabric) ---

function baseProps(kind, id, extra) {
  return {
    _cad: { kind, id },
    _noHistory: true,
    excludeFromExport: true,
    selectable: false,
    evented: false,
    hasControls: false,
    hasBorders: false,
    objectCaching: false,
    ...extra,
  };
}

function isSelected(kind, id) {
  return _selection.some((s) => s.kind === kind && s.id === id);
}

function fmt(n) {
  return Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1);
}

// A dimension label's text: plain values show in millimetres however they were
// typed, expressions show "expr = value" so the parametric link stays visible.
function dimText(c) {
  let val;
  try {
    val = _sketch.evalDim(c.expr);
  } catch (e) {
    return `${c.expr} = ?`;
  }
  const prefix = c.type === 'radius' ? 'R' : '';
  const suffix = c.type === 'angle' ? '°' : '';
  if (isLiteral(c.expr)) return `${prefix}${fmt(val)}${suffix}`;
  return `${c.expr} = ${prefix}${fmt(val)}${suffix}`;
}

function dimLabelPosition(c) {
  if (c.type === 'distance') {
    const a = scenePoint(c.p1);
    const b = scenePoint(c.p2);
    if (!a || !b) return null;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    // Perpendicular offset so the label sits beside the measured span.
    const nx = -(b.y - a.y) / len;
    const ny = (b.x - a.x) / len;
    // Text is wider than it is high, so a steep span needs more room.
    const gap = 16 + Math.abs(nx) * 12;
    return { x: (a.x + b.x) / 2 + nx * gap, y: (a.y + b.y) / 2 + ny * gap };
  }
  if (c.type === 'offset') {
    // Between the two faces, beside the middle of the longest line it holds.
    const spans = c.pairs.map((q) => _sketch.entity(q.line)).filter(Boolean)
      .sort((a, b) => _sketch.lineLength(b) - _sketch.lineLength(a));
    if (!spans.length) return null;
    const pair = c.pairs.find((q) => q.line === spans[0].id);
    const a = scenePoint(spans[0].p1);
    const b = scenePoint(spans[0].p2);
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const out = (pair.side * 30) / len;
    return { x: a.x + (b.x - a.x) * 0.25 + (b.y - a.y) * out, y: a.y + (b.y - a.y) * 0.25 - (b.x - a.x) * out };
  }
  if (c.type === 'radius') {
    const circ = _sketch.entity(c.circle);
    const ctr = circ && scenePoint(circ.c);
    if (!ctr) return null;
    const k = Math.SQRT1_2;
    return { x: ctr.x + sceneRadius(circ) * k + 10, y: ctr.y - sceneRadius(circ) * k - 10 };
  }
  if (c.type === 'angle') {
    const la = _sketch.entity(c.a);
    const lb = _sketch.entity(c.b);
    if (!la || !lb) return null;
    const mid = (l) => {
      const p1 = scenePoint(l.p1);
      const p2 = scenePoint(l.p2);
      return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
    };
    const ma = mid(la);
    const mb = mid(lb);
    return { x: (ma.x + mb.x) / 2, y: (ma.y + mb.y) / 2 };
  }
  return null;
}

function isPointFixed(pointId) {
  return _sketch.constraints.some((c) => c.type === 'fix' && c.point === pointId);
}

// An SVG arc-path "d" string for a circular arc around (cx, cy), rendered as
// a single stroked segment (same convention as shapes.js's freehand arcs).
function arcPathD(cx, cy, r, startAngle, endAngle) {
  const x1 = cx + r * Math.cos(startAngle);
  const y1 = cy + r * Math.sin(startAngle);
  const x2 = cx + r * Math.cos(endAngle);
  const y2 = cy + r * Math.sin(endAngle);
  const sweep = endAngle - startAngle;
  const largeArc = Math.abs(sweep) > Math.PI ? 1 : 0;
  const sweepFlag = sweep > 0 ? 1 : 0;
  return `M ${x1} ${y1} A ${r} ${r} 0 ${largeArc} ${sweepFlag} ${x2} ${y2}`;
}

// Wrap `a` (radians) to (-PI, PI].
function wrapAngle(a) {
  a = a % (2 * Math.PI);
  if (a > Math.PI) a -= 2 * Math.PI;
  if (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

// Is `theta` (radians) within the arc's sweep from startAngle to endAngle,
// travelling in whichever direction that sweep actually goes?
function angleInArc(theta, startAngle, endAngle) {
  const sweep = endAngle - startAngle;
  let d = wrapAngle(theta - startAngle);
  if (sweep >= 0) {
    if (d < 0) d += 2 * Math.PI;
    return d <= sweep + 1e-6;
  }
  if (d > 0) d -= 2 * Math.PI;
  return d >= sweep - 1e-6;
}

// Small H/V letters at a constrained line's midpoint — enough feedback to see
// which segments are locked without a full constraint-glyph system.
function lineGlyphs(lineId) {
  const out = [];
  for (const c of _sketch.constraints) {
    if (c.type === 'horizontal' && c.line === lineId) out.push('H');
    if (c.type === 'vertical' && c.line === lineId) out.push('V');
  }
  return out;
}

function glyphPosition(a, b) {
  return { left: (a.x + b.x) / 2 + 6, top: (a.y + b.y) / 2 + 6 };
}

function arcObject(e, ctr, stroke) {
  const d = arcPathD(ctr.x, ctr.y, Math.max(1, sceneRadius(e)), e.startAngle, e.endAngle);
  return new FabricPath(d, baseProps('entity', e.id, {
    stroke, strokeWidth: 2, fill: '', strokeLineCap: 'round',
  }));
}

// Walls, openings and rooms as they are now; empty as long as there is no scale.
function layout() {
  return _sketch.mmPerPx ? planLayout(_sketch) : { walls: [], rooms: [], openings: [], gaps: [] };
}

const toScene = (p) => ({ x: p.x / unitsPerPx(), y: p.y / unitsPerPx() });

const pathD = (pts) => `M ${pts.map((p) => { const q = toScene(p); return `${q.x} ${q.y}`; }).join(' L ')}`;

const turn = (ring) => Math.sign(ring.reduce((sum, a, i) => {
  const b = ring[(i + 1) % ring.length];
  return sum + a.x * b.y - a.y * b.x;
}, 0));

// The dash pattern that leaves out a wall's line where one can walk through the wall.
function lineDashes(plan, lineId) {
  const gaps = plan.openings.filter((p) => p.fits && p.wall.id === lineId && p.opening.kind !== 'window').sort((a, b) => a.s - b.s);
  if (!gaps.length) return null;
  let at = 0;
  const dashes = gaps.flatMap((p) => {
    const solid = p.s - p.width / 2 - at;
    at = p.s + p.width / 2;
    return [Math.max(0, solid) / unitsPerPx(), p.width / unitsPerPx()];
  });
  return [...dashes, Math.max(0, gaps[0].wall.length - at) / unitsPerPx() + 1, 0];
}

// The middle of a laid out opening, on the board.
function openingCentre({ box }) {
  return toScene({ x: (box[0].x + box[2].x) / 2, y: (box[0].y + box[2].y) / 2 });
}

function roomText(room, name) {
  const area = `${(room.area / 1e6).toFixed(1)} m²`;
  return name ? `${name.name}\n${area}` : area;
}

// Walls, openings and room names, everything that follows from the walls. All walls are
// one filled path, so that they do not get darker where they meet (every wall's corners go
// the same way round, see wallsOf); an opening the other way round leaves a hole in it.
function planObjects(plan) {
  const out = [];
  const holes = plan.openings.filter((p) => p.fits)
    .map((p) => (turn(p.box) === turn(p.wall.shape) ? [...p.box].reverse() : p.box));
  const d = [...plan.walls.map((w) => w.shape), ...holes].map((ring) => `${pathD(ring)} Z`).join(' ');
  if (d) out.push(new FabricPath(d, baseProps('plan', '', { fill: COLOR.wall, stroke: null, strokeWidth: 0 })));
  for (const p of plan.openings) {
    const stroke = isSelected('opening', p.opening.id) ? COLOR.selected : p.fits ? COLOR.opening : COLOR.lost;
    out.push(new FabricPath(symbolOf(p).map(pathD).join(' '), baseProps('plan', '', { fill: '', stroke, strokeWidth: 2 })));
  }
  const names = namesOf(_sketch, plan.rooms);
  plan.rooms.forEach((room, i) => {
    const at = toScene(room.label);
    out.push(new FabricText(roomText(room, names[i]), baseProps('plan', '', {
      left: at.x, top: at.y, originX: 'center', originY: 'center', textAlign: 'center',
      fontSize: 14, fontFamily: 'sans-serif', fill: COLOR.room,
    })));
  });
  return out;
}

// Build the Fabric objects rendering the whole sketch, in stacking order
// (walls and what is in them under lines and circles, those under markers).
function buildObjects() {
  const plan = layout();
  const out = planObjects(plan);

  for (const e of _sketch.entities) {
    const selected = isSelected('entity', e.id);
    const stroke = selected ? COLOR.selected : COLOR.entity;
    if (e.type === 'line') {
      const a = scenePoint(e.p1);
      const b = scenePoint(e.p2);
      if (!a || !b) continue;
      out.push(new FabricLine([a.x, a.y, b.x, b.y], baseProps('entity', e.id, {
        stroke, strokeWidth: 2, strokeLineCap: 'butt', strokeDashArray: lineDashes(plan, e.id),
      })));
      const glyphs = lineGlyphs(e.id);
      if (glyphs.length) {
        out.push(new FabricText(glyphs.join(''), baseProps('glyph', e.id, {
          ...glyphPosition(a, b),
          fontSize: 11,
          fontFamily: 'sans-serif',
          fill: COLOR.glyph,
        })));
      }
    } else if (e.type === 'circle') {
      const ctr = scenePoint(e.c);
      if (!ctr) continue;
      out.push(new FabricCircle(baseProps('entity', e.id, {
        left: ctr.x, top: ctr.y, originX: 'center', originY: 'center',
        radius: Math.max(1, sceneRadius(e)), fill: '', stroke, strokeWidth: 2,
      })));
    } else if (e.type === 'arc') {
      const ctr = scenePoint(e.c);
      if (!ctr) continue;
      out.push(arcObject(e, ctr, stroke));
    }
  }

  // Point markers — the only selectable CAD rendering. Dragging one (or a
  // marquee full of them) in Select mode moves the geometry via the solver.
  for (const { id } of _sketch.points) {
    const p = { id, ...scenePoint(id) };
    const selected = isSelected('point', p.id);
    const fixed = isPointFixed(p.id);
    out.push(new FabricCircle(baseProps('point', p.id, {
      left: p.x, top: p.y, originX: 'center', originY: 'center',
      radius: selected ? POINT_R + 1.5 : POINT_R,
      fill: fixed ? COLOR.fixedFill : COLOR.pointFill,
      stroke: selected ? COLOR.selected : COLOR.entity,
      strokeWidth: 2,
      selectable: true,
      evented: true,
      hoverCursor: 'move',
    })));
  }

  // An opening is dragged along its wall by the dot in its middle.
  for (const p of plan.openings) {
    const at = openingCentre(p);
    const stroke = isSelected('opening', p.opening.id) ? COLOR.selected : p.fits ? COLOR.opening : COLOR.lost;
    out.push(new FabricCircle(baseProps('opening', p.opening.id, {
      left: at.x, top: at.y, originX: 'center', originY: 'center',
      radius: POINT_R, fill: stroke, stroke, strokeWidth: 2,
      selectable: true, evented: true, hoverCursor: 'move',
    })));
  }

  // Dimension labels are derived annotations anchored to their geometry, like
  // the H/V glyphs: not selectable, so a Select-mode marquee can never scoop
  // one up and drag it away from what it measures. Edit them by tapping in CAD
  // mode, or through the CAD context menu.
  for (const c of _sketch.constraints) {
    if (c.expr === undefined) continue;
    const pos = dimLabelPosition(c);
    if (!pos) continue;
    out.push(new FabricText(dimText(c), baseProps('dim', c.id, {
      left: pos.x, top: pos.y, originX: 'center', originY: 'center',
      fontSize: 14,
      fontFamily: 'sans-serif',
      fill: isSelected('dim', c.id) ? COLOR.selected : COLOR.dim,
      backgroundColor: 'rgba(255,255,255,0.85)',
    })));
  }

  return out;
}

// The picture of an existing plan goes under everything, also under ink. Decoding it takes
// a moment, so it is kept until the sketch has another one.
function renderScan() {
  const { scan } = _sketch;
  if (_scan && _scan.object) _canvas.remove(_scan.object);
  if (!scan) { _scan = null; return; }
  if (!_scan || _scan.src !== scan.src) {
    const entry = { src: scan.src, element: null, object: null };
    _scan = entry;
    const element = new Image();
    element.onload = () => { entry.element = element; if (_scan === entry) render(); };
    element.src = scan.src;
  }
  if (!_scan.element || scan.hidden) return;
  const at = toScene(scan);
  _scan.object = new FabricImage(_scan.element, baseProps('scan', '', {
    left: at.x, top: at.y, opacity: SCAN_OPACITY,
    scaleX: scan.width / unitsPerPx() / _scan.element.naturalWidth,
    scaleY: scan.height / unitsPerPx() / _scan.element.naturalHeight,
  }));
  _canvas.insertAt(0, _scan.object);
}

export function render() {
  if (!_canvas) return;
  historySuspend(() => {
    renderScan();
    _fxObjects.forEach((o) => _canvas.remove(o));
    _fxObjects = buildObjects();
    _fxObjects.forEach((o) => _canvas.add(o));
  });
  _canvas.requestRenderAll();
}

// --- stroke recognition (CAD flavour) ---

// Which chain segments the classifier already snapped to an axis — those get a
// real H/V constraint so the property survives later edits. Checked BEFORE
// endpoint merging, which may move a vertex off-axis (the solver restores it).
function axisOf(a, b) {
  if (Math.abs(a.y - b.y) < 1e-6) return 'horizontal';
  if (Math.abs(a.x - b.x) < 1e-6) return 'vertical';
  return null;
}

function distToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (!l2) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function findLineNear(x, y, tol, excludeIds = new Set()) {
  let best = null;
  let bestD = tol;
  for (const e of _sketch.lines()) {
    if (excludeIds.has(e.id)) continue;
    const a = scenePoint(e.p1);
    const b = scenePoint(e.p2);
    if (!a || !b) continue;
    const d = distToSegment({ x, y }, a, b);
    if (d <= bestD) { best = e; bestD = d; }
  }
  return best;
}

// Add a recognized chain (open polyline / closed polygon / rect sides) to the
// sketch: shared corner points, per-segment H/V constraints, endpoint merge
// onto nearby existing points, and point-on-line for open ends dropped on a
// line. Returns the constraints/entities created (for status text).
function addChainToSketch(vertices, closed) {
  const zoom = (_canvas && _canvas.getZoom()) || 1;
  const mergeTol = SNAP_MERGE / zoom;

  // Axis facts from the raw (classifier-snapped) vertex list, per segment.
  const segAxis = [];
  const segCount = closed ? vertices.length : vertices.length - 1;
  for (let i = 0; i < segCount; i++) {
    segAxis.push(axisOf(vertices[i], vertices[(i + 1) % vertices.length]));
  }

  const before = new Set(_sketch.points.map((p) => p.id));
  const { points, lines } = _sketch.addChain(vertices.map(toSketch), closed, mergeTol * unitsPerPx());

  lines.forEach((l, i) => {
    if (segAxis[i]) _sketch.addConstraint({ type: segAxis[i], line: l.id });
  });

  // Open ends that landed on an existing line (not one we just made) stick.
  if (!closed) {
    const newIds = new Set(lines.map((l) => l.id));
    for (const endIdx of [0, points.length - 1]) {
      const p = points[endIdx];
      if (!before.has(p.id)) {
        const at = scenePoint(p.id);
        const hit = findLineNear(at.x, at.y, SNAP_ONLINE / zoom, newIds);
        if (hit) _sketch.addConstraint({ type: 'pointOnLine', point: p.id, line: hit.id });
      }
    }
  }
  return { points, lines };
}

// Circles and arcs from board coordinates.
function addCircleToSketch(cx, cy, r) {
  const c = toSketch({ x: cx, y: cy });
  return _sketch.addCircle(c.x, c.y, r * unitsPerPx());
}

function addArcToSketch(cx, cy, r, startAngle, endAngle) {
  const c = toSketch({ x: cx, y: cy });
  return _sketch.addArc(c.x, c.y, r * unitsPerPx(), startAngle, endAngle);
}

// Entry point from modes.js for a completed freehand stroke in CAD mode.
export function cadHandleStroke(path) {
  if (!_canvas) return;
  const pts = pathToPoints(path);
  if (_placing) {
    historySuspend(() => _canvas.remove(path));
    placeOpening(pts);
    return;
  }
  const desc = classifyStroke(pts);
  if (!desc) return; // unrecognized: stays as plain ink annotation

  const before = _sketch.toJSON();

  switch (desc.type) {
    case 'line':
    case 'arrow': // an arrowhead has no CAD meaning — take the shaft as a line
      addChainToSketch([desc.a, desc.b], false);
      break;
    case 'polyline':
      addChainToSketch(desc.points, false);
      break;
    case 'polygon':
      addChainToSketch(desc.points, true);
      break;
    case 'rect': {
      const { x, y, w, h } = desc;
      addChainToSketch(
        [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }],
        true
      );
      break;
    }
    case 'circle':
    case 'ellipse': // an ellipse becomes its mean circle (sketches have no ellipse entity)
      addCircleToSketch(desc.cx, desc.cy, (desc.rx + desc.ry) / 2);
      break;
    case 'arc':
      addArcToSketch(desc.cx, desc.cy, desc.r, desc.startAngle, desc.endAngle);
      break;
    default:
      return;
  }

  // Swap ink for the parametric rendering; one undo restores both sketch & ink.
  historySuspend(() => _canvas.remove(path));
  solve();
  render();
  pushSketchUndo(before, (c) => c.add(path));
  emitChanged();
}

// --- click selection (CAD mode) ---

// What's under a tap at (x, y). Rather than returning the first target in a
// fixed priority order, every candidate within its radius is scored by how
// close it is relative to that radius, so a line directly under the finger
// beats a point at the edge of its own reach; the BIAS nudges keep small
// floating targets (dimension labels, points) winning near-ties.
// `slop` widens every radius by how far the tap itself wandered.
function hitTest(x, y, slop = 0) {
  const zoom = (_canvas && _canvas.getZoom()) || 1;
  const radius = (px) => pointerSlop(px) / zoom + slop;

  let best = null;
  let bestScore = Infinity;
  const consider = (hit, distance, r) => {
    if (distance > r) return;
    const score = distance / r - BIAS[hit.kind];
    if (score < bestScore) {
      bestScore = score;
      best = hit;
    }
  };

  for (const c of _sketch.constraints) {
    if (c.expr === undefined) continue;
    const pos = dimLabelPosition(c);
    if (pos) consider({ kind: 'dim', id: c.id }, Math.hypot(pos.x - x, pos.y - y), radius(HIT_DIM));
  }
  for (const { id } of _sketch.points) {
    const p = scenePoint(id);
    consider({ kind: 'point', id }, Math.hypot(p.x - x, p.y - y), radius(HIT_POINT));
  }
  for (const e of _sketch.circles()) {
    const ctr = scenePoint(e.c);
    if (ctr) {
      consider({ kind: 'entity', id: e.id }, Math.abs(Math.hypot(ctr.x - x, ctr.y - y) - sceneRadius(e)), radius(HIT_EDGE));
    }
  }
  for (const e of _sketch.arcs()) {
    const ctr = scenePoint(e.c);
    if (ctr && angleInArc(Math.atan2(y - ctr.y, x - ctr.x), e.startAngle, e.endAngle)) {
      consider({ kind: 'entity', id: e.id }, Math.abs(Math.hypot(ctr.x - x, ctr.y - y) - sceneRadius(e)), radius(HIT_EDGE));
    }
  }
  for (const e of _sketch.lines()) {
    const a = scenePoint(e.p1);
    const b = scenePoint(e.p2);
    if (a && b) consider({ kind: 'entity', id: e.id }, distToSegment({ x, y }, a, b), radius(HIT_EDGE));
  }
  const plan = layout();
  const p = toSketch({ x, y });
  for (const o of plan.openings) {
    const { s, d } = alongWall(o.wall, p);
    const beside = Math.hypot(Math.max(0, Math.abs(s - o.s) - o.width / 2), Math.max(0, Math.abs(d) - o.wall.thickness / 2));
    consider({ kind: 'opening', id: o.opening.id }, beside / unitsPerPx(), radius(HIT_EDGE));
  }
  for (const room of plan.rooms) {
    const at = toScene(room.label);
    consider({ kind: 'room', room }, Math.hypot(at.x - x, at.y - y), radius(HIT_DIM));
  }
  return best;
}

// A stroke too small for the recognizer to ever turn into geometry. In CAD
// mode that's a tap, not ink: a poke that slipped a few pixels should select
// what's under it instead of leaving an ink speck on the board.
export function isCadTap(path) {
  if (!path) return false;
  return Math.hypot(path.width || 0, path.height || 0) < MIN_SIZE;
}

// Entry point from modes.js for a tap in CAD mode. The tap's own size feeds
// back into the search radius — a poke that wandered 20px was evidently an
// imprecise aim, so it gets a correspondingly more forgiving reach.
export function cadHandleClick(dotPath) {
  if (!_canvas) return;
  const w = dotPath.width || 0;
  const h = dotPath.height || 0;
  const x = (dotPath.left || 0) + w / 2;
  const y = (dotPath.top || 0) + h / 2;
  if (_placing) {
    placeOpening([{ x, y }]);
    return;
  }
  _hint = '';
  const hit = hitTest(x, y, Math.hypot(w, h) / 2);
  if (!hit) {
    if (_selection.length) {
      _selection = [];
      render();
      emitChanged();
    }
    return;
  }
  if (hit.kind === 'dim') {
    editDimension(hit.id);
    return;
  }
  if (hit.kind === 'room') {
    renameRoom(hit.room);
    return;
  }
  // Doors and windows have their own menu, so they are not selected together with lines.
  _selection = _selection.filter((s) => (s.kind === 'opening') === (hit.kind === 'opening'));
  const i = _selection.findIndex((s) => s.kind === hit.kind && s.id === hit.id);
  if (i >= 0) _selection.splice(i, 1); // click again to deselect
  else _selection.push({ ...hit, at: { x, y } });
  render();
  emitChanged();
}

export function clearCadSelection() {
  if (!_selection.length && !_placing) return;
  stopPlacing();
  _selection = [];
  render();
  emitChanged();
}

// --- constraint & dimension commands (called by the CAD toolbar) ---

function selectedLines() {
  return _selection
    .filter((s) => s.kind === 'entity')
    .map((s) => _sketch.entity(s.id))
    .filter((e) => e && e.type === 'line');
}

// Named "circles" for historical reasons but covers both circles and arcs —
// they share a centre + radius and behave identically for equal/radius dims.
function selectedCircles() {
  return _selection
    .filter((s) => s.kind === 'entity')
    .map((s) => _sketch.entity(s.id))
    .filter((e) => e && (e.type === 'circle' || e.type === 'arc'));
}

function selectedPoints() {
  return _selection
    .filter((s) => s.kind === 'point')
    .map((s) => _sketch.point(s.id))
    .filter(Boolean);
}

function commit(before) {
  solve();
  keepRoomNames();
  render();
  pushSketchUndo(before);
  emitChanged();
}

// The shared constraint-application core: `sel` is { lines, circles, points }
// (model objects). Mutates the sketch; returns null on success or a
// human-readable reason the selection didn't fit. Used by both the toolbar
// (current CAD selection) and the voice agent (explicit ids).
// Does an equivalent constraint already exist? Keeps repeated clicks (and
// repeated voice calls) from stacking redundant constraints.
function hasLineAxis(type, lineId) {
  return _sketch.constraints.some((c) => c.type === type && c.line === lineId);
}

function hasPair(type, aId, bId) {
  return _sketch.constraints.some(
    (c) => c.type === type && ((c.a === aId && c.b === bId) || (c.a === bId && c.b === aId))
  );
}

function constrainCore(type, sel) {
  const { lines, circles, points } = sel;

  switch (type) {
    case 'horizontal':
    case 'vertical': {
      if (!lines.length) return 'Select one or more lines first.';
      const todo = lines.filter((l) => !hasLineAxis(type, l.id));
      if (!todo.length) return `Already ${type}.`;
      todo.forEach((l) => _sketch.addConstraint({ type, line: l.id }));
      break;
    }
    case 'parallel':
    case 'perpendicular': {
      if (lines.length !== 2) return 'Select exactly two lines.';
      if (hasPair(type, lines[0].id, lines[1].id)) return `Already ${type}.`;
      _sketch.addConstraint({ type, a: lines[0].id, b: lines[1].id });
      break;
    }
    case 'equal': {
      if (lines.length >= 2) {
        for (let i = 1; i < lines.length; i++) {
          if (!hasPair('equal', lines[0].id, lines[i].id)) {
            _sketch.addConstraint({ type: 'equal', a: lines[0].id, b: lines[i].id });
          }
        }
      } else if (circles.length >= 2) {
        for (let i = 1; i < circles.length; i++) {
          if (!hasPair('equal', circles[0].id, circles[i].id)) {
            _sketch.addConstraint({ type: 'equal', a: circles[0].id, b: circles[i].id });
          }
        }
      } else {
        return 'Select two or more lines, or two or more circles.';
      }
      break;
    }
    case 'coincident': {
      if (points.length === 2) {
        _sketch.mergePoints(points[0].id, points[1].id);
      } else if (points.length === 1 && lines.length === 1) {
        if (_sketch.constraints.some((c) => c.type === 'pointOnLine' && c.point === points[0].id && c.line === lines[0].id)) {
          return 'Already on that line.';
        }
        _sketch.addConstraint({ type: 'pointOnLine', point: points[0].id, line: lines[0].id });
      } else {
        return 'Select two points (merge), or a point and a line.';
      }
      break;
    }
    case 'fix': {
      if (!points.length) return 'Select one or more points first.';
      points.forEach((p) => {
        const existing = _sketch.constraints.find((c) => c.type === 'fix' && c.point === p.id);
        if (existing) _sketch.removeConstraint(existing.id);
        else _sketch.addConstraint({ type: 'fix', point: p.id, x: p.x, y: p.y });
      });
      break;
    }
    default:
      return `Unknown constraint '${type}'.`;
  }
  return null;
}

// Toolbar entry point: apply a constraint to the current CAD selection.
// Returns null on success, or a human-readable reason the selection didn't fit.
export function applyConstraint(type) {
  const sel = { lines: selectedLines(), circles: selectedCircles(), points: selectedPoints() };
  const before = _sketch.toJSON();
  const err = constrainCore(type, sel);
  if (err) return err;
  _selection = [];
  commit(before);
  return null;
}

// The current CAD selection as model objects + which constraints it already
// carries — drives the context menu's content-aware buttons and toggle states.
export function selectionDetails() {
  const lines = selectedLines();
  const circles = selectedCircles();
  const points = selectedPoints();
  return {
    sketch: _sketch,
    lines,
    circles,
    points,
    allHorizontal: lines.length > 0 && lines.every((l) => hasLineAxis('horizontal', l.id)),
    allVertical: lines.length > 0 && lines.every((l) => hasLineAxis('vertical', l.id)),
    allFixed: points.length > 0 && points.every((p) => isPointFixed(p.id)),
    measuredAngle: lines.length === 2 ? measuredAngle(lines[0], lines[1]) : null,
    walls: lines.length > 0 && lines.every((l) => l.wall) ? wallDetails(lines) : null,
    openings: selectedOpenings(),
  };
}

// --- walls ---

const NO_SCALE = 'The sketch has no scale yet. Dimension one length you know first; then a wall can have a real thickness.';

// What the given wall lines have in common: the thickness as typed (or null if it
// differs) and what the lines are of their walls (see wallsOf; null if it differs).
function wallDetails(lines) {
  const same = (values) => (values.every((v) => v === values[0]) ? values[0] : null);
  const walls = wallsOf(_sketch).filter((w) => lines.some((l) => l.id === w.id));
  return { expr: same(lines.map((l) => l.wall.expr)), line: same(walls.map((w) => w.line)) || null, walls };
}

// Turn lines into walls, or change walls: { expr, line }. Without a thickness, lines
// that are not walls yet get the usual one. line is what the sketch line is of the
// wall: 'inside', 'middle', 'outside', or 'auto' (inside for outer walls, else the
// middle). Returns null or a reason; the sketch is then unchanged.
function makeWalls(lines, { expr, line } = {}) {
  if (!_sketch.mmPerPx) return NO_SCALE;
  if (expr !== undefined) {
    let t;
    try { t = _sketch.evalDim(expr); } catch (e) { return `Bad expression: ${e.message}`; }
    if (!(t >= 10 && t <= 2000)) return 'A wall is between 10 mm and 2 m thick.';
  }
  const outer = outerLines(_sketch);
  const outward = (l) => outer.get(l.id) || 0;
  if ((line === 'inside' || line === 'outside') && !lines.every(outward)) {
    return 'Only a wall with a room on one side and the outside on the other has an inside.';
  }
  lines.forEach((l) => {
    const next = { ...l.wall, expr: expr ?? l.wall?.expr ?? String(outward(l) ? OUTER_WALL : INNER_WALL) };
    if (line === 'auto') delete next.side;
    else if (line) next.side = line === 'middle' ? 0 : line === 'inside' ? outward(l) : -outward(l);
    l.wall = next; // undo snapshots share the old one
  });
  return null;
}

function changeWalls(lines, change) {
  const before = _sketch.toJSON();
  const err = change(lines);
  if (!err) commit(before);
  return err || null;
}

// Toolbar and menu: make the selected lines walls, or plain lines again if they all
// are walls. With no lines selected, every line that can be a wall becomes one.
export function toggleWalls() {
  const lines = selectedLines();
  if (lines.length && lines.every((l) => l.wall)) {
    return changeWalls(lines, () => lines.forEach((l) => _sketch.removeWall(l.id)));
  }
  const todo = (lines.length ? lines : wallCandidates(_sketch)).filter((l) => !l.wall);
  if (!todo.length) return _sketch.lines().length ? 'All lines are walls already.' : 'Draw the rooms first.';
  return changeWalls(todo, makeWalls);
}

export function editWallThickness(promptFn = window.prompt) {
  const lines = selectedLines().filter((l) => l.wall);
  if (!lines.length) return 'Select one or more walls first.';
  const input = promptFn('Wall thickness in mm, or with a unit (12 cm). Expressions and params allowed:', wallDetails(lines).expr || '');
  if (input === null || input.trim() === '') return null; // cancelled
  return changeWalls(lines, () => makeWalls(lines, { expr: input.trim() }));
}

// Move the selected walls to the next place relative to their lines.
export function cycleWallLine() {
  const lines = selectedLines().filter((l) => l.wall);
  if (!lines.length) return 'Select one or more walls first.';
  const { line, walls } = wallDetails(lines);
  if (walls.every((w) => w.exterior)) {
    const next = { inside: 'middle', middle: 'outside' }[line] || 'inside';
    return changeWalls(lines, () => makeWalls(lines, { line: next }));
  }
  const side = new Map(walls.map((w) => [w.id, { 0: 1, 1: -1, '-1': 0 }[w.side]]));
  return changeWalls(lines, () => lines.forEach((l) => { if (side.has(l.id)) l.wall = { ...l.wall, side: side.get(l.id) }; }));
}

// --- doors, windows and rooms ---

const NO_WALLS = 'There are no walls yet. Draw the rooms, dimension one length and press 🧱 Walls first.';
const kindName = (kind) => KINDS[kind].label.toLowerCase();

function selectedOpenings() {
  const ids = _selection.filter((s) => s.kind === 'opening').map((s) => s.id);
  return ids.length ? layout().openings.filter((p) => ids.includes(p.opening.id)) : [];
}

function stopPlacing(hint = '') {
  _placing = null;
  _hint = hint;
}

// The wall nearest to sketch point p and where along it that is, or null if none is near.
function wallNear(walls, p, reach) {
  let best = null;
  walls.forEach((wall) => {
    const { s, d } = alongWall(wall, p);
    const off = Math.hypot(Math.max(0, -s, s - wall.length), Math.max(0, Math.abs(d) - wall.thickness / 2));
    if (off <= reach && (!best || off < best.off)) best = { wall, s, off };
  });
  return best;
}

// A new opening in `wall`. A door is hung on the side nearest to a corner, and opens
// outwards if it leads outside. `more` overrides any of that. Returns the opening.
function createOpening(wall, kind, width, more) {
  const { from } = more;
  return _sketch.addOpening({
    line: wall.id, kind, width, hinge: from === 'p2' ? 'p2' : 'p1', swing: wall.outward || 1, ...more,
  });
}

const noRoom = (kind, width) => `There is no room for a ${kindName(kind)} of ${fmt(width)} mm in that wall.`;

// Put an opening of the chosen kind where the pen touched a wall: `pts` is the stroke in
// scene coordinates. A stroke along the wall also says how wide the opening is.
function placeOpening(pts) {
  const kind = _placing;
  const { walls } = layout();
  const at = toSketch({
    x: (Math.min(...pts.map((p) => p.x)) + Math.max(...pts.map((p) => p.x))) / 2,
    y: (Math.min(...pts.map((p) => p.y)) + Math.max(...pts.map((p) => p.y))) / 2,
  });
  const zoom = (_canvas && _canvas.getZoom()) || 1;
  const hit = wallNear(walls, at, (pointerSlop(HIT_WALL) / zoom) * unitsPerPx());
  if (!hit) {
    _hint = `That is not on a wall. Tap the wall where the ${kindName(kind)} goes.`;
    emitChanged();
    return;
  }
  const along = pts.map((p) => alongWall(hit.wall, toSketch(p)).s);
  const drawn = Math.round((Math.max(...along) - Math.min(...along)) / 100) * 100;
  const width = drawn >= 400 ? Math.min(drawn, MAX_WIDTH) : KINDS[kind].width;
  stopPlacing(addOpeningAt(hit.wall.id, kind, width, hit.s) || '');
  emitChanged();
}

function addOpeningAt(wallId, kind, width, s) {
  const { walls } = layout();
  const wall = walls.find((w) => w.id === wallId);
  const place = wall && snapPlace(_sketch, walls, wall, width, s);
  if (!place) return noRoom(kind, width);
  const before = _sketch.toJSON();
  const o = createOpening(wall, kind, String(width), place);
  _selection = [{ kind: 'opening', id: o.id }];
  commit(before);
  return null;
}

// Toolbar and menu: put a door or window in the selected wall, where it was tapped. With
// no wall selected, the next tap or stroke on a wall says where. Returns null or a reason.
export function startOpening(kind) {
  if (_placing === kind) {
    stopPlacing();
    emitChanged();
    return null;
  }
  if (!_sketch.mmPerPx) return NO_SCALE;
  const { walls } = layout();
  if (!walls.length) return NO_WALLS;
  const [one, ...others] = _selection.filter((s) => walls.some((w) => s.kind === 'entity' && w.id === s.id));
  if (one && !others.length) {
    const wall = walls.find((w) => w.id === one.id);
    return addOpeningAt(wall.id, kind, KINDS[kind].width, one.at ? alongWall(wall, toSketch(one.at)).s : wall.length / 2);
  }
  _selection = [];
  _placing = kind;
  _hint = `Tap a wall where the ${kindName(kind)} goes, or draw along the wall to say how wide it is.`;
  render();
  emitChanged();
  return null;
}

// Change openings; `change` gets each one as laid out and returns the new properties, or
// a reason why not. Nothing changes unless all of them can.
function changeOpenings(placed, change) {
  if (!placed.length) return 'Select a door or window first.';
  const next = placed.map((p) => change(p));
  const reason = next.find((n) => typeof n === 'string');
  if (reason) return reason;
  const before = _sketch.toJSON();
  placed.forEach((p, i) => Object.assign(p.opening, next[i]));
  commit(before);
  return null;
}

const checkWidth = (width) => (width >= MIN_WIDTH && width <= MAX_WIDTH ? null : 'A door or window is between 10 cm and 10 m wide.');

// The properties that give a laid out opening the width `expr`. It stays where it is, or
// moves as little as it must to fit.
function widen(p, expr) {
  let width;
  try { width = _sketch.evalDim(expr); } catch (e) { return `Bad expression: ${e.message}`; }
  if (checkWidth(width)) return checkWidth(width);
  const { walls } = layout();
  const wall = walls.find((w) => w.id === p.wall.id);
  const o = p.opening;
  const s = o.from === 'mid' ? p.s : p.s + ((o.from === 'p1' ? 1 : -1) * (width - p.width)) / 2;
  const near = placeFor(_sketch, walls, wall, width, s, o.id);
  if (near === null) return noRoom(o.kind, width);
  return { width: expr, ...(Math.abs(near - s) > 0.5 ? snapPlace(_sketch, walls, wall, width, near, o.id) : {}) };
}

export function editOpeningWidth(promptFn = window.prompt) {
  const placed = selectedOpenings();
  if (!placed.length) return 'Select a door or window first.';
  const input = promptFn('Width in mm, or with a unit (90 cm). Expressions and params allowed:', placed[0].opening.width);
  if (input === null || input.trim() === '') return null; // cancelled
  return changeOpenings(placed, (p) => widen(p, input.trim()));
}

// What an end of a wall is called on the board.
export function endName(wall, end) {
  const k = end === 'p1' ? -1 : 1;
  if (Math.abs(wall.u.x) >= Math.abs(wall.u.y)) return wall.u.x * k > 0 ? 'right' : 'left';
  return wall.u.y * k > 0 ? 'bottom' : 'top';
}

const collides = (kind) => `The ${kindName(kind)} does not fit there: another wall, a corner or another opening is in the way.`;

export function editOpeningPosition(promptFn = window.prompt) {
  const [p, ...others] = selectedOpenings();
  if (!p || others.length) return 'Select one door or window first.';
  const o = p.opening;
  const from = o.from === 'mid' ? 'p1' : o.from;
  const input = promptFn(
    `Distance from the ${endName(p.wall, from)} end of the wall to the ${kindName(o.kind)}, in mm or with a unit. Write "mid" to keep it in the middle:`,
    o.from === 'mid' ? 'mid' : o.gap
  );
  if (input === null || input.trim() === '') return null; // cancelled
  const text = input.trim();
  return changeOpenings([p], () => {
    const next = /^mid/i.test(text) ? { from: 'mid', gap: '0' } : { from, gap: text };
    if (next.from !== 'mid') {
      try { _sketch.evalDim(text); } catch (e) { return `Bad expression: ${e.message}`; }
    }
    return fitsAs(o, next) ? next : collides(o.kind);
  });
}

// Would opening `o` fit in its wall with these properties?
function fitsAs(o, next) {
  const trial = Sketch.fromJSON(_sketch.toJSON());
  Object.assign(trial.opening(o.id), next);
  trial.openings.sort((a, b) => (a.id === o.id) - (b.id === o.id)); // the others were there first
  return openingsOf(trial, wallsOf(trial)).find((p) => p.opening.id === o.id)?.fits === true;
}

export function cycleOpeningKind() {
  const kinds = Object.keys(KINDS);
  return changeOpenings(selectedOpenings(), ({ opening: o }) => ({ kind: kinds[(kinds.indexOf(o.kind) + 1) % kinds.length] }));
}

export function flipDoor(what) {
  return changeOpenings(selectedOpenings(), ({ opening: o }) => (what === 'hinge'
    ? { hinge: o.hinge === 'p2' ? 'p1' : 'p2' }
    : { swing: -o.swing }));
}

// Names stay with their rooms: after every change, note which walls each room has now.
function keepRoomNames() {
  if (!_sketch.rooms.length) return;
  const { rooms } = layout();
  const names = namesOf(_sketch, rooms);
  _sketch.rooms = _sketch.rooms.map((r) => {
    const i = names.indexOf(r);
    return i < 0 ? r : { ...r, edges: rooms[i].edges };
  });
}

function nameRoom(room, name) {
  const before = _sketch.toJSON();
  const { rooms } = layout();
  const i = rooms.findIndex((r) => r.edges.join() === room.edges.join());
  const old = namesOf(_sketch, rooms)[i];
  _sketch.rooms = _sketch.rooms.filter((r) => r !== old);
  if (name) _sketch.rooms.push({ id: _sketch._id('r'), name, edges: room.edges });
  commit(before);
}

const cleanName = (name) => String(name).replace(/\s+/g, ' ').trim().slice(0, 60);

function renameRoom(room, promptFn = window.prompt) {
  const { rooms } = layout();
  const old = namesOf(_sketch, rooms)[rooms.findIndex((r) => r.edges.join() === room.edges.join())];
  const input = promptFn('Name of this room:', old ? old.name : '');
  if (input === null || cleanName(input) === (old ? old.name : '')) return;
  nameRoom(room, cleanName(input));
}

// Remove an axis (horizontal/vertical) constraint from every selected line —
// the context menu's "toggle off" for an active H/V chip.
export function removeAxisFromSelection(type) {
  const lines = selectedLines();
  const ids = _sketch.constraints
    .filter((c) => c.type === type && lines.some((l) => l.id === c.line))
    .map((c) => c.id);
  if (!ids.length) return `Nothing ${type} in the selection.`;
  const before = _sketch.toJSON();
  ids.forEach((id) => _sketch.removeConstraint(id));
  _selection = [];
  commit(before);
  return null;
}

// modes.js pokes this on every mode switch so mode-dependent CAD UI (the
// context menu) re-evaluates without a modes → cad UI import cycle.
export function notifyModeChanged() {
  stopPlacing();
  emitChanged();
}

// Shared number formatting for on-canvas labels and menu chips.
export function formatValue(n) {
  return fmt(n);
}

// Signed angle (degrees) from line a's direction to line b's.
function measuredAngle(la, lb) {
  const d = (l) => {
    const p1 = _sketch.point(l.p1);
    const p2 = _sketch.point(l.p2);
    return { x: p2.x - p1.x, y: p2.y - p1.y };
  };
  const a = d(la);
  const b = d(lb);
  return (Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y) * 180) / Math.PI;
}

// What dimension fits `sel` ({ lines, circles, points }): line → length, two
// points → distance, circle → radius, two lines → angle. Returns
// { constraint (sans expr), label, current } or null.
function dimensionDraft(sel) {
  const { lines, circles, points } = sel;

  let draft = null;
  if (lines.length === 1 && !points.length && !circles.length) {
    const l = lines[0];
    draft = {
      constraint: { type: 'distance', p1: l.p1, p2: l.p2 },
      label: 'Length',
      current: _sketch.lineLength(l),
    };
  } else if (points.length === 2 && !lines.length) {
    draft = {
      constraint: { type: 'distance', p1: points[0].id, p2: points[1].id },
      label: 'Distance',
      current: Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y),
    };
  } else if (circles.length === 1 && !lines.length && !points.length) {
    draft = {
      constraint: { type: 'radius', circle: circles[0].id },
      label: 'Radius',
      current: circles[0].r,
    };
  } else if (lines.length === 2) {
    draft = {
      constraint: { type: 'angle', a: lines[0].id, b: lines[1].id },
      label: 'Angle (°)',
      current: measuredAngle(lines[0], lines[1]),
    };
  }
  return draft;
}

const DIM_HINT = 'Select a line (length), two points (distance), a circle (radius), or two lines (angle).';

const isLength = (c) => c.type === 'distance' || c.type === 'radius' || c.type === 'offset';

// The size a length dimension currently has in the drawing, in sketch units.
function measuredLength(c) {
  if (c.type === 'radius') return _sketch.entity(c.circle).r;
  const a = _sketch.point(c.p1);
  const b = _sketch.point(c.p2);
  return Math.hypot(b.x - a.x, b.y - a.y);
}

// Give dimension `c` (a new one, or one already in the sketch) the expression
// `text`. The first length given to a sketch without a scale sets the scale: the
// drawing keeps its shape and learns how big it is. Every later one moves the
// geometry. Returns null, or why the value can't be used; the sketch is then
// unchanged.
function applyDimension(c, text) {
  let value;
  try {
    value = _sketch.evalDim(text);
  } catch (e) {
    return `Bad expression: ${e.message}`;
  }
  if (isLength(c)) {
    if (!(value > 0)) return 'A length must be greater than zero.';
    if (!_sketch.mmPerPx) {
      const drawn = measuredLength(c);
      if (!(drawn > 1)) return 'This is too short to set the scale from. Dimension something longer first.';
      _sketch.setScale(value / drawn);
    }
  }
  if (c.id) c.expr = text;
  else _sketch.addConstraint({ ...c, expr: text });
  return null;
}

// Toolbar entry point: dimension the current selection, prompting with the
// measured value (input accepts parameter expressions). Returns null or a reason.
export function addDimension(promptFn = window.prompt) {
  const draft = dimensionDraft({ lines: selectedLines(), circles: selectedCircles(), points: selectedPoints() });
  if (!draft) return DIM_HINT;

  const setsScale = isLength(draft.constraint) && !_sketch.mmPerPx;
  const question = !isLength(draft.constraint)
    ? `${draft.label} — number or expression (params allowed):`
    : setsScale
      ? `${draft.label} in reality, e.g. 3500 (mm), 3,5 m or 350 cm. This sets the scale of the whole sketch:`
      : `${draft.label} in mm, or with a unit (3,5 m, 350 cm). Expressions and params allowed:`;
  const input = promptFn(question, setsScale ? '' : fmt(draft.current));
  if (input === null || input.trim() === '') return null; // cancelled

  const before = _sketch.toJSON();
  const err = applyDimension(draft.constraint, input.trim());
  if (err) return err;
  _selection = [];
  commit(before);
  return null;
}

// Re-prompt for an existing dimension's expression (click on its label).
export function editDimension(constraintId, promptFn = window.prompt) {
  const c = _sketch.constraint(constraintId);
  if (!c || c.expr === undefined) return;
  // A board from before sketches had units: confirming the old number is a valid
  // answer here, it says that the number was millimetres.
  const setsScale = isLength(c) && !_sketch.mmPerPx;
  const input = promptFn(
    setsScale
      ? 'Length in reality, e.g. 3500 (mm), 3,5 m or 350 cm. This sets the scale of the whole sketch:'
      : 'New value or expression:',
    c.expr
  );
  if (input === null || input.trim() === '' || (input.trim() === c.expr && !setsScale)) return;
  const before = _sketch.toJSON();
  const err = applyDimension(c, input.trim());
  if (err) {
    if (typeof window !== 'undefined' && window.alert) window.alert(err);
    return;
  }
  commit(before);
}

// Delete the current selection: entities (with their constraints/orphan
// points) and dimension constraints. Selected bare points are ignored.
export function deleteCadSelection() {
  if (!_selection.length) return;
  const before = _sketch.toJSON();
  let changed = false;
  for (const s of _selection) {
    if (s.kind === 'entity' && _sketch.entity(s.id)) {
      _sketch.removeEntity(s.id);
      changed = true;
    } else if (s.kind === 'dim' && _sketch.constraint(s.id)) {
      _sketch.removeConstraint(s.id);
      changed = true;
    } else if (s.kind === 'opening' && _sketch.opening(s.id)) {
      _sketch.removeOpening(s.id);
      changed = true;
    }
  }
  _selection = [];
  if (changed) commit(before);
  else { render(); emitChanged(); }
}

export function removeConstraintById(id) {
  if (!_sketch.constraint(id)) return;
  const before = _sketch.toJSON();
  _sketch.removeConstraint(id);
  commit(before);
}

// --- programmatic API (the voice agent's cad_* tools) ---
//
// Mirrors the toolbar commands but addresses geometry by id instead of the
// interactive CAD selection, so the voice assistant can sketch, constrain,
// dimension and parametrize without touching the UI. All coordinates here are
// SCENE units (canvas-actions.js converts from board percent).

function resolveRefs(entityIds, pointIds) {
  const lines = [];
  const circles = [];
  const missing = [];
  (entityIds || []).forEach((id) => {
    const e = _sketch.entity(String(id));
    if (!e) missing.push(String(id));
    else if (e.type === 'line') lines.push(e);
    else circles.push(e);
  });
  const points = [];
  (pointIds || []).forEach((id) => {
    const p = _sketch.point(String(id));
    if (!p) missing.push(String(id));
    else points.push(p);
  });
  return { lines, circles, points, missing };
}

// A connected chain of scene-coordinate vertices → sketch lines, with the same
// auto-constraints as hand-drawn strokes (exact-axis segments get H/V,
// endpoints merge onto nearby points, open ends stick to lines).
export function cadApiSketchChain(sceneVerts, closed) {
  if (!Array.isArray(sceneVerts) || sceneVerts.length < 2) return { error: 'need at least 2 points' };
  const before = _sketch.toJSON();
  const { points, lines } = addChainToSketch(
    sceneVerts.map((v) => ({ x: Number(v.x), y: Number(v.y) })),
    !!closed
  );
  commit(before);
  return {
    ok: true,
    lineIds: lines.map((l) => l.id),
    pointIds: points.map((p) => p.id),
  };
}

export function cadApiSketchCircle(cx, cy, r) {
  const before = _sketch.toJSON();
  const c = addCircleToSketch(Number(cx), Number(cy), Math.max(1, Number(r)));
  commit(before);
  return { ok: true, id: c.id, centerPointId: c.c };
}

// startAngleDeg/endAngleDeg are measured the same way as the on-canvas
// coordinate grid: 0° = +x, 90° = +y (down), sweeping from start to end.
export function cadApiSketchArc(cx, cy, r, startAngleDeg, endAngleDeg) {
  const before = _sketch.toJSON();
  const startAngle = (Number(startAngleDeg) * Math.PI) / 180;
  // Always clockwise from start to end: 270 → 0 is a quarter turn, not three.
  let endAngle = (Number(endAngleDeg) * Math.PI) / 180;
  while (endAngle <= startAngle) endAngle += 2 * Math.PI;
  const e = addArcToSketch(Number(cx), Number(cy), Math.max(1, Number(r)), startAngle, endAngle);
  commit(before);
  return { ok: true, id: e.id, centerPointId: e.c };
}

// Apply a constraint by ids. Returns null on success or a reason string.
export function cadApiConstrain(type, entityIds, pointIds) {
  const sel = resolveRefs(entityIds, pointIds);
  if (sel.missing.length) return `Unknown id(s): ${sel.missing.join(', ')} — call cad_get_sketch for current ids.`;
  const before = _sketch.toJSON();
  const err = constrainCore(type, sel);
  if (err) return err;
  commit(before);
  return null;
}

// Add a dimension by ids (expr in mm or with a unit / degrees), or change an
// existing dimension's expression when dimId is given.
export function cadApiDimension({ entityIds, pointIds, expr, dimId }) {
  if (expr == null || String(expr).trim() === '') return { error: 'expr is required' };
  const text = String(expr).trim();
  const before = _sketch.toJSON();
  const setsScale = !_sketch.mmPerPx;
  let target;
  if (dimId != null) {
    target = _sketch.constraint(String(dimId));
    if (!target || target.expr === undefined) return { error: `No dimension with id '${dimId}'.` };
  } else {
    const sel = resolveRefs(entityIds, pointIds);
    if (sel.missing.length) return { error: `Unknown id(s): ${sel.missing.join(', ')} — call cad_get_sketch for current ids.` };
    const draft = dimensionDraft(sel);
    if (!draft) return { error: DIM_HINT };
    target = draft.constraint;
  }
  const err = applyDimension(target, text);
  if (err) return { error: err };
  commit(before);
  const id = target.id || _sketch.constraints[_sketch.constraints.length - 1].id;
  return { ok: true, id, kind: target.type, scaleSet: setsScale && !!_sketch.mmPerPx };
}

// Parallel-copy an existing line chain at a perpendicular distance — the CAD
// "offset" tool (wall/panel faces, parallel edges). `entityIds` must be one
// connected, non-branching run of existing lines. `distance` is mm, a length with
// a unit, or a parameter expression; `side` is 'outside' or 'inside' of what the
// chain goes around. Without a side, a negative number flips it. The distance
// becomes one driving dimension that holds the whole copy in place.
export function cadApiOffset(entityIds, distance, side) {
  const ids = (Array.isArray(entityIds) ? entityIds : [entityIds]).map(String);
  const text = String(distance == null ? '' : distance).trim();
  let d;
  try { d = _sketch.evalDim(text); } catch (e) { return { error: `Bad distance: ${e.message}` }; }
  if (!Number.isFinite(d) || d === 0) return { error: 'distance must be a non-zero length' };
  if (!_sketch.mmPerPx) return { error: 'The sketch has no scale yet, so a distance in mm means nothing. Dimension one known length first (cad_dimension).' };
  const missing = ids.filter((id) => !_sketch.entity(id));
  if (missing.length) return { error: `Unknown id(s): ${missing.join(', ')} — call cad_get_sketch for current ids.` };
  if (side === 'outside' || side === 'inside') {
    const outer = _sketch.outerSide(ids);
    if (!outer) return { error: 'These lines do not go around anything, so there is no outside. Leave out side and use a negative distance to flip it.' };
    d = Math.abs(d) * outer * (side === 'outside' ? 1 : -1);
  }
  const before = _sketch.toJSON();
  // The dimension holds a size; which side it is on is already settled.
  const size = text.replace(/^-/, '');
  const result = _sketch.offsetChain(ids, d, _sketch.evalDim(size) > 0 ? size : String(Math.abs(d)));
  if (!result) {
    return { error: 'entityIds must form one connected, non-branching run of lines (no T-junctions or gaps).' };
  }
  commit(before);
  return {
    ok: true,
    lineIds: result.lines.map((l) => l.id),
    pointIds: result.points.map((p) => p.id),
    capLineIds: result.caps.map((l) => l.id),
    dimId: result.offset.id,
  };
}

export function cadApiSetParam(name, expr, remove) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || ''))) return { error: 'Invalid parameter name.' };
  const before = _sketch.toJSON();
  if (remove) {
    _sketch.removeParam(String(name));
  } else {
    const prev = _sketch.params.find((p) => p.name === name);
    _sketch.setParam(String(name), String(expr == null ? '0' : expr));
    if (!Number.isFinite(_sketch.paramScope()[name])) {
      // Reject an expression that doesn't evaluate (typo'd reference etc.).
      if (prev) _sketch.setParam(String(name), prev.expr);
      else _sketch.removeParam(String(name));
      return { error: `Expression for '${name}' does not evaluate — check names/syntax.` };
    }
  }
  commit(before);
  return { ok: true, params: _sketch.params.map((p) => ({ ...p })) };
}

// Make lines walls, change them, or make them plain lines again (`remove`). Without
// ids: every line that can be a wall. `thickness` as for a dimension.
export function cadApiWalls({ entityIds, thickness, line, remove }) {
  const sel = resolveRefs(entityIds);
  if (sel.missing.length) return { error: `Unknown id(s): ${sel.missing.join(', ')} — call cad_get_sketch for current ids.` };
  const lines = sel.lines.length ? sel.lines : remove ? _sketch.lines().filter((l) => l.wall) : wallCandidates(_sketch);
  if (!lines.length || sel.circles.length) return { error: 'Only straight lines can be walls. Draw the rooms first.' };
  const expr = thickness == null || String(thickness).trim() === '' ? undefined : String(thickness).trim();
  const err = changeWalls(lines, () => (remove
    ? lines.forEach((l) => _sketch.removeWall(l.id))
    : makeWalls(lines, { expr, line: line || undefined })));
  return err ? { error: err } : { ok: true, walls: wallSummary() };
}

function wallSummary() {
  if (!_sketch.mmPerPx) return [];
  return wallsOf(_sketch).map((w) => ({ id: w.id, thicknessMm: w.thickness, outerWall: w.exterior, line: w.line }));
}

// Directions as seen on the board (y down).
const DIRECTIONS = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, up: { x: 0, y: -1 }, down: { x: 0, y: 1 } };
const dirName = (v) => (Math.abs(v.x) >= Math.abs(v.y) ? (v.x > 0 ? 'right' : 'left') : v.y > 0 ? 'down' : 'up');

// Which way `dir` goes along v: 1, -1, or 0 when it is square to it or unknown.
function towards(dir, v) {
  const d = DIRECTIONS[dir];
  const k = d ? d.x * v.x + d.y * v.y : 0;
  return Math.abs(k) < 0.2 ? 0 : Math.sign(k);
}

// Put a door, window or other opening in a wall, or change one (`id`). `at` is a place in
// scene coordinates; the wall is the nearest one unless `wallId` says which. `distance` is
// from the end of the wall that lies in direction `fromEnd`. `hinge` is the direction of
// the door's hinges, `opens` where it opens to: a direction, 'inside' or 'outside'.
export function cadApiOpening({ id, kind, wallId, at, width, distance, fromEnd, hinge, opens }) {
  if (!_sketch.mmPerPx) return { error: NO_SCALE };
  const plan = layout();
  if (!plan.walls.length) return { error: 'There are no walls yet: call cad_walls first.' };
  const old = id == null ? null : plan.openings.find((p) => p.opening.id === String(id));
  if (id != null && !old) return { error: `No door or window with id '${id}'.` };
  const type = kind || (old && old.opening.kind);
  if (!KINDS[type]) return { error: `kind must be one of: ${Object.keys(KINDS).join(', ')}.` };

  const point = at && toSketch(at);
  let wall = wallId != null ? plan.walls.find((w) => w.id === String(wallId)) : null;
  if (wallId != null && !wall) return { error: `'${wallId}' is not a wall. Walls: ${plan.walls.map((w) => w.id).join(', ')}.` };
  if (!wall && point) wall = (wallNear(plan.walls, point, Infinity) || {}).wall;
  if (!wall) wall = old && old.wall;
  if (!wall) return { error: 'Say which wall: wallId, or a place x, y on it.' };

  const expr = width != null && String(width).trim() !== '' ? String(width).trim() : old ? old.opening.width : String(KINDS[type].width);
  let mm;
  try { mm = _sketch.evalDim(expr); } catch (e) { return { error: `Bad width: ${e.message}` }; }
  if (checkWidth(mm)) return { error: checkWidth(mm) };

  const next = { line: wall.id, kind: type, width: expr };
  const except = old && old.opening.id;
  const widest = placeFor(_sketch, plan.walls, wall, mm, null, except);
  if (widest === null) return { error: noRoom(type, mm) };
  if (distance != null && String(distance).trim() !== '') {
    const way = towards({ top: 'up', bottom: 'down' }[fromEnd] || fromEnd, wall.u);
    if (!way) return { error: `Say which end the distance is from: fromEnd '${endName(wall, 'p1')}' or '${endName(wall, 'p2')}'.` };
    const gap = String(distance).trim();
    try { _sketch.evalDim(gap); } catch (e) { return { error: `Bad distance: ${e.message}` }; }
    Object.assign(next, { from: way < 0 ? 'p1' : 'p2', gap });
  } else if (point) {
    Object.assign(next, snapPlace(_sketch, plan.walls, wall, mm, alongWall(wall, point).s, except));
  } else if (old && old.wall === wall) {
    const moved = widen(old, expr);
    if (typeof moved === 'string') return { error: moved };
    Object.assign(next, moved);
  } else if (Math.abs(widest - wall.length / 2) < 1) {
    Object.assign(next, { from: 'mid', gap: '0' });
  } else {
    Object.assign(next, snapPlace(_sketch, plan.walls, wall, mm, widest, except));
  }
  if (hinge) {
    const way = towards({ top: 'up', bottom: 'down' }[hinge] || hinge, wall.u);
    if (!way) return { error: `The hinges are at the '${endName(wall, 'p1')}' or the '${endName(wall, 'p2')}' side of the opening in this wall.` };
    next.hinge = way < 0 ? 'p1' : 'p2';
  }
  if (opens === 'inside' || opens === 'outside') {
    if (!wall.outward) return { error: `This wall has no outside. Say opens '${dirName(wall.n)}' or '${dirName({ x: -wall.n.x, y: -wall.n.y })}'.` };
    next.swing = opens === 'outside' ? wall.outward : -wall.outward;
  } else if (opens) {
    next.swing = towards(opens, wall.n);
    if (!next.swing) return { error: `A door in this wall opens '${dirName(wall.n)}' or '${dirName({ x: -wall.n.x, y: -wall.n.y })}'.` };
  }

  const before = _sketch.toJSON();
  const o = old ? Object.assign(old.opening, next) : createOpening(wall, type, expr, next);
  if (!fitsAs(o, {})) {
    _sketch = Sketch.fromJSON(before);
    return { error: `${collides(type)} Leave out the distance to put it where there is room.` };
  }
  _selection = [];
  commit(before);
  return { ok: true, ...openingSummary().find((p) => p.id === o.id) };
}

function openingSummary(plan = layout()) {
  return plan.openings.map((p) => {
    const { opening: o, wall: w } = p;
    return {
      id: o.id, kind: o.kind, wallId: o.line, widthMm: p.width, center: openingCentre(p),
      distanceMm: { [endName(w, 'p1')]: p.s - p.width / 2, [endName(w, 'p2')]: w.length - p.s - p.width / 2 },
      ...(o.kind === 'door' ? {
        hinge: endName(w, o.hinge),
        opens: dirName({ x: w.n.x * o.swing, y: w.n.y * o.swing }),
        ...(w.outward ? { opensTo: w.outward === o.swing ? 'outside' : 'inside' } : {}),
      } : {}),
      ...(p.fits ? {} : { problem: 'does not fit in its wall any more' }),
    };
  });
}

function roomSummary(plan = layout()) {
  const names = namesOf(_sketch, plan.rooms);
  return plan.rooms.map((r, i) => ({ name: names[i] ? names[i].name : null, areaM2: r.area / 1e6, center: toScene(r.label) }));
}

// Name the room that scene point `at` is in; an empty name takes the name away.
export function cadApiNameRoom(at, name) {
  const { rooms } = layout();
  if (!rooms.length) return { error: 'There are no closed rooms. Draw the walls all the way round and call cad_walls first.' };
  const room = roomAt(rooms, toSketch(at));
  if (!room) return { error: 'That place is not in a room. cad_get_sketch lists the rooms with their centres.' };
  nameRoom(room, cleanName(name == null ? '' : name));
  return { ok: true, rooms: roomSummary() };
}

// A length in mm from '3.5 m', '3500' or a parameter expression; NaN if it isn't one.
export function cadApiLength(text) {
  try { return _sketch.evalDim(String(text)); } catch (e) { return NaN; }
}

// Centre the sketch on scene point `c`, as large as fits in `size` (scene units).
function fit(sketch, { c, size }) {
  if (!sketch.mmPerPx || !sketch.points.length) return false;
  const box = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
  const grow = (x, y, r = 0) => {
    box.x1 = Math.min(box.x1, x - r); box.x2 = Math.max(box.x2, x + r);
    box.y1 = Math.min(box.y1, y - r); box.y2 = Math.max(box.y2, y + r);
  };
  sketch.points.forEach((p) => grow(p.x, p.y));
  sketch.circles().forEach((e) => { const p = sketch.point(e.c); grow(p.x, p.y, e.r); });
  const { walls, openings } = planLayout(sketch);
  walls.forEach((wall) => wall.shape.forEach((p) => grow(p.x, p.y)));
  openings.filter((o) => o.opening.kind === 'door').forEach((o) => { // wherever it opens to
    grow((o.box[0].x + o.box[2].x) / 2, (o.box[0].y + o.box[2].y) / 2, o.width);
  });
  const [w, h] = [box.x2 - box.x1, box.y2 - box.y1];
  if (!(w > 0) && !(h > 0)) return false;
  const mmPerPx = Math.max(w / size.w, h / size.h);
  sketch.setView(mmPerPx, c.x * mmPerPx - (box.x1 + w / 2), c.y * mmPerPx - (box.y1 + h / 2));
  return true;
}

export function cadApiFit(area) {
  const before = _sketch.toJSON();
  if (!fit(_sketch, area)) return false;
  commit(before);
  return true;
}

export function cadApiScale() {
  return _sketch.mmPerPx;
}

// Delete entities and/or constraints (dimensions included) by id.
export function cadApiDelete(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(String);
  const before = _sketch.toJSON();
  let removed = 0;
  for (const id of list) {
    if (_sketch.entity(id)) { _sketch.removeEntity(id); removed++; }
    else if (_sketch.constraint(id)) { _sketch.removeConstraint(id); removed++; }
    else if (_sketch.opening(id)) { _sketch.removeOpening(id); removed++; }
  }
  if (!removed) return { error: 'No line, circle, constraint, dimension or opening has that id.' };
  _selection = [];
  commit(before);
  return { ok: true, removed };
}

// A full, plain-JSON view of the sketch with positions in SCENE coordinates and
// sizes in sketch units (mm once there is a scale): entities, constraints (dimensions carry expr + value), parameters,
// DOF and solve status. canvas-actions.js converts coords to board percent.
export function cadApiSummary() {
  const plan = layout();
  const scope = _sketch.paramScope();
  const entities = _sketch.entities.map((e) => {
    if (e.type === 'line') {
      const a = scenePoint(e.p1);
      const b = scenePoint(e.p2);
      return {
        id: e.id, type: 'line', p1: e.p1, p2: e.p2,
        a, b,
        length: _sketch.lineLength(e),
      };
    }
    const center = scenePoint(e.c);
    if (e.type === 'arc') {
      return {
        id: e.id, type: 'arc', centerPointId: e.c, center, radius: e.r,
        startAngleDeg: (e.startAngle * 180) / Math.PI, endAngleDeg: (e.endAngle * 180) / Math.PI,
      };
    }
    return { id: e.id, type: 'circle', centerPointId: e.c, center, radius: e.r };
  });
  const constraints = _sketch.constraints.map((c) => {
    const out = { id: c.id, type: c.type };
    ['line', 'a', 'b', 'circle', 'point', 'p1', 'p2'].forEach((k) => { if (c[k] !== undefined) out[k] = c[k]; });
    if (c.expr !== undefined) {
      out.expr = c.expr;
      try { out.value = _sketch.evalDim(c.expr); } catch (e) { out.value = null; }
    }
    return out;
  });
  return {
    mmPerPx: _sketch.mmPerPx,
    points: _sketch.points.map((p) => ({ id: p.id, ...scenePoint(p.id), fixed: isPointFixed(p.id) })),
    entities,
    walls: wallSummary(),
    openings: openingSummary(plan),
    rooms: roomSummary(plan),
    constraints,
    params: _sketch.params.map((p) => ({ name: p.name, expr: p.expr, value: scope[p.name] })),
    degreesOfFreedom: _sketch.degreesOfFreedom(),
    solve: { ok: _status.ok, maxResidual: _status.maxResidual },
  };
}

// --- existing plans ---

// Put a picture under the sketch, or take it away (null).
export function setScan(scan) {
  const before = _sketch.toJSON();
  _sketch.scan = scan;
  commit(before);
}

export function toggleScan() {
  if (_sketch.scan) setScan({ ..._sketch.scan, hidden: !_sketch.scan.hidden });
}

// Go on with another sketch, shown in `area` of the board, in one undo step.
export function replaceSketch(sketch, area) {
  const before = _sketch.toJSON();
  fit(sketch, area);
  _sketch = sketch;
  _selection = [];
  commit(before);
}

// --- persistence (boards) ---

export function getSketchJSON() {
  return _sketch.isEmpty() && !_sketch.params.length && !_sketch.scan ? null : _sketch.toJSON();
}

// Where the picture under the sketch goes, also before it has loaded.
export function scanBounds() {
  const { scan } = _sketch;
  if (!scan || scan.hidden) return null;
  const u = _sketch.mmPerPx || 1;
  return { left: scan.x / u, top: scan.y / u, width: scan.width / u, height: scan.height / u };
}

export function loadSketchJSON(data) {
  _sketch = data ? Sketch.fromJSON(data) : new Sketch();
  _selection = [];
  _status = { ok: true, maxResidual: 0 };
  if (!_sketch.isEmpty()) solve();
  render();
  emitChanged();
}

// --- init & drag wiring ---

export function initCad(canvas, opts = {}) {
  _canvas = canvas;
  if (opts.getMode) _getMode = opts.getMode;

  // Dragging point markers in Select mode — one marker, or a whole marquee of
  // them: each is pinned to where Fabric has moved it and the sketch re-solves
  // live, so the lines follow the markers instead of being left behind, while
  // constraints still win over the drag.
  canvas.on('mouse:down', (e) => {
    _dragMarkers = cadPointMarkers(e.target);
    _dragBefore = _dragMarkers.length ? _sketch.toJSON() : null;
  });

  canvas.on('object:moving', () => {
    if (!_dragMarkers.length) return;
    const pins = new Map();
    for (const marker of _dragMarkers) {
      const p = _sketch.point(marker._cad.id);
      if (p) pins.set(p.id, toSketch(markerScenePosition(marker)));
      else slideOpening(marker);
    }
    if (pins.size) solve(pins);
    syncFromModel(_dragMarkers);
  });

  canvas.on('object:modified', () => {
    if (!_dragMarkers.length || !_dragBefore) return;
    const before = _dragBefore;
    _dragBefore = null;
    _dragMarkers = [];
    commit(before);
  });

  window.addEventListener('keydown', (ev) => {
    if (_getMode() !== 'cad') return;
    const el = document.activeElement;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return;
    if (ev.key === 'Escape') {
      clearCadSelection();
    } else if ((ev.key === 'Delete' || ev.key === 'Backspace') && _selection.length) {
      ev.preventDefault();
      deleteCadSelection();
    }
  });

  // After ANY undo the sketch may have been restored — re-render to match.
  onAfterUndo(() => render());

  // Debug/test bridge (same spirit as window.canvas / window.solveEquation).
  window.cadDebug = { getSketch, getSolveStatus, getCadSelection };
}

// The CAD point markers a drag target covers: the object itself when a lone
// marker is grabbed, or every marker inside a multi-object selection. Markers
// whose point has since vanished from the model are filtered out.
function cadPointMarkers(target) {
  if (!target) return [];
  const candidates = target._cad
    ? [target]
    : (typeof target.getObjects === 'function' ? target.getObjects() : []);
  return candidates.filter(
    (o) => o._cad && ((o._cad.kind === 'point' && _sketch.point(o._cad.id))
      || (o._cad.kind === 'opening' && _sketch.opening(o._cad.id)))
  );
}

// Move an opening along its wall to where its dragged dot is.
function slideOpening(marker) {
  const o = _sketch.opening(marker._cad.id);
  const { walls, openings } = layout();
  const p = o && openings.find((q) => q.opening === o);
  if (!p) return;
  const { s } = alongWall(p.wall, toSketch(markerScenePosition(marker)));
  Object.assign(o, snapPlace(_sketch, walls, p.wall, p.width, s, o.id));
}

// A marker's centre in scene coordinates. Inside a multi-selection an object's
// own left/top are group-relative, so the full transform matrix is the only
// honest source — its translation is the centre (markers are centre-origin).
function markerScenePosition(marker) {
  const m = marker.calcTransformMatrix();
  return { x: m[4], y: m[5] };
}

// Live update of the rendering from the model during a drag. Objects are moved,
// not rebuilt: creating a few hundred Fabric objects on every pointer move is
// slower than solving the sketch. The markers being dragged are left alone —
// Fabric owns their position mid-transform. Releasing them renders from scratch.
function syncFromModel(draggedMarkers) {
  const dragged = new Set(draggedMarkers);
  const plan = layout();
  const inPlan = (o) => o._cad.kind === 'plan';
  historySuspend(() => {
    const rest = _fxObjects.filter((o) => !inPlan(o)).map((o) => (dragged.has(o) ? o : moveToModel(o, plan)));
    const old = _fxObjects.filter(inPlan);
    const at = _canvas.getObjects().indexOf(old[0] || rest[0]);
    old.forEach((o) => _canvas.remove(o));
    const next = planObjects(plan);
    if (next.length) _canvas.insertAt(at, ...next);
    _fxObjects = [...next, ...rest];
  });
  _canvas.requestRenderAll();
}

// Put `next` on the canvas in place of `o`.
function swap(o, next) {
  if (!next) return o;
  const at = _canvas.getObjects().indexOf(o);
  _canvas.remove(o);
  _canvas.insertAt(at, next);
  return next;
}

// Bring one rendered object to where the model now has it; returns the object, or
// its replacement (a path, as for arcs, has its geometry baked in).
function moveToModel(o, plan) {
  const { kind, id } = o._cad;
  if (kind === 'opening') {
    const p = plan.openings.find((q) => q.opening.id === id);
    if (p) { const at = openingCentre(p); o.set({ left: at.x, top: at.y }); }
  } else if (kind === 'point') {
    const p = scenePoint(id);
    o.set({ left: p.x, top: p.y });
  } else if (kind === 'dim') {
    const pos = dimLabelPosition(_sketch.constraint(id));
    if (pos) o.set({ left: pos.x, top: pos.y });
  } else {
    const e = _sketch.entity(id);
    if (e.type === 'line') {
      const a = scenePoint(e.p1);
      const b = scenePoint(e.p2);
      if (kind === 'glyph') o.set(glyphPosition(a, b));
      else o.set({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, strokeDashArray: lineDashes(plan, id) });
    } else {
      const ctr = scenePoint(e.c);
      if (e.type === 'arc') {
        return swap(o, arcObject(e, ctr, o.stroke));
      }
      o.set({ left: ctr.x, top: ctr.y, radius: Math.max(1, sceneRadius(e)) });
    }
  }
  o.setCoords();
  return o;
}
