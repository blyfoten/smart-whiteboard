// src/cad/import-plan.js — a plan from scan2cad as a sketch to go on drawing in (pure: no
// Fabric, no DOM). The opposite of planOf() in walls.js, and in the same form: walls by
// their centre lines in mm with y up, openings by their distance along a wall.
//
// The sketch gets the lines somebody would have drawn: round the inside of outer walls and
// in the middle of inner ones, corners sharing a point, a wall that ends against another
// sliding along it. Level and plumb lines are held level and plumb; nothing else is fixed,
// so walls can be moved at once.

import { Sketch } from './sketch.js';
import { wallsOf, planLayout, roomAt } from './walls.js';
import { KINDS, MIN_WIDTH, MAX_WIDTH, alongWall, anchorAt, openingsOf, placeFor } from './openings.js';

const SAME = 1; // mm
const PARALLEL = 0.02; // sine of the angle
const APART = 40; // mm: walls in line that are no further apart than this go on in each other
const SHORT = 10; // mm: no wall is shorter
const NUDGE = 150; // mm: how far a door may be moved to where there is room for it

const sub = (p, q) => ({ x: p.x - q.x, y: p.y - q.y });
const dot = (p, q) => p.x * q.x + p.y * q.y;
const cross = (p, q) => p.x * q.y - p.y * q.x;
const along = (p, u, k) => ({ x: p.x + u.x * k, y: p.y + u.y * k });
const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);

// The walls as { a, b, u, n, t, ends: [node, node] } in sketch coordinates.
function given(plan, height) {
  const down = ([x, y]) => ({ x, y: height - y });
  return plan.walls.map((w, i) => {
    const [a, b] = [down(w.a), down(w.b)];
    const len = dist(a, b);
    if (!(len >= SHORT) || !(w.thickness > 0)) return null;
    const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    if (Math.abs(u.x) < 0.001) u.x = 0;
    if (Math.abs(u.y) < 0.001) u.y = 0;
    return { i, a, b, u, n: { x: -u.y, y: u.x }, t: w.thickness, len, at: 0 };
  }).filter(Boolean);
}

// On which side of each wall the outside is: 1, -1, or 0 for a wall between rooms.
function findOutward(walls) {
  const s = new Sketch();
  s.mmPerPx = 1;
  const ids = walls.map((w) => {
    const [p, q] = [w.a, w.b].map((e) => s.findOrAddPoint(e.x, e.y, SAME));
    const line = s.addLine(p.id, q.id);
    line.wall = { expr: String(w.t), side: 0 };
    return line.id;
  });
  const found = new Map(wallsOf(s).map((w) => [w.id, w.outward]));
  walls.forEach((w, i) => { w.outward = found.get(ids[i]) || 0; });
}

// Where a wall's line may lie, as distances from its middle along its normal: on either
// face or in the middle.
const places = (w) => [0, w.t / 2, -w.t / 2];

// Walls that go on in each other get one line, on a face or middle they share. Sets `at`,
// how far along its normal each wall's line is from its middle.
function placeLines(walls, middle) {
  const inside = (w) => (w.outward && !middle.has(w) ? (-w.outward * w.t) / 2 : 0);
  walls.forEach((w) => { w.at = inside(w); w.run = [w]; });
  walls.forEach((w, i) => walls.slice(i + 1).forEach((v) => {
    if (w.run === v.run || Math.abs(cross(w.u, v.u)) > PARALLEL) return;
    const beside = Math.abs(dot(sub(v.a, w.a), w.n));
    const gap = Math.max(...[-1, 1].map((k) => { // the ends that face each other
      const [near, far] = [w.a, w.b, v.a, v.b].map((p) => k * dot(sub(p, w.a), w.u)).reduce(
        ([m, o], s, j) => (j < 2 ? [Math.max(m, s), o] : [m, Math.min(o, s)]), [-Infinity, Infinity]);
      return far - near;
    }));
    if (gap < -SAME || gap > APART || beside > (w.t + v.t) / 2 - SAME) return;
    // All of both runs must be able to share a line.
    const run = [...w.run, ...v.run];
    const offset = (g, k) => dot(sub(g.a, w.a), w.n) + k * Math.sign(dot(g.n, w.n));
    const can = (d) => run.every((g) => places(g).some((k) => Math.abs(offset(g, k) - d) <= SAME));
    const wish = [...run].sort((p, q) => Math.abs(q.outward) - Math.abs(p.outward) || q.len - p.len);
    const choice = [...wish.map((g) => offset(g, inside(g))), ...places(w)].find(can);
    if (choice === undefined) return;
    run.forEach((g) => {
      g.at = places(g).reduce((best, k) => (Math.abs(offset(g, k) - choice) < Math.abs(offset(g, best) - choice) ? k : best));
      g.run = run;
    });
  }));
}

function meet(w, v) {
  const c = cross(w.u, v.u);
  if (Math.abs(c) < PARALLEL) return null;
  const [p, q] = [along(w.a, w.n, w.at), along(v.a, v.n, v.at)];
  return along(p, w.u, cross(sub(q, p), v.u) / c);
}

// Both ends of a wall's line: { p, host }. host is the wall it ends against, if that one
// goes on past it.
function lineEnds(w, walls) {
  return [w.a, w.b].map((e) => {
    const near = walls.filter((v) => v !== w && Math.abs(cross(w.u, v.u)) >= PARALLEL).map((v) => {
      const s = dot(sub(e, v.a), v.u);
      return { v, off: Math.abs(dot(sub(e, v.a), v.n)), s, corner: Math.min(dist(e, v.a), dist(e, v.b)) <= SAME };
    }).filter((m) => m.off <= SAME && m.s >= -SAME && m.s <= m.v.len + SAME);
    const mate = near.sort((p, q) => q.corner - p.corner || q.v.len - p.v.len)[0];
    if (mate) return { p: meet(w, mate.v), host: mate.corner ? null : mate.v };
    const next = w.run.find((v) => v !== w && Math.min(dist(e, v.a), dist(e, v.b)) <= (w.t + v.t) / 2 + APART);
    const from = along(w.a, w.n, w.at);
    let s = dot(sub(e, from), w.u);
    if (next) { // both stop halfway between them
      const o = [next.a, next.b].sort((p, q) => dist(p, e) - dist(q, e))[0];
      s = (s + dot(sub(o, from), w.u)) / 2;
    }
    return { p: along(from, w.u, s), host: null };
  });
}

// plan: { walls, openings, rooms, page: [width, height] } in mm. Returns { sketch, moved,
// red, lost, skipped }: how many openings had to be moved a little, have no room (they are
// red on the board) or have no wall, and how many walls were too short to draw. The page's upper left corner is at (0, 0).
export function sketchOfPlan(plan) {
  const walls = given(plan, plan.page[1]);
  findOutward(walls);
  const middle = new Set();
  let ends;
  for (let round = 0; ; round++) {
    placeLines(walls, middle);
    ends = walls.map((w) => lineEnds(w, walls));
    // A short wall between two thick ones can have no length left on their inside.
    const gone = walls.filter((w, i) => dot(sub(ends[i][1].p, ends[i][0].p), w.u) < SHORT);
    if (!gone.length || round > 3) break;
    gone.forEach((w) => walls.filter((v) => v !== w && [w.a, w.b].some((e) => {
      const s = dot(sub(e, v.a), v.u);
      return Math.abs(dot(sub(e, v.a), v.n)) <= SAME && s >= -SAME && s <= v.len + SAME;
    })).forEach((v) => v.run.forEach((g) => middle.add(g))));
  }

  const s = new Sketch();
  s.mmPerPx = 1;
  const lines = new Map();
  walls.forEach((w, i) => {
    const [p, q] = ends[i].map((e) => s.findOrAddPoint(e.p.x, e.p.y, SAME));
    if (p === q || dist(p, q) < SHORT) return;
    const line = s.addLine(p.id, q.id);
    line.wall = { expr: String(Math.round(w.t)) };
    lines.set(w.i, line);
    if (!w.u.y) s.addConstraint({ type: 'horizontal', line: line.id });
    else if (!w.u.x) s.addConstraint({ type: 'vertical', line: line.id });
  });
  walls.forEach((w, i) => ends[i].forEach(({ host }, k) => {
    const [line, on] = [lines.get(w.i), host && lines.get(host.i)];
    const point = line && line[k ? 'p2' : 'p1'];
    if (!on || point === on.p1 || point === on.p2) return;
    if (!s.constraints.some((c) => c.type === 'pointOnLine' && c.point === point && c.line === on.id)) {
      s.addConstraint({ type: 'pointOnLine', point, line: on.id });
    }
  }));
  // The usual side needs no saying; a line of its own does.
  const usual = new Map(wallsOf(s).map((w) => [w.id, w.outward]));
  walls.forEach((w) => {
    const line = lines.get(w.i);
    const side = -Math.sign(w.at) || 0;
    if (line && usual.get(line.id) !== side) line.wall.side = side;
  });

  const counts = placeOpenings(s, plan, lines);
  nameRooms(s, plan);
  return { sketch: s, ...counts, skipped: plan.walls.length - lines.size };
}

function placeOpenings(s, plan, lines) {
  const laidOut = wallsOf(s);
  const counts = { moved: 0, red: 0, lost: 0 };
  plan.openings.forEach((o) => {
    const line = lines.get(o.wall);
    const wall = line && laidOut.find((w) => w.id === line.id);
    if (!wall || !KINDS[o.kind]) { counts.lost += 1; return; }
    const from = plan.walls[o.wall];
    const [dx, dy] = [from.b[0] - from.a[0], from.b[1] - from.a[1]];
    const len = Math.hypot(dx, dy);
    const u = { x: dx / len, y: -dy / len }; // y points down here
    const centre = { x: from.a[0] + u.x * o.at, y: plan.page[1] - from.a[1] + u.y * o.at };
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(o.width)));
    const { s: place } = alongWall(wall, centre);
    const same = dot(u, wall.u) > 0;
    const put = (at) => {
      const { from: end, gap } = anchorAt(wall, at, width);
      return { from: end, gap: String(Math.round(Number(gap))) };
    };
    const opening = s.addOpening({
      line: line.id, kind: o.kind, width: String(width), ...put(place),
      hinge: same === !!o.hinge_at_start ? 'p1' : 'p2',
      swing: (o.swing === -1 ? -1 : 1) * (dot({ x: u.y, y: -u.x }, wall.n) > 0 ? 1 : -1),
    });
    if (openingsOf(s, laidOut).find((p) => p.opening === opening).fits) return;
    const near = placeFor(s, laidOut, wall, width, place, opening.id);
    if (near !== null && Math.abs(near - place) <= NUDGE) {
      const { from: end, gap } = anchorAt(wall, near, width);
      Object.assign(opening, { from: end, gap });
      counts.moved += 1;
    } else counts.red += 1;
  });
  return counts;
}

// A room can hold more than one name, such as a kitchen open to the hall.
function nameRooms(s, plan) {
  const { rooms } = planLayout(s);
  const names = new Map();
  plan.rooms.forEach(({ name, at }) => {
    const room = roomAt(rooms, { x: at[0], y: plan.page[1] - at[1] });
    const text = String(name).replace(/\s+/g, ' ').trim();
    if (room && text) names.set(room, [...(names.get(room) || []), text]);
  });
  names.forEach((list, room) => {
    s.rooms.push({ id: s._id('r'), name: [...new Set(list)].join(' / ').slice(0, 60), edges: room.edges });
  });
}
