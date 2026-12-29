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
const ID = 'ae8218347dcc';
const PNG = Buffer.from([0x89, 0x50, 0, 255]);
let answerReading;
scan2cad.get('/api/drawings', (req, res) => res.json({ drawings: [{ id: ID, name: 'Hus', walls: 4, rooms: 2 }] }));
scan2cad.get(`/api/drawings/${ID}/thumb.png`, (req, res) => res.type('png').send(PNG));
scan2cad.get(`/api/jobs/${ID}/image.png`, (req, res) => res.type('png').send(PNG));
scan2cad.get(`/api/jobs/${ID}/plan`, (req, res) => res.json({ id: ID, walls: [], page: [1, 2] }));
scan2cad.get('/api/status', (req, res) => res.json({ readers: [{ spec: 'best' }, { spec: 'other' }] }));
scan2cad.post('/api/convert', express.raw({ type: () => true, limit: '60mb' }), (req, res) => {
  got.push(`${req.get('content-type')}\n${req.body.toString('latin1')}`);
  answerReading = (status, body) => res.status(status).json(body);
});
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

await check('saved plans and their pictures are passed on', async () => {
  const get = (path) => fetch(`${site}/cad/plans${path}`);
  assert.deepEqual((await (await get('')).json()).plans.map((p) => p.name), ['Hus']);
  assert.deepEqual((await (await get(`/${ID}`)).json()).page, [1, 2]);
  for (const path of ['thumb', 'picture']) {
    const res = await get(`/${ID}/${path}`);
    assert.deepEqual([res.headers.get('content-type'), Buffer.from(await res.arrayBuffer())], ['image/png', PNG]);
  }
  for (const id of ['000000000000', 'abc', '..%2Fstatus', `${ID}%2F..`]) assert.equal((await get(`/${id}`)).status, 404, id);
});

const send = (url, body, name = 'Kök & hall "1".png') => fetch(`${url}/cad/plans`, {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) }, body,
});
const until = async (url, key, state) => {
  for (let i = 0; i < 100; i++) {
    const reading = await (await fetch(`${url}/cad/readings/${key}`)).json();
    if (state === 'asked' ? answerReading : reading.state === state) return reading;
    await new Promise((r) => { setTimeout(r, 20); });
  }
  throw new Error(`never ${state}`);
};

await check('a new plan is read in the background', async () => {
  answerReading = null;
  const res = await send(site, PNG);
  assert.equal(res.status, 202);
  const { reading } = await res.json();
  assert.equal((await until(site, reading, 'asked')).state, 'reading');
  const form = got.at(-1);
  assert.match(form, /^multipart\/form-data; boundary=/);
  assert.match(Buffer.from(form, 'latin1').toString(), /filename="Kök & hall  1 .png"/);
  assert.ok(form.includes('best') && form.includes(PNG.toString('latin1')));
  answerReading(200, { id: ID });
  assert.deepEqual(await until(site, reading, 'done'), { state: 'done', id: ID });
});

await check('a failed reading says why', async () => {
  answerReading = null;
  const { reading } = await (await send(site, PNG)).json();
  await until(site, reading, 'asked');
  answerReading(422, { detail: 'No floor plan was found.' });
  assert.equal((await until(site, reading, 'failed')).message, 'No floor plan was found.');
  assert.equal((await fetch(`${site}/cad/readings/unknown`)).status, 404);
  assert.equal((await send(site, '')).status, 400);
  const res = await send(site, Buffer.alloc(51 * 1024 * 1024));
  assert.deepEqual([res.status, (await res.json()).message], [413, 'The file is larger than 50 MB.']);
});

await check('two readings at a time', async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) {
    answerReading = null;
    const { reading } = await (await send(site, PNG)).json();
    await until(site, reading, 'asked');
    keys.push([reading, answerReading]);
  }
  assert.equal((await send(site, PNG)).status, 429);
  for (const [key, answer] of keys) { answer(200, { id: ID }); await until(site, key, 'done'); }
});

await check('without scan2cad the buttons say so', async () => {
  const bare = await board({});
  assert.equal((await post(bare, { format: 'dxf', plan: { walls } })).status, 503);
  const down = await board({ SCAN2CAD_URL: 'http://127.0.0.1:9' });
  const res = await post(down, { format: 'dxf', plan: { walls } });
  assert.deepEqual([res.status, (await res.json()).message], [502, 'scan2cad could not be reached.']);
  assert.equal((await post(down, { format: '3d', plan: { walls } })).status, 503);
  assert.deepEqual([(await fetch(`${bare}/cad/plans`)).status, (await send(bare, PNG)).status, (await fetch(`${down}/cad/plans`)).status], [503, 503, 502]);
  const { reading } = await (await send(down, PNG)).json();
  assert.equal((await until(down, reading, 'failed')).message, 'scan2cad could not be reached.');
});

servers.forEach((s) => s.close());
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
