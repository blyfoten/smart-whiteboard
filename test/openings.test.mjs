// Plain-Node checks for doors, windows and rooms. Run: node test/openings.test.mjs
import assert from 'node:assert';
import { Sketch } from '../src/cad/sketch.js';
import { solveSketch } from '../src/cad/solver.js';
import { planLayout, planOf, namesOf } from '../src/cad/walls.js';
import { placeFor, anchorAt, symbolOf, alongWall, openingsOf } from '../src/cad/openings.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

const P = (...xy) => xy.map(([x, y]) => ({ x, y }));
const near = (a, b, tol = 0.6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);
const door = (line, more = {}) => ({ line: line.id, kind: 'door', width: '900', from: 'p1', gap: '500', hinge: 'p1', swing: 1, ...more });

// 8 x 4 m, a wall 5 m from the left. The outer walls are drawn clockwise from the top left, or the other way.
function house(reverse = false) {
  const s = new Sketch();
  s.mmPerPx = 10;
  const corners = P([0, 0], [8000, 0], [8000, 4000], [0, 4000]);
  const { lines } = s.addChain(reverse ? corners.reverse() : corners, true);
  const mid = s.addChain(P([5000, 0], [5000, 4000]), false).lines[0];
  [...lines, mid].forEach((l) => { l.wall = { expr: l === mid ? '100' : '200' }; });
  const top = lines.find((l) => s.point(l.p1).y === 0 && s.point(l.p2).y === 0);
  return { s, lines, mid, top };
}
const placed = (s) => planLayout(s).openings;
const inPlan = (plan, o) => { // the middle of an exported opening, back in sketch coordinates
  const w = plan.walls[o.wall];
  const len = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
  return { x: w.a[0] + ((w.b[0] - w.a[0]) * o.at) / len, y: -(w.a[1] + ((w.b[1] - w.a[1]) * o.at) / len) };
};

check('an opening keeps its distance from its end when the wall moves', () => {
  const { s, top, mid } = house();
  s.addOpening(door(top));
  s.addOpening(door(mid, { from: 'p2', gap: '300', width: '80 cm' }));
  s.addOpening(door(top, { from: 'mid', kind: 'window', width: '1200' }));
  let [a, b, c] = placed(s);
  assert.deepEqual([a.s, b.s, c.s], [950, 4000 - 300 - 400, 4000]);
  assert.ok(a.fits && b.fits && c.fits);
  s.addConstraint({ type: 'distance', p1: top.p1, p2: top.p2, expr: '9000' });
  s.lines().forEach((l) => s.addConstraint({ type: Math.abs(s.point(l.p1).x - s.point(l.p2).x) < 1 ? 'vertical' : 'horizontal', line: l.id }));
  assert.ok(solveSketch(s).ok);
  [a, b, c] = placed(s);
  near(a.s, 950); near(b.s, 3300); near(c.s, 4500);
});

check('what does not fit any more says so, and is not exported', () => {
  const { s, top } = house();
  const o = s.addOpening(door(top));
  o.gap = '4300'; // into the wall between the rooms
  assert.equal(placed(s)[0].fits, false);
  assert.match(planOf(s).error, /door has no room/);
  o.gap = '4050'; // right up to it
  assert.equal(placed(s)[0].fits, true);
  o.gap = '7101';
  assert.equal(placed(s)[0].fits, false);
  o.gap = '500';
  s.addOpening(door(top, { gap: '1300', kind: 'window' }));
  assert.deepEqual(placed(s).map((p) => p.fits), [true, false]);
  o.width = 'wide';
  assert.equal(placed(s)[0].fits, false);
});

check('places: near where it was asked for, clear of walls, corners and other openings', () => {
  const { s, top } = house();
  const { walls } = planLayout(s);
  const w = walls.find((x) => x.id === top.id);
  near(placeFor(s, walls, w, 900, 2000), 2000);
  near(placeFor(s, walls, w, 900, 0), 450);
  near(placeFor(s, walls, w, 900, 4900), 4500);
  near(placeFor(s, walls, w, 900, 5100), 5500);
  near(placeFor(s, walls, w, 900), 4950 / 2);
  assert.equal(placeFor(s, walls, w, 5200), null);
  const o = s.addOpening(door(top)); // 500 to 1400
  near(placeFor(s, walls, w, 900, 1000), 1850);
  near(placeFor(s, walls, w, 900, 1000, o.id), 1000);
  assert.deepEqual(anchorAt(w, 7000, 900), { from: 'p2', gap: '550' });
  assert.deepEqual(anchorAt(w, 7000, 900, 'p1'), { from: 'p1', gap: '6550' });
});

check('the same place on the board and in the plan, whichever way things are drawn', () => {
  for (const reverse of [false, true]) {
    for (const hinge of ['p1', 'p2']) {
      for (const swing of [1, -1]) {
        const { s, lines, mid } = house(reverse);
        [...lines, mid].forEach((l) => s.addOpening(door(l, { hinge, swing })));
        const plan = planOf(s);
        assert.equal(plan.openings.length, 5);
        placed(s).forEach((p, i) => {
          const o = plan.openings[i];
          const at = inPlan(plan, o);
          const middle = { x: (p.box[0].x + p.box[2].x) / 2, y: (p.box[0].y + p.box[2].y) / 2 };
          near(at.x, middle.x); near(at.y, middle.y);
          // scan2cad: swing 1 opens to the left of a -> b (y up), hinged on the side nearer a
          const w = plan.walls[o.wall];
          const u = [w.b[0] - w.a[0], w.b[1] - w.a[1]].map((v) => v / Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]));
          const leaf = symbolOf(p)[2]; // from the hinge, out to the open leaf's end, round to the other side
          const [h, tip] = leaf;
          assert.equal(Math.sign((tip.x - h.x) * -u[1] + -(tip.y - h.y) * u[0]), o.swing);
          assert.equal((h.x - middle.x) * u[0] - (h.y - middle.y) * u[1] < 0, o.hinge_at_start);
        });
      }
    }
  }
});

check('rooms: inside measurements, names stay with their room', () => {
  const { s, mid, lines } = house();
  let { rooms } = planLayout(s);
  const sizes = () => planLayout(s).rooms.map((r) => Math.round(r.area / 1e4) / 100).sort((a, b) => a - b);
  assert.deepEqual(sizes(), [2.95 * 4, 4.95 * 4].map((v) => Math.round(v * 100) / 100));
  const big = rooms.find((r) => r.area > 15e6);
  near(big.label.x, 2475); near(big.label.y, 2000);
  s.rooms.push({ id: 'n1', name: 'KITCHEN', edges: big.edges });
  const kitchen = () => { const l = planLayout(s); return l.rooms[namesOf(s, l.rooms).findIndex((n) => n && n.name === 'KITCHEN')]; };
  [mid.p1, mid.p2].forEach((id) => { s.point(id).x = 2000; });
  near(kitchen().label.x, 975);
  near(kitchen().area / 1e6, 7.8, 0.01);
  assert.deepEqual(planOf(s).rooms, [{ name: 'KITCHEN', at: [975, -2000] }]);
  s.addChain(P([0, 1000], [2000, 1000]), false).lines.forEach((l) => { l.wall = { expr: '100' }; }); // split it
  assert.equal(planLayout(s).rooms.length, 3);
  near(kitchen().area / 1e6, 1.95 * 2.95, 0.01); // the larger part keeps the name
  s.removeEntity(mid.id);
  assert.ok(lines && planLayout(s).rooms.length >= 1);
});

check('an L-shaped room gets its label inside, thick outside walls do not count', () => {
  const s = new Sketch();
  s.mmPerPx = 10;
  s.addChain(P([0, 0], [6000, 0], [6000, 1000], [1000, 1000], [1000, 6000], [0, 6000]), true).lines.forEach((l) => { l.wall = { expr: '300' }; });
  const [room] = planLayout(s).rooms;
  near(room.area / 1e6, 11, 0.001);
  assert.ok((room.label.x < 1000 && room.label.x > 0) || (room.label.y < 1000 && room.label.y > 0));
});

check('a wall that sticks into a room, and walls of different thickness in line', () => {
  const s = new Sketch();
  s.mmPerPx = 10;
  s.addChain(P([0, 0], [2000, 0], [4000, 0], [4000, 3000], [0, 3000]), true).lines
    .forEach((l, i) => { l.wall = { expr: i ? '200' : '300', side: 0 }; });
  s.addChain(P([2000, 3000], [2000, 2000]), false, 1).lines.forEach((l) => { l.wall = { expr: '100' }; });
  const { rooms } = planLayout(s);
  assert.equal(rooms.length, 1);
  const inside = 3800 * 2800 - 1900 * 50 - 100 * (1000 - 100);
  near(rooms[0].area, inside, 1000);
});

check('a doorway left open closes the room, and is exported as an opening', () => {
  const s = new Sketch();
  s.mmPerPx = 10;
  s.addChain(P([1400, 3000], [4000, 3000], [4000, 0], [0, 0], [0, 3000], [500, 3000]), false).lines.forEach((l) => { l.wall = { expr: '200' }; });
  const { rooms } = planLayout(s);
  near(rooms[0].area / 1e6, 12, 0.001);
  const plan = planOf(s);
  assert.equal(plan.walls.length, 4);
  assert.equal(plan.openings.length, 1);
  assert.deepEqual([plan.openings[0].kind, plan.openings[0].width], ['opening', 900]);
  const at = inPlan(plan, plan.openings[0]);
  near(at.x, 950); near(at.y, 3100);

  const c = new Sketch(); // right beside a corner
  c.mmPerPx = 10;
  c.addChain(P([900, 0], [5000, 0], [5000, 3000], [0, 3000], [0, 0]), false).lines.forEach((l) => { l.wall = { expr: '200' }; });
  c.addOpening({ ...door(c.lines()[0]), gap: '1000' });
  const p2 = planOf(c);
  assert.equal(p2.walls.length, 4);
  assert.deepEqual(p2.openings.map((o) => Math.round(o.width)), [900, 900]);
  near(inPlan(p2, p2.openings.find((o) => o.kind === 'door')).x, 900 + 1000 + 450);
  near(inPlan(p2, p2.openings.find((o) => o.kind === 'opening')).x, 450);
});

check('two walls far apart in the same room do not split it', () => {
  const { s, lines, mid } = house();
  s.removeEntity(mid.id);
  s.addChain(P([5000, 0], [5000, 1000]), false).lines.concat(s.addChain(P([5000, 3000], [5000, 4000]), false).lines).forEach((l) => { l.wall = { expr: '100' }; });
  assert.equal(planLayout(s).rooms.length, 1);
  assert.equal(planOf(s).openings.length, 0);
  assert.ok(lines);
});

check('openings go with their wall, and survive saving and undo snapshots', () => {
  const { s, top, mid } = house();
  s.addOpening(door(top));
  s.addOpening(door(mid));
  s.rooms.push({ id: 'n1', name: 'HALL', edges: planLayout(s).rooms[0].edges });
  const saved = JSON.parse(JSON.stringify(s.toJSON()));
  const back = Sketch.fromJSON(saved);
  assert.deepEqual(planOf(back), planOf(s));
  back.opening('o' + back.openings[0].id.slice(1)).gap = '700';
  assert.equal(saved.openings[0].gap, '500');
  s.removeWall(top.id);
  assert.equal(s.openings.length, 1);
  s.removeEntity(mid.id);
  assert.equal(s.openings.length, 0);
  const old = Sketch.fromJSON({ points: [], entities: [], constraints: [], params: [] });
  assert.deepEqual([old.openings, old.rooms], [[], []]);
});

check('every kind has a symbol inside its wall, a door also its swing', () => {
  const { s, top } = house();
  const o = s.addOpening(door(top));
  for (const kind of ['door', 'window', 'sliding_door', 'garage_door', 'opening']) {
    o.kind = kind;
    const [p] = placed(s);
    const pts = symbolOf(p).flat().map((q) => alongWall(p.wall, q));
    assert.ok(pts.every((q) => q.s >= 500 - 1e-6 && q.s <= 1400 + 1e-6), kind);
    near(Math.max(...pts.map((q) => Math.abs(q.d))), kind === 'door' ? 1000 : 100);
  }
  assert.equal(openingsOf(s, []).length, 0);
});

check('a house with 65 walls and 40 openings is laid out fast enough to drag', () => {
  const s = new Sketch();
  s.mmPerPx = 10;
  for (let i = 0; i < 20; i++) {
    const [x, y] = [(i % 5) * 4000, Math.floor(i / 5) * 4000];
    s.addChain(P([x, y], [x + 4000, y], [x + 4000, y + 4000], [x, y + 4000]), true, 1);
  }
  s.lines().forEach((l, i) => { l.wall = { expr: '100' }; if (i < 40) s.addOpening(door(l)); });
  // The best of ten: what else the machine is doing must not decide this.
  const ms = Math.min(...Array.from({ length: 10 }, () => {
    const t = performance.now();
    planLayout(s);
    return performance.now() - t;
  }));
  assert.ok(ms < 30, `${ms.toFixed(1)} ms`);
  if (process.env.SHOW_MS) console.log(`      ${ms.toFixed(1)} ms`);
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
