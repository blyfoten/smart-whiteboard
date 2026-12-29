// src/boards.js — multiple whiteboards persisted to localStorage, with autosave.
//
// localStorage layout:
//   sw_boards         -> [{ id, name, updatedAt }]
//   sw_current_board  -> active board id
//   sw_board_<id>     -> serialized canvas JSON
//
// The drawing is serialized with our custom object props; edge anchors (which
// hold live object references) are saved by target id and re-resolved on load,
// and node-editing controls (functions, not serializable) are re-attached.

import { getCanvas } from './canvas.js';
import { enablePointEditing } from './node-edit.js';
import { suspend as historySuspend, clearHistory } from './history.js';

const LIST_KEY = 'sw_boards';
const CURRENT_KEY = 'sw_current_board';
const DATA_PREFIX = 'sw_board_';

// Custom object properties to persist beyond Fabric's defaults.
const EXTRA_PROPS = ['id', '_isShape', '_isGraph', '_isExtracted', '_isSteps', '_aiId', '_anchors', '_equationData', '_plot', '_connect', '_arrowEnd'];

let _timer = null;
let _suspend = false;
let _full = false; // the last save failed because the browser's storage is full
const _listeners = [];
const _extensions = [];

// Modules with board-scoped state outside the Fabric object list (e.g. the CAD
// sketch model) register { key, save() -> json?, load(json|undefined) }.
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

function readList() {
  try {
    return JSON.parse(localStorage.getItem(LIST_KEY)) || [];
  } catch (e) {
    return [];
  }
}
function writeList(list) {
  localStorage.setItem(LIST_KEY, JSON.stringify(list));
}

export function getCurrentBoardId() {
  return localStorage.getItem(CURRENT_KEY);
}
function setCurrentBoardId(id) {
  localStorage.setItem(CURRENT_KEY, id);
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

// Returns false when there was no room; the board is then as it was last saved.
export function saveCurrent() {
  const canvas = getCanvas();
  if (!canvas) return true;
  let id = getCurrentBoardId();
  if (!id) id = createBoard('Untitled');
  const list = readList();
  const entry = list.find((b) => b.id === id);
  if (!entry) return true; // just deleted
  const wasFull = _full;
  try {
    localStorage.setItem(DATA_PREFIX + id, snapshot(canvas));
    entry.updatedAt = Date.now();
    writeList(list);
    _full = false;
  } catch (e) {
    console.error('Saving the board failed:', e.message);
    _full = true;
  }
  if (_full !== wasFull) emitChanged();
  return !_full;
}

export function isStorageFull() {
  return _full;
}

// Leaving a board that could not be saved would lose what is on it.
function mayLeave() {
  return saveCurrent() || window.confirm('The latest changes to this board could not be saved, because the browser has no more room. Leave it anyway and lose them?');
}

export function scheduleAutosave() {
  if (_suspend) return;
  clearTimeout(_timer);
  _timer = setTimeout(saveCurrent, 800);
}

// --- board management ---

export function createBoard(name) {
  const id = uid('b-');
  const list = readList();
  list.push({ id, name: name || `Board ${list.length + 1}`, updatedAt: Date.now() });
  writeList(list);
  emitChanged();
  return id;
}

export function renameBoard(id, name) {
  const list = readList();
  const entry = list.find((b) => b.id === id);
  if (entry) {
    entry.name = name;
    writeList(list);
    emitChanged();
  }
}

export function deleteBoard(id) {
  let list = readList();
  list = list.filter((b) => b.id !== id);
  writeList(list);
  localStorage.removeItem(DATA_PREFIX + id);
  if (_full) saveCurrent(); // there is room now
  emitChanged();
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

export async function loadBoard(id) {
  const canvas = getCanvas();
  if (!canvas) return;
  setCurrentBoardId(id);
  const json = localStorage.getItem(DATA_PREFIX + id);
  _suspend = true;
  try {
    if (json) {
      const parsed = JSON.parse(json);
      await canvas.loadFromJSON(parsed);
      restoreAfterLoad(canvas, parsed.objects);
      extensionsLoad(parsed);
    } else {
      canvas.clear();
      extensionsLoad(null);
    }
    canvas.backgroundColor = 'white';
    canvas.discardActiveObject();
    canvas.requestRenderAll();
  } finally {
    _suspend = false;
  }
  clearHistory(); // a freshly loaded board starts with an empty undo stack
  window.extractedEquationData = null;
  emitChanged();
}

// Save the current board, then switch to another.
export async function switchToBoard(id) {
  if (!mayLeave()) return;
  await loadBoard(id);
}

// Create a new blank board and switch to it. Returns null if the user stays on this one.
export async function newBoard() {
  if (!mayLeave()) return null;
  const id = createBoard();
  _suspend = true;
  try {
    const canvas = getCanvas();
    canvas.clear();
    canvas.backgroundColor = 'white';
    canvas.requestRenderAll();
    extensionsLoad(null);
  } finally {
    _suspend = false;
  }
  setCurrentBoardId(id);
  clearHistory();
  window.extractedEquationData = null;
  saveCurrent();
  emitChanged();
  return id;
}

// Initialize: load the active board (or create the first one), then autosave.
export async function initBoards() {
  const canvas = getCanvas();
  if (!canvas) return;

  const id = getCurrentBoardId();
  const list = readList();
  if (id && list.find((b) => b.id === id) && localStorage.getItem(DATA_PREFIX + id)) {
    await loadBoard(id);
  } else {
    historySuspend(() => {
      canvas.clear();
      canvas.backgroundColor = 'white';
      canvas.requestRenderAll();
    });
    extensionsLoad(null);
    const newId = createBoard('Board 1');
    setCurrentBoardId(newId);
    clearHistory();
    saveCurrent();
  }

  ['object:added', 'object:removed', 'object:modified', 'path:created'].forEach((ev) =>
    canvas.on(ev, scheduleAutosave)
  );
  window.addEventListener('beforeunload', saveCurrent);
}
