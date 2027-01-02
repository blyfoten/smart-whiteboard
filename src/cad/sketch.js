// src/cad/sketch.js — the parametric 2D sketch model (no Fabric, no DOM).
//
// A Sketch is the CAD-mode source of truth: points, entities that reference
// them (lines by endpoint ids, circles/arcs by a centre id + radius), constraints,
// and named parameters. Fabric objects in cad-mode.js are just a rendering of
// this model; the solver (solver.js) mutates point coords / radii to satisfy
// the constraints. Kept pure so it can be unit-tested in Node.
//
// An arc is a circle's centre + radius plus a fixed start/end angle (radians,
// standard atan2 convention on this y-down canvas): { id, type:'arc', c, r,
// startAngle, endAngle }. The angles aren't solver variables — only the centre
// and radius move — so an arc behaves exactly like a circle for dragging,
// 'equal' and the 'radius' dimension (both accept a circle or an arc id).
//
// Constraint types and their references:
//   { type: 'horizontal',    line }
//   { type: 'vertical',      line }
//   { type: 'parallel',      a, b }            (two line ids)
//   { type: 'perpendicular', a, b }            (two line ids)
//   { type: 'equal',         a, b }            (two lines or two circles)
//   { type: 'pointOnLine',   point, line }
//   { type: 'fix',           point, x, y }
//   { type: 'distance',      p1, p2, expr }    (dimension; expr may use params)
//   { type: 'radius',        circle, expr }    (dimension)
//   { type: 'angle',         a, b, expr }      (dimension, degrees between lines)
//   { type: 'offset',        pairs, expr }     (dimension: a wall's thickness. Each
//                                               pair { point, line, side } keeps the
//                                               point that far from the line; side is
//                                               1 or -1. Made by offsetChain.)

// Units: coordinates, radii and lengths are millimetres once the sketch has a
// scale (`mmPerPx`, millimetres per board pixel). Freehand geometry has no real
// size, so a new sketch starts without one, in board pixels, and the first length
// dimension sets it: "this line is 3500" fixes how big everything else is. Boards
// saved before sketches had units load the same way.

// Walls, doors and windows, and room names are extras on top of the geometry; the
// solver does not know them. A line is a wall when it has `wall` (see walls.js),
// `openings` hang on such lines (see openings.js), and `rooms` holds the names given to
// rooms: { id, name, edges }, where edges says which walls the room is between.
// `scan` is the picture of an existing plan under the sketch: { src, x, y, width, height,
// hidden }, in sketch units. It is locked: only the scale and the view move it.

import { evaluateExpression, isLiteral } from './expr.js';
import { countFreedoms } from './solver.js';

// px on the screen: an end drawn this near an existing point joins it.
export const SNAP_MERGE = 14;

export const DIMENSION_TYPES = ['distance', 'radius', 'angle', 'offset'];

// --- offset geometry helpers (module-private; used by Sketch#offsetChain) ---

// Order a set of line entities into the single simple path they form: each
// interior point touched by exactly two of the given lines, at most two
// points touched by exactly one (an open chain's ends) or none (a closed
// loop). Returns { pointOrder, lineOrder, closed } or null if the ids branch
// (a T-junction), don't connect, or form more than one run.
function orderChain(lines) {
  const adj = new Map(); // point id -> [{ other, lineId }]
  const touch = (a, b, lineId) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ other: b, lineId });
  };
  lines.forEach((l) => { touch(l.p1, l.p2, l.id); touch(l.p2, l.p1, l.id); });

  for (const edges of adj.values()) {
    if (edges.length > 2) return null; // a T-junction — not a simple chain
  }
  const ends = [...adj.entries()].filter(([, edges]) => edges.length === 1).map(([id]) => id);
  let start;
  let closed;
  if (ends.length === 2) { start = ends[0]; closed = false; }
  else if (ends.length === 0) { start = lines[0].p1; closed = true; }
  else return null; // more than one open run

  const pointOrder = [start];
  const lineOrder = [];
  const usedLines = new Set();
  let current = start;
  for (let i = 0; i < lines.length; i++) {
    const next = (adj.get(current) || []).find((e) => !usedLines.has(e.lineId));
    if (!next) return null;
    usedLines.add(next.lineId);
    lineOrder.push(next.lineId);
    pointOrder.push(next.other);
    current = next.other;
  }
  if (usedLines.size !== lines.length) return null;
  if (closed) {
    if (pointOrder[pointOrder.length - 1] !== start) return null;
    pointOrder.pop(); // drop the duplicate closing point — addChain re-adds it
  }
  return { pointOrder, lineOrder, closed };
}

// Unit normal of a -> b, rotated 90° (canvas y-down: positive `distance`
// offsets to the right of travel).
function unitNormal(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: -dy / len, y: dx / len };
}

// Intersection of infinite lines p1+t*d1 and p2+s*d2, or null if parallel.
function rayIntersect(p1, d1, p2, d2) {
  const denom = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((p2.x - p1.x) * d2.y - (p2.y - p1.y) * d2.x) / denom;
  return { x: p1.x + t * d1.x, y: p1.y + t * d1.y };
}

export class Sketch {
  constructor() {
    this.points = [];       // { id, x, y }
    this.entities = [];     // { id, type:'line', p1, p2 } | { id, type:'circle', c, r }
    this.constraints = [];  // see table above
    this.openings = [];     // doors and windows, see openings.js
    this.rooms = [];        // names of rooms, see walls.js
    this.scan = null;       // the picture under the sketch; replaced, never changed
    this.params = [];       // { name, expr } — ordered, later ones may use earlier
    this.mmPerPx = null;    // null: no real size yet, coordinates are board pixels
    this._nextId = 1;
  }

  _id(prefix) {
    return `${prefix}${this._nextId++}`;
  }

  // --- lookup ---

  point(id) { return this.points.find((p) => p.id === id) || null; }
  entity(id) { return this.entities.find((e) => e.id === id) || null; }
  opening(id) { return this.openings.find((o) => o.id === id) || null; }
  constraint(id) { return this.constraints.find((c) => c.id === id) || null; }
  lines() { return this.entities.filter((e) => e.type === 'line'); }
  circles() { return this.entities.filter((e) => e.type === 'circle'); }
  arcs() { return this.entities.filter((e) => e.type === 'arc'); }
  // Entities with a radius variable — circles and arcs alike.
  radiused() { return this.entities.filter((e) => e.type === 'circle' || e.type === 'arc'); }

  // --- construction ---

  addPoint(x, y) {
    const p = { id: this._id('p'), x, y };
    this.points.push(p);
    return p;
  }

  // Reuse an existing point within `tol` of (x, y), else create one. This is
  // how recognized strokes pick up coincidence with what's already sketched.
  findOrAddPoint(x, y, tol = 0) {
    if (tol > 0) {
      const near = this.findPointNear(x, y, tol);
      if (near) return near;
    }
    return this.addPoint(x, y);
  }

  findPointNear(x, y, tol) {
    let best = null;
    let bestD = tol;
    for (const p of this.points) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d <= bestD) { best = p; bestD = d; }
    }
    return best;
  }

  addLine(p1, p2) {
    const e = { id: this._id('l'), type: 'line', p1, p2 };
    this.entities.push(e);
    return e;
  }

  addCircle(cx, cy, r) {
    const c = this.addPoint(cx, cy);
    const e = { id: this._id('c'), type: 'circle', c: c.id, r };
    this.entities.push(e);
    return e;
  }

  addArc(cx, cy, r, startAngle, endAngle) {
    const c = this.addPoint(cx, cy);
    const e = { id: this._id('a'), type: 'arc', c: c.id, r, startAngle, endAngle };
    this.entities.push(e);
    return e;
  }

  // A connected run of vertices -> shared points + line segments. `closed` adds
  // the wrap-around segment. Returns { points, lines } (model objects, in order).
  addChain(vertices, closed, tol = 0) {
    const pts = vertices.map((v) => this.findOrAddPoint(v.x, v.y, tol));
    const lines = [];
    for (let i = 1; i < pts.length; i++) {
      if (pts[i - 1].id !== pts[i].id) lines.push(this.addLine(pts[i - 1].id, pts[i].id));
    }
    if (closed && pts.length > 2 && pts[0].id !== pts[pts.length - 1].id) {
      lines.push(this.addLine(pts[pts.length - 1].id, pts[0].id));
    }
    return { points: pts, lines };
  }

  addConstraint(c) {
    const con = { id: this._id('k'), ...c };
    this.constraints.push(con);
    return con;
  }

  addOpening(o) {
    const opening = { id: this._id('o'), ...o };
    this.openings.push(opening);
    return opening;
  }

  removeOpening(id) {
    this.openings = this.openings.filter((o) => o.id !== id);
  }

  // Make a line a plain line again. Its doors and windows go with the wall.
  removeWall(lineId) {
    const line = this.entity(lineId);
    if (line) delete line.wall;
    this.openings = this.openings.filter((o) => o.line !== lineId);
  }

  removeConstraint(id) {
    this.constraints = this.constraints.filter((c) => c.id !== id);
  }

  // Remove an entity, any constraints referencing it, and any points left
  // unreferenced by other entities (plus those points' own constraints).
  removeEntity(id) {
    const ent = this.entity(id);
    if (!ent) return;
    this.entities = this.entities.filter((e) => e.id !== id);
    this.openings = this.openings.filter((o) => o.line !== id);
    if (!this.entities.length && !this.scan) this.mmPerPx = null; // nothing left that has a size
    this.constraints = this.constraints.filter((c) => !this._refsEntity(c, ent));
    this._dropOffsetPairs((q) => q.line !== id);
    const used = new Set();
    this.entities.forEach((e) => this._entityPointIds(e).forEach((pid) => used.add(pid)));
    const dropped = this.points.filter((p) => !used.has(p.id)).map((p) => p.id);
    if (dropped.length) {
      this.points = this.points.filter((p) => used.has(p.id));
      this.constraints = this.constraints.filter(
        (c) => !dropped.includes(c.point) && !dropped.includes(c.p1) && !dropped.includes(c.p2)
      );
      this._dropOffsetPairs((q) => !dropped.includes(q.point));
    }
  }

  // Keep only the offset pairs that pass; an offset with none left goes too.
  // (Undo snapshots share the pair objects, so they are replaced, never edited.)
  _dropOffsetPairs(keep) {
    this.constraints.forEach((c) => { if (c.pairs) c.pairs = c.pairs.filter(keep); });
    this.constraints = this.constraints.filter((c) => !c.pairs || c.pairs.length);
  }

  _entityPointIds(e) {
    return e.type === 'line' ? [e.p1, e.p2] : [e.c];
  }

  _refsEntity(c, ent) {
    const eid = ent.id;
    if (c.line === eid || c.a === eid || c.b === eid || c.circle === eid) return true;
    // Constraints on the entity's own points fall away only if the point does
    // (handled by the unreferenced-point sweep in removeEntity).
    return false;
  }

  // Merge point `dropId` into `keepId` (coincidence by sharing). Every entity
  // and constraint reference is rewritten; degenerate results (a line whose two
  // ends became the same point, duplicate constraints) are dropped.
  mergePoints(keepId, dropId) {
    if (keepId === dropId || !this.point(keepId) || !this.point(dropId)) return false;
    this.points = this.points.filter((p) => p.id !== dropId);
    this.entities.forEach((e) => {
      if (e.p1 === dropId) e.p1 = keepId;
      if (e.p2 === dropId) e.p2 = keepId;
      if (e.c === dropId) e.c = keepId;
    });
    this.entities = this.entities.filter((e) => !(e.type === 'line' && e.p1 === e.p2));
    this.constraints.forEach((c) => {
      if (c.point === dropId) c.point = keepId;
      if (c.p1 === dropId) c.p1 = keepId;
      if (c.p2 === dropId) c.p2 = keepId;
      if (c.pairs) c.pairs = c.pairs.map((q) => (q.point === dropId ? { ...q, point: keepId } : q));
    });
    this.constraints = this.constraints.filter(
      (c) => !(c.type === 'distance' && c.p1 === c.p2)
    );
    // Sweep entities whose ids vanished (a collapsed line) out of constraints.
    const ids = new Set(this.entities.map((e) => e.id));
    this._dropOffsetPairs((q) => ids.has(q.line));
    this.openings = this.openings.filter((o) => ids.has(o.line));
    this.constraints = this.constraints.filter((c) => {
      for (const key of ['line', 'a', 'b', 'circle']) {
        if (c[key] !== undefined && !ids.has(c[key])) return false;
      }
      return true;
    });
    return true;
  }

  // Parallel-copy an existing, connected run of lines at perpendicular
  // `distance` (signed — negative flips to the other side) — the CAD "offset"
  // tool: draw a wall/panel centreline once, offset it for the other face.
  // Corners are mitred by intersecting the neighbouring offset (infinite)
  // lines, matching the true offset-polygon shape. An open chain also gets a
  // cap line squarely closing each end. One 'offset' dimension (`expr`, the
  // distance as a number or a parameter expression) plus 'parallel' constraints
  // hold the whole copy at that distance through later edits.
  // Returns { lines, points, caps, offset, closed } (new model objects), or null
  // if `lineIds` isn't a single simple chain of existing lines.
  offsetChain(lineIds, distance, expr = String(Math.abs(distance))) {
    const srcLines = lineIds.map((id) => this.entity(id));
    if (!srcLines.length || srcLines.some((l) => !l || l.type !== 'line')) return null;
    const order = orderChain(srcLines);
    if (!order) return null;
    const { pointOrder, lineOrder, closed } = order;

    const verts = pointOrder.map((id) => this.point(id));
    if (verts.some((v) => !v)) return null;
    const n = verts.length;
    const segCount = closed ? n : n - 1;
    const segNormal = [];
    for (let i = 0; i < segCount; i++) {
      segNormal.push(unitNormal(verts[i], verts[(i + 1) % n]));
    }

    const offsetPts = verts.map((v, i) => {
      const prevSeg = closed ? (i - 1 + segCount) % segCount : i - 1;
      const nextSeg = closed ? i % segCount : i;
      const hasPrev = prevSeg >= 0 && prevSeg < segCount;
      const hasNext = nextSeg >= 0 && nextSeg < segCount;
      if (hasPrev && hasNext) {
        const before = verts[(i - 1 + n) % n];
        const after = verts[(i + 1) % n];
        const pA = { x: v.x + segNormal[prevSeg].x * distance, y: v.y + segNormal[prevSeg].y * distance };
        const pB = { x: v.x + segNormal[nextSeg].x * distance, y: v.y + segNormal[nextSeg].y * distance };
        const hit = rayIntersect(
          pA, { x: v.x - before.x, y: v.y - before.y },
          pB, { x: after.x - v.x, y: after.y - v.y }
        );
        return hit || { x: (pA.x + pB.x) / 2, y: (pA.y + pB.y) / 2 };
      }
      const nrm = hasNext ? segNormal[nextSeg] : segNormal[prevSeg];
      return { x: v.x + nrm.x * distance, y: v.y + nrm.y * distance };
    });

    const { points: newPoints, lines: newLines } = this.addChain(offsetPts, closed, 0);
    const pairs = lineOrder.map((srcId, i) => {
      this.addConstraint({ type: 'parallel', a: srcId, b: newLines[i].id });
      // The new face lies to the right of travel for a positive distance; the
      // source line may itself run against the direction of travel.
      const along = this.entity(srcId).p1 === pointOrder[i] ? -1 : 1;
      return { point: newPoints[i].id, line: srcId, side: along * Math.sign(distance) };
    });
    const offset = this.addConstraint({ type: 'offset', pairs, expr });

    const caps = [];
    if (!closed) {
      const capEnds = [
        [pointOrder[0], newPoints[0].id, lineOrder[0]],
        [pointOrder[pointOrder.length - 1], newPoints[newPoints.length - 1].id, lineOrder[lineOrder.length - 1]],
      ];
      capEnds.forEach(([a, b, along]) => {
        const cap = this.addLine(a, b);
        caps.push(cap);
        this.addConstraint({ type: 'perpendicular', a: along, b: cap.id });
      });
    }

    return { lines: newLines, points: newPoints, caps, offset, closed };
  }

  // The sign offsetChain's distance needs to put the copy on the outer side of
  // the chain (an open one is judged as if its ends were joined, so a room with a
  // door opening has an outside). 0 when it encloses nothing or isn't one chain.
  outerSide(lineIds) {
    const lines = lineIds.map((id) => this.entity(id));
    if (!lines.length || lines.some((l) => !l || l.type !== 'line')) return 0;
    const order = orderChain(lines);
    if (!order) return 0;
    const v = order.pointOrder.map((id) => this.point(id));
    let area = 0;
    v.forEach((p, i) => { const q = v[(i + 1) % v.length]; area += p.x * q.y - q.x * p.y; });
    return -Math.sign(area);
  }

  // --- scale ---

  // Give a sketch without a scale its real size. Nothing moves on the board:
  // coordinates go from pixels to millimetres. Length dimensions from before
  // sketches had units were in pixels, so they are converted along with them.
  setScale(mmPerPx) {
    if (this.mmPerPx || !(mmPerPx > 0) || !Number.isFinite(mmPerPx)) return false;
    this.points.forEach((p) => { p.x *= mmPerPx; p.y *= mmPerPx; });
    this.radiused().forEach((e) => { e.r *= mmPerPx; });
    if (this.scan) {
      const { x, y, width, height } = this.scan;
      this.scan = { ...this.scan, x: x * mmPerPx, y: y * mmPerPx, width: width * mmPerPx, height: height * mmPerPx };
    }
    const factor = Number(mmPerPx.toPrecision(9));
    this.constraints.forEach((c) => {
      if (c.type === 'fix') {
        c.x *= mmPerPx;
        c.y *= mmPerPx;
      } else if (c.type !== 'angle' && c.expr !== undefined) {
        c.expr = isLiteral(c.expr)
          ? String(Number((evaluateExpression(c.expr) * mmPerPx).toFixed(3)))
          : `(${c.expr}) * ${factor}`; // keeps the link to its parameters
      }
    });
    this.mmPerPx = mmPerPx;
    return true;
  }

  // Show the sketch at another scale and place: nothing's real size changes, only
  // how many pixels a millimetre takes and where the drawing sits.
  setView(mmPerPx, dx, dy) {
    this.mmPerPx = mmPerPx;
    this.points.forEach((p) => { p.x += dx; p.y += dy; });
    if (this.scan) this.scan = { ...this.scan, x: this.scan.x + dx, y: this.scan.y + dy };
    this.constraints.forEach((c) => { if (c.type === 'fix') { c.x += dx; c.y += dy; } });
  }

  // --- parameters ---

  setParam(name, expr) {
    const existing = this.params.find((p) => p.name === name);
    if (existing) existing.expr = String(expr);
    else this.params.push({ name, expr: String(expr) });
  }

  removeParam(name) {
    this.params = this.params.filter((p) => p.name !== name);
  }

  // Evaluate all parameters in order into a plain { name: value } scope.
  // A parameter whose expression fails evaluates to NaN (callers surface it).
  paramScope() {
    const scope = {};
    for (const p of this.params) {
      try {
        scope[p.name] = evaluateExpression(p.expr, scope);
      } catch (e) {
        scope[p.name] = NaN;
      }
    }
    return scope;
  }

  // Evaluate a dimension expression against the current parameter scope.
  evalDim(expr, scope = this.paramScope()) {
    return evaluateExpression(expr, scope);
  }

  // --- queries ---

  lineLength(line) {
    const a = this.point(line.p1);
    const b = this.point(line.p2);
    return a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
  }

  // Degrees of freedom left (see countFreedoms). Never negative: whether the
  // constraints contradict each other is the solver's residual to tell.
  degreesOfFreedom() {
    return countFreedoms(this);
  }

  isEmpty() {
    return this.entities.length === 0 && this.points.length === 0;
  }

  // --- (de)serialization for board persistence and undo snapshots ---

  toJSON() {
    return {
      points: this.points.map((p) => ({ ...p })),
      entities: this.entities.map((e) => ({ ...e })),
      constraints: this.constraints.map((c) => ({ ...c })),
      openings: this.openings.map((o) => ({ ...o })),
      rooms: this.rooms.map((r) => ({ ...r })),
      ...(this.scan ? { scan: this.scan } : {}),
      params: this.params.map((p) => ({ ...p })),
      mmPerPx: this.mmPerPx,
      nextId: this._nextId,
    };
  }

  static fromJSON(data) {
    const s = new Sketch();
    if (!data || typeof data !== 'object') return s;
    s.points = (data.points || []).map((p) => ({ ...p }));
    s.entities = (data.entities || []).map((e) => ({ ...e }));
    s.constraints = (data.constraints || []).map((c) => ({ ...c }));
    s.openings = (data.openings || []).map((o) => ({ ...o }));
    s.rooms = (data.rooms || []).map((r) => ({ ...r }));
    s.scan = data.scan && data.scan.src ? data.scan : null;
    s.params = (data.params || []).map((p) => ({ ...p }));
    s.mmPerPx = data.mmPerPx > 0 && Number.isFinite(data.mmPerPx) ? data.mmPerPx : null;
    s._nextId = data.nextId || 1;
    return s;
  }
}
