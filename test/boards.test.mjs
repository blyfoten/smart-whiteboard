// Boards on the server, and the browser's list in step with it. Run: node test/boards.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mergeBoards, uniqueName } from '../src/board-merge.js';

const require = createRequire(import.meta.url);
const express = require('express');
const { BoardStore, personOf, thin } = require('../board-store');
const { attachBoardRoutes } = require('../board-routes');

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boards-'));
const MIN = 60000;
const DAY = 24 * 60 * MIN;
let time = 1.8e12;
const store = new BoardStore(dir, () => time);
const P = personOf('someone@example.com');
const put = (id, base, text, more = {}) => store.write(P, id, { base, text, by: 'page-a', ...more });
const files = (id) => fs.readdirSync(path.join(dir, P, id)).sort();

await check('a board is saved, read and listed', () => {
  assert.equal(put('b-one', 0, '{"n":1}', { name: 'Hus' }).rev, 1);
  assert.equal(put('b-one', 1, '{"n":2}').rev, 2);
  assert.equal(store.read(P, 'b-one'), '{"n":2}');
  assert.deepEqual(store.list(P).boards.map((b) => [b.id, b.name, b.rev]), [['b-one', 'Hus', 2]]);
});

await check('it is still there after a restart', () => {
  const again = new BoardStore(dir, () => time);
  assert.equal(again.read(P, 'b-one'), '{"n":2}');
  assert.equal(again.list(P).boards[0].name, 'Hus');
});

await check('a change from an older revision is refused and changes nothing', () => {
  assert.equal(put('b-one', 1, '{"n":9}', { by: 'page-b' }).conflict, 'changed');
  assert.equal(put('b-one', 0, '{"n":9}', { by: 'page-b' }).conflict, 'changed');
  assert.equal(store.read(P, 'b-one'), '{"n":2}');
});

await check('the same content again is no change, and a lost answer does no harm', () => {
  assert.equal(put('b-one', 1, '{"n":2}', { by: 'page-b' }).rev, 2);
  assert.equal(put('b-one', 1, '{"n":3}').rev, 3); // page-a never heard that 2 was saved
  assert.equal(store.read(P, 'b-one'), '{"n":3}');
});

await check('a version is kept every ten minutes and after a pause, not for every change', () => {
  put('b-v', 0, '0');
  for (let i = 1; i <= 60; i++) { time += MIN; put('b-v', i, String(i)); }
  const during = store.versions(P, 'b-v');
  assert.ok(during.length >= 5 && during.length <= 7, String(during.length));
  time += DAY;
  put('b-v', 61, 'next day');
  assert.equal(store.read(P, 'b-v', store.versions(P, 'b-v')[0].rev), '60');
  assert.equal(files('b-v').length, store.versions(P, 'b-v').length + 2, 'one file each, the current one and meta.json');
});

await check('`keep` keeps what is replaced, once', () => {
  time += MIN;
  put('b-v', 62, 'draft');
  const n = store.versions(P, 'b-v').length;
  put('b-v', 63, 'back', { keep: true });
  assert.equal(store.versions(P, 'b-v').length, n + 1);
  put('b-v', 64, 'draft', { keep: true });
  put('b-v', 65, 'back', { keep: true });
  assert.equal(store.versions(P, 'b-v').length, n + 2);
});

await check('old versions are thinned to one a day, however old they are', () => {
  const all = [];
  for (let d = 0; d < 100; d++) for (let i = 0; i < 5; i++) all.push({ rev: d * 5 + i, savedAt: d * DAY + i * 20 * MIN });
  const left = thin(all);
  assert.equal(left.length, 60);
  assert.deepEqual(left.slice(-20), all.slice(-20));
  assert.ok(left.slice(0, 40).every((v) => v.rev % 5 === 4));
  assert.deepEqual(thin(all.slice(0, 3)), all.slice(0, 3));
});

await check('a deleted board can be brought back for a month, and stays known as deleted', () => {
  put('b-del', 0, 'x', { name: 'Bort' });
  assert.ok(store.remove(P, 'b-del'));
  assert.equal(store.read(P, 'b-del'), null);
  assert.equal(put('b-del', 1, 'y').conflict, 'deleted');
  time += 29 * DAY;
  assert.ok(store.list(P).deleted[0].restorable);
  assert.ok(store.bringBack(P, 'b-del'));
  assert.equal(store.read(P, 'b-del'), 'x');
  store.remove(P, 'b-del');
  time += 31 * DAY;
  assert.deepEqual(store.list(P).deleted.map((b) => [b.id, b.restorable]), [['b-del', false]]);
  assert.deepEqual(files('b-del'), ['meta.json']);
  assert.ok(!store.bringBack(P, 'b-del'));
});

const app = express().use(express.json());
attachBoardRoutes(app, { store: new BoardStore(path.join(dir, 'web')) });
const site = await new Promise((done) => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
const call = async (method, url, { as = 'a@example.com', body, headers } = {}) => {
  const res = await fetch(`http://127.0.0.1:${site.address().port}${url}`, {
    method, headers: { 'X-Auth-Request-Email': as, ...(body && { 'Content-Type': 'application/json' }), ...headers }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const board = (n) => ({ objects: [{ n }] });

await check('over the web: save, read, rename, versions, delete', async () => {
  assert.equal((await call('PUT', '/boards/b-web', { body: { base: 0, name: ' A\n board ', data: board(1) } })).body.rev, 1);
  assert.equal((await call('PUT', '/boards/b-web', { body: { base: 1, keep: true, data: board(2) } })).body.rev, 2);
  assert.deepEqual((await call('GET', '/boards/b-web')).body, { rev: 2, data: board(2) });
  assert.equal((await call('PUT', '/boards/b-web', { body: { base: 1, data: board(3) } })).status, 409);
  const [{ rev }] = (await call('GET', '/boards/b-web/versions')).body.versions;
  assert.deepEqual((await call('GET', `/boards/b-web/versions/${rev}`)).body.data, board(1));
  assert.equal((await call('GET', '/boards')).body.boards[0].name, 'A board');
  await call('PATCH', '/boards/b-web', { body: { name: 'New' } });
  assert.equal((await call('GET', '/boards')).body.boards[0].name, 'New');
  assert.equal((await call('DELETE', '/boards/b-web')).status, 200);
  assert.equal((await call('GET', '/boards/b-web')).status, 404);
  assert.equal((await call('PATCH', '/boards/b-web', { body: { deleted: false } })).status, 200);
});

await check('everyone has their own boards', async () => {
  const [a, b] = [(await call('GET', '/boards')).body, (await call('GET', '/boards', { as: 'b@example.com' })).body];
  assert.equal(a.boards.length, 1);
  assert.equal(b.boards.length, 0);
  assert.notEqual(a.person, b.person);
  assert.ok(!JSON.stringify(a).includes('example.com'));
  for (const url of ['/boards/b-web', '/boards/b-web/versions', '/boards/b-web/versions/1']) {
    assert.equal((await call('GET', url, { as: 'b@example.com' })).status, 404, url);
  }
  assert.equal((await call('DELETE', '/boards/b-web', { as: 'b@example.com' })).status, 404);
  assert.equal((await call('GET', '/boards', { as: 'A@Example.com ' })).body.person, a.person);
  const mixedUp = await call('PUT', '/boards/b-x', { as: 'b@example.com', headers: { 'X-Board-Person': a.person }, body: { data: board(1) } });
  assert.equal(mixedUp.status, 412);
});

await check('nothing but boards, and nowhere but in the folder', async () => {
  assert.equal((await call('PUT', '/boards/b-bad', { body: { data: 'x' } })).status, 400);
  assert.equal((await call('PUT', '/boards/b-bad', { body: {} })).status, 400);
  for (const id of ['..%2F..%2Fx', '%2E%2E', 'a.b', 'x'.repeat(65)]) {
    assert.equal((await call('PUT', `/boards/${id}`, { body: { data: board(1) } })).status, 404, id);
  }
});
site.close();
fs.rmSync(dir, { recursive: true });

// --- the browser's list ---

const remote = (boards = [], deleted = []) => ({ boards, deleted });
const theirs = (id, rev, name = id) => ({ id, name, rev, updatedAt: 100 });
const merge = (local, r, more = {}) => mergeBoards(local, r, { hasCopy: () => true, isBlank: () => false, ...more });

await check('a new browser gets the boards of the others and drops its own blank one', () => {
  const list = merge([{ id: 'mine', name: 'Board 1' }], remote([theirs('a', 3), theirs('b', 1)]), { start: true, isBlank: () => true });
  assert.deepEqual(list.map((b) => [b.id, b.rev, b.latest]), [['a', 0, 3], ['b', 0, 1]]);
  const kept = merge([{ id: 'mine', name: 'Board 1' }], remote(), { start: true, isBlank: () => true });
  assert.deepEqual(kept, [{ id: 'mine', name: 'Board 1' }]);
  assert.equal(merge([{ id: 'mine', name: 'Board 1' }], remote([theirs('a', 3)]), { isBlank: () => true }).length, 2);
});

await check('boards from before the server are sent, under a name of their own', () => {
  const list = merge([{ id: 'x', name: 'Board 1' }, { id: 'y', name: 'Kök' }], remote([theirs('a', 1, 'Board 1')]), { start: true });
  assert.deepEqual(list.map((b) => [b.id, b.name, !!b.dirty]), [['a', 'Board 1', false], ['x', 'Board 1 (2)', true], ['y', 'Kök', true]]);
  assert.equal(uniqueName('A', ['A', 'A (2)']), 'A (3)');
});

await check('changes here and there', () => {
  const local = [
    { id: 'a', name: 'old', rev: 2, latest: 2 },
    { id: 'b', name: 'mine', rev: 1, renamed: true, dirty: true, updatedAt: 7 },
    { id: 'c', name: 'c', rev: 1 },
    { id: 'd', name: 'd', rev: 1, dirty: true },
    { id: 'e', name: 'e', rev: 4 },
    { id: 'f', name: 'f', rev: 4 },
  ];
  const list = merge(local, remote([theirs('a', 5, 'new'), theirs('b', 1), theirs('g', 1)], [{ id: 'c' }, { id: 'd' }]), { gone: ['g'], hasCopy: (id) => id !== 'f' });
  assert.deepEqual(list, [
    { id: 'a', name: 'new', rev: 2, latest: 5, updatedAt: 100 },
    { id: 'b', name: 'mine', rev: 1, latest: 1, renamed: true, dirty: true, updatedAt: 7 },
    { id: 'd', name: 'd', rev: 1, dirty: true }, // deleted there, changed here: not thrown away
    { id: 'e', name: 'e', rev: 0, latest: 0, dirty: true }, // the server has lost it
  ]);
});

console.log(`\n${passed} checks passed`);
