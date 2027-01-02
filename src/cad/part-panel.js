// src/cad/part-panel.js — the "Part" panel: the sketch's outlines given a thickness, as a
// picture and as files for CAD programs and 3D printers.
//
// part.js says what the part is and the server makes it (part-routes.js). The thickness is the
// parameter `thickness` of the sketch, so it is saved with the board.

import { iconButton } from '../icons.js';
import { getSketch, getSolveStatus, onCadChanged, cadApiSetParam, formatValue } from './cad-mode.js';
import { partOf, THICKNESS } from './part.js';
import { boardName, save } from './plan-export.js';

const SETTLE_MS = 500; // a drag changes the sketch on every move
const FILES = [
  ['step', 'STEP', 'For any CAD program'],
  ['stl', 'STL', 'For 3D printing'],
  ['3mf', '3MF', 'For 3D printing, with the units'],
  ['sc', 'SolidCraft', 'To go on working on the part in SolidCraft'],
];

let _panel = null;
let _input = null;
let _picture = null;
let _status = null;
let _buttons = [];
let _shown = null; // the part in the picture, as text
let _timer = null;
let _typing = false; // what is in the field has not been taken over yet

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function say(text, bad = false) {
  _status.textContent = text;
  _status.classList.toggle('cad-status-bad', bad);
}

const isOpen = () => !!_panel && !_panel.classList.contains('hidden');

function current() {
  return getSolveStatus().ok ? partOf(getSketch()) : { error: 'The dimensions contradict each other. Delete one of them first.' };
}

async function ask(format, part) {
  let res;
  try {
    res = await fetch('/cad/part', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format, part }),
    });
  } catch (e) {
    throw new Error('The server could not be reached.');
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || `The server answered ${res.status}.`);
  return res;
}

function volumeText(mm3) {
  return mm3 < 1e6 ? `${formatValue(mm3 / 1000)} cm³` : `${formatValue(mm3 / 1e6)} dm³`;
}

async function refresh() {
  if (!isOpen()) return;
  const param = getSketch().params.find((p) => p.name === THICKNESS);
  if (!_typing) _input.value = param ? param.expr : '';
  const part = current();
  const text = JSON.stringify(part);
  if (text === _shown) return;
  _shown = text;
  _picture.hidden = true;
  _buttons.forEach((b) => { b.disabled = true; });
  if (part.error) { say(part.error, true); return; }
  say('Making the part…');
  try {
    const made = await (await ask('preview', part)).json();
    if (_shown !== text) return; // the sketch has changed since
    _picture.src = made.picture;
    _picture.hidden = false;
    say(`${made.size.map(formatValue).join(' × ')} mm, ${volumeText(made.volume)}${made.bodies > 1 ? `, ${made.bodies} separate pieces` : ''}`);
    _buttons.forEach((b) => { b.disabled = false; });
  } catch (e) {
    if (_shown !== text) return;
    _shown = null; // so that opening the panel again tries again
    say(e.message, true);
  }
}

async function download(format, button) {
  const part = current();
  if (part.error) { say(part.error, true); return; }
  button.disabled = true;
  try {
    save(await (await ask(format, part)).blob(), `${boardName('Part')}.${format}`);
  } catch (e) {
    say(e.message, true);
  }
  button.disabled = false;
}

function build() {
  _panel = el('div', 'panel hidden');
  _panel.id = 'part-panel';
  const header = el('div', 'panel-header');
  header.append(el('h2', '', 'Part'), iconButton('chip plain', 'close', '', 'Close', () => togglePartPanel(false)));

  const row = el('label', 'cad-row');
  _input = el('input', 'cad-param-input');
  _input.placeholder = '10, 1,5 cm or an expression';
  _input.addEventListener('change', () => {
    _typing = false;
    const res = cadApiSetParam(THICKNESS, _input.value.trim(), !_input.value.trim());
    if (!res.error) return;
    _shown = null; // the next refresh replaces this message
    say('This thickness can\'t be worked out.', true);
  });
  _input.addEventListener('input', () => { _typing = true; });
  // Let go of the field, so that undo and delete are about the board again.
  _input.addEventListener('keydown', (e) => { if (e.key === 'Enter') _input.blur(); });
  row.append(el('span', '', 'Thickness'), _input);

  _picture = el('img', 'part-picture');
  _picture.alt = 'The part in 3D';
  _status = el('div', 'plan-status');
  _status.setAttribute('role', 'status');
  const files = el('div', 'part-files');
  _buttons = FILES.map(([format, label, title]) => {
    const button = iconButton('chip', 'file', label, title, () => download(format, button));
    return button;
  });
  files.append(..._buttons);
  _panel.append(header, row, _picture, _status, files);
  document.getElementById('container').appendChild(_panel);

  onCadChanged(() => {
    clearTimeout(_timer);
    _timer = setTimeout(refresh, SETTLE_MS);
  });
}

export function togglePartPanel(force) {
  if (!_panel) build();
  const open = force !== undefined ? force : !isOpen();
  _panel.classList.toggle('hidden', !open);
  if (open) refresh();
}
