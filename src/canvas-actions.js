// src/canvas-actions.js — execute assistant tool calls against the Fabric canvas.
//
// The voice assistant (Gemini Live) calls these via function-calling. Positions/
// sizes are percentages (0-100) of the visible board (origin top-left), converted
// here to scene coordinates (zoom/pan aware).
//
// Shapes are targeted by a STABLE id: drawing tools return the new shape's id, and
// get_objects lists ids — so the model can reliably adjust a specific shape later.
// (A spatial x,y fallback is kept for when no id is available.)

import { getCanvas, clearCanvas } from './canvas.js';
import { Rect, Ellipse, IText, Path, Point } from 'fabric';
import { renderGraph } from './graph.js';
import { extractEquation, solveToBoard } from './api.js';
import { getCurrentModel } from './ui.js';
import { buildPoly, withArrowhead } from './shapes.js';
import { snapPointToShapes, toTargetLocal } from './edge-snap.js';
import { suspend as historySuspend, change, pushComposite } from './history.js';
import { boardView, visibilityProblem } from './board-view.js';
import { buildConnector, lineEnds, persistentId, aimHead, placeLineLabel } from './connectors.js';
import { appendToOutput } from './output.js';
import {
  cadApiSketchChain, cadApiSketchCircle, cadApiSketchArc, cadApiConstrain, cadApiDimension,
  cadApiSetParam, cadApiDelete, cadApiSummary, cadApiOffset, cadApiWalls,
  cadApiLength, cadApiScale, cadApiFit, cadApiOpening, cadApiNameRoom,
} from './cad/cad-mode.js';

const STROKE = 'black';
const STROKE_WIDTH = 4;
const ANCHOR_PX = 22; // screen-pixel radius for anchoring a polyline vertex to a shape

// Parse a colour to [r, g, b] — hex or rgb()/rgba() strings (an existing fill
// is usually already rgba, so re-styling its opacity must parse it back).
function parseColor(color) {
  if (typeof color !== 'string') return null;
  let m = /^#?([0-9a-f]{6})$/i.exec(color);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

// A CSS colour + optional opacity → an rgba() fill (a named colour is returned
// as-is — alpha needs a parseable colour). '' when no fill / transparent.
function toRgba(color, opacity) {
  if (color == null || color === 'none' || color === 'transparent' || color === '') return '';
  const a = Number.isFinite(Number(opacity)) ? Math.max(0, Math.min(1, Number(opacity))) : 1;
  const rgb = parseColor(String(color));
  if (rgb) return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
  return String(color);
}

// strokeDashArray for a lineStyle at a stroke width (null = solid).
function dashFor(lineStyle, strokeWidth) {
  const w = Math.max(1, strokeWidth || 4);
  if (lineStyle === 'dashed') return [w * 3, w * 2];
  if (lineStyle === 'dotted') return [Math.max(1, w * 0.4), w * 1.9];
  return null;
}

// Shared style options for a drawing tool: outline colour/width, fill, corners.
function styleOf(args) {
  const strokeWidth = num(args.strokeWidth, STROKE_WIDTH);
  return {
    color: args.color ? String(args.color) : STROKE,
    strokeWidth,
    fill: toRgba(args.fill, args.fillOpacity),
    cornerRadius: Math.max(0, num(args.cornerRadius, 0)),
    dash: dashFor(args.lineStyle, strokeWidth),
  };
}

// Pin any polyline vertex placed close to an existing shape's edge onto that edge
// and record a sticky anchor, so the vertex follows the shape when it's moved —
// the same machinery the freehand smart-shape path uses. `scenePts` are the
// vertices in scene coords (== poly.points before its bounding box is recomputed).
function anchorPolyVertices(canvas, poly, scenePts) {
  // A line that stays inside a shape is a detail of it (a clock's hand), not a
  // connection to its edge.
  const holds = (o) => {
    const r = o.getBoundingRect();
    return scenePts.every((p) => p.x > r.left && p.x < r.left + r.width && p.y > r.top && p.y < r.top + r.height);
  };
  const targets = canvas.getObjects().filter((o) => o._isShape && !o._isGhost && o !== poly && isContainer(o) && !holds(o));
  if (!targets.length) return;
  const maxDist = ANCHOR_PX / (canvas.getZoom() || 1);
  const anchors = {};
  let changed = false;
  scenePts.forEach((p, i) => {
    const hit = snapPointToShapes(p, targets, maxDist);
    if (hit) {
      poly.points[i] = new Point(hit.point.x, hit.point.y);
      anchors[i] = { target: hit.target, local: toTargetLocal(hit.target, hit.point) };
      changed = true;
    }
  });
  if (changed) {
    if (poly._arrowEnd) aimHead(poly);
    poly._edgeAnchors = anchors;
    poly.setBoundingBox(true);
    poly.setCoords();
  }
}

const round1 = (v) => Math.round(v * 10) / 10;

// A shape's size in scene units. With only one of width/height the shape is a true
// square or circle: percent means different lengths across and down the board.
function sizeOf(canvas, args) {
  const sz = pctLen(canvas, args.width, args.height);
  if (args.width == null && args.height == null) return pctLen(canvas, 10, 10);
  if (args.height == null) sz.h = sz.w;
  if (args.width == null) sz.w = sz.h;
  return sz;
}

// Resolve a rect/ellipse's top-left scene position: by CENTER when cx,cy are
// given (the model usually thinks in centers — "on the cross", "around the
// point"), else by top-left x,y, else in the middle of the free board area.
function topLeftOf(canvas, args, sz) {
  if (args.x != null && args.y != null && (args.cx == null || args.cy == null)) {
    return pctToScene(canvas, args.x, args.y);
  }
  const { free } = boardView();
  const c = pctToScene(canvas, args.cx != null ? args.cx : free.cx, args.cy != null ? args.cy : free.cy);
  return { x: c.x - sz.w / 2, y: c.y - sz.h / 2 };
}

// Least-squares fit delta ≈ b + m*(coord - c0), c0 = mean target coord. Gives a
// correction model ("your aim is off by b, plus m per unit away from c0") the
// assistant can invert when placing by eye.
function linFit(pairs) {
  const n = pairs.length;
  if (!n) return { b: 0, m: 0, c0: 50 };
  const c0 = pairs.reduce((a, p) => a + p[0], 0) / n;
  const dm = pairs.reduce((a, p) => a + p[1], 0) / n;
  let varc = 0;
  let cov = 0;
  pairs.forEach(([c, d]) => { varc += (c - c0) * (c - c0); cov += (c - c0) * (d - dm); });
  return { b: round1(dm), m: varc > 1e-6 ? Math.round((cov / varc) * 1000) / 1000 : 0, c0: round1(c0) };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// Robust per-axis fit. Outliers are judged against the LINE, not the median:
// a smooth stretch (delta growing linearly across the board — a real, correctable
// distortion in how the model reads the grid) must be captured as the model,
// while discrete misreads (snapping to a wrong gridline) are far off the line
// and get flagged as SLIPS and excluded from the fit.
function axisFit(pairs) {
  if (!pairs.length) return { b: 0, m: 0, c0: 50, slips: 0 };
  // Gross pre-filter: marks placed from a stale frame or hallucinated can be
  // tens of units off; those would drag the least-squares line anywhere, and
  // the residual test can't recover once the majority is wild.
  const med = median(pairs.map((p) => p[1]));
  const kept = pairs.filter((p) => Math.abs(p[1] - med) <= 12);
  const base = kept.length >= 3 ? kept : pairs;
  const resid = (fit, p) => p[1] - (fit.b + fit.m * (p[0] - fit.c0));
  let fit = linFit(base);
  const inliers = base.filter((p) => Math.abs(resid(fit, p)) <= 2.5);
  if (inliers.length >= 3 && inliers.length < base.length) fit = linFit(inliers);
  return { ...fit, slips: pairs.length - inliers.length };
}

// An object's ACTUAL bounding box in board percent — returned from every drawing
// tool so the model gets immediate ground truth on where things really landed
// (and can correct itself without waiting for the next video frame).
function bboxPct(canvas, o) {
  o.setCoords();
  const r = o.getBoundingRect();
  const tl = sceneToPct(canvas, r.left, r.top);
  const br = sceneToPct(canvas, r.left + r.width, r.top + r.height);
  return { x: round1(tl.x), y: round1(tl.y), width: round1(br.x - tl.x), height: round1(br.y - tl.y) };
}

// ---- self-calibration --------------------------------------------------------
//
// calibrate_start puts reference targets on the board (red crosses at known
// percent positions + a dashed text box); the assistant then draws marks where it
// SEES them in the video frame; calibrate_check measures the placement error,
// prints a report card to the output panel, cleans up, and returns the numbers so
// the assistant can correct its aim and iterate.

let _calib = null; // { crosses, box, targetObjs, beforeIds, round }
let _lastModel = null; // latest ABSOLUTE correction model (see calibrate_check)

// Fallback layout: 7 targets over 5+ DISTINCT values per axis (with repeated
// coords a discrete gridline snap and a genuine linear stretch are
// indistinguishable to the fit).
const CALIB_CROSSES = [
  { x: 15, y: 15 }, { x: 85, y: 15 }, { x: 50, y: 40 }, { x: 15, y: 85 }, { x: 85, y: 85 },
  { x: 35, y: 25 }, { x: 70, y: 70 },
];
const CALIB_BOX = { x: 35, y: 60, w: 30, h: 18 };

// Random target layout per round: the check report reveals the true target
// positions, so with a FIXED layout every round after the first tests the
// assistant's memory of the numbers, not its reading of the video.
function randCalibLayout() {
  const box = {
    x: Math.round(10 + Math.random() * 55),
    y: Math.round(15 + Math.random() * 50),
    w: 30,
    h: 18,
  };
  const crosses = [];
  let guard = 0;
  while (crosses.length < 7 && guard++ < 800) {
    const x = Math.round(8 + Math.random() * 84);
    const y = Math.round(8 + Math.random() * 84);
    if (x > box.x - 6 && x < box.x + box.w + 6 && y > box.y - 6 && y < box.y + box.h + 6) continue;
    if (crosses.some((p) => Math.hypot(p.x - x, p.y - y) < 15)) continue;
    crosses.push({ x, y });
  }
  return crosses.length >= 5 ? { box, crosses } : { box: CALIB_BOX, crosses: CALIB_CROSSES };
}

// The stored ABSOLUTE correction model (latest in this session, else persisted).
function readModel() {
  if (_lastModel) return _lastModel;
  try {
    return (JSON.parse(localStorage.getItem('sw_voicecal') || 'null') || {}).absolute || null;
  } catch (e) {
    return null;
  }
}

// An eye-read percent -> true board percent, per the correction model. The
// applied delta is clamped: a real optical distortion is a few percent, so a
// larger correction means a corrupted model — never launch marks off the board.
function correctRead(v, f) {
  if (!f) return v;
  const d = Math.max(-10, Math.min(10, f.b + f.m * (v - (f.c0 || 50))));
  return v - d;
}

// fromVideo=true on a drawing tool means its coordinates were READ off the
// video frame: apply the stored calibration mechanically here. The assistant
// only tags the source — it never does the correction arithmetic itself (a
// signed formula applied per-call by the model proved error-prone).
function correctedArgs(args) {
  const model = readModel();
  if (!model || !model.x || !model.y) return args;
  const out = { ...args };
  ['x', 'cx', 'x1', 'x2'].forEach((k) => { if (out[k] != null) out[k] = correctRead(num(out[k]), model.x); });
  ['y', 'cy', 'y1', 'y2'].forEach((k) => { if (out[k] != null) out[k] = correctRead(num(out[k]), model.y); });
  if (Array.isArray(out.points)) {
    out.points = out.points.map((p) => ({ x: correctRead(num(p.x), model.x), y: correctRead(num(p.y), model.y) }));
  }
  return out;
}

function calibCleanup(canvas) {
  if (!_calib) return;
  const leftovers = [..._calib.targetObjs, ...(_calib.keptMarks || [])];
  const gone = leftovers.filter((o) => canvas.getObjects().includes(o));
  if (gone.length) historySuspend(() => gone.forEach((o) => canvas.remove(o)));
  _calib.targetObjs = [];
  _calib.keptMarks = [];
}

// Frame-capture + canvas geometry. Deterministic diagnostics for the report —
// mismatches here (aspect, retina scaling) would skew everything the model sees.
// MAX_FRAME_WIDTH mirrors voice.js.
function calibDiagnostics(canvas) {
  const el = canvas.lowerCanvasEl;
  const t = vpt(canvas);
  const scale = Math.min(1, 768 / el.width);
  return {
    cssSize: `${canvas.getWidth()}x${canvas.getHeight()}`,
    backingStore: `${el.width}x${el.height}`,
    devicePixelRatio: window.devicePixelRatio || 1,
    zoom: Math.round(canvas.getZoom() * 100) / 100,
    pan: [Math.round(t[4]), Math.round(t[5])],
    streamedFrame: `${Math.round(el.width * scale)}x${Math.round(el.height * scale)}`,
  };
}

// AI solve/steps need an LLM; math.js can't do symbolic work.
function aiModel() {
  const m = getCurrentModel();
  return m === 'math' ? 'gpt' : m;
}

// The most recently analyzed equation object — the anchor under which the voice
// agent writes its solution/steps block.
function lastAnalyzedEquation(canvas) {
  const ext = canvas.getObjects().filter((o) => o._isExtracted);
  return ext.length ? ext[ext.length - 1] : null;
}

// The independent variable of the last analyzed equation (defaults to x).
function independentVar() {
  const d = window.extractedEquationData;
  if (d && d.ranges && Object.keys(d.ranges).length) return Object.keys(d.ranges)[0];
  if (d && d.scope && Object.keys(d.scope).length) return Object.keys(d.scope)[0];
  return 'x';
}
let _idCounter = 0;

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function vpt(canvas) {
  return canvas.viewportTransform || [1, 0, 0, 1, 0, 0];
}

function pctToScene(canvas, xPct, yPct) {
  const t = vpt(canvas);
  const sx = (num(xPct) / 100) * canvas.getWidth();
  const sy = (num(yPct) / 100) * canvas.getHeight();
  return { x: (sx - t[4]) / t[0], y: (sy - t[5]) / t[3] };
}

function pctLen(canvas, wPct, hPct) {
  const t = vpt(canvas);
  return {
    w: ((num(wPct) / 100) * canvas.getWidth()) / t[0],
    h: ((num(hPct) / 100) * canvas.getHeight()) / t[3],
  };
}

function sceneToPct(canvas, sx, sy) {
  const t = vpt(canvas);
  const screenX = sx * t[0] + t[4];
  const screenY = sy * t[3] + t[5];
  return { x: (screenX / canvas.getWidth()) * 100, y: (screenY / canvas.getHeight()) * 100 };
}

function ensureId(o) {
  if (!o._aiId) {
    // Ids are saved with the board, so after a reload the counter has to continue
    // past the ones already there.
    getCanvas().getObjects().forEach((other) => {
      const n = /^o(\d+)$/.exec(other._aiId || '');
      if (n) _idCounter = Math.max(_idCounter, Number(n[1]));
    });
    o._aiId = 'o' + (++_idCounter);
  }
  return o._aiId;
}

function findById(canvas, id) {
  return canvas.getObjects().find((o) => o._aiId === id) || null;
}

function findObjectAt(canvas, pt) {
  const objs = canvas.getObjects().filter((o) => o.selectable !== false && !o._isGhost);
  for (let i = objs.length - 1; i >= 0; i--) {
    const r = objs[i].getBoundingRect();
    if (pt.x >= r.left && pt.x <= r.left + r.width && pt.y >= r.top && pt.y <= r.top + r.height) {
      return objs[i];
    }
  }
  let best = null;
  let bestDist = Infinity;
  for (const o of objs) {
    const c = o.getCenterPoint();
    const d = Math.hypot(c.x - pt.x, c.y - pt.y);
    if (d < bestDist) { bestDist = d; best = o; }
  }
  return bestDist < 140 ? best : null;
}

// Resolve the target shape: by id (exact) if given, else by x,y location.
function resolveTarget(canvas, args) {
  if (args && args.id != null) {
    const o = findById(canvas, String(args.id));
    if (o) return o;
  }
  if (args && args.x != null && args.y != null) {
    return findObjectAt(canvas, pctToScene(canvas, args.x, args.y));
  }
  return null;
}

// ---- labels -------------------------------------------------------------------

const isText = (o) => o.type === 'i-text' || o.type === 'text';
const isContainer = (o) => ['rect', 'ellipse', 'circle', 'polygon'].includes(o.type) && !o._isCalib && !o._cad;
const LABEL_SIZE = 6; // percent of the board height

// The words of `text` over n lines, as even in length as they go.
function wrapWords(text, n) {
  const words = text.split(/\s+/);
  if (n < 2 || words.length < n) return null;
  let best = null;
  const place = (from, left, lines) => {
    if (left === 1) {
      const all = [...lines, words.slice(from).join(' ')];
      const longest = Math.max(...all.map((l) => l.length));
      if (!best || longest < best.longest) best = { longest, text: all.join('\n') };
      return;
    }
    for (let i = from + 1; i <= words.length - left + 1; i++) place(i, left - 1, [...lines, words.slice(from, i).join(' ')]);
  };
  place(0, n, []);
  return best.text;
}

// Centre `text` in `box`, no larger than `size` px, shrunk or wrapped to stay
// inside. Labels asked for at one size therefore look the same in every box.
function fitTextIn(text, box, size) {
  const r = box.getBoundingRect();
  // The largest centred rectangle that fits inside the outline.
  const inner = { rect: 0.88, ellipse: 0.7, circle: 0.7 }[box.type]
    || (box.type === 'polygon' && box.points.length === 4 ? 0.52 : 0.6);
  const words = text.text.includes('\n') ? null : text.text;
  let best = null;
  for (const lines of [1, 2, 3]) {
    const content = lines === 1 ? text.text : words && wrapWords(words, lines);
    if (!content) continue;
    text.set({ text: content, fontSize: size, textAlign: 'center' });
    text.initDimensions();
    const fit = Math.min(1, (r.width * inner) / (text.width || 1), (r.height * inner) / (text.height || 1));
    if (!best || fit > best.fit * 1.15) best = { fit, content }; // another line has to be worth it
  }
  text.set({ text: best.content, fontSize: Math.max(10, size * best.fit) });
  text.initDimensions();
  const c = box.getCenterPoint();
  text.set({ left: c.x - text.width / 2, top: c.y - text.height / 2 });
  text.setCoords();
}

// The shape a text sits in: the smallest one around it.
function containerOf(canvas, text) {
  const t = text.getBoundingRect();
  const c = text.getCenterPoint();
  const area = (r) => r.width * r.height;
  let best = null;
  canvas.getObjects().filter(isContainer).forEach((o) => {
    const r = o.getBoundingRect();
    const inside = c.x > r.left && c.x < r.left + r.width && c.y > r.top && c.y < r.top + r.height;
    if (inside && t.width < r.width * 1.1 && t.height < r.height * 1.1 && (!best || area(r) < area(best.r))) best = { o, r };
  });
  return best && best.o;
}

const labelsOf = (canvas, box) =>
  (isContainer(box) ? canvas.getObjects().filter((o) => isText(o) && containerOf(canvas, o) === box) : []);

const shift = (o, dx, dy) => { o.set({ left: o.left + dx, top: o.top + dy }); o.setCoords(); };

// Give a shape a new centre and/or size (scene units), taking its labels along.
function reshape(box, labels, { cx, cy, w, h }) {
  const was = box.getCenterPoint();
  if (w != null || h != null) {
    const size = { w: w != null ? w : box.width * box.scaleX, h: h != null ? h : box.height * box.scaleY };
    if (box.type === 'rect') box.set({ width: size.w, height: size.h, scaleX: 1, scaleY: 1 });
    else if (box.type === 'ellipse') box.set({ rx: size.w / 2, ry: size.h / 2, width: size.w, height: size.h, scaleX: 1, scaleY: 1 });
    else box.set({ scaleX: size.w / (box.width || 1), scaleY: size.h / (box.height || 1) });
  }
  const to = new Point(cx != null ? cx : was.x, cy != null ? cy : was.y);
  box.setPositionByOrigin(to, 'center', 'center');
  box.setCoords();
  labels.forEach((t) => shift(t, to.x - was.x, to.y - was.y));
  if (labels.length === 1 && (w != null || h != null)) fitTextIn(labels[0], box, labels[0].fontSize);
}

// "rgba(…)" / name of a paint, or undefined when there is none.
const paint = (v) => (v && v !== 'transparent' && typeof v === 'string' ? v : undefined);

// What get_objects says about one object.
function describe(canvas, o) {
  const out = { id: ensureId(o), type: o._connect || o._arrowEnd ? 'arrow' : isText(o) ? 'text' : o._isGraph ? 'graph' : o.type, ...bboxPct(canvas, o) };
  if (o._connect && !o._arrowEnd) out.type = 'line';
  if (o.type === 'path' && !o._isShape) out.type = 'handwriting';
  if (isText(o)) {
    out.text = String(o.text).slice(0, 80);
    out.color = paint(o.fill);
    const box = containerOf(canvas, o);
    if (box) out.insideId = ensureId(box);
    return out;
  }
  out.color = paint(o.stroke);
  out.fill = paint(o.fill);
  const ends = lineEnds(o);
  if (ends) {
    const [a, b] = ends.map((p) => sceneToPct(canvas, p.x, p.y));
    Object.assign(out, { x1: round1(a.x), y1: round1(a.y), x2: round1(b.x), y2: round1(b.y) });
  }
  if (o._connect) {
    const by = (id) => canvas.getObjects().find((x) => x.id === id);
    const [from, to] = [by(o._connect.from), by(o._connect.to)];
    if (from) out.fromId = ensureId(from);
    if (to) out.toId = ensureId(to);
  } else if (ends && o._edgeAnchors) {
    const at = (i) => { const a = o._edgeAnchors[i]; return a && canvas.getObjects().includes(a.target) ? ensureId(a.target) : undefined; };
    out.fromId = at(0);
    out.toId = at(o.points.length - (o._arrowEnd ? 4 : 1));
  }
  return out;
}

function applyColor(o, color) {
  if (isText(o)) { o.set({ fill: color }); return; }
  o.set({ stroke: color });
  if (o.fill && o.fill !== 'transparent' && o.fill !== '') o.set({ fill: color });
}

// executeAction(name, args) -> Promise<result>. Drawing tools return the new
// shape's id; the model echoes results back so it knows what succeeded.
export async function executeAction(name, args = {}) {
  const canvas = getCanvas();
  if (!canvas) return { error: 'canvas not available' };

  // The model now and then puts a made-up prefix on a name ("draw_tool:draw_rect").
  name = String(name).replace(/^.*[:.]/, '');

  const DRAW_TOOLS = ['draw_line', 'draw_rect', 'draw_ellipse', 'draw_arrow', 'draw_polyline', 'draw_polygon', 'write_text'];
  const fromVideo = args && args.fromVideo === true;
  if (fromVideo && DRAW_TOOLS.includes(name)) args = correctedArgs(args);

  // Everything one call draws is one undo step.
  const place = (objs, extra = {}) => {
    const [obj] = objs;
    if (fromVideo) obj._fromVideo = true; // lets calibrate_check compose models truthfully
    historySuspend(() => objs.forEach((o) => canvas.add(o)));
    pushComposite((c) => objs.forEach((o) => c.remove(o)));
    // Calls arrive in any order, so a filled wall may come after its windows: it
    // goes behind whatever is already inside it.
    if (isContainer(obj) && paint(obj.fill)) {
      const r = obj.getBoundingRect();
      const covered = canvas.getObjects().findIndex((o) => {
        const q = o.getBoundingRect();
        return !objs.includes(o) && q.width * q.height < r.width * r.height * 0.95 &&
          q.left > r.left - 3 && q.top > r.top - 3 && q.left + q.width < r.left + r.width + 3 && q.top + q.height < r.top + r.height + 3;
      });
      if (covered >= 0) canvas.moveObjectTo(obj, covered);
    }
    canvas.requestRenderAll();
    const bbox = bboxPct(canvas, obj);
    const problem = visibilityProblem(bbox);
    return { ok: true, id: ensureId(obj), bbox, ...(problem ? { warning: `This is ${problem}. Move it into the free area.` } : {}), ...extra };
  };
  const newText = (value, color, size) => new IText(String(value), {
    left: 0, top: 0, fill: color, fontFamily: 'Caveat, cursive',
    fontSize: Math.max(10, pctLen(canvas, 0, num(size, LABEL_SIZE)).h),
  });
  // A shape, with its label inside when one was asked for.
  const placeBox = (shape) => {
    if (args.label == null || args.label === '') return place([shape]);
    const text = newText(args.label, args.labelColor ? String(args.labelColor) : STROKE, args.labelSize);
    fitTextIn(text, shape, text.fontSize);
    const res = place([shape, text]);
    return { ...res, labelId: ensureId(text) };
  };
  // Move/resize results: where the shape is now.
  const placed = (o, extra = {}) => {
    const bbox = bboxPct(canvas, o);
    const problem = visibilityProblem(bbox);
    return { ok: true, id: ensureId(o), bbox, ...(problem ? { warning: `This is ${problem}.` } : {}), ...extra };
  };

  switch (name) {
    case 'draw_rect': {
      const sz = sizeOf(canvas, args);
      const p = topLeftOf(canvas, args, sz);
      const s = styleOf(args);
      return placeBox(new Rect({ left: p.x, top: p.y, width: sz.w, height: sz.h, rx: s.cornerRadius, ry: s.cornerRadius, fill: s.fill || 'transparent', stroke: s.color, strokeWidth: s.strokeWidth, strokeDashArray: s.dash, _isShape: true }));
    }
    case 'draw_ellipse': {
      const sz = sizeOf(canvas, args);
      const p = topLeftOf(canvas, args, sz);
      const s = styleOf(args);
      return placeBox(new Ellipse({ left: p.x, top: p.y, rx: sz.w / 2, ry: sz.h / 2, fill: s.fill || 'transparent', stroke: s.color, strokeWidth: s.strokeWidth, strokeDashArray: s.dash, _isShape: true }));
    }
    case 'draw_line':
    case 'draw_arrow': {
      const s = styleOf(args);
      const style = { color: s.color, strokeWidth: s.strokeWidth, dashArray: s.dash };
      const arrow = name === 'draw_arrow';
      let poly;
      let ends;
      if (args.fromId != null || args.toId != null) {
        const from = findById(canvas, String(args.fromId));
        const to = findById(canvas, String(args.toId));
        if (!from || !to || from === to) {
          return { ok: false, message: 'fromId and toId must both be ids of shapes on the board (draw the shapes first, then connect them)' };
        }
        ({ poly, ends } = buildConnector(from, to, style, arrow));
      } else {
        if ([args.x1, args.y1, args.x2, args.y2].some((v) => v == null)) {
          return { ok: false, message: 'give fromId and toId, or x1, y1, x2 and y2' };
        }
        ends = [pctToScene(canvas, args.x1, args.y1), pctToScene(canvas, args.x2, args.y2)];
        poly = buildPoly(arrow ? withArrowhead(ends) : ends, style, false);
        poly.set({ _isShape: true });
        poly._arrowEnd = arrow;
        if (!fromVideo) anchorPolyVertices(canvas, poly, ends);
      }
      if (args.label == null || args.label === '') return place([poly]);
      const text = newText(args.label, args.labelColor ? String(args.labelColor) : s.color, args.labelSize != null ? args.labelSize : 5);
      placeLineLabel(text, ends[0], ends[1]);
      if (poly._connect) poly._connect.labelId = persistentId(text);
      const res = place([poly, text]);
      return { ...res, labelId: ensureId(text) };
    }
    case 'draw_polyline':
    case 'draw_polygon': {
      const closed = name === 'draw_polygon' || args.closed === true;
      const raw = Array.isArray(args.points) ? args.points : [];
      if (raw.length < 2) return { ok: false, message: 'need at least 2 points (each {x, y} in percent)' };
      const scenePts = raw.map((pt) => pctToScene(canvas, pt.x, pt.y));
      const s = styleOf(args);
      const arrow = !closed && args.arrow === true;
      const poly = buildPoly(arrow ? withArrowhead(scenePts) : scenePts, { color: s.color, strokeWidth: s.strokeWidth, fill: closed ? s.fill : '', dashArray: s.dash }, closed);
      poly.set({ _isShape: true });
      poly._arrowEnd = arrow;
      // An open line's vertices near an existing shape's edge stick to that shape
      // (anchor:false opts out). A polygon is a shape of its own: a roof must not
      // be bent to meet the wall it is drawn next to.
      if (!closed && args.anchor !== false) anchorPolyVertices(canvas, poly, scenePts);
      return closed ? placeBox(poly) : place([poly]);
    }
    case 'write_text': {
      const text = newText(args.text || '', args.color ? String(args.color) : STROKE, args.size);
      if (args.boxId != null) {
        const box = findById(canvas, String(args.boxId));
        if (!box) return { ok: false, message: 'boxId shape not found' };
        fitTextIn(text, box, text.fontSize);
      } else if (args.x != null && args.y != null && (args.cx == null || args.cy == null)) {
        const p = pctToScene(canvas, args.x, args.y);
        text.set({ left: p.x, top: p.y });
      } else {
        // Center placement: we know the rendered size, the model doesn't.
        const p = topLeftOf(canvas, args, { w: text.width, h: text.height });
        text.set({ left: p.x, top: p.y });
      }
      return place([text]);
    }
    case 'plot_function': {
      const variable = String(args.variable || 'x');
      const xmin = num(args.xmin, -10);
      const xmax = num(args.xmax, 10);
      const scope = { [variable]: 0 };
      const ranges = { [variable]: [xmin, xmax] };
      const resp = await fetch('/graph', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expression: String(args.expression || ''), dependentVariable: 'y', scope, ranges }),
      });
      const data = await resp.json();
      if (data.success) {
        const { free } = boardView();
        const size = pctLen(canvas, num(args.width, free.width * 0.45), num(args.height, free.height * 0.45));
        const graph = await new Promise((resolve) => {
          renderGraph(data.data, 'y', {
            expression: String(args.expression || ''), dependentVariable: 'y', variable,
            xmin, xmax, ymin: null, ymax: null, fontScale: 1, width: size.w, height: size.h,
          }, null, { center: pctToScene(canvas, num(args.cx, free.cx), num(args.cy, free.cy)), onAdded: resolve });
          setTimeout(() => resolve(null), 5000);
        });
        return graph ? placed(graph) : { ok: false, message: 'the graph could not be drawn' };
      }
      return { error: data.message || 'graph failed' };
    }
    case 'get_objects': {
      const all = canvas.getObjects().filter((o) => !o._isGhost && !o._cad && !o._isCalib && o.selectable !== false);
      const cad = cadApiSummary().entities.length;
      return {
        board: boardView(),
        objects: all.map((o) => describe(canvas, o)),
        ...(cad ? { cadSketch: `${cad} CAD lines/circles are also on the board: see cad_get_sketch` } : {}),
      };
    }
    case 'delete_object':
    case 'erase_at': {
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : null;
      const targets = ids ? ids.map((id) => findById(canvas, id)).filter(Boolean) : [resolveTarget(canvas, args)].filter(Boolean);
      if (!targets.length) return { ok: false, message: 'shape not found' };
      const gone = new Set(targets);
      targets.forEach((o) => {
        labelsOf(canvas, o).forEach((t) => gone.add(t));
        const label = o._connect && canvas.getObjects().find((t) => t.id && t.id === o._connect.labelId);
        if (label) gone.add(label);
      });
      const names = new Set([...gone].map((o) => o.id).filter(Boolean));
      const loose = canvas.getObjects().filter((o) => o._connect && !gone.has(o) && (names.has(o._connect.from) || names.has(o._connect.to)));
      const list = [...gone];
      historySuspend(() => list.forEach((o) => canvas.remove(o)));
      pushComposite((c) => list.forEach((o) => c.add(o)));
      canvas.requestRenderAll();
      const missing = ids ? ids.filter((id) => !targets.some((o) => o._aiId === id) && ![...gone].some((o) => o._aiId === id)) : [];
      return {
        ok: true,
        erased: list.map((o) => ensureId(o)),
        ...(missing.length ? { notFound: missing } : {}),
        ...(loose.length ? { looseConnectors: loose.map((o) => ensureId(o)), hint: 'these arrows/lines were attached to what you erased; erase or redraw them if they are no longer wanted' } : {}),
      };
    }
    case 'move_object': {
      const o = resolveTarget(canvas, args);
      if (!o) return { ok: false, message: 'shape not found' };
      if (o._connect) return { ok: false, message: 'this line follows the two shapes it connects: move those instead' };
      // Absolute placement (toCx,toCy = where the CENTRE should land) beats
      // relative dx,dy for layout work: rearranging a diagram means "put this
      // box at 30,20", and making the agent difference that against the
      // current position itself is a needless source of drift.
      const c = o.getCenterPoint();
      const now = sceneToPct(canvas, c.x, c.y);
      const to = args.toCx != null || args.toCy != null
        ? pctToScene(canvas, num(args.toCx, now.x), num(args.toCy, now.y))
        : pctToScene(canvas, now.x + num(args.dx), now.y + num(args.dy));
      const labels = labelsOf(canvas, o);
      change(canvas, [o, ...labels], () => { shift(o, to.x - c.x, to.y - c.y); labels.forEach((t) => shift(t, to.x - c.x, to.y - c.y)); });
      return placed(o);
    }
    case 'resize_object':
    case 'scale_object': {
      const o = resolveTarget(canvas, args);
      if (!o) return { ok: false, message: 'shape not found' };
      if (o._connect) return { ok: false, message: 'this line follows the two shapes it connects: move or resize those instead' };
      const factor = num(args.factor, 0);
      if (!(factor > 0) && args.width == null && args.height == null) {
        return { ok: false, message: 'give width and/or height (percent), or factor' };
      }
      const labels = labelsOf(canvas, o);
      const c = o.getCenterPoint();
      const px = pctLen(canvas, args.width, args.height);
      let w = args.width != null ? px.w : null;
      let h = args.height != null ? px.h : null;
      if (w == null && h == null) { w = o.width * o.scaleX * factor; h = o.height * o.scaleY * factor; }
      change(canvas, [o, ...labels], () => {
        // Text keeps its proportions; a graph is re-rendered from its scale.
        if (isText(o)) {
          const f = factor > 0 ? factor : Math.min(w != null ? w / o.width : Infinity, h != null ? h / o.height : Infinity);
          o.set({ fontSize: Math.max(8, o.fontSize * f) });
          o.initDimensions();
          o.setPositionByOrigin(c, 'center', 'center');
        } else reshape(o, labels, { w, h });
      });
      return placed(o);
    }
    case 'arrange_objects': {
      const items = (Array.isArray(args.ids) ? args.ids : []).map((id) => findById(canvas, String(id)));
      if (items.length < 2 || items.some((o) => !o || o._connect)) {
        return { ok: false, message: 'ids must be 2 or more shapes on the board, in the order you want them (not connectors: those follow by themselves)' };
      }
      const labels = items.map((o) => labelsOf(canvas, o));
      const row = args.direction !== 'column';
      const size = pctLen(canvas, args.width, args.height);
      const { free } = boardView();
      const centre = pctToScene(canvas, num(args.cx, free.cx), num(args.cy, free.cy));
      const room = pctLen(canvas, free.width * 0.94, free.height * 0.94);
      let gap = pctLen(canvas, num(args.gap, 8), num(args.gap, 8));
      change(canvas, [...items, ...labels.flat()], () => {
        items.forEach((o, i) => {
          if (args.width != null || args.height != null) {
            reshape(o, labels[i], { w: args.width != null ? size.w : null, h: args.height != null ? size.h : null });
          }
        });
        const len = (o) => (row ? o.width * o.scaleX : o.height * o.scaleY);
        const total = items.reduce((sum, o) => sum + len(o), 0);
        // Rather a smaller gap than a row that runs off the visible board.
        const most = ((row ? room.w : room.h) - total) / (items.length - 1);
        gap = Math.max(10, Math.min(row ? gap.w : gap.h, most));
        let at = (row ? centre.x : centre.y) - (total + gap * (items.length - 1)) / 2;
        items.forEach((o, i) => {
          const mid = at + len(o) / 2;
          reshape(o, labels[i], row ? { cx: mid, cy: centre.y } : { cx: centre.x, cy: mid });
          at += len(o) + gap;
        });
      });
      return { ok: true, objects: items.map((o) => { const { ok, ...rest } = placed(o); return rest; }) };
    }
    case 'set_color': {
      const o = resolveTarget(canvas, args);
      if (!o) return { ok: false, message: 'shape not found' };
      change(canvas, [o], () => applyColor(o, String(args.color || 'black')));
      return { ok: true, id: ensureId(o) };
    }
    case 'style_object': {
      const o = resolveTarget(canvas, args);
      if (!o) return { ok: false, message: 'shape not found' };
      // Opacity-only change: reuse the current fill's colour (parseColor also
      // understands the rgba() string a previous styling produced).
      const base = args.fill != null ? args.fill : o.fill;
      if (!isText(o) && args.fillOpacity != null && args.fill == null && !parseColor(String(base || ''))) {
        return { ok: false, message: `cannot change opacity: current fill "${base || 'none'}" has no colour — pass fill too` };
      }
      change(canvas, [o], () => {
        if (isText(o)) {
          // A text's colour is its fill; an outline would only make it blurry.
          const color = args.color != null ? args.color : args.fill;
          if (color != null) o.set({ fill: String(color) });
          return;
        }
        if (args.color != null) o.set({ stroke: String(args.color) });
        if (args.strokeWidth != null) o.set({ strokeWidth: num(args.strokeWidth, o.strokeWidth) });
        if (args.lineStyle != null) o.set({ strokeDashArray: dashFor(String(args.lineStyle), o.strokeWidth) });
        if (args.fill != null || args.fillOpacity != null) o.set({ fill: toRgba(base, args.fillOpacity) });
        if (args.cornerRadius != null && o.type === 'rect') {
          const radius = Math.max(0, num(args.cornerRadius, 0));
          o.set({ rx: radius, ry: radius });
        }
        o.set({ dirty: true });
      });
      return { ok: true, id: ensureId(o) };
    }
    case 'reorder_object': {
      const o = resolveTarget(canvas, args);
      if (!o) return { ok: false, message: 'shape not found' };
      const mode = String(args.mode || 'front');
      if (mode === 'front') canvas.bringObjectToFront(o);
      else if (mode === 'back') canvas.sendObjectToBack(o);
      else if (mode === 'forward') canvas.bringObjectForward(o);
      else if (mode === 'backward') canvas.sendObjectBackwards(o);
      else return { ok: false, message: 'mode must be front | back | forward | backward' };
      canvas.requestRenderAll();
      return { ok: true, id: ensureId(o) };
    }
    case 'duplicate_object': {
      const o = resolveTarget(canvas, args);
      if (!o) return { ok: false, message: 'shape not found' };
      const d = pctLen(canvas, args.dx, args.dy);
      const cloned = await o.clone();
      cloned._aiId = undefined; // give the copy its own id
      cloned.set({ left: o.left + d.w, top: o.top + d.h, evented: true, selectable: true });
      cloned.setCoords();
      canvas.add(cloned);
      canvas.requestRenderAll();
      return placed(cloned);
    }
    case 'analyze_equation': {
      const data = await extractEquation();
      if (!data) return { ok: false, message: 'could not read an equation from the board' };
      return { ok: true, equation: `${data.dependentVariable} = ${data.equation}` };
    }
    case 'solve_equation':
    case 'show_steps': {
      const expr = String(args.expression || (window.extractedEquationData && window.extractedEquationData.equation) || '').trim();
      if (!expr) return { ok: false, message: 'no equation — call analyze_equation first or pass expression' };
      const variable = independentVar();
      const anchor = lastAnalyzedEquation(canvas);
      let instruction;
      let heading;
      if (name === 'show_steps') {
        const via = args.method ? ` using ${args.method}` : '';
        instruction = `${expr} = 0 for ${variable}. Show a concise numbered step-by-step solution${via}. Plain text only — no markdown or LaTeX.`;
        heading = args.method ? `Steps · ${args.method}` : 'Steps';
      } else {
        instruction = `${expr} = 0 for ${variable}. Give the exact solution(s) only, concise. Plain text only — no markdown or LaTeX.`;
        heading = 'Solution';
      }
      const res = await solveToBoard(instruction, aiModel(), anchor, heading);
      return res && res.ok ? { ok: true, result: res.text } : { ok: false, message: (res && res.text) || 'solve failed' };
    }
    case 'calibrate_start': {
      calibCleanup(canvas);
      const layout = randCalibLayout();
      const targetObjs = [];
      historySuspend(() => {
        layout.crosses.forEach((c) => {
          const p = pctToScene(canvas, c.x, c.y);
          const arm = pctLen(canvas, 2, 0).w;
          const cross = new Path(
            `M ${p.x - arm} ${p.y} L ${p.x + arm} ${p.y} M ${p.x} ${p.y - arm} L ${p.x} ${p.y + arm}`,
            { stroke: '#d11', strokeWidth: 2, fill: '', selectable: false, evented: false, excludeFromExport: true, _noHistory: true, _isCalib: true }
          );
          canvas.add(cross);
          targetObjs.push(cross);
        });
        const tl = pctToScene(canvas, layout.box.x, layout.box.y);
        const sz = pctLen(canvas, layout.box.w, layout.box.h);
        const rect = new Rect({
          left: tl.x, top: tl.y, width: sz.w, height: sz.h, fill: '',
          stroke: '#15c', strokeWidth: 2, strokeDashArray: [6, 4],
          selectable: false, evented: false, excludeFromExport: true, _noHistory: true, _isCalib: true,
        });
        canvas.add(rect);
        targetObjs.push(rect);
      });
      canvas.requestRenderAll();
      const beforeIds = new Set(canvas.getObjects().filter((o) => !o._isCalib).map((o) => ensureId(o)));
      _calib = {
        targetObjs,
        beforeIds,
        crosses: layout.crosses,
        box: layout.box,
        modelUsed: readModel(), // model in effect while the marks are drawn
        round: _calib ? _calib.round + 1 : 1,
      };
      // Hold the tool result until the targets have been streamed in a video
      // frame (~1 fps + model-side latency): an assistant that acts the instant
      // this returns would otherwise read a frame WITHOUT the targets and place
      // marks blind — the wild-scatter failure mode.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return {
        ok: true,
        round: _calib.round,
        instructions:
          `Calibration round ${_calib.round}. The targets are NOW VISIBLE in your current video frame (this call waited for the stream). If you cannot see red crosses in the frame, wait for the next frame before drawing — never guess. ` +
          'YOU do everything in this test YOURSELF with tool calls, RIGHT NOW — the user draws nothing, do not ask them to do anything, and do not wait for permission or confirmation. ' +
          `The board now shows ${layout.crosses.length} red crosses and 1 dashed blue rectangle — their positions are RANDOM this round, so read them off the grid, do not reuse positions from an earlier round. ` +
          'Study the current frame, then: (1) for each red cross, draw a small ellipse (width 3, height 3) with cx,cy set to the cross position you read — and fromVideo=true, so your stored calibration is applied automatically (never apply correction math yourself). ' +
          'Strong NUMBERED gridlines mark the 10s; thin faint lines mark the 5s (15, 25, 35...). A cross often sits ON a thin 5-line or between lines — read each coordinate to the nearest 1, never snap to the nearest numbered line. ' +
          '(2) Write the word CAL with cx,cy set to the CENTER of the dashed blue rectangle as you read it, fromVideo=true, size roughly 70% of the box height — do NOT use boxId here. ' +
          'IMPORTANT: cx,cy is where the MIDDLE of the ellipse/text will land — pass the target point directly, never pre-offset it by half the size (the tool centers for you). ' +
          'When all marks are placed, call calibrate_check immediately.',
      };
    }
    case 'calibrate_check': {
      if (!_calib) return { ok: false, message: 'call calibrate_start first' };
      if (_calib.checked) {
        return {
          ok: false,
          message: 'This round was already checked and its targets are stale. You MUST call calibrate_start to lay out NEW targets before drawing the next round\'s marks.',
        };
      }
      _calib.checked = true;
      const marks = canvas.getObjects().filter((o) => !o._isCalib && o._aiId && !_calib.beforeIds.has(o._aiId));
      const texts = marks.filter((o) => o.type === 'i-text' || o.type === 'text');
      const dots = marks.filter((o) => o.type !== 'i-text' && o.type !== 'text');

      // Pair each cross with the nearest unused mark and measure the miss.
      const used = new Set();
      const perTarget = (_calib.crosses || CALIB_CROSSES).map((c) => {
        let best = null;
        let bestD = Infinity;
        for (const m of dots) {
          if (used.has(m)) continue;
          const ctr = m.getCenterPoint();
          const p = sceneToPct(canvas, ctr.x, ctr.y);
          const d = Math.hypot(p.x - c.x, p.y - c.y);
          if (d < bestD) { bestD = d; best = { m, p }; }
        }
        if (!best) return { target: c, hit: null };
        used.add(best.m);
        return { target: c, hit: { x: round1(best.p.x), y: round1(best.p.y) }, dx: round1(best.p.x - c.x), dy: round1(best.p.y - c.y), err: round1(bestD) };
      });

      const hits = perTarget.filter((r) => r.hit);
      const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
      const stats = {
        marksPlaced: dots.length,
        targetsHit: hits.length,
        meanDx: round1(mean(hits.map((r) => r.dx))),
        meanDy: round1(mean(hits.map((r) => r.dy))),
        meanErr: round1(mean(hits.map((r) => r.err))),
        maxErr: round1(hits.reduce((a, r) => Math.max(a, r.err), 0)),
      };

      // Text test: how well does CAL sit inside the dashed box?
      const box = _calib.box || CALIB_BOX;
      let textReport = null;
      if (texts.length) {
        const b = bboxPct(canvas, texts[texts.length - 1]); // most recent CAL
        const boxCx = box.x + box.w / 2;
        const boxCy = box.y + box.h / 2;
        textReport = {
          bbox: b,
          centerOffset: { dx: round1(b.x + b.width / 2 - boxCx), dy: round1(b.y + b.height / 2 - boxCy) },
          fitsInBox: b.x >= box.x && b.y >= box.y &&
            b.x + b.width <= box.x + box.w && b.y + b.height <= box.y + box.h,
          heightVsBox: round1((b.height / box.h) * 100) + '%',
        };
      }

      // Fit a robust linear correction model per axis (outlier slips excluded):
      // how far off the aim is (offset) and how the miss grows across the board.
      const correction = {
        x: axisFit(hits.map((r) => [r.target.x, r.dx])),
        y: axisFit(hits.map((r) => [r.target.y, r.dy])),
      };

      // Corrections are stored ABSOLUTE (raw eye-read -> target). If the
      // assistant aimed this round WITH a correction applied
      // (appliedCorrection=true), this measurement is only the residual on top
      // of that model — compose them, or a perfect verification round would
      // overwrite the stored model with "no correction needed".
      const norm = (f) => ({ b: round1(f.b + f.m * (50 - f.c0)), m: f.m, c0: 50 });
      const addFits = (a, b2) => ({ b: round1(a.b + b2.b), m: Math.round((a.m + b2.m) * 1000) / 1000, c0: 50 });
      let absolute = { x: norm(correction.x), y: norm(correction.y) };
      // Auto-detect whether the marks were drawn corrected: fromVideo-tagged
      // marks had the model applied by the tool itself, which beats trusting
      // the assistant's appliedCorrection self-report.
      const applied = marks.some((o) => o._fromVideo) || args.appliedCorrection === true;
      const prev = _calib.modelUsed;
      if (applied && prev && prev.x && prev.y) {
        absolute = { x: addFits(norm(prev.x), absolute.x), y: addFits(norm(prev.y), absolute.y) };
      }

      hits.forEach((r) => {
        const rx = r.dx - (correction.x.b + correction.x.m * (r.target.x - correction.x.c0));
        const ry = r.dy - (correction.y.b + correction.y.m * (r.target.y - correction.y.c0));
        r.slip = Math.abs(rx) > 2.5 || Math.abs(ry) > 2.5;
        r.resid = round1(Math.hypot(rx, ry));
      });
      const slips = hits.filter((r) => r.slip).length;
      const cleanHits = hits.filter((r) => !r.slip);
      stats.slips = slips;
      stats.cleanErr = round1(mean(cleanHits.map((r) => r.err)));
      // Expected error if the assistant applies the correction model.
      stats.fitResidual = round1(mean(cleanHits.map((r) => r.resid)));

      // Trust gate: adopt the new model ONLY from a credible measurement. A
      // stale-frame round produces wild scatter whose fit, if adopted and then
      // applied to the next round's marks, compounds into a runaway (marks
      // launched off the board). A real optical distortion is small — a few
      // percent of offset, a few percent of stretch.
      const sane = (f, bMax, mMax) => Math.abs(f.b) <= bMax && Math.abs(f.m) <= mMax;
      const modelUpdated =
        hits.length - slips >= 5 &&
        sane(norm(correction.x), 8, 0.2) && sane(norm(correction.y), 8, 0.2) &&
        sane(absolute.x, 10, 0.25) && sane(absolute.y, 10, 0.25);
      if (modelUpdated) {
        _lastModel = absolute;
      } else {
        absolute = prev && prev.x ? { x: norm(prev.x), y: norm(prev.y) } : (_lastModel || absolute);
      }
      const corrText =
        `aim_x = intended_x - (${absolute.x.b} + ${absolute.x.m}*(intended_x - 50)); ` +
        `aim_y = intended_y - (${absolute.y.b} + ${absolute.y.m}*(intended_y - 50))`;

      const diagnostics = calibDiagnostics(canvas);
      const round = _calib.round;

      // Clean the board: remove targets AND the assistant's marks, off the
      // record. keep=true leaves everything visible (e.g. for a screenshot);
      // the next calibrate_start still starts from a clean slate.
      if (args.keep) {
        _calib.keptMarks = marks; // swept by the next calibrate_start
      } else {
        calibCleanup(canvas);
        historySuspend(() => marks.forEach((o) => canvas.remove(o)));
      }
      canvas.requestRenderAll();

      const summary = { ok: true, round, stats, perTarget, text: textReport, correction, absolute, modelUpdated, diagnostics };

      // Persist the ABSOLUTE model so future voice sessions start pre-calibrated
      // (voice.js injects it as a context note right after connecting).
      if (modelUpdated) {
        try {
          localStorage.setItem('sw_voicecal', JSON.stringify({ corrText, absolute, measured: correction, stats, round, when: Date.now() }));
        } catch (e) { /* storage unavailable — session-only calibration */ }
      }

      // Report card in the output panel — copy/paste-able for debugging.
      const rows = perTarget.map((r, i) =>
        r.hit
          ? `<tr><td>#${i + 1} (${r.target.x},${r.target.y})</td><td>(${r.hit.x},${r.hit.y})</td><td>${r.dx}, ${r.dy}</td><td>${r.err}${r.slip ? ' ⚠ slip' : ''}</td></tr>`
          : `<tr><td>#${i + 1} (${r.target.x},${r.target.y})</td><td colspan="3">missed (no mark)</td></tr>`
      ).join('');
      appendToOutput(
        `<b>🎯 Voice-agent calibration — round ${round}</b><br>` +
        `<table border="1" cellpadding="3" style="border-collapse:collapse;font-size:12px;margin:4px 0">` +
        `<tr><th>target %</th><th>placed %</th><th>Δx, Δy</th><th>err</th></tr>${rows}</table>` +
        `Bias (robust): Δx=${correction.x.b}, Δy=${correction.y.b} · clean err ${stats.cleanErr} · after-correction ~${stats.fitResidual} · ${slips} slipped · raw mean ${stats.meanErr} · max ${stats.maxErr} (percent units)<br>` +
        `Correction model (${modelUpdated ? 'UPDATED' : 'NOT updated — measurement untrusted'}): <code>${corrText}</code><br>` +
        (textReport
          ? `Text: center off (${textReport.centerOffset.dx}, ${textReport.centerOffset.dy}), ` +
            `${textReport.fitsInBox ? 'fits in box ✔' : 'OVERFLOWS box ✘'}, height ${textReport.heightVsBox} of box<br>`
          : 'Text: no CAL text was placed<br>') +
        `<pre style="font-size:11px;white-space:pre-wrap;margin:4px 0">${JSON.stringify({ stats, correction: { measured: correction, absolute }, text: textReport, diagnostics }, null, 1)}</pre>`
      );

      summary.advice = !modelUpdated && slips >= 3
        ? `This round's marks are wildly scattered (mean error ${stats.meanErr}%) — the correction model was NOT changed. This usually means you drew before the targets reached your video feed. Call calibrate_start again; when it RETURNS, the targets are already visible in your current frame — study that frame, find all red crosses, and only then draw.`
        : slips > 0
        ? `${slips} mark(s) landed far off the trend of your other marks — misreads, not bias. Remember: strong numbered lines are the 10s, thin faint lines are the 5s (15, 25...), and a target can sit anywhere between lines — read to the nearest 1. To retry you MUST call calibrate_start FIRST (it lays out NEW random targets; these are now stale), then immediately draw fresh marks yourself with fromVideo=true and check again (max 3 rounds).`
        : (stats.meanErr <= 1.5
          ? `Excellent — mean error ${stats.meanErr}%. Calibration is stored and applied automatically whenever you pass fromVideo=true on a drawing tool. Briefly tell the user the mean error.`
          : `A systematic distortion in your grid reading was measured and STORED (residual error ${stats.meanErr}% this round, expected ~${stats.fitResidual}% next). It is applied automatically whenever you pass fromVideo=true on a drawing tool — never do correction math yourself. To verify, call calibrate_start FIRST (new targets), then immediately draw the marks yourself with fromVideo=true (max 3 rounds).`);
      return summary;
    }
    case 'calibrate_reset': {
      _lastModel = null;
      try { localStorage.removeItem('sw_voicecal'); } catch (e) { /* noop */ }
      calibCleanup(canvas);
      _calib = null;
      canvas.requestRenderAll();
      appendToOutput('<i>🎯 Calibration reset — stored correction model cleared.</i>');
      return { ok: true, message: 'Calibration cleared. fromVideo placements are now uncorrected until a new calibration is run.' };
    }
    case 'clear_board': {
      clearCanvas(canvas);
      return { ok: true };
    }

    // ---- CAD sketch tools (parametric mode) --------------------------------
    // Positions come in as board percent and are converted to scene units here;
    // dimensions/parameters are millimetres (the numbers on the canvas labels).
    // Until a first length dimension has set the scale, sizes are not reported.

    case 'cad_sketch_line': {
      const a = pctToScene(canvas, args.x1, args.y1);
      const b = pctToScene(canvas, args.x2, args.y2);
      const res = cadApiSketchChain([a, b], false);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_sketch_polyline': {
      const raw = Array.isArray(args.points) ? args.points : [];
      if (raw.length < 2) return { ok: false, message: 'need at least 2 points (each {x, y} in percent)' };
      const verts = raw.map((p) => pctToScene(canvas, p.x, p.y));
      const res = cadApiSketchChain(verts, args.closed === true);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_sketch_rect': {
      if (args.realWidth != null || args.realHeight != null) return realRect(canvas, args);
      const sz = sizeOf(canvas, args);
      const p = topLeftOf(canvas, args, sz);
      const res = cadApiSketchChain(rectCorners(p, sz), true);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_sketch_circle': {
      const c = pctToScene(canvas, args.cx, args.cy);
      const r = pctLen(canvas, num(args.radius, 5), 0).w;
      const res = cadApiSketchCircle(c.x, c.y, r);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_sketch_arc': {
      // Angles are absolute degrees on the y-down board, so they need no
      // conversion — only the centre and radius are in board percent.
      const c = pctToScene(canvas, args.cx, args.cy);
      const r = pctLen(canvas, num(args.radius, 5), 0).w;
      const res = cadApiSketchArc(c.x, c.y, r, num(args.startAngleDeg, 0), num(args.endAngleDeg, 90));
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_get_sketch': {
      const s = cadApiSummary();
      const mm = (key, value) => (s.mmPerPx ? { [key]: round1(value) } : {});
      const pct = (pt) => {
        const p = sceneToPct(canvas, pt.x, pt.y);
        return { x: round1(p.x), y: round1(p.y) };
      };
      return {
        points: s.points.map((p) => ({ id: p.id, ...pct(p), fixed: p.fixed })),
        entities: s.entities.map((e) => (e.type === 'line'
          ? { id: e.id, type: 'line', p1: e.p1, p2: e.p2, a: pct(e.a), b: pct(e.b), ...mm('lengthMm', e.length) }
          : {
            id: e.id, type: e.type, centerPointId: e.centerPointId, center: pct(e.center), ...mm('radiusMm', e.radius),
            ...(e.type === 'arc' ? { startAngleDeg: round1(e.startAngleDeg), endAngleDeg: round1(e.endAngleDeg) } : {}),
          })),
        ...(s.walls.length ? { walls: s.walls.map((w) => ({ ...w, thicknessMm: round1(w.thicknessMm) })) } : {}),
        ...(s.openings.length ? { openings: s.openings.map((o) => openingForVoice(canvas, o)) } : {}),
        ...(s.rooms.length ? { rooms: roomsForVoice(canvas, s.rooms) } : {}),
        constraints: s.constraints,
        params: s.params,
        degreesOfFreedom: s.degreesOfFreedom,
        solve: { ok: s.solve.ok, maxResidual: round1(s.solve.maxResidual) },
        hasScale: !!s.mmPerPx,
        ...(s.mmPerPx ? {
          mmPerPercent: {
            x: round1(pctLen(canvas, 1, 0).w * s.mmPerPx),
            y: round1(pctLen(canvas, 0, 1).h * s.mmPerPx),
          },
        } : {}),
      };
    }
    case 'cad_constrain': {
      const err = cadApiConstrain(String(args.type || ''), args.entityIds, args.pointIds);
      return err ? { ok: false, message: err } : { ok: true, ...cadStatusOf() };
    }
    case 'cad_dimension': {
      const res = cadApiDimension({
        entityIds: args.entityIds,
        pointIds: args.pointIds,
        expr: args.value,
        dimId: args.dimId,
      });
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_set_param': {
      const res = cadApiSetParam(args.name, args.value, args.remove === true);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_opening': {
      const res = cadApiOpening({
        id: args.openingId, kind: args.kind, wallId: args.wallId, width: args.width,
        at: args.x != null && args.y != null ? pctToScene(canvas, num(args.x), num(args.y)) : null,
        distance: args.distance, fromEnd: args.fromEnd, hinge: args.hinge, opens: args.opens,
      });
      return res.error ? { ok: false, message: res.error } : { ...openingForVoice(canvas, res), ...cadStatusOf() };
    }
    case 'cad_name_room': {
      const res = cadApiNameRoom(pctToScene(canvas, num(args.x, 50), num(args.y, 50)), args.name);
      return res.error ? { ok: false, message: res.error } : { ok: true, rooms: roomsForVoice(canvas, res.rooms) };
    }
    case 'cad_delete': {
      const res = cadApiDelete(args.ids);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_fit_view': {
      const { free } = boardView();
      const c = pctToScene(canvas, free.cx, free.cy);
      const size = pctLen(canvas, free.width * 0.85, free.height * 0.85);
      return cadApiFit(c, size) ? { ok: true, ...cadStatusOf() } : { ok: false, message: 'there is no CAD sketch with a scale yet' };
    }
    case 'cad_offset': {
      const res = cadApiOffset(args.entityIds, args.distance, args.side);
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }
    case 'cad_walls': {
      const res = cadApiWalls({ entityIds: args.entityIds, thickness: args.thickness, line: args.line, remove: args.remove === true });
      return res.error ? { ok: false, message: res.error } : { ...res, ...cadStatusOf() };
    }

    default:
      return { error: 'unknown action: ' + name };
  }
}

const rectCorners = (p, sz) =>
  [p, { x: p.x + sz.w, y: p.y }, { x: p.x + sz.w, y: p.y + sz.h }, { x: p.x, y: p.y + sz.h }];

// A CAD rectangle given by its real size: drawn to scale and dimensioned at once.
// The first one in a sketch also picks the scale, so that it fills a good part of
// the visible board.
function realRect(canvas, args) {
  const w = cadApiLength(args.realWidth);
  const h = cadApiLength(args.realHeight);
  if (!(w > 0) || !(h > 0)) return { ok: false, message: "give both realWidth and realHeight as lengths, e.g. '4 m' and '3500'" };
  const { free } = boardView();
  const room = pctLen(canvas, free.width * 0.75, free.height * 0.75); // leaves space for walls and dimensions
  const mmPerPx = cadApiScale() || Math.max(w / room.w, h / room.h);
  const sz = { w: w / mmPerPx, h: h / mmPerPx };
  const res = cadApiSketchChain(rectCorners(topLeftOf(canvas, args, sz), sz), true);
  if (res.error || res.lineIds.length !== 4) return { ok: false, message: res.error || 'too close to existing sketch points; place it elsewhere' };
  const [top, , , left] = res.lineIds;
  const dims = [[top, args.realWidth], [left, args.realHeight]]
    .map(([id, value]) => cadApiDimension({ entityIds: [id], expr: String(value) }));
  const failed = dims.find((d) => d.error);
  if (failed) return { ok: false, message: failed.error, ...res };
  return { ...res, dimIds: dims.map((d) => d.id), ...cadStatusOf() };
}

function centreForVoice(canvas, center) {
  const p = sceneToPct(canvas, center.x, center.y);
  return { x: round1(p.x), y: round1(p.y) };
}

function openingForVoice(canvas, o) {
  return {
    ...o,
    widthMm: round1(o.widthMm),
    center: centreForVoice(canvas, o.center),
    distanceMm: Object.fromEntries(Object.entries(o.distanceMm).map(([end, mm]) => [end, round1(mm)])),
  };
}

function roomsForVoice(canvas, rooms) {
  return rooms.map((r) => ({ name: r.name, areaM2: round1(r.areaM2), center: centreForVoice(canvas, r.center) }));
}

// Post-operation sketch health for cad_* tool results: did the solver keep up,
// and how constrained is the sketch now — the model uses this to detect
// conflicts immediately instead of on the next video frame.
function cadStatusOf() {
  const s = cadApiSummary();
  const canvas = getCanvas();
  const pts = s.points.map((p) => sceneToPct(canvas, p.x, p.y));
  const [x, y] = [Math.min(...pts.map((p) => p.x)), Math.min(...pts.map((p) => p.y))];
  const problem = pts.length && visibilityProblem({ x, y, width: Math.max(...pts.map((p) => p.x)) - x, height: Math.max(...pts.map((p) => p.y)) - y });
  return {
    ...(problem ? { warning: `The sketch is ${problem}. When it is finished, call cad_fit_view.` } : {}),
    solve: { ok: s.solve.ok, maxResidual: round1(s.solve.maxResidual) },
    degreesOfFreedom: s.degreesOfFreedom,
    hasScale: !!s.mmPerPx,
  };
}

// Debug/test bridge (same spirit as window.canvas / window.cadDebug): lets the
// console exercise voice tools without a live Gemini session.
if (typeof window !== 'undefined') window.executeAction = executeAction;
