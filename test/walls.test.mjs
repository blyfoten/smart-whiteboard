// Plain-Node checks for walls made from sketch lines. Run: node test/walls.test.mjs
import assert from 'node:assert';
import { Sketch } from '../src/cad/sketch.js';
import { wallsOf, outerLines, planOf, wallCandidates } from '../src/cad/walls.js';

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
const sketch = () => { const s = new Sketch(); s.mmPerPx = 10; return s; };
const wall = (lines, expr, side) => lines.forEach((l) => { l.wall = side === undefined ? { expr } : { expr, side }; });
const box = (pts) => ['x', 'y'].flatMap((k) => [Math.min(...pts.map((p) => p[k])), Math.max(...pts.map((p) => p[k]))]).map((v) => Math.round(v * 10) / 10);
const area = (r) => r.reduce((sum, p, i) => { const q = r[(i + 1) % r.length]; return sum + p.x * q.y - q.x * p.y; }, 0) / 2;
const by = (s, line) => wallsOf(s).find((w) => w.id === line.id);

// 8 x 4 m with a wall in the middle, drawn in either direction.
function twoRooms(reverse = false) {
  const s = sketch();
  const corners = P([0, 0], [8000, 0], [8000, 4000], [0, 4000]);
  const { lines } = s.addChain(reverse ? corners.reverse() : corners, true);
  const mid = s.addChain(P([4000, 0], [4000, 4000]), false).lines[0];
  return { s, lines, mid };
}

for (const reverse of [false, true]) {
  check(`outer walls stand outside their lines, the middle one on its line${reverse ? ' (drawn the other way)' : ''}`, () => {
    const { s, lines, mid } = twoRooms(reverse);
    wall(lines, '200');
    wall([mid], '100');
    const walls = wallsOf(s);
    assert.deepEqual(walls.map((w) => w.exterior), [true, true, true, true, false]);
    assert.deepEqual(walls.map((w) => w.line), ['inside', 'inside', 'inside', 'inside', 'middle']);
    assert.deepEqual(box(walls.slice(0, 4).flatMap((w) => w.shape)), [-200, 8200, -200, 4200]);
    assert.deepEqual(box(walls[4].shape), [3950, 4050, -100, 4100]); // up to the centre lines of the outer walls
    // Together the four walls are exactly the ring round the rooms: no overlap, no hole.
    assert.equal(Math.round(walls.slice(0, 4).reduce((sum, w) => sum + area(w.shape), 0)), 8400 * 4400 - 8000 * 4000);
  });
}

check('all shapes go the same way round, so they can be filled as one', () => {
  const { s, lines, mid } = twoRooms();
  wall([...lines, mid], '150');
  assert.ok(wallsOf(s).every((w) => area(w.shape) > 0));
});

check('the side can be chosen', () => {
  const { s, lines } = twoRooms();
  wall(lines, '200', 0);
  assert.deepEqual(box(wallsOf(s).flatMap((w) => w.shape)), [-100, 8100, -100, 4100]);
  assert.equal(by(s, lines[0]).line, 'middle');
  const out = outerLines(s);
  lines.forEach((l) => { l.wall = { expr: '200', side: -out.get(l.id) }; });
  assert.deepEqual(box(wallsOf(s).flatMap((w) => w.shape)), [0, 8000, 0, 4000]);
  assert.equal(by(s, lines[0]).line, 'outside');
});

check('a room drawn next to another turns the wall between them into an inner wall', () => {
  const { s, lines } = twoRooms();
  const more = s.addChain(P([8000, 0], [11000, 0], [11000, 4000], [8000, 4000]), false, 1).lines;
  const out = outerLines(s);
  assert.equal(out.get(lines[1].id), 0);
  assert.ok(more.every((l) => out.get(l.id) !== 0));
});

check('a doorway does not let the outside in', () => {
  const s = sketch();
  // Starts on one side of a 900 mm opening, goes round and stops on the other side.
  const { lines } = s.addChain(P([2900, 0], [5000, 0], [5000, 3000], [0, 3000], [0, 0], [2000, 0]), false);
  wall(lines, '200');
  assert.ok(wallsOf(s).every((w) => w.exterior && w.line === 'inside'));
  assert.deepEqual(box(by(s, lines[0]).shape), [2900, 5200, -200, 0]); // stops at the opening
  // An opening right beside a corner, too.
  const c = sketch();
  const beside = c.addChain(P([900, 0], [5000, 0], [5000, 3000], [0, 3000], [0, 0]), false).lines;
  wall(beside, '200');
  assert.ok(wallsOf(c).every((w) => w.exterior), 'opening beside a corner');
});

check('a wall that ends just short of another one reaches it', () => {
  const { s, lines } = twoRooms();
  const near = s.addChain(P([6000, 40], [6000, 3960]), false).lines[0];
  wall([...lines, near], '100');
  assert.deepEqual(box([by(s, near).a, by(s, near).b]), [6000, 6000, -50, 4050]);
});

check('free-standing walls: in a room not an outer wall, alone on the line', () => {
  const { s, lines } = twoRooms();
  const pillar = s.addChain(P([1000, 1000], [1500, 1000], [1500, 1500], [1000, 1500]), true).lines;
  wall([...lines, ...pillar], '100');
  assert.ok(pillar.every((l) => !by(s, l).exterior));
  const t = sketch();
  const [single] = t.addChain(P([0, 0], [3000, 0]), false).lines;
  wall([single], '100');
  assert.deepEqual([by(t, single).line, ...box(by(t, single).shape)], ['middle', 0, 3000, -50, 50]);
});

check('thick and thin walls meet in a square corner', () => {
  const s = sketch();
  const [a, b] = s.addChain(P([0, 3000], [0, 0], [5000, 0]), false).lines;
  wall([a], '100', 0);
  wall([b], '300', 0);
  assert.deepEqual(box([...by(s, a).shape, ...by(s, b).shape]), [-50, 5000, -150, 3000]);
});

check('angled walls are cut along the corner', () => {
  const s = sketch();
  const { lines } = s.addChain(P([0, 0], [4000, 0], [6000, 2000], [0, 2000]), true);
  wall(lines, '200');
  const walls = wallsOf(s);
  assert.ok(walls.every((w) => w.exterior));
  const inside = (4000 + 6000) / 2 * 2000;
  const outline = P([-200, -200], [4000 + 200 * Math.tan(Math.PI / 8), -200], [6000 + 200 / Math.tan(Math.PI / 8), 2200], [-200, 2200]);
  assert.ok(Math.abs(walls.reduce((sum, w) => sum + area(w.shape), 0) - (area(outline) - inside)) < 1);
});

check('crossing walls and an L-shaped house', () => {
  const s = sketch();
  const { lines } = s.addChain(P([0, 0], [9000, 0], [9000, 4000], [5000, 4000], [5000, 8000], [0, 8000]), true);
  const v = s.addChain(P([2500, 0], [2500, 8000]), false).lines[0];
  const h = s.addChain(P([0, 4000], [5000, 4000]), false, 1).lines[0]; // ends in the inner corner
  wall([...lines, v, h], '100');
  assert.deepEqual(lines.map((l) => by(s, l).exterior), Array(6).fill(true));
  assert.deepEqual([by(s, v).exterior, by(s, h).exterior], [false, false]);
  assert.deepEqual(box(lines.flatMap((l) => by(s, l).shape)), [-100, 9100, -100, 8100]);
});

check('the second face from cad_offset is not made a wall as well', () => {
  const s = sketch();
  const { lines } = s.addChain(P([0, 0], [4000, 0], [4000, 3000]), false);
  s.offsetChain(lines.map((l) => l.id), 200);
  assert.deepEqual(wallCandidates(s).map((l) => l.id), lines.map((l) => l.id));
});

check('the plan: y up, centre lines, and the rest as lines', () => {
  const { s, lines } = twoRooms();
  assert.match(planOf(s).error, /no walls/);
  wall(lines, 'w');
  assert.match(planOf(s).error, /can't be worked out/);
  s.setParam('w', '200');
  s.addCircle(1000, 1000, 300);
  s.addArc(4000, 1000, 900, 0, Math.PI / 2);
  const plan = planOf(s);
  assert.equal(plan.walls.length, 4);
  assert.deepEqual(plan.walls[0], { a: [-100, 100], b: [8100, 100], thickness: 200, exterior: true });
  assert.equal(plan.lines.length, 3); // the middle line, the circle and the arc
  assert.deepEqual(plan.lines[0], [[4000, -0], [4000, -4000]]);
  assert.deepEqual(plan.lines[2][0], [4900, -1000]);
  assert.deepEqual(plan.lines[2].at(-1), [4000, -1900]);
  s.mmPerPx = null;
  assert.match(planOf(s).error, /no scale/);
});

check('walls survive saving, and old boards have none', () => {
  const { s, lines } = twoRooms();
  wall(lines, '200', 0);
  const back = Sketch.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.deepEqual(wallsOf(back), wallsOf(s));
  assert.deepEqual(wallsOf(new Sketch()), []);
});

check('80 walls are worked out fast enough to drag', () => {
  const s = sketch();
  for (let i = 0; i < 20; i++) {
    const [x, y] = [(i % 5) * 4000, Math.floor(i / 5) * 4000];
    s.addChain(P([x, y], [x + 4000, y], [x + 4000, y + 4000], [x, y + 4000]), true, 1);
  }
  wall(s.lines(), '100');
  const t = performance.now();
  for (let i = 0; i < 10; i++) wallsOf(s);
  const ms = (performance.now() - t) / 10;
  assert.ok(ms < 30, `${ms.toFixed(1)} ms`);
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
