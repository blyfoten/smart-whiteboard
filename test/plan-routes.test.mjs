// The plan export route against a stand-in for scan2cad. Run: node test/plan-routes.test.mjs
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const express = require('express');
const { attachPlanRoutes } = require('../plan-routes');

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

const servers = [];
const listen = (app) => new Promise((done) => {
  const s = app.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${s.address().port}`));
  servers.push(s);
});

const got = [];
const scan2cad = express().use(express.json());
scan2cad.post('/api/plan', (req, res) => {
  got.push(req.body);
  if (req.body.name === 'bad') return res.status(422).json({ detail: 'A wall is shorter than 10 mm.' });
  if (req.body.name === 'fields') return res.status(422).json({ detail: [{ loc: ['walls'] }] });
  return res.json({ id: 'abc' });
});
scan2cad.get('/api/jobs/abc/drawing.dwg', (req, res) => res.send(Buffer.from([0x41, 0x43, 0, 255])));
const backend = await listen(scan2cad);

const board = (env) => listen(attachTo(express().use(express.json()), env));
function attachTo(app, env) {
  attachPlanRoutes(app, { limiter: (req, res, next) => next(), env });
  return app;
}
const site = await board({ SCAN2CAD_URL: `${backend}/`, SCAN2CAD_PUBLIC_URL: 'https://cad.example' });
const post = (url, body) => fetch(`${url}/cad/export`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const walls = [{ a: [0, 0], b: [1000, 0], thickness: 100, exterior: true }];

await check('a file comes back byte for byte', async () => {
  const res = await post(site, { format: 'dwg', plan: { name: 'Köket', walls } });
  assert.equal(res.status, 200);
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0x41, 0x43, 0, 255]);
  assert.deepEqual(got.at(-1), { name: 'Köket', walls, lines: [], openings: [], rooms: [], keep: false });
});

await check('doors, windows and room names go along', async () => {
  const more = { openings: [{ wall: 0, kind: 'window', at: 500, width: 400 }], rooms: [{ name: 'Hall', at: [1, 2] }] };
  await post(site, { format: 'dwg', plan: { walls, ...more } });
  assert.deepEqual({ openings: got.at(-1).openings, rooms: got.at(-1).rooms }, more);
});

await check('3D answers with the page to open', async () => {
  const res = await post(site, { format: '3d', plan: { walls } });
  assert.deepEqual(await res.json(), { url: 'https://cad.example/?job=abc&view=3d' });
  assert.equal(got.at(-1).keep, true);
});

await check('refusals are passed on in words', async () => {
  let res = await post(site, { format: 'dxf', plan: { name: 'bad', walls } });
  assert.deepEqual([res.status, (await res.json()).message], [502, 'A wall is shorter than 10 mm.']);
  res = await post(site, { format: 'dxf', plan: { name: 'fields', walls } });
  assert.equal((await res.json()).message, 'scan2cad answered 422.');
  for (const body of [{ format: 'exe', plan: { walls } }, { format: 'dxf' }, { format: 'dxf', plan: { walls: [] } }, {}]) {
    assert.equal((await post(site, body)).status, 400);
  }
});

await check('without scan2cad the buttons say so', async () => {
  const bare = await board({});
  assert.equal((await post(bare, { format: 'dxf', plan: { walls } })).status, 503);
  const down = await board({ SCAN2CAD_URL: 'http://127.0.0.1:9' });
  const res = await post(down, { format: 'dxf', plan: { walls } });
  assert.deepEqual([res.status, (await res.json()).message], [502, 'scan2cad could not be reached.']);
  assert.equal((await post(down, { format: '3d', plan: { walls } })).status, 503);
});

servers.forEach((s) => s.close());
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
