// src/cad/solver.js — numeric 2D geometric constraint solver (no Fabric/DOM).
//
// SolveSpace-style: pack every point coordinate and circle radius into a
// variable vector, express each constraint as one or two scalar residuals, and
// drive the residuals to zero with damped Gauss–Newton (Levenberg–Marquardt)
// least squares. Each residual touches at most eight variables and knows its own
// derivatives, so a step costs little more than one small matrix factorization —
// this runs on every pointer move while a point is dragged.
//
// The solver works in board pixels whatever the sketch is measured in (it divides
// by sketch.mmPerPx on the way in and multiplies on the way out). The weights and
// tolerances below are therefore the same for a screw and for a house.
//
// Under-constrained sketches are the normal case: a weak "prior" residual pulls
// every variable toward its current value, so the solver picks the solution
// closest to what's on screen instead of wandering. A dragged point enters as a
// medium-weight target ("pin"): constraints win over the drag, the drag wins
// over the prior — so dragging feels direct but can never break a constraint.

const WEIGHT = {
  constraint: 1,
  fix: 10,       // fixed points hold firm against everything but real conflicts
  drag: 0.05,    // the dragged point follows the cursor where the sketch allows
  prior: 0.001,  // "stay where you are" regularization for free directions
};

// Angle-ish residuals (parallel/perpendicular/angle) are dimensionless; scale
// them into pixel-ish units so one Jacobian conditioning fits all constraints.
const K_ANG = 100;

const MIN_RADIUS = 1e-3; // px — only there to keep a radius positive

// Build the solver's view of a sketch: variable vector + residuals.
// Each residual is { w, idx, eval(x, g) }: eval returns the unweighted value and
// writes the derivative for variable idx[k] into g[k].
function buildSystem(sketch, pins, dimValues) {
  const u = sketch.mmPerPx || 1;
  const x0 = [];
  const pointVar = new Map(); // point id -> index of x (y is the next one)
  const radiusVar = new Map();
  for (const p of sketch.points) {
    pointVar.set(p.id, x0.length);
    x0.push(p.x / u, p.y / u);
  }
  for (const c of sketch.radiused()) {
    radiusVar.set(c.id, x0.length);
    x0.push(c.r / u);
  }

  const entities = new Map(sketch.entities.map((e) => [e.id, e]));
  // A line as its two point indices, or null when it isn't (or no longer) one.
  const line = (id) => {
    const l = entities.get(id);
    if (!l || l.type !== 'line' || !pointVar.has(l.p1) || !pointVar.has(l.p2)) return null;
    return [pointVar.get(l.p1), pointVar.get(l.p2)];
  };

  const residuals = [];
  const add = (w, idx, evaluate) => residuals.push({ w, idx, eval: evaluate });
  // x[i] - x[j]
  const difference = (w, i, j) => add(w, [i, j], (x, g) => { g[0] = 1; g[1] = -1; return x[i] - x[j]; });
  // x[i] - target
  const target = (w, i, value) => add(w, [i], (x, g) => { g[0] = 1; return x[i] - value; });

  // Residuals on the angle from line a's direction to line b's. `of(cross, dot)`
  // gives [value, d value / d angle]; the chain rule to the end points is shared.
  const betweenLines = (a, b, of) => {
    add(WEIGHT.constraint, [a[0], a[0] + 1, a[1], a[1] + 1, b[0], b[0] + 1, b[1], b[1] + 1], (x, g) => {
      const ax = x[a[1]] - x[a[0]];
      const ay = x[a[1] + 1] - x[a[0] + 1];
      const bx = x[b[1]] - x[b[0]];
      const by = x[b[1] + 1] - x[b[0] + 1];
      const la2 = ax * ax + ay * ay || 1e-9;
      const lb2 = bx * bx + by * by || 1e-9;
      const len = Math.sqrt(la2 * lb2);
      const [value, slope] = of((ax * by - ay * bx) / len, (ax * bx + ay * by) / len);
      // angle(d) changes by (-dy, dx) / |d|² per unit of d.
      const ka = (-slope * K_ANG) / la2;
      const kb = (slope * K_ANG) / lb2;
      g[0] = ka * ay; g[1] = -ka * ax; g[2] = -ka * ay; g[3] = ka * ax;
      g[4] = kb * by; g[5] = -kb * bx; g[6] = -kb * by; g[7] = kb * bx;
      return value * K_ANG;
    });
  };

  // Point p sits at signed perpendicular distance `goal` from a line: 0 is on the
  // line, positive is to the left of its p1 → p2 direction as seen on the board.
  const fromLine = (pointId, lineId, goal) => {
    const l = line(lineId);
    const p = pointVar.get(pointId);
    if (!l || p === undefined) return;
    add(WEIGHT.constraint, [p, p + 1, l[0], l[0] + 1, l[1], l[1] + 1], (x, g) => {
      const dx = x[l[1]] - x[l[0]];
      const dy = x[l[1] + 1] - x[l[0] + 1];
      const len = Math.hypot(dx, dy) || 1e-9;
      const vx = x[p] - x[l[0]];
      const vy = x[p + 1] - x[l[0] + 1];
      const nx = dy / len;
      const ny = -dx / len;
      const t = (vx * dx + vy * dy) / (len * len); // where along the line p sits
      g[0] = nx; g[1] = ny;
      g[2] = -(1 - t) * nx; g[3] = -(1 - t) * ny;
      g[4] = -t * nx; g[5] = -t * ny;
      return vx * nx + vy * ny - goal;
    });
  };

  for (const c of sketch.constraints) {
    switch (c.type) {
      case 'horizontal': {
        const l = line(c.line);
        if (l) difference(WEIGHT.constraint, l[1] + 1, l[0] + 1);
        break;
      }
      case 'vertical': {
        const l = line(c.line);
        if (l) difference(WEIGHT.constraint, l[1], l[0]);
        break;
      }
      case 'parallel': {
        const a = line(c.a);
        const b = line(c.b);
        if (a && b) betweenLines(a, b, (cross, dot) => [cross, dot]);
        break;
      }
      case 'perpendicular': {
        const a = line(c.a);
        const b = line(c.b);
        if (a && b) betweenLines(a, b, (cross, dot) => [dot, -cross]);
        break;
      }
      case 'angle': {
        const v = dimValues.get(c.id);
        const a = line(c.a);
        const b = line(c.b);
        if (a && b && Number.isFinite(v)) {
          const goal = (v * Math.PI) / 180;
          betweenLines(a, b, (cross, dot) => [Math.atan2(cross, dot) - goal, 1]);
        }
        break;
      }
      case 'equal': {
        const a = line(c.a);
        const b = line(c.b);
        if (a && b) {
          add(WEIGHT.constraint, [a[0], a[0] + 1, a[1], a[1] + 1, b[0], b[0] + 1, b[1], b[1] + 1], (x, g) => {
            const ax = x[a[1]] - x[a[0]];
            const ay = x[a[1] + 1] - x[a[0] + 1];
            const bx = x[b[1]] - x[b[0]];
            const by = x[b[1] + 1] - x[b[0] + 1];
            const la = Math.hypot(ax, ay);
            const lb = Math.hypot(bx, by);
            const da = la || 1e-9;
            const db = lb || 1e-9;
            g[0] = -ax / da; g[1] = -ay / da; g[2] = ax / da; g[3] = ay / da;
            g[4] = bx / db; g[5] = by / db; g[6] = -bx / db; g[7] = -by / db;
            return la - lb;
          });
        } else if (radiusVar.has(c.a) && radiusVar.has(c.b)) {
          difference(WEIGHT.constraint, radiusVar.get(c.a), radiusVar.get(c.b));
        }
        break;
      }
      case 'pointOnLine':
        fromLine(c.point, c.line, 0);
        break;
      case 'offset': {
        const v = dimValues.get(c.id);
        if (Number.isFinite(v)) c.pairs.forEach((q) => fromLine(q.point, q.line, (q.side * v) / u));
        break;
      }
      case 'fix': {
        const p = pointVar.get(c.point);
        if (p !== undefined) {
          target(WEIGHT.fix, p, c.x / u);
          target(WEIGHT.fix, p + 1, c.y / u);
        }
        break;
      }
      case 'distance': {
        const v = dimValues.get(c.id);
        const a = pointVar.get(c.p1);
        const b = pointVar.get(c.p2);
        if (a !== undefined && b !== undefined && Number.isFinite(v)) {
          add(WEIGHT.constraint, [a, a + 1, b, b + 1], (x, g) => {
            const dx = x[b] - x[a];
            const dy = x[b + 1] - x[a + 1];
            const len = Math.hypot(dx, dy);
            const d = len || 1e-9;
            g[0] = -dx / d; g[1] = -dy / d; g[2] = dx / d; g[3] = dy / d;
            return len - v / u;
          });
        }
        break;
      }
      case 'radius': {
        const v = dimValues.get(c.id);
        const r = radiusVar.get(c.circle);
        if (r !== undefined && Number.isFinite(v)) target(WEIGHT.constraint, r, v / u);
        break;
      }
      default:
        break;
    }
  }

  // The residual count that measures constraint satisfaction (before pins/priors
  // are appended) — used for the reported maxResidual.
  const hardCount = residuals.length;

  for (const [pointId, to] of pins) {
    const p = pointVar.get(pointId);
    if (p === undefined) continue;
    target(WEIGHT.drag, p, to.x / u);
    target(WEIGHT.drag, p + 1, to.y / u);
  }
  x0.forEach((start, i) => target(WEIGHT.prior, i, start));

  return { x0, residuals, hardCount, pointVar, radiusVar, u };
}

const scratch = new Float64Array(8);

function costAt(residuals, x) {
  let s = 0;
  for (const r of residuals) {
    const v = r.eval(x, scratch) * r.w;
    s += v * v;
  }
  return s;
}

// Normal equations JᵀJ (dense, row-major, lower triangle) and -Jᵀr at x.
function normalEquations(residuals, x, n, A, b) {
  A.fill(0);
  b.fill(0);
  for (const r of residuals) {
    const { idx, w } = r;
    const v = r.eval(x, scratch) * w;
    for (let i = 0; i < idx.length; i++) {
      const gi = scratch[i] * w;
      if (!gi) continue;
      const row = idx[i];
      b[row] -= gi * v;
      for (let j = 0; j < idx.length; j++) {
        if (idx[j] <= row) A[row * n + idx[j]] += gi * scratch[j] * w;
      }
    }
  }
}

// Solve (A + lambda*I) d = b by Cholesky; A is symmetric, lower triangle given.
// L is caller-owned scratch. Returns d, or null if the matrix is not positive.
//
// `first[i]` is the first nonzero column of row i. Factorizing never fills in to
// the left of it, and a sketch mostly ties neighbours together, so starting there
// skips nearly all of the work.
function solveDamped(A, b, lambda, n, L, first) {
  for (let i = 0; i < n; i++) {
    const ri = i * n;
    for (let j = first[i]; j <= i; j++) {
      const rj = j * n;
      let s = A[ri + j];
      if (i === j) s += lambda;
      for (let k = Math.max(first[i], first[j]); k < j; k++) s -= L[ri + k] * L[rj + k];
      if (i === j) {
        if (!(s > 0)) return null;
        L[ri + i] = Math.sqrt(s);
      } else {
        L[ri + j] = s / L[rj + j];
      }
    }
  }
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = first[i]; k < i; k++) s -= L[i * n + k] * d[k];
    d[i] = s / L[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    d[i] /= L[i * n + i];
    for (let k = first[i]; k < i; k++) d[k] -= L[i * n + k] * d[i];
  }
  return d;
}

// One damped Gauss–Newton run from the sketch's current state; writes the
// solution back into the sketch and reports the worst hard-constraint residual.
function runGaussNewton(sketch, pins, dimValues) {
  const { x0, residuals, hardCount, pointVar, radiusVar, u } = buildSystem(sketch, pins, dimValues);
  const n = x0.length;
  if (n === 0) return { ok: true, maxResidual: 0, iterations: 0 };

  let x = Float64Array.from(x0);
  let lambda = 1e-3;
  const MAX_ITER = 80;
  const TOL = 1e-8;
  // A step this small (px) changes nothing anyone can see or measure.
  const MIN_STEP = 1e-9;
  const A = new Float64Array(n * n);
  const L = new Float64Array(n * n);
  const b = new Float64Array(n);
  const first = Int32Array.from(x0, (_, i) => i);
  for (const { idx } of residuals) {
    const lowest = Math.min(...idx);
    for (const i of idx) first[i] = Math.min(first[i], lowest);
  }
  let iter = 0;
  let cost = costAt(residuals, x);

  for (iter = 0; iter < MAX_ITER; iter++) {
    if (cost < TOL) break;
    normalEquations(residuals, x, n, A, b);

    // Levenberg step with simple damping adaptation.
    let step = 0;
    for (let tries = 0; tries < 8; tries++) {
      const d = solveDamped(A, b, lambda, n, L, first);
      if (d) {
        const xNew = x.map((v, i) => v + d[i]);
        const costNew = costAt(residuals, xNew);
        if (costNew < cost) {
          x = xNew;
          cost = costNew;
          lambda = Math.max(1e-9, lambda / 3);
          step = d.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
          break;
        }
      }
      lambda *= 10;
    }
    if (step < MIN_STEP) break; // converged, or stuck in a conflict — report as-is
  }

  // Write the solution back into the sketch.
  for (const p of sketch.points) {
    const i = pointVar.get(p.id);
    p.x = x[i] * u;
    p.y = x[i + 1] * u;
  }
  for (const c of sketch.radiused()) c.r = Math.max(MIN_RADIUS, x[radiusVar.get(c.id)]) * u;

  // Convergence is judged on the hard constraints only (not pins/priors).
  let maxResidual = 0;
  for (let j = 0; j < hardCount; j++) {
    maxResidual = Math.max(maxResidual, Math.abs(residuals[j].eval(x, scratch)));
  }
  return { ok: maxResidual < 0.01, maxResidual, iterations: iter };
}

// Dimension expressions are evaluated once per solve against current params.
function dimensionValues(sketch) {
  const values = new Map();
  const scope = sketch.paramScope();
  for (const c of sketch.constraints) {
    if (c.expr === undefined) continue;
    try {
      values.set(c.id, sketch.evalDim(c.expr, scope));
    } catch (e) {
      values.set(c.id, NaN); // unevaluable dimension: skipped this solve
    }
  }
  return values;
}

// solveSketch(sketch, { pins }) — mutates the sketch's point coords and circle
// radii toward a constraint-satisfying state and reports how well it converged.
//   pins: Map<pointId, {x, y}> — drag targets in sketch coordinates (medium
//   weight, see above).
// Returns { ok, maxResidual, iterations }: `ok` means every hard constraint is
// satisfied to sub-pixel tolerance; false usually means conflicting constraints.
export function solveSketch(sketch, opts = {}) {
  const pins = opts.pins instanceof Map ? opts.pins : new Map(Object.entries(opts.pins || {}));
  const dimValues = dimensionValues(sketch);

  let result = runGaussNewton(sketch, pins, dimValues);
  if (pins.size) {
    // A drag solve balances the pin against the constraints, leaving a tiny
    // weighted-least-squares violation. Polish with a pin-free pass (the prior
    // holds everything near the dragged solution) so constraints end exact.
    const polish = runGaussNewton(sketch, new Map(), dimValues);
    result = { ...polish, iterations: result.iterations + polish.iterations };
  }
  return result;
}

// Degrees of freedom left: variables minus the number of INDEPENDENT constraint
// equations (the rank of the Jacobian). Subtracting a plain count of constraints
// would let redundant ones — parallel sides of a rectangle that is already
// horizontal and vertical — hide freedoms that are really there. A sketch that is
// free to move as a whole counts that too: two directions and a rotation.
export function countFreedoms(sketch) {
  const { x0, residuals, hardCount } = buildSystem(sketch, new Map(), dimensionValues(sketch));
  const n = x0.length;
  const EPS = 1e-4; // relative: below this a row adds nothing the others didn't say
  const basis = []; // orthonormal rows
  for (let j = 0; j < hardCount && basis.length < n; j++) {
    const { idx } = residuals[j];
    residuals[j].eval(x0, scratch);
    const row = new Float64Array(n);
    // += because a line pair sharing a corner names the same variable twice.
    idx.forEach((v, k) => { row[v] += scratch[k]; });
    const norm = Math.hypot(...row);
    if (!(norm > 0)) continue;
    for (let i = 0; i < n; i++) row[i] /= norm;
    // Twice, so that rounding in the first pass cannot pass for a new direction.
    for (let pass = 0; pass < 2; pass++) {
      for (const q of basis) {
        let dot = 0;
        for (let i = 0; i < n; i++) dot += q[i] * row[i];
        if (dot) for (let i = 0; i < n; i++) row[i] -= dot * q[i];
      }
    }
    const left = Math.hypot(...row);
    if (left < EPS) continue;
    for (let i = 0; i < n; i++) row[i] /= left;
    basis.push(row);
  }
  return n - basis.length;
}
