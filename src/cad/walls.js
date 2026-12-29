// src/cad/walls.js — walls made from sketch lines (pure: no Fabric, no DOM).
//
// A line becomes a wall by carrying `wall: { expr, side? }`: the thickness (mm, or a
// parameter expression) and on which side of the line the wall stands. Everything
// else — centre lines, corners, which walls are outer walls — is worked out here
// from the lines, so it can never disagree with them.
//
// Without a side, an outer wall stands outside its line and any other wall stands in
// the middle of it. So the lines go round the inside of the building, and a room that
// is dimensioned as 4 m is 4 m between the walls. `side` 1 or -1 puts the wall to
// one side of the line (1: along the normal of p1 -> p2, see `normal`), 0 on it.

export const OUTER_WALL = 200; // mm, for lines around the outside
export const INNER_WALL = 100;
const TOUCH = 1; // mm: closer than this is the same point
const PARALLEL = 0.02; // sine of the angle
const DOORWAY = 3000; // mm: a gap up to this long in a wall is an opening, not its end
const REACH = 4; // how many wall thicknesses a sharp corner may stick out

const add = (p, v, k = 1) => ({ x: p.x + v.x * k, y: p.y + v.y * k });
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a, b) => a.x * b.x + a.y * b.y;
const cross = (a, b) => a.x * b.y - a.y * b.x;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const normal = (u) => ({ x: -u.y, y: u.x });

// Where the line through p along u crosses the one through q along v.
function meet(p, u, q, v) {
  const c = cross(u, v);
  return Math.abs(c) < PARALLEL ? null : add(p, u, cross(sub(q, p), v) / c);
}

// The lines that can be walls: all but the second face cadApiOffset drew next to a
// line, and the short lines that close it off.
export function wallCandidates(sketch) {
  const copies = new Set();
  sketch.constraints.flatMap((c) => c.pairs || []).forEach((q) => {
    copies.add(q.point);
    sketch.constraints.filter((c) => c.type === 'parallel' && c.a === q.line).map((c) => sketch.entity(c.b))
      .filter((l) => l && (l.p1 === q.point || l.p2 === q.point))
      .forEach((l) => copies.add(l.p1).add(l.p2));
  });
  return sketch.lines().filter((l) => !copies.has(l.p1) && !copies.has(l.p2) && sketch.lineLength(l) > TOUCH);
}

function segment(sketch, line, thickness) {
  const a = { ...sketch.point(line.p1) };
  const b = { ...sketch.point(line.p2) };
  const len = dist(a, b);
  const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
  return { line, a, b, len, u, n: normal(u), t: thickness, stops: [] };
}

// Which segments meet where. Every segment gets `stops`: { node, s } sorted along it,
// its two ends included. Ends that stop just short of a wall, by less than half a
// thickness, count as touching it.
function connect(segs) {
  const nodes = [];
  const alias = [];
  const find = (n) => (alias[n] === n ? n : find(alias[n]));
  const nodeAt = (p) => {
    let n = nodes.findIndex((q) => dist(p, q) <= TOUCH);
    if (n < 0) { n = nodes.push({ x: p.x, y: p.y }) - 1; alias.push(n); }
    return find(n);
  };
  segs.forEach((g) => { g.ends = [nodeAt(g.a), nodeAt(g.b)]; });

  const through = []; // { g, node, s }: a node somewhere along a segment
  for (const g of segs) {
    for (const [k, p] of [[0, g.a], [1, g.b]]) {
      for (const h of segs) {
        if (h === g || Math.abs(cross(g.u, h.u)) < PARALLEL) continue;
        const n = find(g.ends[k]);
        if (h.ends.some((e) => find(e) === n)) continue;
        const s = dot(sub(p, h.a), h.u);
        const reach = Math.max(g.t, h.t) / 2;
        if (Math.abs(dot(sub(p, h.a), h.n)) > reach || s < -reach || s > h.len + reach) continue;
        if (s <= reach) alias[n] = find(h.ends[0]);
        else if (s >= h.len - reach) alias[n] = find(h.ends[1]);
        else through.push({ g: h, node: n, s });
      }
    }
  }
  segs.forEach((g, i) => segs.slice(i + 1).forEach((h) => {
    const x = meet(g.a, g.u, h.a, h.u);
    if (!x) return;
    const [s, r] = [dot(sub(x, g.a), g.u), dot(sub(x, h.a), h.u)];
    const reach = Math.max(g.t, h.t) / 2;
    if (s < reach || s > g.len - reach || r < reach || r > h.len - reach) return;
    const node = nodeAt(x);
    through.push({ g, node, s }, { g: h, node, s: r });
  }));
  segs.forEach((g) => {
    g.ends = g.ends.map(find);
    g.stops = [{ node: g.ends[0], s: 0 }, { node: g.ends[1], s: g.len }];
  });
  through.forEach(({ g, node, s }) => { if (!g.stops.some((q) => q.node === find(node))) g.stops.push({ node: find(node), s }); });
  return nodes;
}

// A wall that stops and goes on further along, or in front of another wall, leaves a
// doorway. For telling inside from outside, the wall goes on across it.
function doorways(segs, nodes) {
  const degree = new Map();
  segs.forEach((g) => g.stops.forEach(({ node }) => degree.set(node, (degree.get(node) || 0) + 1)));
  const loose = segs.flatMap((g) => [[0, g.a, -1], [1, g.b, 1]]
    .filter(([k]) => degree.get(g.ends[k]) === 1)
    .map(([k, p, way]) => ({ g, node: g.ends[k], p, u: { x: g.u.x * way, y: g.u.y * way } })));
  const bridges = [];
  for (const e of loose) {
    let best = null;
    const consider = (d, hit) => { if (d > TOUCH && d <= DOORWAY && (!best || d < best.d)) best = { d, ...hit }; };
    for (const f of loose) {
      if (f.g === e.g || dot(e.u, f.u) > -1 + PARALLEL) continue;
      const v = sub(f.p, e.p);
      if (Math.abs(cross(e.u, v)) <= Math.max(e.g.t, f.g.t) / 2) consider(dot(v, e.u), { node: f.node });
    }
    for (const h of segs) {
      const x = h !== e.g && meet(e.p, e.u, h.a, h.u);
      if (!x) continue;
      const s = dot(sub(x, h.a), h.u);
      if (s >= 0 && s <= h.len) consider(dot(sub(x, e.p), e.u), { at: x, h, s });
    }
    if (!best) continue;
    if (best.h) {
      const near = best.h.stops.find((q) => Math.abs(q.s - best.s) <= TOUCH);
      best.node = near ? near.node : nodes.push(best.at) - 1;
      if (!near) best.h.stops.push({ node: best.node, s: best.s });
    }
    bridges.push([e.node, best.node]);
  }
  return bridges;
}

// Find the outer walls: those with the outside on exactly one side. Sets `outward` on
// every segment: 1 or -1 along its normal, or 0 for a wall between rooms.
function findOutside(segs, nodes) {
  const bridges = doorways(segs, nodes);
  const edges = []; // { from, to, walls: [{ g, way, len }] }; every edge is followed by its reverse
  const join = (from, to, g, len) => {
    if (from === to) return;
    let e = edges.find((f) => f.from === from && f.to === to); // lines on top of each other are one edge
    if (!e) {
      e = { from, to, walls: [] };
      const back = { from: to, to: from, walls: [] };
      e.back = back;
      back.back = e;
      edges.push(e, back);
    }
    if (g) { e.walls.push({ g, way: 1, len }); e.back.walls.push({ g, way: -1, len }); }
  };
  segs.forEach((g) => {
    g.stops.sort((p, q) => p.s - q.s);
    g.stops.slice(1).forEach((q, i) => join(g.stops[i].node, q.node, g, q.s - g.stops[i].s));
  });
  bridges.forEach(([from, to]) => join(from, to));

  const leaving = new Map();
  edges.forEach((e, i) => {
    e.angle = Math.atan2(nodes[e.to].y - nodes[e.from].y, nodes[e.to].x - nodes[e.from].x);
    if (!leaving.has(e.from)) leaving.set(e.from, []);
    leaving.get(e.from).push(i);
  });
  leaving.forEach((list) => list.sort((i, j) => edges[i].angle - edges[j].angle));

  // Walk along the edges, always taking the sharpest turn towards the normal's side.
  // Each round goes once round an area, or once round everything that hangs together.
  const faces = [];
  edges.forEach((first, i) => {
    if (first.face !== undefined) return;
    const ring = [];
    let area = 0;
    for (let k = i; edges[k].face === undefined;) {
      const e = edges[k];
      e.face = faces.length;
      ring.push(nodes[e.from]);
      area += cross(nodes[e.from], nodes[e.to]);
      const list = leaving.get(e.to);
      k = list[(list.indexOf(k ^ 1) + list.length - 1) % list.length];
    }
    faces.push({ ring, room: area > TOUCH });
  });
  const within = (p, ring) => ring.reduce((inside, a, i) => {
    const b = ring[(i + 1) % ring.length];
    return (a.y > p.y) !== (b.y > p.y) && p.x < a.x + ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) ? !inside : inside;
  }, false);
  // Walls standing free inside a room do not touch the outside either.
  faces.forEach((f) => {
    f.outside = !f.room && !faces.some((r) => r.room && !r.ring.includes(f.ring[0]) && within(f.ring[0], r.ring));
  });

  segs.forEach((g) => { g.open = { 1: 0, '-1': 0 }; });
  edges.forEach((e) => { if (faces[e.face].outside) e.walls.forEach(({ g, way, len }) => { g.open[way] += len; }); });
  segs.forEach((g) => {
    const [plus, minus] = [g.open[1] > g.len / 2, g.open[-1] > g.len / 2];
    g.outward = plus === minus ? 0 : plus ? 1 : -1;
  });
}

// One end of a wall: the point where its centre line ends, and its two corners there,
// seen from the end into the wall.
function shapeEnd(g, k, segs) {
  const u = k ? { x: -g.u.x, y: -g.u.y } : g.u;
  const p = add(k ? g.b : g.a, g.shift);
  const half = g.t / 2;
  const left = normal(u);
  const square = (at) => ({ at, left: add(at, left, half), right: add(at, left, -half) });

  const node = g.ends[k];
  const mates = segs.filter((h) => h !== g && h.stops.some((q) => q.node === node)).map((h) => {
    const end = h.ends.indexOf(node);
    return { h, end: end >= 0, d: end === 1 ? { x: -h.u.x, y: -h.u.y } : h.u, q: add(h.a, h.shift) };
  });
  if (mates.some((m) => m.end && Math.abs(cross(u, m.d)) < PARALLEL && dot(u, m.d) < 0)) return square(p); // goes on in line
  const host = mates.sort((m, n) => Math.abs(cross(u, n.d)) - Math.abs(cross(u, m.d)))[0];
  const x = host && meet(p, u, host.q, host.d);
  if (!x || dist(x, p) > REACH * Math.max(g.t, host.h.t)) return square(p);

  const corner = mates.length === 1 && host.end;
  const face = (side) => {
    const mine = add(x, left, side * half);
    // Round a corner, the left face of one wall goes on as the right face of the other.
    return meet(mine, u, corner ? add(x, normal(host.d), (-side * host.h.t) / 2) : x, host.d);
  };
  const [l, r] = [face(1), face(-1)];
  if ([l, r].some((c) => dist(c, x) > REACH * Math.max(g.t, host.h.t))) return square(x);
  return { at: x, left: l, right: r };
}

// All walls of the sketch, in sketch coordinates: [{ id, thickness, exterior, side,
// line ('inside' | 'middle' | 'outside' | 'side': what the sketch line is of the wall),
// a, b (centre line), shape (its four corners, always the same way round) }].
// A wall whose thickness can't be worked out is left out.
export function wallsOf(sketch) {
  const scope = sketch.paramScope();
  const segs = sketch.lines().filter((l) => l.wall && sketch.lineLength(l) > TOUCH).map((l) => {
    const t = thicknessOf(sketch, l, scope);
    return t ? segment(sketch, l, t) : null;
  }).filter(Boolean);
  findOutside(segs, connect(segs));
  segs.forEach((g) => {
    g.side = g.line.wall.side ?? g.outward;
    g.shift = { x: (g.n.x * g.side * g.t) / 2, y: (g.n.y * g.side * g.t) / 2 };
  });
  return segs.map((g) => {
    let [p, q] = [shapeEnd(g, 0, segs), shapeEnd(g, 1, segs)];
    if (dot(sub(q.at, p.at), g.u) <= TOUCH) { // so short that its corners pass each other
      const flat = (at) => ({ at, left: add(at, g.n, g.t / 2), right: add(at, g.n, -g.t / 2) });
      p = flat(add(g.a, g.shift));
      q = flat(add(g.b, g.shift));
      [q.left, q.right] = [q.right, q.left];
    }
    return {
      id: g.line.id,
      thickness: g.t,
      exterior: g.outward !== 0,
      side: g.side,
      line: g.side === 0 ? 'middle' : !g.outward ? 'side' : g.side === g.outward ? 'inside' : 'outside',
      a: p.at,
      b: q.at,
      shape: [p.right, q.left, q.right, p.left],
    };
  });
}

// The thickness of a wall in mm, or null when its expression has no usable value.
export function thicknessOf(sketch, line, scope = sketch.paramScope()) {
  try {
    const t = sketch.evalDim(line.wall.expr, scope);
    return t > 0 && Number.isFinite(t) ? t : null;
  } catch (e) {
    return null;
  }
}

// Which lines go round the outside if all of them were walls: a Map of line id to 1,
// -1 or 0, as `side` counts. This decides the usual thickness, before there are walls.
export function outerLines(sketch) {
  const segs = wallCandidates(sketch).map((l) => segment(sketch, l, OUTER_WALL));
  findOutside(segs, connect(segs));
  return new Map(segs.map((g) => [g.line.id, g.outward]));
}

// The sketch as scan2cad takes it: mm with y up, walls by their centre lines, and
// everything else as plain linework. Returns { walls, lines } or { error }.
export function planOf(sketch) {
  if (!sketch.lines().some((l) => l.wall)) return { error: 'There are no walls yet. Select lines and press Wall.' };
  if (!sketch.mmPerPx) return { error: 'The sketch has no scale yet. Dimension one length you know first.' };
  const walls = wallsOf(sketch);
  const bad = sketch.lines().find((l) => l.wall && !thicknessOf(sketch, l));
  if (bad) return { error: `A wall's thickness, ${bad.wall.expr}, can't be worked out. Give it a new one.` };
  const out = (p) => [Number(p.x.toFixed(3)), Number((-p.y).toFixed(3))];
  const curve = (e, from, to) => {
    const c = sketch.point(e.c);
    const n = Math.max(2, Math.ceil(Math.abs(to - from) / (Math.PI / 36)));
    return Array.from({ length: n + 1 }, (_, i) => {
      const w = from + ((to - from) * i) / n;
      return out({ x: c.x + e.r * Math.cos(w), y: c.y + e.r * Math.sin(w) });
    });
  };
  return {
    walls: walls.map((w) => ({ a: out(w.a), b: out(w.b), thickness: Number(w.thickness.toFixed(3)), exterior: w.exterior })),
    lines: [
      ...sketch.lines().filter((l) => !l.wall).map((l) => [out(sketch.point(l.p1)), out(sketch.point(l.p2))]),
      ...sketch.circles().map((e) => curve(e, 0, 2 * Math.PI)),
      ...sketch.arcs().map((e) => curve(e, e.startAngle, e.endAngle)),
    ],
  };
}
