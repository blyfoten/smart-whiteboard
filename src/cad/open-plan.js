// src/cad/open-plan.js — the "Open plan" panel: a scan, photo or PDF of an existing plan,
// or one scan2cad has saved, as walls to go on drawing in.
//
// A picture is shown at once, faded and locked under the sketch, while an AI reads it. That
// takes minutes, so the server does it in the background (plan-routes.js) and this asks how
// it goes. The walls are then laid on the picture, straightened by scan2cad. If the reading
// fails the picture stays, to draw over by hand.

import { getCanvas } from '../canvas.js';
import { freeArea } from '../board-view.js';
import { getSketch, setScan, replaceSketch } from './cad-mode.js';
import { sketchOfPlan } from './import-plan.js';
import { listBoards, getCurrentBoardId, newBoard, renameBoard, saveCurrent } from '../boards.js';

const ASK_EVERY = 3000; // ms
const MAX_MISSES = 10; // questions in a row the server may fail to answer
const PICTURE_CHARS = 220000; // boards share about 5 MB of browser storage
const SIDES = [1600, 1300, 1000, 700];

let _panel = null;
let _status = null;
let _list = null;
let _job = null; // the reading under way: { key, name, board, started }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function say(text, { bad = false, more = [] } = {}) {
  if (!_status) return;
  _status.replaceChildren(el('div', bad ? 'cad-status-bad' : '', text), ...more.map((m) => el('div', 'plan-note', m)));
}

async function ask(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (e) {
    throw new Error('The server could not be reached.');
  }
  if (res.ok) return res;
  const { message } = await res.json().catch(() => ({}));
  throw Object.assign(new Error(message || (res.status === 413 ? 'The file is too large.' : `The server answered ${res.status}.`)), { status: res.status });
}

// A picture small enough to be saved with the board: { src, width, height }.
async function shrink(blob) {
  const picture = await createImageBitmap(blob);
  const { width, height } = picture;
  const canvas = document.createElement('canvas');
  let src = '';
  for (const side of SIDES) {
    const k = Math.min(1, side / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * k));
    canvas.height = Math.max(1, Math.round(height * k));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
    src = canvas.toDataURL('image/jpeg', 0.55);
    if (src.length <= PICTURE_CHARS) break;
  }
  picture.close();
  return { src, width, height };
}

// The board to put a plan on: this one if nothing is drawn on it, otherwise a new one.
async function boardFor(name) {
  const drawn = getCanvas().getObjects().some((o) => !o._cad && !o.excludeFromExport);
  let id = getCurrentBoardId();
  const board = listBoards().find((b) => b.id === id);
  const fresh = drawn || !getSketch().isEmpty();
  if (fresh) {
    id = await newBoard();
    if (!id) throw new Error('There is no room for another board. Delete one you do not need.');
  }
  if (fresh || !board || /^(Board \d+|Untitled)$/.test(board.name)) renameBoard(id, name);
  return id;
}

// Save now, and give up the picture if it does not fit.
function keep() {
  if (saveCurrent() || !getSketch().scan) return [];
  setScan(null);
  return [saveCurrent()
    ? 'The browser has no room for the picture, so only the walls are kept. Delete boards you do not need to make room.'
    : 'The browser has no room to save this board. Delete boards you do not need.'];
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Lay a plan scan2cad has out on the board.
async function lay(id) {
  const plan = await (await ask(`/cad/plans/${id}`)).json();
  if (!plan.walls.length) throw new Error('There are no walls in this plan.');
  const { sketch, moved, red, lost, skipped } = sketchOfPlan(plan);
  const notes = [];
  if ((plan.plans || []).length > 1) notes.push(`The sheet has ${plan.plans.length} plans. Open the others from the list below.`);
  if (plan.picture) {
    try {
      const { src } = await shrink(await (await ask(`/cad/plans/${id}/picture`)).blob());
      sketch.scan = { src, x: 0, y: 0, width: plan.page[0], height: plan.page[1] };
    } catch (e) {
      notes.push(`The picture could not be shown. ${e.message}`);
    }
  }
  if (red) notes.push(`${count(red, 'door or window', 'doors or windows')} did not fit in the wall. They are red: move or delete them before you download the plan.`);
  if (lost) notes.push(`${count(lost, 'door or window', 'doors or windows')} had no wall and were left out.`);
  if (moved) notes.push(`${count(moved, 'door or window', 'doors or windows')} had to be moved a little.`);
  if (skipped) notes.push(`${count(skipped, 'very short wall')} left out.`);
  if ((plan.lines || []).length) notes.push('Only walls, doors, windows and room names are editable. Stairs, fixtures and other lines are not taken along.');
  return { plan, sketch, notes: [...notes, ...(plan.warnings || [])] };
}

function show({ sketch, notes }) {
  replaceSketch(sketch, freeArea());
  const parts = [count(sketch.lines().length, 'wall'), count(sketch.openings.length, 'door or window', 'doors and windows'), count(sketch.rooms.length, 'named room')];
  say(`${parts.join(', ')}. Compare them with the picture before you rely on them.`, { more: [...keep(), ...notes] });
}

async function openSaved(id, name) {
  say(`Opening ${name}…`);
  try {
    const made = await lay(id);
    await boardFor(name);
    show(made);
  } catch (e) {
    say(e.message, { bad: true });
  }
}

const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

async function follow(job) {
  let misses = 0;
  for (;;) {
    const s = Math.round((Date.now() - job.started) / 1000);
    say(`Reading ${job.name}… ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, { more: ['This takes one to several minutes. You can go on working; the plan ends up in the list below.'] });
    await wait(ASK_EVERY);
    try {
      const { state, id, message } = await (await ask(`/cad/readings/${job.key}`)).json();
      misses = 0;
      if (state === 'done') return id;
      if (state === 'failed') throw Object.assign(new Error(message), { status: 422 });
    } catch (e) {
      misses += 1;
      if (e.status === 422 || e.status === 404 || misses > MAX_MISSES) throw e; // else it may be restarting
    }
  }
}

async function read(file) {
  if (_job) { say('One plan at a time: another is still being read.', { bad: true }); return; }
  const name = file.name.replace(/\.[^.]+$/, '') || 'Plan';
  const job = { name, started: Date.now() };
  _job = job;
  let shown = false;
  try {
    say(`Sending ${name}…`);
    const picture = await shrink(file).catch(() => null); // a PDF has none until it is read
    job.board = await boardFor(name);
    if (picture) {
      const { c, size } = freeArea();
      const k = Math.min(size.w / picture.width, size.h / picture.height);
      const [width, height] = [picture.width * k, picture.height * k];
      // An empty sketch may still have the scale of what was there before.
      const u = getSketch().mmPerPx || 1;
      setScan({ src: picture.src, x: (c.x - width / 2) * u, y: (c.y - height / 2) * u, width: width * u, height: height * u });
      shown = true;
      keep();
    }
    const res = await ask('/cad/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
      body: file,
    });
    job.key = (await res.json()).reading;
    const id = await follow(job);
    refreshList();
    const made = await lay(id);
    if (getCurrentBoardId() === job.board && getSketch().isEmpty()) show(made);
    else say(`${name} has been read. Open it from the list below.`);
  } catch (e) {
    const more = shown ? ['The picture is still on its board. Draw over it, and give one line its real length to set the scale.'] : [];
    say(e.message, { bad: true, more });
  } finally {
    _job = null;
  }
}

async function refreshList() {
  if (!_list) return;
  try {
    const { plans } = await (await ask('/cad/plans')).json();
    if (!plans.length) { _list.replaceChildren(el('div', 'cad-empty', 'No saved plans.')); return; }
    _list.replaceChildren(...plans.map((p) => {
      const row = el('button', 'plan-row');
      const thumb = el('img');
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.src = `/cad/plans/${encodeURIComponent(p.id)}/thumb`;
      const text = el('span');
      text.append(el('b', '', p.name), el('small', '', `${count(p.walls, 'wall')}, ${count(p.rooms, 'room')}`));
      row.append(thumb, text);
      row.addEventListener('click', () => openSaved(p.id, p.name));
      return row;
    }));
  } catch (e) {
    _list.replaceChildren(el('div', 'cad-empty', e.message));
  }
}

function build() {
  _panel = el('div', 'hidden');
  _panel.id = 'plan-panel';
  const header = el('div', 'cad-panel-header');
  const close = el('button', 'cad-del', '✕');
  close.title = 'Close';
  close.addEventListener('click', () => togglePlanPanel(false));
  header.append(el('span', '', 'Open a plan'), close);

  const input = el('input');
  input.type = 'file';
  input.accept = 'image/*,.pdf';
  input.hidden = true;
  input.addEventListener('change', () => {
    const [file] = input.files;
    input.value = '';
    if (file) read(file);
  });
  const choose = el('button', 'cad-add', 'Choose a scan, photo or PDF');
  choose.addEventListener('click', () => input.click());

  _status = el('div', 'plan-status');
  _status.setAttribute('role', 'status');
  _list = el('div');
  _panel.append(header, choose, input, _status, el('div', 'cad-section-title', 'Plans saved in scan2cad'), _list);
  document.getElementById('container').appendChild(_panel);
}

export function togglePlanPanel(force) {
  if (!_panel) build();
  const open = force !== undefined ? force : _panel.classList.contains('hidden');
  _panel.classList.toggle('hidden', !open);
  if (open) refreshList();
}
