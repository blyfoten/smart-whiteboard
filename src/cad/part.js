// src/cad/part.js — the sketch's outlines as a flat part: what to extrude, and how far.
//
// Pure, like sketch.js. The server gives the result to SolidCraft (part-routes.js), which is
// strict where a hand-drawn sketch is not: outlines have to meet exactly, and an outline that
// does not is left out without a word when another one is closed. So ends that are meant to
// meet are put together here, and one that meets nothing is an error.

import { SNAP_MERGE } from './sketch.js';

// The parameter that holds how thick the part is. A parameter is saved with the board, can be
// undone, and can be used by, or follow, other dimensions.
export const THICKNESS = 'thickness';

const SAME = 1e-7; // mm; SolidCraft joins points this close
const SOLVED = 0.05; // px: how far off a point held on a line can be after a solve

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// The point on line a-b nearest to p, or null if that is past its ends.
function onLine(p, { a, b }) {
  const v = { x: b.x - a.x, y: b.y - a.y };
  const t = ((p.x - a.x) * v.x + (p.y - a.y) * v.y) / (v.x * v.x + v.y * v.y);
  return t > 0 && t < 1 ? { x: a.x + t * v.x, y: a.y + t * v.y } : null;
}

const nearest = (p, spots, tol) => spots
  .filter((q) => q && dist(p, q) <= tol)
  .sort((q, r) => dist(p, q) - dist(p, r))[0];

// { thickness, lines: [[a, b]], circles: [{ c, r }], arcs: [[start, through, end]] } in mm with
// y up, or { error }.
export function partOf(sketch) {
  const free = sketch.entities.filter((e) => !e.wall);
  if (!free.length) return { error: sketch.isEmpty() ? 'Draw the outline of the part first.' : 'There are only walls. Use 3D for those, or draw the outline of a part.' };
  const px = sketch.mmPerPx;
  if (!px) return { error: 'The sketch has no scale yet. Dimension one length you know first.' };
  const thickness = sketch.paramScope()[THICKNESS];
  if (!(thickness > 0)) return { error: 'Say how thick the part is.' };

  const at = (id) => { const { x, y } = sketch.point(id); return { x, y }; };
  const lines = free.filter((e) => e.type === 'line').map((e) => ({ a: at(e.p1), b: at(e.p2) })).filter((l) => dist(l.a, l.b) > SAME);

  // Ends held on another line, off by what the solver leaves.
  lines.forEach((l) => ['a', 'b'].forEach((end) => {
    const others = lines.filter((o) => o !== l);
    if (others.some((o) => dist(o.a, l[end]) <= SAME || dist(o.b, l[end]) <= SAME)) return;
    l[end] = nearest(l[end], others.map((o) => onLine(l[end], o)), SOLVED * px) || l[end];
  }));

  // An arc has no end points in the sketch, so nothing can hold them to the lines they were
  // drawn to. Within the reach that joins drawn lines they are moved there; the middle stays.
  const spots = lines.flatMap((l) => [l.a, l.b]);
  const arcs = free.filter((e) => e.type === 'arc').map((e) => {
    const c = at(e.c);
    const on = (w) => ({ x: c.x + e.r * Math.cos(w), y: c.y + e.r * Math.sin(w) });
    const sweep = e.endAngle - e.startAngle;
    const reach = Math.min(SNAP_MERGE * px, e.r / 2);
    const put = (p) => {
      const q = nearest(p, spots, reach) || nearest(p, lines.map((l) => onLine(p, l)), reach) || p;
      spots.push(q);
      return q;
    };
    return { a: put(on(e.startAngle)), m: on(e.startAngle + sweep / 2), b: put(on(e.endAngle)) };
  });
  if (arcs.some((e) => dist(e.a, e.b) <= SAME)) return { error: 'An arc is too short, or goes all the way round. Draw a circle instead.' };

  const curves = [...lines, ...arcs];
  const open = curves.flatMap((e) => [e.a, e.b].filter((p) => !curves.some((o) => o !== e
    && (dist(o.a, p) <= SAME || dist(o.b, p) <= SAME)) && !lines.some((l) => {
    const q = l !== e && onLine(p, l);
    return q && dist(p, q) <= SAME;
  })));
  if (open.length) {
    return { error: `The outline is not closed: ${open.length === 1 ? 'one end meets' : `${open.length} ends meet`} no other line. Join them, or delete what should not be there.` };
  }

  const out = (p) => [p.x, -p.y];
  return {
    thickness,
    lines: lines.map((l) => [out(l.a), out(l.b)]),
    circles: free.filter((e) => e.type === 'circle').map((e) => ({ c: out(at(e.c)), r: e.r })),
    arcs: arcs.map((e) => [out(e.a), out(e.m), out(e.b)]),
  };
}
