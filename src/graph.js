// src/graph.js — render Chart.js graph as fabric Image on canvas

import Chart from 'chart.js/auto';
import { getCanvas, getCanvasBoundingBox } from './canvas.js';
import { getMode } from './modes.js';
import { suspend as historySuspend, pushComposite } from './history.js';
import { Image as FabricImage } from 'fabric';

// Offscreen canvas for rendering the chart
let _offscreenCanvas = null;
// Last graph rendered, so a settings change (gridlines) can re-render it.
let _lastGraph = null;

const INK = '#1f2937'; // slate ink for axes/labels — reads like pen on whiteboard

// A small filled arrowhead at the positive end of an axis. dir: 'right' | 'up'.
function _arrowhead(ctx, x, y, dir) {
  const s = 7;
  ctx.beginPath();
  if (dir === 'right') {
    ctx.moveTo(x, y);
    ctx.lineTo(x - s, y - s * 0.6);
    ctx.lineTo(x - s, y + s * 0.6);
  } else {
    ctx.moveTo(x, y);
    ctx.lineTo(x - s * 0.6, y + s);
    ctx.lineTo(x + s * 0.6, y + s);
  }
  ctx.closePath();
  ctx.fill();
}

// Chart.js plugin: draw arrowheads at the axis ends and the axis names (x and
// the dependent variable) beside those ends, instead of Chart's built-in axis
// titles (which sit awkwardly mid-axis when the axes pass through the origin).
function _axesPlugin(depVar, fontScale = 1) {
  return {
    id: 'handDrawnAxes',
    afterDatasetsDraw(chart) {
      const xs = chart.scales.x;
      const ys = chart.scales.y;
      if (!xs || !ys) return;
      const x0 = xs.getPixelForValue(0);
      const y0 = ys.getPixelForValue(0);

      const ctx = chart.ctx;
      ctx.save();
      ctx.fillStyle = INK;

      // y-axis numbers — drawn ourselves to the LEFT of the axis. Chart renders
      // them centered on the line for an origin-positioned axis, so its own y
      // labels are disabled (ticks.display:false) and we place them here. Skip 0
      // (the x-axis already labels the origin).
      ctx.font = `${Math.round(12 * fontScale)}px 'Caveat', cursive`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      (ys.ticks || []).forEach((t) => {
        if (t.value === 0) return;
        ctx.fillText(String(t.value), x0 - 14, ys.getPixelForValue(t.value));
      });

      // Arrowheads: extend the axis a little past the last tick into the
      // layout padding, then the axis names just outside the arrowheads.
      const xEnd = xs.right + 14;
      const yEnd = ys.top - 14;
      ctx.strokeStyle = INK;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(xs.right, y0);
      ctx.lineTo(xEnd, y0);
      ctx.moveTo(x0, ys.top);
      ctx.lineTo(x0, yEnd);
      ctx.stroke();
      _arrowhead(ctx, xEnd, y0, 'right');
      _arrowhead(ctx, x0, yEnd, 'up');

      ctx.font = `600 ${Math.round(14 * fontScale)}px 'Caveat', cursive`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('x', xEnd + 6, y0);
      ctx.textBaseline = 'bottom';
      ctx.fillText(depVar, x0 + 8, yEnd - 2);
      ctx.restore();
    },
  };
}

function _getOffscreenCanvas() {
  if (!_offscreenCanvas) {
    _offscreenCanvas = document.createElement('canvas');
    // Half the previous pixel size → a ~50% smaller graph on the board, while
    // font sizes and line widths (kept in px) render at the same displayed size.
    _offscreenCanvas.width = 250;
    _offscreenCanvas.height = 175;
    _offscreenCanvas.style.display = 'none';
    document.body.appendChild(_offscreenCanvas);
  }
  return _offscreenCanvas;
}

function _gridlinesOn() {
  const sel = document.getElementById('graph-grid-select');
  return sel ? sel.value === 'on' : false;
}

// Re-render the most recent graph (e.g. after toggling gridlines in settings).
export function redrawLastGraph() {
  if (_lastGraph) renderGraph(_lastGraph.dataPoints, _lastGraph.dependentVariable, _lastGraph.meta);
}

// renderGraph(points, depVar, meta?, targetObj?) — meta carries the plot params
// (expression, variable, x/y limits, font scale) so the graph can be re-plotted
// later. With targetObj, re-plot ONLY that graph in place (keeping its position
// & size); without it, add a NEW independent graph below existing content.
// `opts.center` (scene coords) places a new one; `opts.onAdded(image)` runs once it
// is on the board.
export function renderGraph(dataPoints, dependentVariable, meta = {}, targetObj = null, opts = {}) {
  const canvas = getCanvas();
  if (!canvas) {
    console.error('Fabric canvas not found');
    return;
  }
  _lastGraph = { dataPoints, dependentVariable, meta };

  const replacing = targetObj && canvas.getObjects().includes(targetObj);
  // Graphs render at their displayed pixel size (image scale stays 1), so line
  // thickness and font are constant px and tick density scales with size & font.
  const W = Math.round(Math.max(120, Math.min(1400, meta.width || 200)));
  const H = Math.round(Math.max(90, Math.min(1000, meta.height || 140)));
  const placement = replacing ? { left: targetObj.left, top: targetObj.top } : null;

  const offscreen = _getOffscreenCanvas();
  offscreen.width = W;
  offscreen.height = H;
  const gridOn = _gridlinesOn();
  const fontScale = Number.isFinite(meta.fontScale) ? meta.fontScale : 1;
  const tickFont = { family: 'Caveat, cursive', size: Math.round(12 * fontScale) };
  // More room (smaller font, bigger graph) → more intervals.
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const xTicks = clamp(Math.round(W / (24 * fontScale)), 3, 30);
  const yTicks = clamp(Math.round(H / (22 * fontScale)), 3, 22);
  const pad = { left: 8, right: Math.round(20 + 16 * fontScale), top: Math.round(14 + 14 * fontScale), bottom: 8 };

  // A grid config: tick marks always (on the axes), full gridlines only when on.
  const grid = {
    display: true,
    drawOnChartArea: gridOn,
    drawTicks: true,
    tickColor: INK,
    tickLength: 6,
    color: 'rgba(31, 41, 55, 0.12)',
  };

  const draw = () => {
    // Clear so the exported PNG is transparent where nothing is drawn.
    const ctx = offscreen.getContext('2d');
    ctx.clearRect(0, 0, offscreen.width, offscreen.height);

    const chart = new Chart(offscreen, {
      type: 'line',
      data: {
        datasets: [{
          label: `${dependentVariable} = f(x)`,
          data: dataPoints.map(p => ({ x: p.x, y: p.y })),
          borderColor: 'rgb(75, 192, 192)',
          borderWidth: 2,
          tension: 0.25,
          fill: false,
          pointRadius: 0,
        }],
      },
      options: {
        responsive: false,
        animation: false,
        // Render the PNG at exactly the offscreen pixel size (no retina upscaling),
        // so the Fabric image's natural size == our intended size.
        devicePixelRatio: 1,
        // Extra right/top room so the axis arrows + x/y names sit past the last tick.
        layout: { padding: pad },
        scales: {
          x: {
            type: 'linear',
            position: { y: 0 }, // x-axis drawn through the origin
            // Hide the 0 at the origin; the axes crossing already marks it.
            ticks: { color: INK, font: tickFont, maxTicksLimit: xTicks, padding: 6, callback: (v) => (v === 0 ? '' : v) },
            border: { color: INK, width: 2 },
            grid,
          },
          y: {
            position: { x: 0 }, // y-axis drawn through the origin
            // Chart centers labels on an origin axis; we draw them ourselves to
            // the left in the plugin. Keep the tick marks (grid.drawTicks).
            ticks: { display: false, maxTicksLimit: yTicks },
            border: { color: INK, width: 2 },
            min: Number.isFinite(meta.ymin) ? meta.ymin : undefined,
            max: Number.isFinite(meta.ymax) ? meta.ymax : undefined,
            grid,
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: { enabled: false },
        },
      },
      plugins: [_axesPlugin(dependentVariable, fontScale)],
    });

    // Chart.js needs a frame to render with animation:false
    requestAnimationFrame(() => {
      const dataURL = offscreen.toDataURL('image/png');
      chart.destroy();

      // Figure out placement: below the drawn equation content
      const bb = getCanvasBoundingBox(canvas);
      const left = bb ? bb.minX : 50;
      const top = bb ? bb.maxY + 30 : 200;

      const imgEl = new window.Image();
      imgEl.onload = () => {
        const fabricImg = new FabricImage(imgEl, {
          left: placement ? placement.left : left,
          top: placement ? placement.top : top,
          scaleX: 1, // offscreen is already the displayed pixel size
          scaleY: 1,
          selectable: true,
          hasControls: true,
          hasBorders: true,
          lockRotation: true,
          cornerSize: 12,
          transparentCorners: false,
          _isGraph: true, // tag for identification
          _plot: { ...meta, width: W, height: H }, // remembered params (incl. size)
        });

        if (replacing) {
          // Still the same graph to the assistant and to anything attached to it.
          fabricImg.id = targetObj.id;
          fabricImg._aiId = targetObj._aiId;
        } else if (opts.center) {
          fabricImg.set({ left: opts.center.x - W / 2, top: opts.center.y - H / 2 });
        }

        // Replace only the targeted graph (re-plot), or just add a new one — as
        // one undo step either way.
        const removed = replacing ? [targetObj] : [];
        historySuspend(() => {
          removed.forEach((obj) => canvas.remove(obj));
          canvas.add(fabricImg);
        });
        pushComposite((c) => historySuspend(() => {
          c.remove(fabricImg);
          removed.forEach((obj) => c.add(obj));
        }));
        // Only leave the graph selected if the user is actually in Select mode;
        // otherwise drop the selection so drawing/shapes aren't interrupted.
        if (getMode() === 'select') {
          canvas.setActiveObject(fabricImg);
        } else {
          canvas.discardActiveObject();
        }
        canvas.requestRenderAll();
        if (opts.onAdded) opts.onAdded(fabricImg);
      };
      imgEl.src = dataURL;
    });
  };

  // Make sure Caveat is loaded before Chart.js measures text, else it falls back.
  if (document.fonts && document.fonts.load) {
    document.fonts.load("16px 'Caveat'").then(draw).catch(draw);
  } else {
    draw();
  }
}
