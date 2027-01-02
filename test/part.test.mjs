// Plain-Node checks for outlines as solid parts. Run: node test/part.test.mjs
// With SOLIDCRAFT_CLI set, the last ones also make real parts.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Sketch } from '../src/cad/sketch.js';
import { partOf } from '../src/cad/part.js';

const require = createRequire(import.meta.url);
const express = require('express');
const { attachPartRoutes, scriptOf, verdict } = require('../part-routes');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

const P = (...xy) => xy.map(([x, y]) => ({ x, y }));
// 0.5 mm per pixel, 10 mm thick.
function sketch(thickness = '10') {
  const s = new Sketch();
  s.mmPerPx = 0.5;
  if (thickness) s.setParam('thickness', thickness);
  return s;
}
const plate = (s) => s.addChain(P([0, 0], [80, 0], [80, 40], [0, 40]), true);

// --- what the part is ---

await check('an outline with a hole, turned so that y points up', () => {
  const s = sketch('2 * 5');
  plate(s);
  s.addCircle(20, 10, 4);
  const part = partOf(s);
  assert.equal(part.thickness, 10);
  assert.equal(part.lines.length, 4);
  assert.deepEqual(part.lines[1].map((p) => p.map((v) => v + 0)), [[80, 0], [80, -40]]);
  assert.deepEqual(part.circles, [{ c: [20, -10], r: 4 }]);
});

await check('what is missing is said in words', () => {
  const s = sketch('');
  assert.match(partOf(s).error, /Draw the outline/);
  const { lines } = plate(s);
  assert.match(partOf(s).error, /how thick/);
  s.setParam('thickness', '-3');
  assert.match(partOf(s).error, /how thick/);
  s.setParam('thickness', '3');
  s.mmPerPx = null;
  assert.match(partOf(s).error, /no scale/);
  s.mmPerPx = 1;
  lines.forEach((l) => { l.wall = { expr: '100' }; });
  assert.match(partOf(s).error, /only walls/);
});

await check('an open outline is an error, also beside a closed one', () => {
  const s = sketch();
  plate(s);
  s.addChain(P([10, 10], [20, 10], [20, 20]), false);
  assert.match(partOf(s).error, /not closed: 2 ends meet/);
});

await check('a line that divides the part is fine, though the solver leaves it a hair short', () => {
  const s = sketch();
  plate(s);
  s.addChain(P([40, 0.004], [40, 39.999]), false);
  const part = partOf(s);
  assert.deepEqual(part.lines[4].map((p) => p[1] + 0), [0, -40]);
});

await check('a hand-drawn arc is joined to its lines; one far away is not', () => {
  const s = sketch();
  s.addChain(P([0, 0], [-40, 0], [-40, 40], [0, 40]), false);
  s.addArc(1, 20.5, 19, -Math.PI / 2 + 0.05, Math.PI / 2 - 0.02);
  const [[start, through, end]] = partOf(s).arcs;
  assert.deepEqual([start, end].map((p) => p.map((v) => v + 0)), [[0, 0], [0, -40]]);
  assert.ok(Math.abs(through[0] - 20) < 0.01); // it still bulges as far as it was drawn
  s.arcs()[0].r = 8;
  assert.match(partOf(s).error, /not closed: 4 ends meet/);
});

await check('two arcs make a closed outline between them', () => {
  const s = sketch();
  s.addArc(0, 0, 20, 0.02, Math.PI - 0.03);
  s.addArc(0, 0, 20, Math.PI + 0.01, 2 * Math.PI - 0.01);
  const { arcs } = partOf(s);
  assert.deepEqual([arcs[1][0], arcs[1][2]], [arcs[0][2], arcs[0][0]]);
});

// --- the server's side ---

const good = { thickness: 10, lines: [[[0, 0], [40, 0]], [[40, 0], [40, 40]], [[40, 40], [0, 40]], [[0, 40], [0, 0]]], circles: [{ c: [10, 10], r: 4 }], arcs: [] };

await check('only numbers reach SolidCraft', () => {
  assert.equal(scriptOf(good).commands.length, 9);
  for (const bad of [null, {}, { ...good, thickness: '10' }, { ...good, thickness: 0 }, { ...good, lines: [[[0, 0], ['W', 0]]] },
    { ...good, lines: 'x' }, { ...good, circles: [{ c: [0, 0], r: -1 }] }, { ...good, circles: [null] }, { ...good, arcs: [[[0, 0], [1, 1]]] },
    { thickness: 1 }, { ...good, lines: Array(501).fill(good.lines[0]) }, { ...good, thickness: 1e9 }]) assert.equal(scriptOf(bad), null);
});

await check('a doubtful shape is refused', () => {
  const report = { bodies: [{ closed: true }], timeline: [], total: { volume_mm3: 5, bbox: { min: [0, 0, 0], max: [1, 2, 3] } } };
  assert.deepEqual(verdict(report), { bodies: 1, volume: 5, size: [1, 2, 3] });
  assert.throws(() => verdict({ ...report, timeline: [{ warning: 'Boolean retry' }] }), /not sure.*Boolean retry/);
  assert.throws(() => verdict({ ...report, bodies: [{ closed: false }] }), /solid part/);
  assert.throws(() => verdict({ ...report, bodies: [] }), /solid part/);
});

const servers = [];
const site = (env) => new Promise((done) => {
  const app = express().use(express.json());
  attachPartRoutes(app, { limiter: (req, res, next) => next(), env });
  const s = app.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${s.address().port}/cad/part`));
  servers.push(s);
});
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('whiteboard-part-')).length;
const before = leftovers();

// A stand-in that writes what it was given and what it can see.
const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-solidcraft-')), 'cli');
fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  eval) if grep -q '"13 mm"' part.json; then echo "error: step 9 (solid.extrude): no closed profiles" >&2; exit 1; fi
    echo '{"bodies":[{"closed":true}],"timeline":[],"total":{"volume_mm3":5,"bbox":{"min":[0,0,0],"max":[1,2,3]}}}';;
  run) sleep 0.2; env > "$5";;
  snapshot) printf png > part.png;;
esac
`, { mode: 0o755 });

await check('files, previews and refusals', async () => {
  process.env.SECRET_FOR_TEST = 'sesame';
  const url = await site({ SOLIDCRAFT_CLI: fake });
  const file = await post(url, { format: 'step', part: good });
  assert.equal(file.status, 200);
  const seen = await file.text();
  assert.match(seen, /HOME=.*whiteboard-part-/);
  assert.doesNotMatch(seen, /sesame/); // the server's keys stay here
  assert.deepEqual(await (await post(url, { format: 'preview', part: good })).json(), { bodies: 1, volume: 5, size: [1, 2, 3], picture: 'data:image/png;base64,cG5n' });
  const no = await post(url, { format: 'stl', part: { ...good, thickness: 13 } });
  assert.deepEqual([no.status, (await no.json()).message], [422, 'SolidCraft could not make this part: no closed profiles']);
  assert.equal((await post(url, { format: 'toString', part: good })).status, 400);
  assert.equal((await post(url, { format: 'stl', part: {} })).status, 400);
  assert.equal((await post(await site({}), { format: 'stl', part: good })).status, 503);
  assert.equal((await post(await site({ SOLIDCRAFT_CLI: '/nowhere' }), { format: 'stl', part: good })).status, 502);
  const many = await Promise.all(Array.from({ length: 15 }, () => post(url, { format: 'stl', part: good })));
  assert.deepEqual(many.map((r) => r.status).sort(), [...Array(12).fill(200), 429, 429, 429]);
});

if (process.env.SOLIDCRAFT_CLI) {
  await check('the real SolidCraft makes what was drawn', async () => {
    const url = await site({ SOLIDCRAFT_CLI: process.env.SOLIDCRAFT_CLI });
    const s = sketch();
    s.addChain(P([0, 0], [-40, 0], [-40, 40], [0, 40]), false);
    s.addArc(0, 20, 20, -Math.PI / 2 + 0.05, Math.PI / 2 - 0.02);
    s.addCircle(-20, 20, 5);
    const made = await (await post(url, { format: 'preview', part: partOf(s) })).json();
    assert.ok(Math.abs(made.volume - 10 * (1600 + 200 * Math.PI - 25 * Math.PI)) < 1, `${made.volume}`);
    assert.deepEqual(made.size.map(Math.round), [60, 40, 10]);
    const files = await Promise.all(['step', 'stl', '3mf', 'sc'].map(async (format) => Buffer.from(await (await post(url, { format, part: partOf(s) })).arrayBuffer())));
    assert.match(files[0].toString('latin1', 0, 20), /^ISO-10303-21/);
    assert.equal(files[1].length, 84 + 50 * files[1].readUInt32LE(80));
    assert.equal(files[2].toString('latin1', 0, 2), 'PK');
    assert.ok(files[3].length > 1000);
  });
}

await check('no temporary files are left', () => assert.equal(leftovers(), before));

fs.rmSync(path.dirname(fake), { recursive: true });
servers.forEach((s) => s.close());
console.log(`\n${passed} passed`);
