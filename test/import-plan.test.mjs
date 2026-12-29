// Plain-Node checks for plans that come from scan2cad. Run: node test/import-plan.test.mjs
import assert from 'node:assert';
import { Sketch } from '../src/cad/sketch.js';
import { solveSketch } from '../src/cad/solver.js';
import { planLayout, planOf } from '../src/cad/walls.js';
import { sketchOfPlan } from '../src/cad/import-plan.js';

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

const PAGE = [12000, 9000];
const wall = (a, b, thickness = 100, exterior = false) => ({ a, b, thickness, exterior });
// 8 x 4 m inside with its lower left inner corner at (1000, 2000), y up.
function house(outer = 200, inner = 100) {
  const h = outer / 2;
  const [x0, y0, x1, y1] = [1000 - h, 2000 - h, 9000 + h, 6000 + h];
  return {
    page: PAGE,
    walls: [wall([x0, y1], [x1, y1], outer, true), wall([x1, y0], [x1, y1], outer, true), wall([x1, y0], [x0, y0], outer, true),
      wall([x0, y0], [x0, y1], outer, true), wall([6000, y0], [6000, y1], inner)],
    openings: [], rooms: [],
  };
}
const inPage = (p) => [p.x, PAGE[1] - p.y];
const spot = (plan, o) => {
  const { a, b } = plan.walls[o.wall];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return [0, 1].map((i) => a[i] + ((b[i] - a[i]) * o.at) / len);
};
const near = (p, q, tol = 1) => p.forEach((v, i) => assert.ok(Math.abs(v - q[i]) <= tol, `${p} is not ${q}`));

// What the plan covers and what the board makes of it, wall by wall.
function sameWalls(plan, sketch) {
  const back = planOf(sketch);
  assert.ok(!back.error, back.error);
  assert.equal(back.walls.length, plan.walls.length);
  const key = (w, dy) => [...[w.a, w.b].map((p) => `${Math.round(p[0])},${Math.round(p[1] + dy)}`).sort(), w.thickness, w.exterior].join(' ');
  assert.deepEqual(back.walls.map((w) => key(w, PAGE[1])).sort(), plan.walls.map((w) => key(w, 0)).sort());
  return back;
}

for (const [outer, inner] of [[200, 100], [300, 95], [100, 250]]) {
  check(`a house with ${outer} mm outer and ${inner} mm inner walls comes back the same`, () => {
    const { sketch, moved, lost, skipped } = sketchOfPlan(house(outer, inner));
    sameWalls(house(outer, inner), sketch);
    assert.deepEqual([moved, lost, skipped], [0, 0, 0]);
    assert.deepEqual(planLayout(sketch).rooms.map((r) => Math.round(r.area / 1e4)).sort(), [(5000 - inner / 2) * 0.4, (3000 - inner / 2) * 0.4].map(Math.round).sort());
  });
}

check('lines mark the inside of outer walls, and none needs a side of its own', () => {
  const { sketch } = sketchOfPlan(house());
  const xs = sketch.points.map((p) => Math.round(p.x));
  assert.deepEqual([Math.min(...xs), Math.max(...xs)], [1000, 9000]);
  assert.ok(sketch.lines().every((l) => l.wall.side === undefined));
});

check('corners share a point, other ends slide, and the solver has nothing to do', () => {
  const { sketch } = sketchOfPlan(house());
  assert.equal(sketch.points.length, 6);
  assert.equal(sketch.constraints.filter((c) => c.type === 'pointOnLine').length, 2);
  const before = sketch.points.map((p) => ({ ...p }));
  sketch.setView(10, 0, 0);
  assert.ok(solveSketch(sketch).ok);
  sketch.points.forEach((p, i) => near([p.x, p.y], [before[i].x, before[i].y], 0.01));
});

check('one wall can be moved and the rest follows', () => {
  const plan = house();
  plan.openings = [{ wall: 4, kind: 'door', at: 1500, width: 900, swing: 1, hinge_at_start: true }];
  plan.rooms = [{ name: 'KÖK', at: [2000, 3000] }, { name: 'SOVRUM', at: [8000, 3000] }];
  const { sketch } = sketchOfPlan(plan);
  sketch.setView(10, 0, 0);
  const inner = sketch.lines().find((l) => Math.abs(sketch.point(l.p1).x - 6000) < 1 && Math.abs(sketch.point(l.p2).x - 6000) < 1);
  const p = sketch.point(inner.p1);
  assert.ok(solveSketch(sketch, { pins: new Map([[p.id, { x: 5000, y: p.y }]]) }).ok);
  const back = planOf(sketch);
  assert.ok(!back.error, back.error);
  near(back.walls.filter((w) => !w.exterior).flatMap((w) => [w.a[0], w.b[0]]), [5000, 5000]);
  assert.deepEqual([back.openings.length, back.rooms.length], [1, 2]);
  near([spot(back, back.openings[0])[0]], [5000], 1.5);
});

check('doors and windows stay where they are, whichever way a wall is drawn', () => {
  for (const turned of [false, true]) {
    const plan = house();
    if (turned) plan.walls = plan.walls.map((w) => ({ ...w, a: w.b, b: w.a }));
    plan.openings = [0, 1, 2, 3, 4].flatMap((w) => [
      { wall: w, kind: 'door', at: 1100, width: 900, swing: 1, hinge_at_start: true },
      { wall: w, kind: 'window', at: 2200, width: 1010, swing: -1, hinge_at_start: false }]);
    const { sketch, moved, lost } = sketchOfPlan(plan);
    const back = planOf(sketch);
    assert.deepEqual([moved, lost, back.openings.length], [0, 0, 10]);
    const turn = (p, o) => { // which way it opens and where its hinge is, as directions on the page
      const { a, b } = p.walls[o.wall];
      const u = [0, 1].map((i) => Math.sign(Math.round(b[i] - a[i])));
      const k = o.hinge_at_start ? -1 : 1;
      return [o.kind, o.width, -u[1] * o.swing + 0, u[0] * o.swing + 0, u[0] * k + 0, u[1] * k + 0].join();
    };
    plan.openings.forEach((o) => {
      const want = spot(plan, o);
      const found = back.openings.find((q) => q.kind === o.kind && Math.hypot(...spot(back, q).map((v, i) => v + (i ? PAGE[1] : 0) - want[i])) < 2);
      assert.ok(found, `${o.kind} in wall ${o.wall} is gone`);
      if (o.kind === 'door') assert.equal(turn(back, found), turn(plan, o));
    });
  }
});

check('an outer wall that goes on as an inner one stays straight', () => {
  // An L-shaped house: the top wall of the low part goes on between the rooms.
  const plan = { page: PAGE, openings: [], rooms: [],
    walls: [wall([1000, 1000], [9000, 1000], 200, true), wall([9000, 1000], [9000, 4000], 200, true), wall([9000, 4000], [5000, 4000], 200, true),
      wall([5000, 4000], [1000, 4000], 200, false), wall([5000, 4000], [5000, 7000], 200, true), wall([5000, 7000], [1000, 7000], 200, true),
      wall([1000, 7000], [1000, 1000], 200, true)] };
  const { sketch } = sketchOfPlan(plan);
  assert.equal(planLayout(sketch).rooms.length, 2);
  const back = planOf(sketch);
  assert.ok(back.walls.filter((w) => Math.abs(w.a[1] - w.b[1]) < 1 && Math.abs(w.a[1] + PAGE[1] - 4000) < 1).length === 2);
});

check('angled walls and walls that end in a room', () => {
  const plan = { page: PAGE, openings: [], rooms: [],
    walls: [wall([1000, 1000], [6000, 1000], 150), wall([6000, 1000], [9000, 3500], 150), wall([3000, 1000], [3000, 3000], 100)] };
  sameWalls(plan, sketchOfPlan(plan).sketch);
});

check('what does not fit is counted, not hidden', () => {
  const plan = house();
  plan.walls.push(wall([2000, 3000], [2000, 3005]));
  plan.openings = [{ wall: 4, kind: 'door', at: 2100, width: 6000 }, { wall: 5, kind: 'door', at: 2, width: 900 }, { wall: 0, kind: 'door', at: 540, width: 900 }];
  const { sketch, moved, red, lost, skipped } = sketchOfPlan(plan);
  assert.deepEqual([moved, red, lost, skipped], [1, 1, 1, 1]);
  assert.equal(planLayout(sketch).openings.filter((o) => !o.fits).length, 1);
});

check('two names in one room are both kept', () => {
  const plan = house();
  plan.rooms = [{ name: 'KÖK', at: [2000, 3000] }, { name: ' HALL ', at: [3000, 3000] }, { name: 'UTE', at: [0, 0] }];
  assert.deepEqual(sketchOfPlan(plan).sketch.rooms.map((r) => r.name), ['KÖK / HALL']);
});

check('the picture follows the scale and the view, and survives saving', () => {
  const s = new Sketch();
  s.scan = { src: 'data:x', x: 10, y: 20, width: 300, height: 200 };
  const first = s.scan;
  const { lines } = s.addChain([{ x: 0, y: 0 }, { x: 100, y: 0 }], false);
  s.setScale(10);
  assert.deepEqual([s.scan.x, s.scan.y, s.scan.width, s.scan.height], [100, 200, 3000, 2000]);
  s.setView(20, 5, 6);
  assert.deepEqual([s.scan.x, s.scan.y, s.scan.width], [105, 206, 3000]);
  assert.equal(first.x, 10, 'undo snapshots share the picture');
  s.removeEntity(lines[0].id);
  assert.equal(s.mmPerPx, 20, 'the picture still has a size');
  assert.deepEqual(Sketch.fromJSON(JSON.parse(JSON.stringify(s.toJSON()))).scan, s.scan);
  assert.equal(new Sketch().toJSON().scan, undefined);
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
