// src/boards-panel.js — collapsible left panel to switch / manage saved boards.

import {
  listBoards, getCurrentBoardId, switchToBoard, newBoard,
  renameBoard, deleteBoard, onBoardsChanged, isStorageFull, serverProblem,
  deletedBoards, bringBackBoard, boardVersions, goBackTo,
} from './boards.js';

let _versions = null; // under the open board when shown: { id, list } or { id, text }
let _showDeleted = false;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const when = (time) => new Date(time).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const PROBLEMS = {
  offline: 'The server can’t be reached. Your changes are kept in this browser and sent when it is back.',
  'signed-out': 'You are signed out, so changes are only kept in this browser. Reload the page to sign in.',
};

async function showVersions(id) {
  _versions = { id, text: 'Looking for earlier versions…' };
  renderList();
  try {
    const list = await boardVersions();
    if (_versions && _versions.id === id) _versions = { id, list };
  } catch (e) {
    _versions = { id, text: e.message };
  }
  renderList();
}

function versionRows() {
  const box = el('div', 'board-versions');
  if (_versions.text || !_versions.list.length) {
    box.appendChild(el('div', 'boards-hint', _versions.text || 'No earlier versions yet. One is kept about every ten minutes while you draw.'));
    return box;
  }
  box.appendChild(el('div', 'boards-hint', 'Go back to:'));
  _versions.list.forEach(({ rev, savedAt }) => {
    const row = el('button', 'boards-link', when(savedAt));
    row.title = 'What is on the board now is kept as a version too';
    row.addEventListener('click', async () => {
      const { id } = _versions;
      try {
        await goBackTo(rev);
        await showVersions(id);
      } catch (e) {
        _versions = { id, text: e.message };
        renderList();
      }
    });
    box.appendChild(row);
  });
  return box;
}

function deletedRows() {
  const box = el('div', 'boards-deleted');
  const toggle = el('button', 'boards-link', `${_showDeleted ? '▾' : '▸'} Deleted boards (${deletedBoards().length})`);
  toggle.addEventListener('click', () => { _showDeleted = !_showDeleted; renderList(); });
  box.appendChild(toggle);
  if (_showDeleted) {
    deletedBoards().forEach((b) => {
      const row = el('div', 'board-row');
      const name = el('span', 'board-name', b.name);
      name.title = `Deleted ${when(b.deletedAt)}`;
      const back = el('button', 'boards-link', 'Bring back');
      back.addEventListener('click', () => bringBackBoard(b.id));
      row.append(name, back);
      box.appendChild(row);
    });
  }
  return box;
}

function renderList() {
  const list = document.getElementById('boards-list');
  if (!list) return;
  list.innerHTML = '';
  const currentId = getCurrentBoardId();
  if (isStorageFull()) {
    list.appendChild(el('div', 'boards-full', 'The browser has no more room, so the latest changes are not saved. Delete a board you do not need.'));
  }
  const problem = serverProblem();
  if (problem) list.appendChild(el('div', 'boards-full', PROBLEMS[problem.kind] || problem.message));
  if (_versions && _versions.id !== currentId) _versions = null;

  listBoards().forEach((b) => {
    const row = el('div', 'board-row' + (b.id === currentId ? ' active' : ''));

    const name = el('span', 'board-name', b.name);
    name.title = 'Switch to this board';
    name.addEventListener('click', () => switchToBoard(b.id));

    const history = el('button', 'board-act', '🕘');
    history.title = 'Earlier versions';
    history.addEventListener('click', () => {
      if (!_versions) { showVersions(b.id); return; }
      _versions = null;
      renderList();
    });

    const rename = el('button', 'board-act', '✎');
    rename.title = 'Rename';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      const n = prompt('Rename board:', b.name);
      if (n && n.trim()) renameBoard(b.id, n.trim());
    });

    const del = el('button', 'board-act', '🗑');
    del.title = 'Delete';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      const boards = listBoards();
      if (boards.length <= 1) {
        alert('Can’t delete the last board.');
        return;
      }
      if (!confirm(`Delete “${b.name}” on all your devices? You can bring it back for 30 days.`)) return;
      const wasCurrent = b.id === currentId;
      deleteBoard(b.id);
      if (wasCurrent) {
        const next = listBoards()[0];
        if (next) switchToBoard(next.id);
      }
    });

    row.appendChild(name);
    if (b.id === currentId) row.appendChild(history);
    row.appendChild(rename);
    row.appendChild(del);
    list.appendChild(row);
    if (_versions && b.id === currentId) list.appendChild(versionRows());
  });
  if (deletedBoards().length) list.appendChild(deletedRows());
}

export function initBoardsPanel() {
  const panel = document.getElementById('boards-panel');
  if (!panel) return;

  const collapseBtn = document.getElementById('boards-collapse');
  const newBtn = document.getElementById('boards-new');

  if (collapseBtn) {
    collapseBtn.addEventListener('click', () => {
      const collapsed = panel.classList.toggle('collapsed');
      collapseBtn.textContent = collapsed ? '›' : '‹';
      collapseBtn.title = collapsed ? 'Show boards' : 'Hide boards';
    });
  }
  if (newBtn) {
    newBtn.addEventListener('click', () => newBoard());
  }

  onBoardsChanged(renderList);
  renderList();
}
