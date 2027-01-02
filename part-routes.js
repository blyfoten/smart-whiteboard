// part-routes.js — outlines drawn on the board as a solid part, through SolidCraft.
//
// SOLIDCRAFT_CLI is the program, a fixed version installed by ~/git/solidcraft-pin. Every
// request starts it anew with a command script made here from checked numbers, in a folder of
// its own that is deleted afterwards. It gets none of this server's environment.

const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const TYPES = { step: 'model/step', stl: 'model/stl', '3mf': 'model/3mf', sc: 'application/octet-stream' };
const TIMEOUT_MS = 30 * 1000;
const MAX_JOBS = 2; // at the same time; the rest wait
const MAX_WAITING = 10;
const MAX_CURVES = 500;
const MAX_MM = 1e6;
const SYSTEM = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };

const number = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_MM;
const point = (p) => Array.isArray(p) && p.length === 2 && p.every(number);
const points = (n) => (e) => Array.isArray(e) && e.length === n && e.every(point);

// The commands for SolidCraft, or null when `part` is not what src/cad/part.js makes.
function scriptOf(part) {
    const { thickness, lines = [], circles = [], arcs = [] } = part || {};
    if (!number(thickness) || thickness <= 0) return null;
    if (![lines, circles, arcs].every(Array.isArray)) return null;
    const count = lines.length + circles.length + arcs.length;
    if (!count || count > MAX_CURVES) return null;
    if (!lines.every(points(2)) || !arcs.every(points(3))) return null;
    if (!circles.every((e) => e && point(e.c) && number(e.r) && e.r > 0)) return null;
    const step = (command, params = {}) => ({ command, params });
    return { commands: [
        // A parameter, so that it can be changed in SolidCraft too.
        step('parameters.add', { name: 'thickness', expression: `${thickness} mm` }),
        step('sketch.create', { plane: 'XY', name: 'Outline' }),
        ...lines.map((e) => step('sketch.line', { points: e })),
        ...arcs.map(([start, through, end]) => step('sketch.arc.three_point', { start, through, end })),
        ...circles.map(({ c, r }) => step('sketch.circle.center', { center: c, radius: r })),
        step('sketch.finish'),
        step('solid.extrude', { distance: 'thickness' }),
    ] };
}

const plain = (message, status = 422) => Object.assign(new Error(message), { status, plain: true });

// Nothing is handed out that SolidCraft itself has doubts about: some of its warnings mean that
// the shape may be wrong although the run succeeded.
function verdict(report) {
    const doubt = (report.timeline || []).find((t) => t.error || t.warning);
    if (doubt) throw plain(`SolidCraft is not sure about this shape: ${doubt.error || doubt.warning}`);
    const bodies = report.bodies || [];
    if (!bodies.length || !bodies.every((b) => b.closed) || !(report.total.volume_mm3 > 0)) throw plain('This outline does not make a solid part.');
    const { min, max } = report.total.bbox;
    return { bodies: bodies.length, volume: report.total.volume_mm3, size: max.map((v, i) => v - min[i]) };
}

function attachPartRoutes(app, { limiter, env = process.env } = {}) {
    const cli = env.SOLIDCRAFT_CLI;
    let running = 0;
    const waiting = [];
    const turn = async () => {
        if (running < MAX_JOBS) { running += 1; return; }
        if (waiting.length >= MAX_WAITING) throw plain('The server is busy. Try again in a moment.', 429);
        await new Promise((go) => { waiting.push(go); }); // takes over the place of the one that ended
    };
    const done = () => { const next = waiting.shift(); if (next) next(); else running -= 1; };

    const start = (dir, ...args) => new Promise((resolve, reject) => {
        execFile(cli, args, { cwd: dir, env: { ...SYSTEM, HOME: dir, TMPDIR: dir }, timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (!err) return resolve(stdout);
            if (err.killed) return reject(plain('This part took too long to make.'));
            const said = /^error: (?:step \d+ \([^)]*\): )?(.+)$/m.exec(stderr);
            return reject(said && typeof err.code === 'number' ? plain(`SolidCraft could not make this part: ${said[1]}`) : err);
        });
    });

    async function make(script, format) {
        await turn();
        let dir = null;
        try {
            dir = await fs.mkdtemp(path.join(os.tmpdir(), 'whiteboard-part-'));
            await fs.writeFile(path.join(dir, 'part.json'), JSON.stringify(script));
            const facts = verdict(JSON.parse(await start(dir, 'eval', 'part.json')));
            if (format === 'preview') {
                await start(dir, 'snapshot', 'part.json', '--out', 'part.png', '--width', '560', '--height', '400', '--view', 'iso', '--no-grid', '--no-axes', '--transparent');
                return { ...facts, picture: `data:image/png;base64,${await fs.readFile(path.join(dir, 'part.png'), 'base64')}` };
            }
            await start(dir, 'run', 'part.json', '--quiet', format === 'sc' ? '--save' : '--out', `part.${format}`);
            return await fs.readFile(path.join(dir, `part.${format}`));
        } finally {
            if (dir) await fs.rm(dir, { recursive: true, force: true }).catch((e) => console.error('A temporary folder is left:', e.message));
            done();
        }
    }

    // { format: 'preview' | 'step' | 'stl' | '3mf' | 'sc', part } -> the file, or for a preview
    // { picture, volume, size, bodies } in mm.
    app.post('/cad/part', limiter, async (req, res) => {
        const { format, part } = req.body || {};
        const fail = (status, message) => res.status(status).json({ message });
        if (!Object.hasOwn(TYPES, format) && format !== 'preview') return fail(400, 'Unknown format.');
        const script = scriptOf(part);
        if (!script) return fail(400, `This is not a part, or it has more than ${MAX_CURVES} lines.`);
        if (!cli) return fail(503, 'SolidCraft is not set up on this server.');
        try {
            const made = await make(script, format);
            return format === 'preview' ? res.json(made) : res.type(TYPES[format]).send(made);
        } catch (e) {
            if (e.plain) return fail(e.status, e.message);
            console.error('Making a part failed:', e.message);
            return fail(502, 'SolidCraft could not be started on this server.');
        }
    });
}

module.exports = { attachPartRoutes, scriptOf, verdict };
