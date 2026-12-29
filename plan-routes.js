// plan-routes.js — floor plans from the board, through scan2cad.
//
// scan2cad has no login of its own and only accepts calls from inside this machine,
// so this server makes them. SCAN2CAD_URL is where it listens; SCAN2CAD_PUBLIC_URL is
// the address the user's browser opens for the 3D view, behind the proxy's sign-in.

const TYPES = { dxf: 'application/dxf', dwg: 'image/vnd.dwg' };
const TIMEOUT_MS = 60 * 1000;

// scan2cad explains a refusal in `detail`: a sentence, or a list of fields.
async function reason(response) {
    const body = await response.json().catch(() => ({}));
    return typeof body.detail === 'string' ? body.detail : `scan2cad answered ${response.status}.`;
}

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
            fail(502, e.name === 'TimeoutError' ? 'scan2cad took too long to answer.' : 'scan2cad could not be reached.');
        }
    });
}

module.exports = { attachPlanRoutes };
