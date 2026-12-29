// src/board-view.js — which part of the board the user can actually see.
//
// The canvas fills the whole window and the panels float on top of it. The voice
// assistant only gets the canvas, so without this it draws under the panels.
// Everything is in percent (0-100) of the board.

import { getCanvas } from './canvas.js';

const PANELS = [
  ['.ui-element', 'toolbar'],
  ['#sub-toolbar', 'toolbar'],
  ['#boards-panel', 'Boards panel'],
  ['#cad-panel', 'CAD panel'],
  ['#plan-panel', 'Open plan panel'],
  ['#output-panel', 'output panel'],
  ['#debug-panel', 'debug panel'],
];

const round = (v) => Math.round(v * 10) / 10;

// [{ name, x, y, width, height }] of every visible panel over the board.
export function coveredAreas() {
  const canvas = getCanvas();
  const el = canvas && canvas.lowerCanvasEl;
  const board = el && el.getBoundingClientRect();
  if (!board || !board.width || !board.height) return [];
  const out = [];
  for (const [selector, name] of PANELS) {
    for (const panel of document.querySelectorAll(selector)) {
      const r = panel.getBoundingClientRect();
      const left = Math.max(r.left, board.left);
      const top = Math.max(r.top, board.top);
      const right = Math.min(r.right, board.right);
      const bottom = Math.min(r.bottom, board.bottom);
      if (right - left < 2 || bottom - top < 2) continue;
      out.push({
        name,
        x: round(((left - board.left) / board.width) * 100),
        y: round(((top - board.top) / board.height) * 100),
        width: round(((right - left) / board.width) * 100),
        height: round(((bottom - top) / board.height) * 100),
      });
    }
  }
  return out;
}

// The board's shape and its free area: the largest part that no panel covers.
// The output panel fills up as a conversation goes on, so it counts at the height
// it is allowed to grow to, not the height it happens to have now.
const OUTPUT_GROWS_TO = 44; // percent; max-height in index.html plus padding

export function boardView() {
  const canvas = getCanvas();
  const output = document.getElementById('output-panel');
  const open = output && !output.classList.contains('collapsed');
  let areas = [{ x1: 0, y1: 0, x2: 100, y2: 100 }];
  for (const p of coveredAreas()) {
    const bottom = p.y + p.height;
    const top = p.name === 'output panel' && open ? Math.min(p.y, bottom - OUTPUT_GROWS_TO) : p.y;
    // What is left of an area beside, above and below the panel.
    areas = areas.flatMap((a) => {
      if (p.x >= a.x2 || p.x + p.width <= a.x1 || top >= a.y2 || bottom <= a.y1) return [a];
      return [{ ...a, x2: p.x }, { ...a, x1: p.x + p.width }, { ...a, y2: top }, { ...a, y1: bottom }]
        .filter((b) => b.x2 - b.x1 > 20 && b.y2 - b.y1 > 20);
    });
  }
  const best = areas.sort((a, b) => (b.x2 - b.x1) * (b.y2 - b.y1) - (a.x2 - a.x1) * (a.y2 - a.y1))[0]
    || { x1: 0, y1: 0, x2: 100, y2: 100 };
  return {
    widthToHeight: canvas ? Math.round((canvas.getWidth() / canvas.getHeight()) * 100) / 100 : 1,
    free: {
      x: round(best.x1), y: round(best.y1), width: round(best.x2 - best.x1), height: round(best.y2 - best.y1),
      cx: round((best.x1 + best.x2) / 2), cy: round((best.y1 + best.y2) / 2),
    },
  };
}

// Where to put something large, on the canvas itself: the middle of the free area, and how
// much of it to fill.
const FILL = 0.85;

export function freeArea() {
  const canvas = getCanvas();
  const { free } = boardView();
  const [zoomX, , , zoomY, left, top] = canvas.viewportTransform;
  const [w, h] = [canvas.getWidth() / 100, canvas.getHeight() / 100];
  return {
    c: { x: (free.cx * w - left) / zoomX, y: (free.cy * h - top) / zoomY },
    size: { w: (free.width * w * FILL) / zoomX, h: (free.height * h * FILL) / zoomY },
  };
}

// Why a drawn box (percent) is not fully visible, or null when it is.
export function visibilityProblem(b) {
  const SLACK = 1; // stroke width and rounding
  if (b.x < -SLACK || b.y < -SLACK || b.x + b.width > 100 + SLACK || b.y + b.height > 100 + SLACK) {
    return 'partly outside the board';
  }
  const hit = coveredAreas().find((p) =>
    Math.min(b.x + b.width, p.x + p.width) - Math.max(b.x, p.x) > SLACK &&
    Math.min(b.y + b.height, p.y + p.height) - Math.max(b.y, p.y) > SLACK);
  return hit ? `partly hidden behind the ${hit.name}` : null;
}
