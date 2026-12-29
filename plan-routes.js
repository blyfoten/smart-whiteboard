// plan-routes.js — floor plans from the board and to it, through scan2cad.
//
// scan2cad has no login of its own and only accepts calls from inside this machine,
// so this server makes them. SCAN2CAD_URL is where it listens; SCAN2CAD_PUBLIC_URL is
// the address the user's browser opens for the 3D view, behind the proxy's sign-in.

const http = require('http');
const https = require('https');
const express = require('express');
const { randomUUID } = require('crypto');

const TYPES = { dxf: 'application/dxf', dwg: 'image/vnd.dwg' };
const TIMEOUT_MS = 60 * 1000;
const READING_MS = 20 * 60 * 1000; // an AI reading a large sheet takes minutes
const KEEP_MS = 60 * 60 * 1000; // how long the page can still ask how a reading went
const MAX_READINGS = 2; // at the same time
const MAX_FILE = '50mb';
const PLAN_ID = /^[0-9a-f]{12}$/;

// scan2cad explains a refusal in `detail`: a sentence, or a list of fields.
async function reason(response) {
    const body = await response.json().catch(() => ({}));
    return typeof body.detail === 'string' ? body.detail : `scan2cad answered ${response.status}.`;
}

// POST a form and wait as long as it takes: fetch() gives up after five minutes.
async function postForm(url, form) {
    const packed = new Response(form);
    const body = Buffer.from(await packed.arrayBuffer());
    return new Promise((resolve, reject) => {
        const req = (url.startsWith('https:') ? https : http).request(url, {
            method: 'POST',
            headers: { 'Content-Type': packed.headers.get('content-type'), 'Content-Length': body.length },
            timeout: READING_MS,
        }, (res) => {
            const parts = [];
            res.on('data', (part) => parts.push(part));
            res.on('error', reject);
            res.on('end', () => resolve(new Response(Buffer.concat(parts), { status: res.statusCode })));
        });
        req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { name: 'TimeoutError' })));
        req.on('error', reject);
        req.end(body);
    });
}

const unreachable = (e) => (e.name === 'TimeoutError' ? 'scan2cad took too long to answer.' : 'scan2cad could not be reached.');

function attachPlanRoutes(app, { limiter, env = process.env } = {}) {
    const base = (env.SCAN2CAD_URL || '').replace(/\/+$/, '');
    const publicBase = (env.SCAN2CAD_PUBLIC_URL || '').replace(/\/+$/, '');

    // { format: 'dxf' | 'dwg' | '3d', plan: { name, walls, openings, rooms, lines } } -> the file, or { url }
    app.post('/cad/export', limiter, async (req, res) => {
        const { format, plan } = req.body || {};
        const fail = (status, message) => res.status(status).json({ message });
        if (!TYPES[format] && format !== '3d') return fail(400, 'Unknown format.');
        if (!plan || !Array.isArray(plan.walls) || !plan.walls.length) return fail(400, 'There are no walls in the plan.');
        if (!base || (format === '3d' && !publicBase)) return fail(503, 'scan2cad is not set up on this server.');
        try {
            const signal = AbortSignal.timeout(TIMEOUT_MS);
            const made = await fetch(`${base}/api/plan`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: String(plan.name || 'Plan').slice(0, 200),
                    walls: plan.walls,
                    lines: plan.lines || [],
                    openings: plan.openings || [],
                    rooms: plan.rooms || [],
                    keep: format === '3d', // a page can be reloaded, a download is done; scan2cad lists what it keeps
                }),
                signal,
            });
            if (!made.ok) return fail(502, await reason(made));
            const id = encodeURIComponent((await made.json()).id);
            if (format === '3d') return res.json({ url: `${publicBase}/?job=${id}&view=3d` });
            const file = await fetch(`${base}/api/jobs/${id}/drawing.${format}`, { signal });
            if (!file.ok) return fail(502, await reason(file));
            res.type(TYPES[format]).send(Buffer.from(await file.arrayBuffer()));
        } catch (e) {
            console.error('Plan export failed:', e.message);
            fail(502, unreachable(e));
        }
    });

    // --- existing plans, to go on drawing in ---

    // Get something from scan2cad and hand the good answer to `send`.
    const pass = (path, send) => async (req, res) => {
        if (!base) return res.status(503).json({ message: 'scan2cad is not set up on this server.' });
        if (req.params.id && !PLAN_ID.test(req.params.id)) return res.status(404).json({ message: 'No such plan.' });
        try {
            const got = await fetch(`${base}${path(req.params.id)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (!got.ok) return res.status(got.status === 404 ? 404 : 502).json({ message: await reason(got) });
            return await send(got, res);
        } catch (e) {
            console.error('Fetching a plan failed:', e.message);
            return res.status(502).json({ message: unreachable(e) });
        }
    };
    const picture = async (got, res) => res.type('png').set('Cache-Control', 'private, no-cache').send(Buffer.from(await got.arrayBuffer()));

    // The drawings scan2cad has saved, the last used first.
    app.get('/cad/plans', pass(() => '/api/drawings', async (got, res) => res.json({ plans: (await got.json()).drawings })));
    app.get('/cad/plans/:id/thumb', pass((id) => `/api/drawings/${id}/thumb.png`, picture));
    app.get('/cad/plans/:id/picture', pass((id) => `/api/jobs/${id}/image.png`, picture));
    // Walls, doors, windows and rooms in the form /cad/export takes them, and how large the picture is in mm.
    app.get('/cad/plans/:id', pass((id) => `/api/jobs/${id}/plan`, async (got, res) => res.json(await got.json())));

    // Reading a new one: POST the file, its name in X-File-Name, and get { reading } to ask about. The answer to that
    // is { state: 'reading' | 'done' | 'failed', id, message }. scan2cad keeps the plan, so it is in the list above
    // even if nobody asks.
    const readings = new Map();
    const read = async (reading, file, name) => {
        try {
            const status = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            const [reader] = (await status.json()).readers || [];
            if (!reader) throw Object.assign(new Error('scan2cad has no AI to read drawings with right now.'), { plain: true });
            const form = new FormData();
            form.append('file', new Blob([file]), name);
            form.append('reader', reader.spec);
            const made = await postForm(`${base}/api/convert`, form);
            if (!made.ok) throw Object.assign(new Error(await reason(made)), { plain: true });
            Object.assign(reading, { state: 'done', id: (await made.json()).id });
        } catch (e) {
            console.error('Reading a plan failed:', e.message);
            Object.assign(reading, { state: 'failed', message: e.plain ? e.message : unreachable(e) });
        }
        reading.ended = Date.now();
    };
    app.post('/cad/plans', limiter, express.raw({ type: 'application/octet-stream', limit: MAX_FILE }), (req, res) => {
        const fail = (status, message) => res.status(status).json({ message });
        if (!base) return fail(503, 'scan2cad is not set up on this server.');
        if (!Buffer.isBuffer(req.body) || !req.body.length) return fail(400, 'The file is empty.');
        readings.forEach((r, key) => { if (r.ended && Date.now() - r.ended > KEEP_MS) readings.delete(key); });
        if ([...readings.values()].filter((r) => !r.ended).length >= MAX_READINGS) {
            return fail(429, 'Other plans are being read. Try again when they are done.');
        }
        let name = '';
        try { name = decodeURIComponent(req.get('X-File-Name') || ''); } catch (e) { /* the usual name will do */ }
        const key = randomUUID();
        const reading = { state: 'reading' };
        readings.set(key, reading);
        read(reading, req.body, name.replace(/[\r\n"]+/g, ' ').slice(0, 200) || 'plan.png');
        return res.status(202).json({ reading: key });
    });
    app.get('/cad/readings/:key', (req, res) => {
        const reading = readings.get(req.params.key);
        if (!reading) return res.status(404).json({ message: 'The server was restarted. The plan is in the list of saved plans when it has been read.' });
        const { state, id, message } = reading;
        return res.json({ state, id, message });
    });
    app.use('/cad/plans', (err, req, res, next) => { // from express.raw
        if (res.headersSent) return next(err);
        return res.status(err.status || 500).json({ message: err.status === 413 ? 'The file is larger than 50 MB.' : 'The file could not be received.' });
    });
}

module.exports = { attachPlanRoutes };
