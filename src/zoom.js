// src/zoom.js — moving about on the board without a touchscreen: the buttons in the corner,
// and the mouse wheel (alone it moves the board, with Ctrl or ⌘ it zooms at the pointer).
// Two fingers on a touchscreen are in canvas.js.

import { Point } from 'fabric';
import { iconButton } from './icons.js';
import { showAll } from './boards.js';

const STEPS = [0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 10];
const LINE = 16; // px; some mice report lines instead of pixels

const clamp = (zoom) => Math.min(STEPS[STEPS.length - 1], Math.max(STEPS[0], zoom));

function step(canvas, dir) {
  const now = canvas.getZoom();
  const next = dir > 0 ? STEPS.find((s) => s > now * 1.01) : [...STEPS].reverse().find((s) => s < now * 0.99);
  if (next) canvas.zoomToPoint(new Point(canvas.getWidth() / 2, canvas.getHeight() / 2), next);
}

function onWheel(canvas, e) {
  e.preventDefault(); // or the browser zooms the page
  if (canvas._isCurrentlyDrawing || canvas._currentTransform) return; // mid-stroke or mid-drag
  const unit = e.deltaMode === 1 ? LINE : 1;
  if (e.ctrlKey || e.metaKey) {
    const by = Math.exp(-Math.max(-50, Math.min(50, e.deltaY * unit)) * 0.01);
    const box = canvas.upperCanvasEl.getBoundingClientRect();
    canvas.zoomToPoint(new Point(e.clientX - box.left, e.clientY - box.top), clamp(canvas.getZoom() * by));
    return;
  }
  const [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY];
  canvas.relativePan(new Point(-dx * unit, -dy * unit));
}

export function initZoom(canvas) {
  const bar = document.getElementById('zoom');
  if (!canvas || !bar) return;
  const percent = document.createElement('span');
  percent.className = 'zoom-percent';
  const all = iconButton('chip', 'all', 'Show all', 'Show the whole board', () => {
    showAll(canvas);
    canvas.requestRenderAll();
  });
  bar.append(
    iconButton('chip', 'minus', '', 'Zoom out', () => step(canvas, -1)),
    percent,
    iconButton('chip', 'plus', '', 'Zoom in', () => step(canvas, 1)),
    all,
  );
  const update = () => {
    const [zoom, , , , x, y] = canvas.viewportTransform;
    percent.textContent = `${Math.round(zoom * 100)} %`;
    all.hidden = Math.abs(zoom - 1) < 0.001 && Math.abs(x) < 1 && Math.abs(y) < 1;
  };
  canvas.on('after:render', update);
  canvas.on('mouse:wheel', ({ e }) => onWheel(canvas, e));
  update();
}
