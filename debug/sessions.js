// debug/sessions.js — debug session lifecycle: branch, transcript, event stream.
//
// A session is one bug being worked on: a git feature branch, the conversation
// between the user (speaking, relayed by the voice assistant) and the coding
// agent, and the stream of events the UI shows. Turns run one at a time; a
// message that arrives while the agent is working is queued and picked up as
// soon as it finishes, so the user can keep talking.
//
// Sessions are written to .debug-sessions/ so that a server restart — which the
// agent itself causes every time it pushes, since nodemon reloads — does not
// lose the conversation. The browser re-attaches by id after reconnecting.

const fs = require('fs');
const path = require('path');
const agent = require('./agent');
const workspace = require('./workspace');
const { normalizeBugReport, branchNameFor, formatBugReport, shortLabel } = require('./bug-report');

const STORE_DIR = path.join(workspace.REPO_ROOT, '.debug-sessions');
const MAX_EVENTS = 300;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

const sessions = new Map(); // id -> session
const listeners = new Map(); // id -> Set<fn>

function newId() {
    return 'dbg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function isConfigured() {
    return agent.isConfigured();
}

// ---- persistence ------------------------------------------------------------

function storePath(id) {
    return path.join(STORE_DIR, `${id}.json`);
}

// A session file holds the whole transcript, screenshot included — megabytes.
// The picker only needs the header, so it is written alongside as a small
// companion file and the list never opens the big ones.
function metaPath(id) {
    return path.join(STORE_DIR, `${id}.meta.json`);
}

function persist(session) {
    try {
        fs.mkdirSync(STORE_DIR, { recursive: true });
        fs.writeFileSync(storePath(session.id), JSON.stringify(session), 'utf8');
        fs.writeFileSync(metaPath(session.id), JSON.stringify(publicState(session)), 'utf8');
    } catch (e) {
        console.warn('debug session persist failed:', e.message);
    }
}

// Re-attach to a session created before the last restart.
function load(id) {
    if (sessions.has(id)) return sessions.get(id);
    try {
        const session = JSON.parse(fs.readFileSync(storePath(id), 'utf8'));
        if (session.status === 'working') {
            // The restart killed the turn mid-flight (usually the agent's own push).
            session.status = 'idle';
            session.events = (session.events || []).concat([
                { kind: 'info', message: 'The server restarted while I was working — say "carry on" to continue.', at: Date.now() },
            ]);
        }
        session.pending = [];
        session.cancelled = false;
        sessions.set(id, session);
        return session;
    } catch (e) {
        return null;
    }
}

function get(id) {
    return sessions.get(id) || load(id);
}

// ---- events -----------------------------------------------------------------

function subscribe(id, fn) {
    if (!listeners.has(id)) listeners.set(id, new Set());
    listeners.get(id).add(fn);
    return () => {
        const set = listeners.get(id);
        if (set) {
            set.delete(fn);
            if (!set.size) listeners.delete(id);
        }
    };
}

function emit(session, event) {
    const withTime = { ...event, at: Date.now() };
    session.events.push(withTime);
    if (session.events.length > MAX_EVENTS) session.events = session.events.slice(-MAX_EVENTS);
    const set = listeners.get(session.id);
    if (set) for (const fn of set) {
        try { fn(withTime); } catch (e) { /* a dead listener must not break the run */ }
    }
}

// Everything the UI needs, without the (large) model transcript.
function publicState(session) {
    if (!session) return null;
    return {
        id: session.id,
        title: session.report.title,
        label: shortLabel(session.report),
        branch: session.branch,
        baseBranch: session.baseBranch,
        status: session.status,
        model: agent.MODEL,
        createdAt: session.createdAt,
        changedFiles: session.changedFiles || [],
        commits: session.commits || [],
        pushed: !!session.pushed,
        published: !!session.published,
        needsReload: !!session.needsReload,
        lastSummary: session.lastSummary || '',
        queued: (session.pending || []).length,
        warnings: session.warnings || [],
    };
}

// ---- creation ---------------------------------------------------------------

// Split a screenshot (data URL or bare base64) into an Anthropic image block.
function imageBlock(screenshot) {
    if (typeof screenshot !== 'string' || screenshot.length < 100) return null;
    if (screenshot.length > MAX_SCREENSHOT_BYTES) return null;
    const m = /^data:(image\/[a-z+]+);base64,(.*)$/s.exec(screenshot);
    const mediaType = m ? m[1] : 'image/jpeg';
    const data = m ? m[2] : screenshot;
    if (!/^[A-Za-z0-9+/=\s]+$/.test(data.slice(0, 200))) return null;
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

// Leave the shared worktree clean before another branch is checked out in it:
// whatever an earlier session had not committed or pushed goes onto that
// session's own branch, so it is neither lost nor carried into the next one.
async function preserveCurrentWork() {
    const current = await workspace.currentBranch();
    const owner = list().find((s) => s.branch === current);
    if (!owner) return null;
    if (await workspace.isDirty()) {
        await workspace.commitAll(`chore: wip from debug session ${owner.id}`, current);
    }
    if ((await workspace.unpushedCount(current)) === 0) return null;
    const ahead = await workspace.commitsAhead(current, `origin/${workspace.DEPLOY_BRANCH}`);
    if (!ahead) return null;
    const res = await workspace.push(current);
    return { branch: current, commits: ahead, pushed: res.ok, message: res.message };
}

// Check a session's branch out in the worktree, preserving any other session's work.
async function checkoutSession(branch, from) {
    await workspace.openWorktree();
    if ((await workspace.currentBranch()) === branch) return null;
    const preserved = await preserveCurrentWork();
    await workspace.createBranch(branch, from);
    return preserved;
}

function busySession(except) {
    return Array.from(sessions.values()).find((s) => s !== except && s.status === 'working') || null;
}

async function create({ report: rawReport, context, screenshot } = {}) {
    if (!isConfigured()) {
        throw new Error('The debug coding agent is not configured — the server needs ANTHROPIC_API_KEY.');
    }
    const { report, warnings } = normalizeBugReport(rawReport);
    const busy = busySession();
    if (busy) throw new Error(`The coding agent is still working on "${busy.report.title}". Wait for it or stop it first.`);
    const baseBranch = workspace.DEPLOY_BRANCH;
    const branch = branchNameFor(report, new Date());
    await workspace.openWorktree();
    await workspace.fetchDeployBranch(); // best effort: offline, the last known state will do
    const preserved = await checkoutSession(branch, `origin/${baseBranch}`);
    const commit = await workspace.headCommit();

    const image = imageBlock(screenshot);
    const briefing = formatBugReport(report, context, {
        branch,
        baseBranch,
        commit,
        hasScreenshot: !!image,
    });

    const session = {
        id: newId(),
        report,
        warnings,
        branch,
        baseBranch,
        baseCommit: commit,
        status: 'idle',
        createdAt: Date.now(),
        events: [],
        messages: [{
            role: 'user',
            content: [
                ...(image ? [image] : []),
                {
                    type: 'text',
                    text: briefing +
                        '\n\nInvestigate and fix this. Start now.',
                },
            ],
        }],
        changedFiles: [],
        commits: [],
        pending: [],
        cancelled: false,
    };
    sessions.set(session.id, session);
    session.preserved = preserved;
    emit(session, { kind: 'info', message: `Debug session started on branch ${branch} (from ${baseBranch}).` });
    persist(session);
    return session;
}

// ---- running ----------------------------------------------------------------

// Add something the user said to the transcript. A turn usually ends on a
// tool_result — which is itself a user-role message — so this appends rather
// than pushing a second consecutive user turn, which the API rejects.
function appendUserText(session, text) {
    const last = session.messages[session.messages.length - 1];
    if (last && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push({ type: 'text', text });
    } else {
        session.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    }
}

async function runQueue(session) {
    if (session.status === 'working' || session.status === 'ended') return;
    session.status = 'working';
    session.cancelled = false;
    emit(session, { kind: 'status', status: 'working' });

    try {
        await checkoutSession(session.branch);
        while (true) {
            if (session.pending.length) {
                appendUserText(session, session.pending.splice(0, session.pending.length).join('\n\n'));
            }
            const result = await agent.runTurn(
                session,
                (event) => emit(session, event),
                { isCancelled: () => session.cancelled }
            );
            session.lastSummary = result.summary;
            session.needsReload = session.needsReload || result.needsReload;
            session.pushed = session.pushed || result.pushed;
            if (result.pushed) session.published = false; // newer work than what is live
            persist(session);
            if (!session.pending.length || session.cancelled) break;
        }
        session.status = 'idle';
        emit(session, { kind: 'status', status: 'idle' });
    } catch (e) {
        session.status = 'error';
        emit(session, { kind: 'error', message: (e && e.message) || String(e) });
        emit(session, { kind: 'status', status: 'error' });
    }
    persist(session);
}

// Hand the agent something the user said. Returns immediately: agent turns take
// far longer than a voice tool call may block, so progress arrives as events.
function send(session, text) {
    const message = String(text || '').trim();
    if (!message) return { ok: false, message: 'Nothing to send.' };
    if (session.status === 'ended') return { ok: false, message: 'This debug session has ended.' };
    const busy = busySession(session);
    if (busy) return { ok: false, message: `The coding agent is busy with "${busy.report.title}". Try again when it is done.` };
    session.pending.push(message);
    emit(session, { kind: 'user', message });
    if (session.status !== 'working') {
        runQueue(session); // fire and forget — events carry the outcome
        return { ok: true, queued: false, status: 'working' };
    }
    return { ok: true, queued: true, status: 'working', queueLength: session.pending.length };
}

function cancel(session) {
    session.cancelled = true;
    session.pending = [];
    emit(session, { kind: 'info', message: 'Stopping after the current step.' });
    return { ok: true };
}

// Put the session's fix live. Only ever called on the user's say-so (the voice
// tool or the panel's button) — the coding agent itself has no tool for it.
async function publish(session) {
    if (session.status === 'working') return { ok: false, message: 'The agent is still working — wait until it is done.' };
    const busy = busySession(session);
    if (busy) return { ok: false, message: `The coding agent is busy with "${busy.report.title}".` };
    const before = session.status;
    session.status = 'working'; // keeps a turn from starting underneath the merge
    emit(session, { kind: 'info', message: 'Testing the fix together with the live version…' });
    let result;
    try {
        await checkoutSession(session.branch);
        result = await workspace.publish(session.branch);
    } catch (e) {
        result = { ok: false, message: e.message };
    }
    session.status = before;
    if (result.ok) session.published = true;
    emit(session, result.ok
        ? { kind: 'info', message: `${result.message} The site picks it up within half a minute.` }
        : { kind: 'info', message: result.message });
    emit(session, { kind: 'status', status: session.status });
    persist(session);
    return result;
}

async function end(session, { push = true } = {}) {
    session.cancelled = true;
    session.pending = [];
    let pushResult = null;
    // Another session may own the worktree right now; its checkout preserved this
    // one's work already.
    if (push && !busySession(session)) {
        await checkoutSession(session.branch);
        if (await workspace.isDirty()) {
            const commit = await workspace.commitAll(`chore: wip from debug session ${session.id}`, session.branch);
            if (commit.ok) pushResult = await workspace.push(session.branch);
        }
    }
    session.status = 'ended';
    emit(session, { kind: 'status', status: 'ended' });
    emit(session, {
        kind: 'info',
        message: `Session closed. Work is on ${session.branch}${pushResult && pushResult.ok ? ' (pushed)' : ''}.`,
    });
    persist(session);
    return { ok: true, branch: session.branch, pushed: !!(pushResult && pushResult.ok) };
}

// Every session this server knows about, newest first: the live ones plus the
// headers of any left on disk by an earlier run. This is what the picker in the
// debug panel lists, the same way the boards panel lists saved boards.
function list() {
    const live = new Map(Array.from(sessions.values()).map((s) => [s.id, publicState(s)]));
    let files = [];
    try {
        files = fs.readdirSync(STORE_DIR).filter((f) => f.endsWith('.meta.json'));
    } catch (e) {
        files = []; // no store yet
    }
    for (const file of files) {
        const id = file.replace(/\.meta\.json$/, '');
        if (live.has(id)) continue;
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(STORE_DIR, file), 'utf8'));
            // A session persisted mid-turn was cut off by the restart, not left working.
            if (meta.status === 'working') meta.status = 'idle';
            live.set(id, meta);
        } catch (e) { /* skip a corrupt header */ }
    }
    return Array.from(live.values()).sort((a, b) => b.createdAt - a.createdAt);
}

// Forget a session: drop it from memory and delete its files. The git branch is
// deliberately left alone — the work on it is the whole point.
function remove(id) {
    const session = sessions.get(id);
    if (session && session.status === 'working') {
        return { ok: false, message: 'That session is still working — stop or end it first.' };
    }
    if (session) {
        session.cancelled = true;
        sessions.delete(id);
    }
    listeners.delete(id);
    for (const file of [storePath(id), metaPath(id)]) {
        try { fs.rmSync(file, { force: true }); } catch (e) { /* already gone */ }
    }
    return { ok: true, id };
}

module.exports = {
    isConfigured, create, get, send, cancel, publish, end, list, remove, subscribe, publicState, emit, STORE_DIR,
};
