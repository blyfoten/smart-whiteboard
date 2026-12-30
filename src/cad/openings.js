// src/cad/openings.js — doors and windows in walls (pure: no Fabric, no DOM).
//
// An opening belongs to a wall's line and says how far it is from one of its ends, so
// it follows the wall wherever that goes:
//   { id, line, kind, width: expr, from: 'p1' | 'p2' | 'mid', gap: expr, hinge, swing }
// `gap` is from that end of the line to the nearest edge of the opening; 'mid' keeps it
// in the middle. For doors, `hinge` is the end of the line the hinges are nearest to, and
// `swing` 1 or -1 the side it opens to, along the wall's normal n (see walls.js).
//
// "s" below is a place along the line in mm, counted from p1.

export const KINDS = {
  door: { label: 'Door', icon: 'door', width: 900 },
  window: { label: 'Window', icon: 'window', width: 1200 },
  sliding_door: { label: 'Sliding door', icon: 'door', width: 1800 },
  garage_door: { label: 'Garage door', icon: 'garage', width: 2400 },
  opening: { label: 'Opening', icon: 'opening', width: 900 },
};
export const MIN_WIDTH = 100;
export const MAX_WIDTH = 10000;
const SLACK = 0.5; // mm

const at = (w, s, d) => ({ x: w.start.x + w.u.x * s + w.n.x * d, y: w.start.y + w.u.y * s + w.n.y * d });

// Where point p is along wall w, and how far from the wall's middle.
export function alongWall(w, p) {
  const v = { x: p.x - w.start.x, y: p.y - w.start.y };
  return { s: v.x * w.u.x + v.y * w.u.y, d: v.x * w.n.x + v.y * w.n.y - w.middle };
}

// The part of a polygon ([{ s, d }]) on one side of d = limit.
function clip(ring, limit, sign) {
  const inside = (p) => sign * (p.d - limit) <= 0;
  return ring.flatMap((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const cut = () => ({ s: p.s + ((q.s - p.s) * (limit - p.d)) / (q.d - p.d), d: limit });
    return [...(inside(p) ? [p] : []), ...(inside(p) !== inside(q) ? [cut()] : [])];
  });
}

// The stretches [from, to] of wall w where nothing else is: other walls that meet it, and
// the intervals in `taken`.
function freeSpans(w, walls, taken = []) {
  const [a, b, c, d] = w.shape.map((p) => alongWall(w, p).s);
  const busy = [...taken];
  for (const o of walls) {
    if (o === w || Math.abs(o.u.x * w.u.y - o.u.y * w.u.x) < 0.02) continue;
    const half = w.thickness / 2 - 1;
    const part = clip(clip(o.shape.map((p) => alongWall(w, p)), half, 1), -half, -1).map((p) => p.s);
    if (part.length) busy.push([Math.min(...part), Math.max(...part)]);
  }
  let spans = [[Math.max(a, d), Math.min(b, c)]];
  busy.forEach(([from, to]) => {
    spans = spans.flatMap(([x, y]) => (to <= x || from >= y ? [[x, y]] : [[x, from], [to, y]]));
  });
  return spans.filter(([x, y]) => y > x);
}

function evaluate(sketch, expr, scope) {
  try {
    const v = sketch.evalDim(expr, scope);
    return Number.isFinite(v) ? v : null;
  } catch (e) {
    return null;
  }
}

// Every opening whose wall exists, with where it is now: { opening, wall, s (its middle),
// width, fits, box (its four corners) }. fits is false when the wall has become too short
// for it, or another wall or opening is in its place.
export function openingsOf(sketch, walls) {
  const scope = sketch.paramScope();
  const taken = new Map();
  return sketch.openings.map((o) => {
    const wall = walls.find((w) => w.id === o.line);
    if (!wall) return null;
    const value = evaluate(sketch, o.width, scope);
    const gap = o.from === 'mid' ? 0 : evaluate(sketch, o.gap, scope);
    const width = value > 0 ? value : KINDS[o.kind].width;
    const s = o.from === 'mid' || gap === null ? wall.length / 2
      : o.from === 'p1' ? gap + width / 2 : wall.length - gap - width / 2;
    const others = taken.get(o.line) || [];
    const [x, y] = [s - width / 2, s + width / 2];
    const fits = value >= MIN_WIDTH && value <= MAX_WIDTH && gap !== null
      && freeSpans(wall, walls, others).some(([from, to]) => x >= from - SLACK && y <= to + SLACK);
    taken.set(o.line, [...others, [x, y]]);
    const half = wall.thickness / 2;
    const box = [[x, -half], [y, -half], [y, half], [x, half]].map(([t, d]) => at(wall, t, wall.middle + d));
    return { opening: o, wall, s, width, fits, box };
  }).filter(Boolean);
}

// The place nearest to s in `wall` where an opening of this width fits, or null. Without
// s: the middle of the longest free stretch. `except` is an opening that is being moved.
export function placeFor(sketch, walls, wall, width, s = null, except = null) {
  const taken = openingsOf(sketch, walls).filter((p) => p.wall === wall && p.opening.id !== except)
    .map((p) => [p.s - p.width / 2, p.s + p.width / 2]);
  const spans = freeSpans(wall, walls, taken).filter(([x, y]) => y - x >= width - SLACK);
  if (!spans.length) return null;
  if (s === null) {
    const [x, y] = spans.reduce((best, q) => (q[1] - q[0] > best[1] - best[0] ? q : best));
    return (x + y) / 2;
  }
  const near = spans.map(([x, y]) => Math.max(x + width / 2, Math.min(s, y - width / 2)));
  return near.reduce((best, q) => (Math.abs(q - s) < Math.abs(best - s) ? q : best));
}

// `from` and `gap` for an opening with its middle at s: from the nearer end of the line.
export function anchorAt(wall, s, width, from = s <= wall.length / 2 ? 'p1' : 'p2') {
  const gap = from === 'p1' ? s - width / 2 : wall.length - s - width / 2;
  return { from, gap: String(Number(gap.toFixed(1))) };
}

// The lines to draw for an opening as laid out by openingsOf: polylines in sketch coordinates.
export function symbolOf({ opening: o, wall: w, s, width }) {
  const half = w.thickness / 2;
  const [x, y] = [s - width / 2, s + width / 2];
  const line = (...pts) => pts.map(([t, d]) => at(w, t, w.middle + d));
  const jambs = [line([x, -half], [x, half]), line([y, -half], [y, half])];
  if (o.kind === 'door') {
    const [hinge, other] = o.hinge === 'p2' ? [y, x] : [x, y];
    const turn = Array.from({ length: 13 }, (_, i) => (i * Math.PI) / 24);
    const swing = turn.map((v) => [hinge + (other - hinge) * Math.sin(v), o.swing * (half + width * Math.cos(v))]);
    return [...jambs, line([hinge, o.swing * half], ...swing)];
  }
  const faces = [line([x, -half], [y, -half]), line([x, half], [y, half])];
  const across = (d, from = x, to = y) => line([from, d * half], [to, d * half]);
  if (o.kind === 'window') return [...jambs, ...faces, across(-0.15), across(0.15)];
  if (o.kind === 'sliding_door') return [...jambs, ...faces, across(0.25, x, s + width * 0.05), across(-0.25, s - width * 0.05, y)];
  if (o.kind === 'garage_door') return [...jambs, across(0)];
  return jambs;
}

// Where to put an opening whose middle should be near s: { from, gap } with a round
// distance where that fits, or null when the wall has no room for it.
export function snapPlace(sketch, walls, wall, width, s, except = null) {
  const near = placeFor(sketch, walls, wall, width, s, except);
  if (near === null) return null;
  const { from, gap } = anchorAt(wall, near, width);
  const round = Math.round(Number(gap) / 10) * 10;
  const there = from === 'p1' ? round + width / 2 : wall.length - round - width / 2;
  const fits = Math.abs(placeFor(sketch, walls, wall, width, there, except) - there) <= SLACK;
  return { from, gap: fits ? String(round) : gap };
}
