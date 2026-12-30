// src/boards.js — multiple whiteboards, kept on the server and in this browser, with autosave.
//
// Every change is saved in localStorage at once and then sent to the server, so drawing goes on
// without a connection and other devices get the board. localStorage layout:
//   sw_boards         -> [{ id, name, updatedAt, rev, dirty, … }], see board-merge.js
//   sw_boards_gone    -> ids deleted here that the server has not heard of
//   sw_boards_person  -> whose boards these are; another person's list waits in sw_boards@<person>
//   sw_current_board  -> the board to open next time
//   sw_board_<id>     -> serialized canvas JSON, as of `rev` plus the changes if `dirty`
//
// The server refuses a change made from an older revision than its own. Both are then kept: the
// server's under the board's name, the one from here as a copy.
//
// The drawing is serialized with our custom object props; edge anchors (which
// hold live object references) are saved by target id and re-resolved on load,
// and node-editing controls (functions, not serializable) are re-attached.

import { getCanvas } from './canvas.js';
import { enablePointEditing } from './node-edit.js';
import { clearHistory } from './history.js';
import { freeArea } from './board-view.js';
import { mergeBoards, uniqueName } from './board-merge.js';
import * as server from './board-server.js';

const LIST_KEY = 'sw_boards';
const GONE_KEY = 'sw_boards_gone';
const PERSON_KEY = 'sw_boards_person';
const CURRENT_KEY = 'sw_current_board';
const DATA_PREFIX = 'sw_board_';
const ASK_EVERY = 5000; // ms between looks for changes from other devices
const RETRY_AFTER = 2000; // when the server did not answer
const FIRST_ANSWER_MS = 4000; // then start with what is in this browser

// Custom object properties to persist beyond Fabric's defaults.
const EXTRA_PROPS = ['id', '_isShape', '_isGraph', '_isExtracted', '_isSteps', '_aiId', '_anchors', '_equationData', '_plot', '_connect', '_arrowEnd'];

let _timer = null;
let _suspend = false;
let _full = false; // the open board is not saved in this browser because its storage is full
let _id = null; // the open board. Not read from localStorage: other tabs have boards of their own
let _rev = 0; // the server's revision that the open board comes from
let _last = null; // the open board as it was last loaded or saved
let _problem = null; // why the server does not have the latest changes
let _deleted = []; // boards that can be brought back
const _page = uid('p-'); // tells the server which saves come from this page
const _listeners = [];
const _extensions = [];

// Modules with board-scoped state outside the Fabric object list (e.g. the CAD
// sketch model) register { key, save() -> json?, load(json|undefined) }, and
// bounds() -> { left, top, width, height }? if it draws something that comes later.
// save()'s value is stored under `ext_<key>` in the board JSON; load() is
// called with it on board load, and with undefined for a fresh/blank board.
export function registerBoardExtension(ext) {
  if (ext && ext.key && typeof ext.save === 'function' && typeof ext.load === 'function') {
    _extensions.push(ext);
  }
}

function extensionsLoad(parsed) {
  _extensions.forEach((ext) => {
    try { ext.load(parsed ? parsed['ext_' + ext.key] : undefined); } catch (e) { /* ignore */ }
  });
}

function uid(p) {
  return `${p}${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function read(key, otherwise) {
  try {
    return JSON.parse(localStorage.getItem(key)) || otherwise;
  } catch (e) {
    return otherwise;
  }
}
const readList = () => read(LIST_KEY, []);
const readGone = () => read(GONE_KEY, []);
const writeList = (list) => store(LIST_KEY, JSON.stringify(list));

// Save in this browser. If it is full, make room by dropping copies the server has too.
function store(key, text) {
  try {
    localStorage.setItem(key, text);
    return true;
  } catch (e) { /* full */ }
  const spare = Object.keys(localStorage).filter((k) => k === LIST_KEY || k.startsWith(`${LIST_KEY}@`))
    .flatMap((k) => read(k, [])).filter((b) => b.rev && !b.dirty && b.id !== _id);
  for (const { id } of spare) {
    if (localStorage.getItem(DATA_PREFIX + id) === null) continue;
    localStorage.removeItem(DATA_PREFIX + id);
    try {
      localStorage.setItem(key, text);
      return true;
    } catch (e) { /* still full */ }
  }
  console.error('The browser has no room to save in.');
  return false;
}

// Change one board's entry in the list.
function note(id, change) {
  const list = readList();
  const entry = list.find((b) => b.id === id);
  if (!entry) return;
  Object.assign(entry, change);
  writeList(list);
}

export function getCurrentBoardId() {
  return _id;
}
function setCurrentBoardId(id) {
  _id = id;
  store(CURRENT_KEY, id);
}

export function listBoards() {
  // Stable creation order — switching (which bumps updatedAt) must not reorder.
  return readList().slice();
}

export function onBoardsChanged(cb) {
  _listeners.push(cb);
}
function emitChanged() {
  _listeners.forEach((cb) => {
    try { cb(); } catch (e) { /* ignore */ }
  });
}

// --- serialization ---

function ensureIds(canvas) {
  canvas.getObjects().forEach((o) => {
    if (!o.id) o.id = uid('o-');
  });
}

function serializeAnchors(canvas) {
  canvas.getObjects().forEach((o) => {
    if (o._edgeAnchors) {
      const ser = {};
      Object.keys(o._edgeAnchors).forEach((k) => {
        const a = o._edgeAnchors[k];
        if (a && a.target && a.target.id) ser[k] = { targetId: a.target.id, local: a.local };
      });
      o._anchors = ser;
    } else {
      o._anchors = undefined;
    }
  });
}

function snapshot(canvas) {
  ensureIds(canvas);
  serializeAnchors(canvas);
  const data = canvas.toObject(EXTRA_PROPS);
  // Defensive: make sure custom props are present even if toObject dropped them.
  // Filter to exported objects so indices line up with data.objects (transient
  // guide lines are excludeFromExport).
  const live = canvas.getObjects().filter((o) => !o.excludeFromExport);
  (data.objects || []).forEach((so, i) => {
    const o = live[i];
    if (!o) return;
    EXTRA_PROPS.forEach((p) => {
      if (o[p] !== undefined && so[p] === undefined) so[p] = o[p];
    });
  });
  _extensions.forEach((ext) => {
    try {
      const v = ext.save();
      if (v != null) data['ext_' + ext.key] = v;
    } catch (e) { /* ignore */ }
  });
  return JSON.stringify(data);
}

// --- save ---

// Returns false when there was no room for it in this browser and the server does not have it either.
export function saveCurrent() {
  const canvas = getCanvas();
  if (!canvas || !_id || _suspend) return true;
  clearTimeout(_timer);
  _timer = null;
  if (!readList().some((b) => b.id === _id)) return true; // just deleted
  const text = snapshot(canvas);
  if (text === _last && !_full) return true; // the canvas also reports changes that are none
  _last = text;
  const wasFull = _full;
  _full = !store(DATA_PREFIX + _id, text);
  if (_full) localStorage.removeItem(DATA_PREFIX + _id); // it is older than the entry says
  note(_id, { updatedAt: Date.now(), dirty: true, rev: _rev, by: _page });
  if (_full !== wasFull) emitChanged();
  sync();
  return !_full;
}

export function isStorageFull() {
  return _full;
}

// { kind, message } while the server lacks changes made here, otherwise null.
export function serverProblem() {
  return _problem;
}

// Leaving a board that could not be saved would lose what is on it.
async function mayLeave() {
  if (saveCurrent()) return true;
  await sync();
  return !_full || window.confirm('The latest changes to this board could not be saved, because the browser has no more room and the server could not be reached. Leave it anyway and lose them?');
}

export function scheduleAutosave() {
  if (_suspend) return;
  clearTimeout(_timer);
  _timer = setTimeout(saveCurrent, 800);
}

// --- in step with the server ---

// One thing at a time, so that no answer is overtaken by a later one.
let _queue = Promise.resolve();
function inTurn(fn) {
  const run = _queue.then(fn);
  _queue = run.catch((e) => { if (!e.kind) console.error('Boards:', e); });
  return run;
}

function setProblem(problem) {
  if ((_problem && _problem.message) === (problem && problem.message)) return;
  _problem = problem;
  emitChanged();
}

let _waiting = null; // a sync that has not started yet does for everyone who asks

// Send what the server lacks. Never throws; see serverProblem().
function sync() {
  if (_waiting) return _waiting;
  _waiting = inTurn(async () => {
    _waiting = null;
    try {
      await sendAll();
      setProblem(null);
    } catch (e) {
      if (!e.kind) throw e;
      setProblem(e);
    }
  }).catch(() => {});
  return _waiting;
}

async function sendAll() {
  for (const id of readGone()) {
    try {
      await server.sendDelete(id);
    } catch (e) {
      if (e.status !== 404) throw e; // never sent, or deleted already
    }
    store(GONE_KEY, JSON.stringify(readGone().filter((g) => g !== id)));
  }
  let refused = null;
  for (const { id } of readList()) {
    try {
      await sendOne(id);
    } catch (e) {
      if (e.kind !== 'refused') throw e;
      refused = e; // one bad board must not hold up the others
    }
  }
  if (refused) throw refused;
}

async function sendOne(id) {
  const entry = readList().find((b) => b.id === id);
  if (!entry) return;
  const mine = id === _id && entry.by === _page; // not if another tab changed it
  const latest = () => (mine && id === _id ? _last : localStorage.getItem(DATA_PREFIX + id));
  const named = () => {
    const now = readList().find((b) => b.id === id);
    if (now && now.name === entry.name) note(id, { renamed: undefined });
  };
  if (entry.dirty) {
    const text = latest();
    if (!text) { note(id, { dirty: false }); return; }
    const name = !entry.rev || entry.renamed ? entry.name : undefined; // else another device may have a newer one
    const answer = await server.sendBoard(id, { base: entry.rev || 0, name, by: entry.by, keep: entry.keep, text });
    if (answer.conflict) { await sendOne(keepBoth(id, text, answer, mine)); return; }
    const { rev, updatedAt } = answer;
    const done = latest() === text;
    if (mine && id === _id) _rev = rev;
    note(id, { rev, latest: rev, keep: undefined, ...(done ? { dirty: false, updatedAt } : {}) });
    if (name) named();
    if (mine && _full && done) { _full = false; emitChanged(); }
  } else if (entry.renamed) {
    await server.sendName(id, entry.name);
    named();
  }
}

// Another device was first with a change to this board: what is here becomes a board of its own.
// Returns the id of the copy.
function keepBoth(id, text, { conflict, rev }, mine) {
  let list = readList();
  const entry = list.find((b) => b.id === id);
  const copy = { id: uid('b-'), name: uniqueName(`${entry.name} (copy)`, list.map((b) => b.name)), updatedAt: Date.now(), dirty: true, by: _page };
  Object.assign(entry, { dirty: false, renamed: undefined, keep: undefined, rev: 0, latest: rev });
  if (conflict === 'deleted') list = list.filter((b) => b !== entry);
  list.push(copy);
  localStorage.removeItem(DATA_PREFIX + id);
  writeList(list);
  const open = mine && id === _id;
  store(DATA_PREFIX + copy.id, open ? _last : text);
  if (open) {
    setCurrentBoardId(copy.id);
    _rev = 0;
  }
  tell(`“${entry.name}” was also ${conflict} on another device. What you have here is kept as “${copy.name}”.`);
  emitChanged();
  return copy.id;
}

function isBlank(id) {
  const parsed = read(DATA_PREFIX + id, null);
  return !parsed || (!(parsed.objects || []).length && !_extensions.some((ext) => parsed[`ext_${ext.key}`]));
}

// Take in the server's list. Another person's boards are put aside until they are back.
function takeIn(remote, start) {
  const person = localStorage.getItem(PERSON_KEY);
  if (person && person !== remote.person) {
    if (!start) {
      saveCurrent();
      window.location.reload();
      throw Object.assign(new Error('Someone else has signed in.'), { kind: 'signed-out' });
    }
    [LIST_KEY, GONE_KEY].forEach((key) => {
      store(`${key}@${person}`, localStorage.getItem(key) || '[]');
      store(key, localStorage.getItem(`${key}@${remote.person}`) || '[]');
      localStorage.removeItem(`${key}@${remote.person}`);
    });
    localStorage.removeItem(CURRENT_KEY);
  }
  store(PERSON_KEY, remote.person);
  server.setPerson(remote.person);
  const deleted = remote.deleted.filter((b) => b.restorable);
  const news = JSON.stringify(deleted) !== JSON.stringify(_deleted);
  _deleted = deleted;
  const before = readList();
  const after = mergeBoards(before, remote, {
    start, gone: readGone(), isBlank, hasCopy: (id) => localStorage.getItem(DATA_PREFIX + id) !== null,
  });
  before.filter((b) => !after.some((a) => a.id === b.id)).forEach((b) => localStorage.removeItem(DATA_PREFIX + b.id));
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) writeList(after);
  if (changed || news) emitChanged();
}

function isBusy(canvas) {
  const active = canvas.getActiveObject();
  return _timer !== null || canvas._isCurrentlyDrawing || canvas._currentTransform || (active && active.isEditing);
}

// See what other devices have done, and show it if it is about the open board.
function look() {
  return inTurn(async () => {
    try {
      takeIn(await server.fetchList());
      await sendAll();
      setProblem(null);
    } catch (e) {
      if (!e.kind) throw e;
      setProblem(e);
      return;
    }
    if (_opening) return;
    const entry = readList().find((b) => b.id === _id);
    if (!entry) {
      if (_id === _deletedHere) return; // the panel is opening another
      tell('This board was deleted on another device.');
      const [next] = byLastChange();
      if (next) await loadBoard(next.id);
      else await startBlank('Board 1');
    } else if (entry.latest > _rev && !entry.dirty && !isBusy(getCanvas())) {
      await loadBoard(_id, { inPlace: true });
    }
  }).catch(() => {});
}

// --- telling the user ---

let _told = null;
function tell(text) {
  let box = document.getElementById('board-note');
  if (!box) {
    box = document.createElement('div');
    box.id = 'board-note';
    box.setAttribute('role', 'status');
    box.addEventListener('click', () => box.classList.add('hidden'));
    document.getElementById('container').appendChild(box);
  }
  box.textContent = text;
  box.classList.remove('hidden');
  clearTimeout(_told);
  _told = setTimeout(() => box.classList.add('hidden'), 12000);
}

// --- board management ---

export function createBoard(name) {
  const id = uid('b-');
  const list = readList();
  list.push({ id, name: name || uniqueName(`Board ${list.length + 1}`, list.map((b) => b.name)), updatedAt: Date.now() });
  writeList(list);
  emitChanged();
  return id;
}

export function renameBoard(id, name) {
  note(id, { name, renamed: true });
  const entry = readList().find((b) => b.id === id);
  if (entry && !entry.rev && !entry.latest) note(id, { dirty: true, by: _page }); // a name makes it worth sending
  emitChanged();
  sync();
}

let _deletedHere = null;

export function deleteBoard(id) {
  const entry = readList().find((b) => b.id === id);
  if (entry && entry.latest) _deleted = [..._deleted, { id, name: entry.name, deletedAt: Date.now() }];
  _deletedHere = id;
  store(GONE_KEY, JSON.stringify([...readGone(), id]));
  writeList(readList().filter((b) => b.id !== id));
  localStorage.removeItem(DATA_PREFIX + id);
  if (_full) saveCurrent(); // there is room now
  emitChanged();
  sync();
}

// Boards deleted in the last month, on any device: [{ id, name, deletedAt }].
export function deletedBoards() {
  return _deleted;
}

export async function bringBackBoard(id) {
  try {
    await sync(); // it may have been deleted a moment ago
    await inTurn(() => server.bringBack(id));
  } catch (e) {
    tell(e.message);
  }
  await look();
}

// How the open board was before: [{ rev, savedAt }], the newest first.
export async function boardVersions() {
  saveCurrent();
  await look();
  return server.fetchVersions(_id);
}

// Make the open board what it was. What is on it now is kept as a version too.
export async function goBackTo(rev) {
  const id = _id;
  saveCurrent();
  await look(); // going back from an older state than the server's would make a copy
  const data = await server.fetchVersion(id, rev);
  if (_id !== id) return;
  await show(data);
  note(id, { keep: true });
  _last = null;
  saveCurrent();
  await sync();
}

function restoreAfterLoad(canvas, parsedObjects) {
  const objs = canvas.getObjects();
  // Defensive: reassign custom props by index in case Fabric dropped them.
  (parsedObjects || []).forEach((so, i) => {
    const o = objs[i];
    if (!o) return;
    EXTRA_PROPS.forEach((p) => {
      if (so[p] !== undefined) o[p] = so[p];
    });
  });

  const byId = {};
  objs.forEach((o) => { if (o.id) byId[o.id] = o; });

  objs.forEach((o) => {
    if ((o.type === 'polyline' || o.type === 'polygon') && Array.isArray(o.points)) {
      enablePointEditing(o); // re-attach draggable node controls
    }
    if (o._anchors) {
      const anchors = {};
      Object.keys(o._anchors).forEach((k) => {
        const a = o._anchors[k];
        const target = a && byId[a.targetId];
        if (target) anchors[k] = { target, local: a.local };
      });
      o._edgeAnchors = anchors;
    }
  });
}

// Put board JSON (or nothing) on the canvas.
async function show(parsed) {
  const canvas = getCanvas();
  _suspend = true;
  try {
    if (parsed) {
      await canvas.loadFromJSON(parsed);
      restoreAfterLoad(canvas, parsed.objects);
    } else {
      canvas.clear();
    }
    extensionsLoad(parsed);
    canvas.backgroundColor = 'white';
    canvas.discardActiveObject();
    canvas.requestRenderAll();
  } finally {
    _suspend = false;
  }
  clearHistory(); // a freshly loaded board starts with an empty undo stack
  window.extractedEquationData = null;
}

// A board from a larger screen must not end up outside this one: zoom out until all of it shows.
const OVERHANG = 0.05; // of the screen; what was drawn to the edge may stick out a little

export function showAll(canvas) {
  canvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
  const boxes = canvas.getObjects().filter((o) => o._cad || !o.excludeFromExport).map((o) => o.getBoundingRect());
  _extensions.forEach((ext) => { const box = ext.bounds && ext.bounds(); if (box) boxes.push(box); });
  if (!boxes.length) return;
  const x1 = Math.min(...boxes.map((b) => b.left));
  const y1 = Math.min(...boxes.map((b) => b.top));
  const x2 = Math.max(...boxes.map((b) => b.left + b.width));
  const y2 = Math.max(...boxes.map((b) => b.top + b.height));
  const [w, h] = [canvas.getWidth(), canvas.getHeight()];
  if (x1 >= -w * OVERHANG && y1 >= -h * OVERHANG && x2 <= w * (1 + OVERHANG) && y2 <= h * (1 + OVERHANG)) return;
  const { c, size } = freeArea();
  const zoom = Math.max(0.05, Math.min(1, size.w / Math.max(1, x2 - x1), size.h / Math.max(1, y2 - y1)));
  canvas.setViewportTransform([zoom, 0, 0, zoom, c.x - ((x1 + x2) / 2) * zoom, c.y - ((y1 + y2) / 2) * zoom]);
}

let _loads = 0;
let _opening = 0; // boards the user has asked for that are on their way
let _showing = Promise.resolve(); // one board at a time on the canvas

function open(id, rev) {
  clearTimeout(_timer); // it was about the board before
  _timer = null;
  setCurrentBoardId(id);
  _rev = rev;
  _full = false;
}

// Open a board, from this browser if its copy is the latest, otherwise from the server.
// `inPlace`: it is open already and was changed elsewhere. Returns false if it could not be opened.
export async function loadBoard(id, options = {}) {
  if (options.inPlace) return _opening ? false : load(id, true);
  _opening += 1;
  try {
    return await load(id, false);
  } finally {
    _opening -= 1;
  }
}

async function load(id, inPlace) {
  const canvas = getCanvas();
  if (!canvas) return false;
  const turn = ++_loads;
  const entry = readList().find((b) => b.id === id) || {};
  let text = localStorage.getItem(DATA_PREFIX + id);
  let rev = entry.rev || 0;
  if (!entry.dirty && entry.latest && (text === null || entry.latest !== rev)) {
    try {
      const got = await server.fetchBoard(id);
      ({ rev } = got);
      text = JSON.stringify(got.data);
    } catch (e) {
      if (text === null) { tell(`The board could not be opened. ${e.message}`); return false; }
    }
    if (turn !== _loads) return false; // another board was chosen meanwhile
    if (inPlace && (_id !== id || isBusy(canvas))) return false;
    if (!inPlace) saveCurrent(); // what was drawn on the old board while waiting
    note(id, { rev, latest: Math.max(rev, entry.latest) });
    if (!store(DATA_PREFIX + id, text)) localStorage.removeItem(DATA_PREFIX + id);
  }
  const shown = _showing.then(async () => {
    if (turn !== _loads) return false;
    open(id, rev);
    await show(text ? JSON.parse(text) : null);
    if (!inPlace) showAll(canvas);
    _last = snapshot(canvas);
    emitChanged();
    return true;
  });
  _showing = shown.catch(() => {});
  return shown;
}

// Save the current board, then switch to another.
export async function switchToBoard(id) {
  if (!await mayLeave()) return;
  await loadBoard(id);
}

async function startBlank(name) {
  _loads += 1;
  await _showing;
  const id = createBoard(name);
  open(id, 0);
  await show(null);
  const canvas = getCanvas();
  canvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
  _last = snapshot(canvas);
  _full = !store(DATA_PREFIX + id, _last);
  emitChanged();
  return id;
}

// Create a new blank board and switch to it. Returns null if the user stays on this one.
export async function newBoard() {
  if (!await mayLeave()) return null;
  return startBlank();
}

const byLastChange = () => readList().sort((a, b) => b.updatedAt - a.updatedAt);

// Initialize: open the board that was open here last, or else the one that was changed last on
// any device, or a first one. Then autosave and keep in step with the server.
export async function initBoards() {
  const canvas = getCanvas();
  if (!canvas) return;
  server.setPerson(localStorage.getItem(PERSON_KEY));
  await inTurn(async () => {
    try {
      takeIn(await server.fetchList(FIRST_ANSWER_MS), true);
    } catch (e) {
      if (!e.kind) throw e;
      setProblem(e);
    }
  }).catch(() => {});

  const last = localStorage.getItem(CURRENT_KEY);
  const choices = byLastChange().sort((a, b) => (b.id === last) - (a.id === last));
  let opened = false;
  for (const b of choices) {
    opened = await loadBoard(b.id);
    if (opened) break;
  }
  if (!opened) await startBlank(choices.length ? undefined : 'Board 1');
  sync();

  ['object:added', 'object:removed', 'object:modified', 'path:created'].forEach((ev) =>
    canvas.on(ev, scheduleAutosave)
  );
  window.addEventListener('beforeunload', saveCurrent);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveCurrent(); else look(); });
  window.addEventListener('online', look);
  const again = () => setTimeout(async () => {
    if (!document.hidden) await look();
    again();
  }, _problem ? RETRY_AFTER : ASK_EVERY);
  again();
}
