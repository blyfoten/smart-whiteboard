// src/connectors.js — lines and arrows that join two shapes.
//
// A connector stores which shapes it joins (`_connect`: { from, to, labelId? },
// by their persistent `id`) and its points are worked out from their outlines, so
// it always meets both edges and is redrawn when either shape moves. Edge anchors
// (modes.js) pin one vertex to one spot instead; those are for freehand lines.

import { Point } from 'fabric';
import { buildPoly, withArrowhead } from './shapes.js';
import { shapeSegments } from './edge-snap.js';
import { onAfterUndo } from './history.js';

const GAP = 3; // px between a connector's end and the outline it meets

export function persistentId(o) {
  if (!o.id) o.id = `o-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  return o.id;
}

const byId = (canvas, id) => canvas.getObjects().find((o) => o.id === id) || null;

function outline(o) {
  const segments = shapeSegments(o);
  if (segments.length) return segments;
  const r = o.getBoundingRect(); // text, images, ink
  const c = [[r.left, r.top], [r.left + r.width, r.top], [r.left + r.width, r.top + r.height], [r.left, r.top + r.height]]
    .map(([x, y]) => ({ x, y }));
  return c.map((p, i) => [p, c[(i + 1) % 4]]);
}

// Where the ray from `from` (inside the shape) towards `to` leaves the outline.
function exitPoint(o, from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  let far = 0;
  for (const [a, b] of outline(o)) {
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const det = dx * ey - dy * ex;
    if (Math.abs(det) < 1e-9) continue;
    const t = ((a.x - from.x) * ey - (a.y - from.y) * ex) / det; // along the ray
    const s = ((a.x - from.x) * dy - (a.y - from.y) * dx) / det; // along the edge
    if (t > far && s >= -1e-6 && s <= 1 + 1e-6) far = t;
  }
  const d = far + GAP / len;
  return { x: from.x + dx * d, y: from.y + dy * d };
}

// The two ends of a connector. Shapes that face each other are joined straight
// across or straight down; others along the line between their centres.
function endpoints(from, to) {
  const a = from.getCenterPoint();
  const b = to.getCenterPoint();
  const ra = from.getBoundingRect();
  const rb = to.getBoundingRect();
  const shared = (loA, hiA, loB, hiB, midA, midB) => {
    const lo = Math.max(loA, loB);
    const hi = Math.min(hiA, hiB);
    const mid = (midA + midB) / 2;
    // only when it still leaves both shapes near their middle
    const near = Math.min(hiA - loA, hiB - loB) * 0.25;
    return lo < mid && mid < hi && Math.abs(midA - midB) / 2 <= near ? mid : null;
  };
  const [p, q] = [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
  if (Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)) {
    const y = shared(ra.top, ra.top + ra.height, rb.top, rb.top + rb.height, a.y, b.y);
    if (y !== null) p.y = q.y = y;
  } else {
    const x = shared(ra.left, ra.left + ra.width, rb.left, rb.left + rb.width, a.x, b.x);
    if (x !== null) p.x = q.x = x;
  }
  return [exitPoint(from, p, q), exitPoint(to, q, p)];
}

// A label sits beside the middle of its line, clear of the stroke.
export function placeLineLabel(text, a, b) {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  let nx = (b.y - a.y) / len;
  let ny = -(b.x - a.x) / len;
  if (ny > 0 || (ny === 0 && nx < 0)) { nx = -nx; ny = -ny; } // above the line, or right of a vertical one
  const reach = (Math.abs(nx) * text.width + Math.abs(ny) * text.height) / 2 + 6;
  text.set({
    left: (a.x + b.x) / 2 + nx * reach - text.width / 2,
    top: (a.y + b.y) / 2 + ny * reach - text.height / 2,
  });
  text.setCoords();
}

// Rebuild an arrow's head (its last three points) from the end of its shaft.
// For an arrow that is not on the board yet: its points are scene points.
export function aimHead(poly) {
  withArrowhead(poly.points.slice(0, -3)).forEach((p, i) => { poly.points[i] = new Point(p.x, p.y); });
}

export function buildConnector(from, to, style, arrow) {
  const ends = endpoints(from, to);
  const poly = buildPoly(arrow ? withArrowhead(ends) : ends, style, false);
  poly.set({ _isShape: true });
  poly._arrowEnd = arrow;
  poly._connect = { from: persistentId(from), to: persistentId(to) };
  return { poly, ends };
}

function refresh(canvas, poly) {
  const from = byId(canvas, poly._connect.from);
  const to = byId(canvas, poly._connect.to);
  if (!from || !to || poly.group) return; // selected together: all of it moves as one
  const ends = endpoints(from, to);
  poly.points = (poly._arrowEnd ? withArrowhead(ends) : ends).map((p) => new Point(p.x, p.y));
  poly.set({ scaleX: 1, scaleY: 1, angle: 0 });
  poly.setBoundingBox(true);
  poly.setCoords();
  const label = poly._connect.labelId && byId(canvas, poly._connect.labelId);
  if (label && !label.group) placeLineLabel(label, ends[0], ends[1]);
}

export function refreshConnectors(canvas) {
  const all = canvas.getObjects().filter((o) => o._connect);
  all.forEach((poly) => refresh(canvas, poly));
  if (all.length) canvas.requestRenderAll();
}

// The line's first and last point in scene coordinates (an arrow's is its tip).
export function lineEnds(o) {
  const m = o.calcTransformMatrix();
  const at = (x, y) => new Point(x, y).transform(m);
  if (o.type === 'line') {
    const p = o.calcLinePoints();
    return [at(p.x1, p.y1), at(p.x2, p.y2)];
  }
  if (o.type !== 'polyline') return null;
  const n = o.points.length;
  const last = o._arrowEnd && n > 4 ? n - 4 : n - 1; // [..., tip, wing, tip, wing]
  return [o.points[0], o.points[last]].map((p) => at(p.x - o.pathOffset.x, p.y - o.pathOffset.y));
}

export function initConnectors(canvas) {
  const update = () => refreshConnectors(canvas);
  canvas.on('object:moving', update);
  canvas.on('object:scaling', update);
  canvas.on('object:rotating', update);
  canvas.on('object:modified', (e) => {
    // Pulling an end of a connector by hand takes it off its shapes.
    const o = e && e.target;
    const corner = e && e.transform && e.transform.corner;
    if (o && o._connect && corner && o.controls && o.controls[corner]) delete o._connect;
    update();
  });
  onAfterUndo(update);
}
