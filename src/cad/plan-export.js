// src/cad/plan-export.js — the sketch's walls as DXF, DWG or a 3D view.
//
// scan2cad makes the files. The server passes the walls on (plan-routes.js), so the
// browser only needs scan2cad's own page for the 3D view.

import { getSketch, getSolveStatus } from './cad-mode.js';
import { planOf } from './walls.js';
import { listBoards, getCurrentBoardId } from '../boards.js';

const given = () => (listBoards().find((b) => b.id === getCurrentBoardId()) || {}).name;

// What to call a file: the board's name, without what a file name can't have.
export function boardName(otherwise) {
  return (given() || '').replace(/[\\/:*?"<>|]+/g, ' ').trim() || otherwise;
}

export function save(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// format: 'dxf', 'dwg' or '3d'. Returns null when it worked, or what went wrong.
export async function exportPlan(format) {
  if (!getSolveStatus().ok) return 'The dimensions contradict each other. Delete one of them first.';
  const plan = planOf(getSketch());
  if (plan.error) return plan.error;

  // A page opened after waiting for the server would be blocked as a pop-up.
  const tab = format === '3d' ? window.open('', '_blank') : null;
  if (format === '3d' && !tab) return 'The browser blocked the 3D page. Allow pop-ups for this site and try again.';
  if (tab) {
    tab.opener = null;
    tab.document.title = '3D view';
    tab.document.body.textContent = 'Making the 3D view…';
  }
  const name = given() || 'Plan';
  try {
    const res = await fetch('/cad/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format, plan: { name, ...plan } }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || `The server answered ${res.status}.`);
    if (tab) tab.location.replace((await res.json()).url);
    else save(await res.blob(), `${boardName('Plan')}.${format}`);
    return null;
  } catch (e) {
    if (tab) tab.close();
    return e instanceof TypeError ? 'The server could not be reached.' : e.message;
  }
}
