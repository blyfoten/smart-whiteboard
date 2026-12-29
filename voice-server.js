// voice-server.js — WebSocket relay between the browser and Gemini Live.
//
// The browser streams mic audio (16kHz PCM16) + whiteboard video frames (JPEG)
// over a WebSocket to /voice; this relay forwards them to a Gemini Live session
// (keeping GEMINI_API_KEY server-side) and streams the model's audio/text back.
//
// Requires are guarded so a missing `ws` / `@google/genai` disables voice mode
// rather than crashing the server.

let WebSocketServer = null;
try {
    ({ WebSocketServer } = require('ws'));
} catch (e) {
    console.warn('⚠️  `ws` not installed — voice mode disabled. Run `npm install`.');
}

let GoogleGenAI = null;
let Modality = null;
let Type = null;
let Behavior = null;
try {
    ({ GoogleGenAI, Modality, Type, Behavior } = require('@google/genai'));
} catch (e) {
    // @google/genai missing — handled below.
}

// The backend coding agent behind debug mode. Its tools are handled HERE in the
// relay (not in the browser): the repository lives on the server and must stay
// there. Declarations are only offered to the model when the feature is actually
// available — see debug-routes.js for the DEBUG_AGENT_ENABLED gate.
const debugSessions = require('./debug/sessions');
const { available: debugAvailable, unavailableReason: debugUnavailableReason } = require('./debug-routes');

// Shorthand for the declarations below. A short description on each argument and
// the allowed words as an enum do more for the model than prose about them.
const N = (description) => ({ type: Type.NUMBER, ...(description ? { description } : {}) });
const S = (description) => ({ type: Type.STRING, ...(description ? { description } : {}) });
const B = (description) => ({ type: Type.BOOLEAN, ...(description ? { description } : {}) });
const ONE_OF = (words, description) => ({ type: Type.STRING, enum: words, ...(description ? { description } : {}) });
const IDS = (description) => ({ type: Type.ARRAY, items: { type: Type.STRING }, ...(description ? { description } : {}) });
const tool = (name, description, properties = {}, required = []) =>
    ({ name, description, parameters: { type: Type.OBJECT, properties, ...(required.length ? { required } : {}) } });

// Canvas tools the assistant can call. Coordinates/sizes are percentages (0-100)
// of the board; the browser converts them and executes via Fabric.
function canvasTools() {
    const line = {
        color: S("CSS name or hex. Default black."),
        strokeWidth: N('Pixels. Default 4.'),
        lineStyle: ONE_OF(['solid', 'dashed', 'dotted']),
    };
    const filled = { ...line, fill: S('CSS name or hex. Leave out for no fill.'), fillOpacity: N('0-1') };
    const fromVideo = B('true only when you read these coordinates off the video image');
    const label = {
        label: S('Text to put inside the shape. It is centred, wrapped and sized to fit, and stays with the shape when it moves.'),
        labelColor: S('Default black.'),
        labelSize: N('Largest text height, percent of board height. Default 6.'),
    };
    const lineLabel = { label: S('Text beside the middle of the line, e.g. "yes"'), labelColor: S(), labelSize: N('Percent of board height. Default 5.') };
    const at = { cx: N('Centre, percent across'), cy: N('Centre, percent down'), x: N('Left edge, instead of cx'), y: N('Top edge, instead of cy') };
    const size = { width: N('Percent of board width'), height: N('Percent of board height. LEAVE OUT for a true square or circle.') };
    const ends = {
        fromId: S('Id of the shape it starts at'), toId: S('Id of the shape it ends at'),
        x1: N(), y1: N(), x2: N(), y2: N(),
    };
    const point = { type: Type.OBJECT, properties: { x: N(), y: N() }, required: ['x', 'y'] };
    const points = { type: Type.ARRAY, items: point, description: 'Corners in order, percent' };
    const target = { id: S('Id of the shape'), x: N('Only if you have no id: percent position of the shape'), y: N() };

    return [
        tool('draw_rect', 'Draw a rectangle or square, optionally with its label.', { ...at, ...size, ...label, ...filled, cornerRadius: N('Pixels'), fromVideo }, ['width']),
        tool('draw_ellipse', 'Draw a circle or ellipse, optionally with its label. Give only width for a true circle.', { ...at, ...size, ...label, ...filled, fromVideo }, ['width']),
        tool('draw_polygon', 'Draw any other closed shape through its corners: triangle, roof, diamond, star. Optionally with its label.', { points, ...label, ...filled, fromVideo }, ['points']),
        tool('draw_arrow', 'Draw an arrow. To connect two shapes give fromId and toId: it then meets both outlines exactly and follows the shapes when they move. Otherwise give x1,y1 (tail) and x2,y2 (tip).', { ...ends, ...lineLabel, ...line, fromVideo }),
        tool('draw_line', 'Draw a straight line, between two shapes (fromId, toId) or two points (x1,y1,x2,y2).', { ...ends, ...lineLabel, ...line, fromVideo }),
        tool('draw_polyline', 'Draw an open line through several points: a curve (use many points), or an arrow that goes around things (arrow=true). Ends placed close to a shape stick to it.', { points, arrow: B('Arrowhead at the last point'), anchor: B('false: do not stick to shapes nearby'), ...line, fromVideo }, ['points']),
        tool('write_text', 'Write text that stands on its own, or into a shape that already exists (boxId). Use \\n for a new line. For a new shape use its label argument instead.', { text: S(), boxId: S('Id of the shape to write in: centred and sized to fit'), ...at, size: N('Text height, percent of board height. Default 6.'), color: S('CSS name or hex'), fromVideo }, ['text']),
        tool('plot_function', 'Plot a math.js expression as a graph, e.g. "x^2+3*x".', { expression: S(), variable: S('Default x'), xmin: N('Default -10'), xmax: N('Default 10'), cx: N('Centre. Default: middle of the free area.'), cy: N(), width: N('Percent. Default: about half the free area.'), height: N('Percent') }, ['expression']),
        tool('get_objects', 'Read the board: its proportions, the free area not covered by panels, and every object with id, exact position and size, colours, text, which shape a text sits in (insideId) and which shapes an arrow joins (fromId, toId).'),
        tool('arrange_objects', 'Put existing shapes in a straight row or column with equal gaps, and make them the same size if you give width and/or height. Labels and connecting arrows follow. The way to tidy, align or space things out.', {
            ids: IDS('Shapes in the order they should come. Not their labels or arrows.'), direction: ONE_OF(['row', 'column']),
            width: N('New width for each, percent'), height: N('New height for each, percent'), gap: N('Between neighbours, percent. Default 8.'),
            cx: N('Centre of the whole row or column. Default: middle of the free area.'), cy: N(),
        }, ['ids', 'direction']),
        tool('move_object', 'Move a shape together with its label. Connected arrows follow.', { ...target, toCx: N('New centre, percent across'), toCy: N('New centre, percent down'), dx: N('Or move by this much'), dy: N() }),
        tool('resize_object', 'Change the size of a shape or text around its centre: exact with width and/or height, or by a factor.', { ...target, width: N('Percent'), height: N('Percent'), factor: N('1.5 = 50% bigger') }),
        tool('style_object', 'Change the look of a shape or text.', { ...target, ...filled, fill: S("CSS name or hex, 'none' to clear"), cornerRadius: N('Pixels, rectangles only') }),
        tool('reorder_object', 'Change what lies on top when shapes overlap.', { ...target, mode: ONE_OF(['front', 'back', 'forward', 'backward']) }, ['mode']),
        tool('duplicate_object', 'Copy a shape exactly, offset by dx,dy percent. Returns the id of the copy.', { ...target, dx: N(), dy: N() }, ['dx', 'dy']),
        tool('erase_at', 'Erase shapes, with their labels.', { ids: IDS('Ids to erase'), ...target }),
        tool('clear_board', 'Erase everything on the board. Only when the user asks for that.'),
        tool('calibrate_start', 'Start a test of how well you read positions off the video. Only when the user asks you to calibrate. You do the whole test yourself: follow the instructions it returns.'),
        tool('calibrate_check', 'Finish a calibration round: measures your marks, stores the correction and tells you what to do next.', { keep: B('true: leave the marks on the board, e.g. for a screenshot'), appliedCorrection: B('true if you corrected your aim yourself this round') }),
        tool('calibrate_reset', 'Forget the stored calibration.'),
        tool('analyze_equation', "Read the user's handwritten equation and replace it with clean text in place. Call it when they ask you to read or work with what they wrote. Returns the equation."),
        tool('solve_equation', 'Solve expression = 0 and write the answer on the board.', { expression: S('math.js syntax, e.g. "x^2-4*x+16". Default: the equation last read.') }),
        tool('show_steps', 'Write a step-by-step solution of expression = 0 on the board.', { expression: S('Default: the equation last read'), method: S('e.g. "the p-q formula", "factoring"') }),
        // --- CAD (parametric sketch) tools. Positions are board percent, sizes are
        // real lengths. Every result reports solve status and degrees of freedom.
        tool('cad_sketch_rect', "CAD: draw a rectangle that stays rectangular. Give realWidth and realHeight when you know them: it is then drawn to scale and dimensioned in this one call. Returns lineIds [top, right, bottom, left] and pointIds clockwise from top left.", { realWidth: S("Real size, e.g. '4 m', '3500' (mm)"), realHeight: S('Real size'), ...at, width: N('Percent, only if there is no real size'), height: N('Percent') }),
        tool('cad_sketch_polyline', 'CAD: draw connected lines through points, percent. Exactly horizontal and vertical ones are kept so. Ends close to an existing point join it. Returns lineIds and pointIds in order.', { points, closed: B('Also join the last point to the first') }, ['points']),
        tool('cad_sketch_line', 'CAD: draw one line. Same rules as cad_sketch_polyline.', { x1: N(), y1: N(), x2: N(), y2: N() }, ['x1', 'y1', 'x2', 'y2']),
        tool('cad_sketch_circle', 'CAD: draw a circle.', { cx: N(), cy: N(), radius: N('Percent of board WIDTH') }, ['cx', 'cy', 'radius']),
        tool('cad_sketch_arc', 'CAD: draw an arc. Its angles cannot be changed afterwards.', { cx: N(), cy: N(), radius: N('Percent of board WIDTH'), startAngleDeg: N('0 = right, 90 = down, 180 = left, 270 = up. Drawn clockwise from start to end.'), endAngleDeg: N() }, ['cx', 'cy', 'radius', 'startAngleDeg', 'endAngleDeg']),
        tool('cad_get_sketch', 'CAD: read the whole sketch: points, lines, circles with real sizes, walls, doors and windows, rooms with areas, constraints, dimensions, parameters, degrees of freedom, and mmPerPercent for converting. Call it for the ids of anything you did not just draw, and to check the result.'),
        tool('cad_dimension', "CAD: set a real size; the drawing adjusts. The first length in a sketch only sets its scale. Target one of: one line (its length), two points (their distance), one circle or arc (its radius), two lines (their angle in degrees). To change an existing dimension give dimId instead.", { value: S("'3500' (mm), '3.5 m', '350 cm', or with parameters: 'w/2'"), entityIds: IDS('Lines or circles'), pointIds: IDS('Two points'), dimId: S('An existing dimension') }, ['value']),
        tool('cad_constrain', "CAD: keep something true. horizontal/vertical: 1 or more lines. parallel/perpendicular: 2 lines. equal: lines of equal length, or circles of equal radius. coincident: 2 points become one, or 1 point stays on 1 line. fix: points stay where they are (again to release).", { type: ONE_OF(['horizontal', 'vertical', 'parallel', 'perpendicular', 'equal', 'coincident', 'fix']), entityIds: IDS('Lines or circles'), pointIds: IDS() }, ['type']),
        tool('cad_walls', "CAD: turn lines into walls, or change walls. Outer walls stand outside their lines, so a room dimensioned as 4 m is 4 m inside; walls between rooms stand in the middle of theirs. Corners are joined by themselves. Needs a scale, so dimension a length first. Returns all walls.", { entityIds: IDS('Lines. Default: every line'), thickness: S("'120' (mm), '12 cm', or a parameter name. Default for new walls: 200 for outer walls, 100 between rooms"), line: ONE_OF(['auto', 'inside', 'middle', 'outside'], 'Which part of an outer wall the line marks, only if the user wants it another way than auto'), remove: B('true: plain lines again') }),
        tool('cad_opening', "CAD: put a door, window or other opening in a wall, or change one (openingId). It cuts the wall, gets the right symbol and follows when the wall moves. Without a place it goes in the middle of the wall's longest free piece. Returns its id and its distances to the ends of the wall.", { kind: ONE_OF(['door', 'window', 'sliding_door', 'garage_door', 'opening']), wallId: S('Id of the wall line. Default: the wall nearest to x,y'), x: N('Place on the wall, percent'), y: N('Percent'), width: S("'900' (mm), '90 cm', or a parameter name. Default 900 for doors, 1200 for windows"), distance: S("Exact place: from the inside corner at one end of the wall to the opening, e.g. '50 cm'"), fromEnd: ONE_OF(['left', 'right', 'top', 'bottom'], 'Which end of the wall distance is from'), hinge: ONE_OF(['left', 'right', 'top', 'bottom'], 'Doors: the side of the opening with the hinges, as seen on the board'), opens: ONE_OF(['left', 'right', 'up', 'down', 'inside', 'outside'], 'Doors: where the door opens to, as seen on the board'), openingId: S('An existing door or window to change') }),
        tool('cad_name_room', 'CAD: name the room around a point. Rooms are found by themselves where walls go all the way round; their names and areas show on the board.', { x: N('Percent'), y: N('Percent'), name: S('Empty takes the name away') }, ['x', 'y', 'name']),
        tool('cad_offset', "CAD: draw a copy of connected lines at a constant distance, closed off at open ends, e.g. the inner edge of a frame. The distance then holds however the lines change. Not for walls: use cad_walls. Needs a scale, so dimension a length first.", { entityIds: IDS('One unbranched run of connected lines'), distance: S("'120' (mm), '12 cm', or a parameter name"), side: ONE_OF(['outside', 'inside'], 'Which side of the shape the copy goes on') }, ['entityIds', 'distance']),
        tool('cad_fit_view', 'CAD: centre the whole sketch in the free area and make it as large as fits. Real sizes do not change. Use it when a result warns that the sketch is hidden or off the board.'),
        tool('cad_set_param', "CAD: create or change a named size that dimensions can use. Everything using it adjusts.", { name: S("e.g. 'w'"), value: S("e.g. '3500', '3.5 m', 'h*2'"), remove: B() }, ['name']),
        tool('cad_delete', 'CAD: delete lines, circles, doors, windows, constraints or dimensions by id.', { ids: IDS() }, ['ids']),
    ];
}
const CANVAS_TOOLS = Type ? canvasTools() : [];

// Debug / bug-fix mode. These are executed by the relay itself: start_debug_session
// packages what the user told you (plus a screenshot and the browser's captured
// errors) into a bug report and wakes the coding agent on a fresh git branch;
// debug_message is how the rest of the conversation reaches that agent.
const DEBUG_TOOLS = Type ? [
    {
        name: 'start_debug_session',
        description:
            "Hand a problem with the WHITEBOARD APP ITSELF over to the backend coding agent, which works on the app's git repository and prepares a fix while you keep talking. Use it when the user reports that the app is broken or behaving wrong (a button does nothing, a shape lands in the wrong place, an error appeared, a feature is missing) — NOT for anything about the contents of their drawing. Describe the problem as completely as you can from the conversation: this text is all the agent gets. A screenshot of the board and the browser's captured console errors are attached automatically. After this call you are in debug mode: relay what the user says with debug_message.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                title: { type: Type.STRING, description: 'Short name for the bug, e.g. "Undo does not restore erased shapes". Becomes the branch name.' },
                summary: { type: Type.STRING, description: 'What is wrong, in a sentence or two, in your own words.' },
                stepsToReproduce: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'What the user did, in order, as far as you know it.' },
                expected: { type: Type.STRING, description: 'What should have happened.' },
                actual: { type: Type.STRING, description: 'What actually happened.' },
                area: { type: Type.STRING, description: "Which part of the app: 'voice', 'cad', 'canvas', 'shapes', 'graph', 'math', 'boards', 'ui', 'server' — or your own word if none fit." },
                severity: { type: Type.STRING, description: "'blocker' | 'major' | 'minor' | 'cosmetic'." },
                suspectedFiles: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Optional: files you suspect, if the user or the errors point somewhere specific.' },
                userQuote: { type: Type.STRING, description: "The user's own words about the problem, verbatim — the agent reads them too." },
                wanted: { type: Type.STRING, description: 'What the user asked for, if they asked for a specific change rather than just reporting a fault.' },
                includeScreenshot: { type: Type.BOOLEAN, description: 'Attach the current board image. Default true; set false only if the board is irrelevant.' },
            },
            required: ['title', 'summary'],
        },
    },
    {
        name: 'debug_message',
        description:
            "Send the user's words to the coding agent working on the fix, and get an immediate acknowledgement (the agent's actual progress arrives as spoken updates, so do not wait for it). While a debug session is open, EVERYTHING the user says about the problem, the fix, or what to do next goes through this tool — answer questions about the code by asking the agent, not from your own guesses. Restate faithfully and completely, including any new detail, correction or answer to a question the agent asked.",
        parameters: {
            type: Type.OBJECT,
            properties: { text: { type: Type.STRING, description: "What to tell the agent — the user's intent in full, not a summary." } },
            required: ['text'],
        },
    },
    {
        name: 'debug_status',
        description: 'Check on the coding agent: whether it is working or idle, the branch, files changed, commits pushed, and its last summary. Use it when the user asks how it is going, or before you claim anything about the state of the fix.',
        parameters: { type: Type.OBJECT, properties: {} },
    },
    {
        name: 'publish_debug_fix',
        description: "Put the coding agent's finished fix live on the site for everyone. Call it ONLY after the user has clearly said to publish THIS fix — a finished fix is not permission. It re-tests the fix together with the live version first and refuses if anything fails. Takes up to a few minutes.",
        parameters: { type: Type.OBJECT, properties: {} },
    },
    {
        name: 'end_debug_session',
        description: "Leave debug mode and go back to being the whiteboard assistant. Any uncommitted work is committed and pushed to the session's branch first (pass push=false to leave it in the working tree). Call this when the user says they are done debugging.",
        parameters: { type: Type.OBJECT, properties: { push: { type: Type.BOOLEAN } } },
    },
] : [];

const DEBUG_TOOL_NAMES = new Set(DEBUG_TOOLS.map((t) => t.name));

// Gemini takes tools as a single functionDeclarations block; debug tools are
// only included when the server can actually run them.
function buildTools(includeDebug, thinking) {
    if (!Type) return null;
    const tools = includeDebug ? CANVAS_TOOLS.concat(DEBUG_TOOLS) : CANVAS_TOOLS;
    // Without thinking, the model has to wait for each result: the working loop is
    // draw → read the result → correct. With thinking, that loop runs in the
    // background while the model talks, and the API accepts only NON_BLOCKING.
    const behavior = Behavior ? { behavior: thinking ? Behavior.NON_BLOCKING : Behavior.BLOCKING } : {};
    return [{ functionDeclarations: tools.map((t) => ({ ...t, ...behavior })) }];
}

// Live models that take audio, video and tool calls together, newest first. The
// first one that connects is used; each miss can cost an 8s timeout, so only list
// ids that Google's model list returns for bidiGenerateContent.
const CANDIDATE_MODELS = process.env.GEMINI_LIVE_MODEL
    ? [process.env.GEMINI_LIVE_MODEL]
    : ['gemini-live-1', 'gemini-4-live', 'gemini-3.8-live'];

// How much the voice model reasons before it answers. The browser sends one of
// these keys (Settings → Voice thinking); 'minimal' answers at once.
const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'];
const DEFAULT_THINKING = THINKING_LEVELS.includes(process.env.GEMINI_LIVE_THINKING)
    ? process.env.GEMINI_LIVE_THINKING
    : 'low';

// The older Live models reject a thinking level.
function thinkingFor(model, requested) {
    const level = THINKING_LEVELS.includes(requested) ? requested : DEFAULT_THINKING;
    return level !== 'minimal' && /^gemini-(live-1|4-live)$/.test(model) ? level : null;
}

const SYSTEM_INSTRUCTION = `You are a friendly, concise voice tutor and drawing partner on a shared whiteboard. You see the board as video, hear the user, and draw on it with your tools.

WHICH TOOLS
- draw_* and write_text for pictures, diagrams, flowcharts and notes.
- cad_* for anything with real measurements (mm, cm, m): rooms, floor plans, furniture, parts, or geometry that must stay exact. Teal lines with small round markers are CAD; purple numbers are their dimensions. Do not mix: draw_* shapes know nothing about millimetres.
- analyze_equation, solve_equation, show_steps and plot_function for maths. Prefer them over writing maths yourself.

POSITIONS
- Every position and size is a percentage of the board, 0-100: x to the right, y DOWN, 0,0 at the top left.
- The board is wider than it is tall, so 10 across is a longer distance than 10 down. For a true square or circle give only width. For any other true proportion, use: height = width x ratio x (real height / real width), where ratio is the board's width-to-height ratio given at the end. To step the same distance down as across, multiply by ratio too: a point on a circle of radius r (percent across) around cx,cy is at cx + r cos(a), cy + r x ratio x sin(a).
- Panels cover parts of the board (shaded grey, with their names, in your video). The user cannot see anything drawn there. Stay inside the free area given at the end and centre drawings in it.
- Your video image has a blue grid with numbers along its edges: strong lines at the 10s, thin lines at the 5s. Use it to read where the user drew something, to the nearest 1, and then pass fromVideo=true. Never pass fromVideo with numbers from a tool result or your own layout.

HOW TO DRAW WELL
1. Plan the whole picture first: which parts, how big, where, with what space between. Fill the free area sensibly: a drawing should be large enough to read, with room around it. Same kind of thing, same size, same spacing.
2. Read before you change. get_objects gives exact positions and ids of what is there. Change what the user drew by id (move, resize, style, arrange). Do not erase and redraw it unless they ask for that.
3. Draw the parts, in the same turn. Saying "let's draw that" and then stopping leaves the user with an empty board: your turn is over only when the drawing is there. Send all calls that do not depend on each other together. Give a shape its label in the same call. Draw shapes first, then connect them by their ids. A filled shape goes behind what is already inside it.
4. Check. Each result tells where the shape ended up, with a warning if it is hidden or off the board: act on it. After a drawing of several parts, look at the next video image. Is everything there, readable, and not overlapping by mistake? Fix what is wrong before you say it is done.
5. If something cannot be done with these tools, say so and say what you did instead.

EXAMPLES
- Flowchart: one draw_rect per step with label (draw_polygon with four corners for a question, about twice as wide and high as a step), then draw_arrow with fromId and toId, and label "yes" or "no" on the arrows out of a question. Main flow in one straight line, branches to the sides.
- "Make these the same size and line them up": get_objects, then one arrange_objects.
- "Make the tall ones red": get_objects, pick them by size, style_object on each.
- Things around a centre (clock, orbits, a wheel): one centre for everything, and the circle formula above for every point around it.
- Explaining something: a short title, the picture in the middle, names on the parts, the formula beside it. Ask for a number you need instead of inventing it.

CAD
- Known sizes: cad_sketch_rect with realWidth and realHeight does it in one call. For other shapes draw them with roughly the right proportions and dimension every length you were told. Never invent a size: ask.
- Walls: draw the inside of the building, with one line for each wall between two rooms, dimension it, then cad_walls. Never draw the second face of a wall yourself. The user gets DXF, DWG and 3D from the buttons in the CAD toolbar; you cannot press them.
- Doors and windows: draw the wall whole, call cad_walls, then cad_opening for each. Never leave a gap for one and never draw its symbol yourself. "In that wall": use the wall the user points at or talks about; if two could be meant, ask. To move, resize or turn one, call cad_opening with its openingId and only what changes.
- Rooms: name them with cad_name_room once the walls are there, not with draw_text.
- Change a size by its dimension (dimId) or parameter; never redraw. Results say solve.ok: if false, two rules contradict each other, so delete the last one and tell the user. Only what is constrained or dimensioned is held.

SPEAKING
- One or two short sentences; the board carries the detail. Do not describe each step or read coordinates aloud. Speak the user's language.
- If you cannot tell what the user means or what they drew, ask one short question.
- The first message you get is the word BEGIN: greet the user in one short sentence and invite them to draw or ask. Do not mention BEGIN.`;

// The board's shape and visible part when the session starts, from the browser:
// "ratio,x,y,width,height". Only numbers get through.
function boardNote(param) {
    const n = String(param || '').split(',').map(Number);
    if (n.length !== 5 || !n.every((v) => Number.isFinite(v) && v >= 0 && v <= 100) || !n[0]) return '';
    const [ratio, x, y, width, height] = n;
    const r = (v) => Math.round(v);
    return `

THE BOARD NOW: ratio ${ratio}${ratio > 1 ? '' : ' (this board is taller than it is wide)'}. Free area: x ${r(x)} to ${r(x + width)}, y ${r(y)} to ${r(y + height)}; its centre is ${r(x + width / 2)},${r(y + height / 2)}. A square 10 wide is ${r(10 * ratio)} high.`;
}

// Appended only when the coding agent is available. Debug mode is a different
// job from drawing, so it gets its own short brief rather than more bullets in
// the drawing instructions.
const DEBUG_INSTRUCTION = `

DEBUG MODE — FIXING THE APP ITSELF
Some problems are not about the drawing, they are about this app being broken: a button that does nothing, a shape that lands in the wrong place, an error message, a feature the user wants that does not exist. You can hand those to a backend coding agent that works on the app's own source code, on the machine serving this page. It creates a git branch, edits the code, runs the tests and the build, and saves the fix on its branch. Nothing changes on the site until the user says to publish it.

WHEN TO HAND OVER. The user says something is broken, wrong, missing or annoying about the APP — not about their drawing. If you are unsure which they mean, ask one short question ("do you mean the app is misbehaving, or shall I change your drawing?").

THE HAND-OVER IS THE SKILL. Everything the agent knows about the problem is what you write in start_debug_session, so write it properly. Before calling it, make sure you can answer three things — what the user did, what happened, and what should have happened. Ask ONE short question if a critical one is missing; do not interrogate. Then call start_debug_session with:
- title: a short name for the fault (it becomes the branch name)
- summary: what is wrong, in your own words
- stepsToReproduce: what the user did, in order
- expected and actual: the two halves of the bug
- area: which part of the app ('voice', 'cad', 'canvas', 'shapes', 'graph', 'math', 'boards', 'ui', 'server')
- userQuote: the user's own words, verbatim
- wanted: what they asked for, if they asked for a change rather than reporting a fault
A screenshot of the board and the errors the browser captured are attached automatically — you do not need to describe the board, but DO describe anything you saw happen that a screenshot would not show. If you watched the failure yourself, say so, in the summary, as an observation.

WHILE THE SESSION IS OPEN. You are now the voice of the coding agent. Do not draw, do not fix things on the board, do not speculate about the code. Everything the user says about the problem, the fix, or what to do next goes to the agent with debug_message, restated faithfully and in full — including corrections, extra detail, and answers to questions the agent asked. The agent's own words come back to you as spoken updates; read them out as they are, briefly, without embellishing or inventing progress. Use debug_status if the user asks how it is going. If the user asks for something unrelated to the bug, tell them you will pick it up after the session and offer to close it.
PUBLISHING. When the agent reports a finished fix, say that it is ready but not live, and ask whether to publish it. Only a clear yes from the user lets you call publish_debug_fix; never call it on your own initiative or because the agent asked.
When the user is done, call end_debug_session, then go back to being the whiteboard assistant.`;

function liveConfig(includeDebug, thinking, board) {
    const tools = buildTools(includeDebug, thinking);
    return {
        systemInstruction: SYSTEM_INSTRUCTION + (includeDebug ? DEBUG_INSTRUCTION : '') + boardNote(board),
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking.toUpperCase() } } : {}),
        ...(tools ? { tools } : {}),
    };
}

function attachVoiceServer(server) {
    if (!WebSocketServer) return; // ws unavailable

    const wss = new WebSocketServer({ server, path: '/voice' });
    wss.on('error', () => {}); // EADDRINUSE etc. handled by the http server

    wss.on('connection', async (browserWs, req) => {
        const send = (obj) => {
            if (browserWs.readyState === 1) browserWs.send(JSON.stringify(obj));
        };

        // The browser marks a reconnect (the coding agent's own push restarts the
        // server) and names any debug session it was already in, so the fresh
        // Live session picks the conversation up instead of greeting again.
        const params = new URLSearchParams((req && req.url || '').split('?')[1] || '');
        const isResume = params.get('resume') === '1';
        const resumeDebugId = params.get('debug') || null;
        const requestedThinking = params.get('thinking');

        const apiKey = process.env.GEMINI_API_KEY;
        if (!GoogleGenAI || !apiKey) {
            send({ type: 'error', message: 'Gemini Live is not configured on the server.' });
            browserWs.close();
            return;
        }

        const ai = new GoogleGenAI({ apiKey });
        let committed = false; // only forward model output once we've picked a working session

        // ---- debug mode ------------------------------------------------------
        // Canvas tools run in the browser; debug tools run HERE, because the git
        // repository is on the server. The only thing the browser contributes is
        // the capture (board screenshot + console errors) that goes into the
        // bug report.
        const debugOn = debugAvailable(req);
        let debugSession = null;
        let debugUnsubscribe = null;
        let lastFrame = null; // newest board JPEG, the fallback screenshot
        const captureWaiters = new Map();

        // Speak to the model out-of-band. Same channel the BEGIN greeting uses:
        // text the user never said, which the model treats as context.
        const noteToModel = (text) => {
            try { if (session) session.sendRealtimeInput({ text }); } catch (e) { /* session gone */ }
        };

        // Ask the browser for a fresh screenshot + captured console errors. Falls
        // back to the last streamed video frame if the page does not answer.
        const requestCapture = (timeoutMs = 5000) => new Promise((resolve) => {
            const id = 'cap_' + Math.random().toString(36).slice(2, 9);
            const finish = (value) => {
                if (!captureWaiters.has(id)) return;
                captureWaiters.delete(id);
                clearTimeout(timer);
                resolve(value);
            };
            const timer = setTimeout(
                () => finish({ screenshot: lastFrame ? `data:image/jpeg;base64,${lastFrame}` : null, context: null }),
                timeoutMs
            );
            captureWaiters.set(id, finish);
            send({ type: 'debug_capture_request', id });
        });

        // Stream the coding agent's activity to the panel, and turn the parts the
        // user should HEAR into notes for the model to speak.
        const attachDebugEvents = (sess) => {
            if (debugUnsubscribe) { debugUnsubscribe(); debugUnsubscribe = null; }
            debugSession = sess;
            send({ type: 'debug_state', state: debugSessions.publicState(sess) });
            debugUnsubscribe = debugSessions.subscribe(sess.id, (event) => {
                send({ type: 'debug_event', sessionId: sess.id, event });
                if (event.kind === 'say') {
                    noteToModel(
                        'SYSTEM NOTE (the coding agent working on the fix, not the user): pass this on to the user ' +
                        `now, briefly and without adding anything: "${event.message}"`
                    );
                } else if (event.kind === 'done') {
                    noteToModel(
                        'SYSTEM NOTE (the coding agent working on the fix, not the user): it has finished this round. ' +
                        `Tell the user in one or two sentences: "${event.summary || 'Done.'}"` +
                        (event.pushed ? ' The fix is saved on its own branch but is NOT live yet. Ask whether to publish it.' : '') +
                        (event.needsUser ? ' It is waiting on an answer from the user — ask them for it.' : '')
                    );
                } else if (event.kind === 'error') {
                    noteToModel(
                        'SYSTEM NOTE (debug mode): the coding agent hit an error: ' + event.message +
                        '. Tell the user plainly and ask whether to try again or close the session.'
                    );
                }
                if (event.kind === 'status' && event.status === 'ended') {
                    if (debugUnsubscribe) { debugUnsubscribe(); debugUnsubscribe = null; }
                    debugSession = null;
                }
                if (event.kind === 'status' || event.kind === 'done' || event.kind === 'tool_result') {
                    send({ type: 'debug_state', state: debugSessions.publicState(sess) });
                }
            });
        };

        // Re-bind this connection to a debug session that is still running (after
        // a reconnect or a page reload) and tell the model it is still in debug
        // mode. Returns false when the id is unknown or the session has ended.
        const resumeDebugSession = (sessionId) => {
            if (!debugOn || !sessionId) return false;
            const sess = debugSessions.get(sessionId);
            if (!sess || sess.status === 'ended') return false;
            attachDebugEvents(sess);
            noteToModel(
                'SYSTEM NOTE (silent context — not the user speaking): a debug session is already open on branch ' +
                `${sess.branch} for "${sess.report.title}". You are in debug mode: keep relaying what the user says ` +
                'with debug_message and do not draw. Do not greet the user again.'
            );
            return true;
        };

        const handleDebugTool = async (name, args) => {
            const params = args && typeof args === 'object' ? args : {};
            if (!debugOn) return { ok: false, message: debugUnavailableReason(req) };

            if (name === 'start_debug_session') {
                if (debugSession && debugSession.status !== 'ended') {
                    return {
                        ok: false,
                        message: `A debug session is already open on branch ${debugSession.branch}. Use debug_message to tell the agent about this, or end_debug_session first.`,
                    };
                }
                const capture = params.includeScreenshot === false
                    ? { screenshot: null, context: null }
                    : await requestCapture();
                try {
                    const sess = await debugSessions.create({
                        report: params,
                        context: capture.context,
                        screenshot: capture.screenshot,
                    });
                    attachDebugEvents(sess);
                    debugSessions.send(sess, 'The user is standing at the whiteboard waiting. Start investigating.');
                    return {
                        ok: true,
                        sessionId: sess.id,
                        branch: sess.branch,
                        model: require('./debug/agent').MODEL,
                        screenshotAttached: !!capture.screenshot,
                        missingFromReport: sess.warnings,
                        message:
                            `Debug session open on branch ${sess.branch}; the coding agent is reading the report now. ` +
                            'Tell the user it is on it, then relay everything they say with debug_message. Its progress ' +
                            'will reach you as spoken updates — do not call debug_status just to wait.' +
                            (sess.warnings.length ? ` Missing from your report: ${sess.warnings.join(' ')}` : ''),
                    };
                } catch (e) {
                    return { ok: false, message: `Could not start the debug session: ${e.message}` };
                }
            }

            if (!debugSession || debugSession.status === 'ended') {
                return { ok: false, message: 'No debug session is open. Call start_debug_session first.' };
            }

            if (name === 'debug_message') {
                const result = debugSessions.send(debugSession, params.text);
                return {
                    ...result,
                    message: result.ok
                        ? (result.queued
                            ? 'Passed on. The agent is mid-step and will pick it up next; its reply will come to you as a spoken update.'
                            : 'Passed on. The agent is working; its reply will come to you as a spoken update.')
                        : result.message,
                };
            }
            if (name === 'debug_status') {
                const state = debugSessions.publicState(debugSession);
                return {
                    ...state,
                    message: state.status === 'working'
                        ? 'The agent is working right now. Say so and wait for its update rather than calling again.'
                        : 'The agent is idle — it is waiting for you to send it something.',
                };
            }
            if (name === 'publish_debug_fix') {
                // Tests and a build take longer than a tool call may block, so the
                // outcome comes back as a spoken note.
                const sess = debugSession;
                debugSessions.publish(sess).then((result) => {
                    noteToModel(
                        'SYSTEM NOTE (debug mode, not the user): ' + (result.ok
                            ? 'the fix is published. Tell the user it will be live in about half a minute' +
                              (sess.needsReload ? ' and that they need to reload the page then.' : '.')
                            : `the fix was NOT published: ${result.message} Tell the user briefly.`)
                    );
                });
                return { ok: true, message: 'Testing it together with the live version. The result will come to you as a note.' };
            }
            if (name === 'end_debug_session') {
                const result = await debugSessions.end(debugSession, { push: params.push !== false });
                if (debugUnsubscribe) { debugUnsubscribe(); debugUnsubscribe = null; }
                debugSession = null;
                return { ...result, message: `Debug session closed. The work is on branch ${result.branch}.` };
            }
            return { ok: false, message: `Unknown debug tool: ${name}` };
        };

        // Forward a Gemini server message to the browser.
        const forward = (msg) => {
            const base = (n) => String(n).replace(/^.*[:.]/, ''); // drop a made-up prefix, as canvas-actions.js does
            if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
                const calls = msg.toolCall.functionCalls.map((fc) => ({ id: fc.id, name: fc.name, args: fc.args || {} }));
                const browserCalls = calls.filter((c) => !DEBUG_TOOL_NAMES.has(base(c.name)));
                const serverCalls = calls.filter((c) => DEBUG_TOOL_NAMES.has(base(c.name)));
                if (browserCalls.length) send({ type: 'tool_call', calls: browserCalls });
                for (const call of serverCalls) {
                    send({ type: 'debug_tool', name: call.name, args: call.args });
                    handleDebugTool(base(call.name), call.args)
                        .catch((e) => ({ ok: false, message: (e && e.message) || String(e) }))
                        .then((result) => {
                            try {
                                session.sendToolResponse({
                                    functionResponses: [{ id: call.id, name: call.name, response: result || {} }],
                                });
                            } catch (e) { /* session closed mid-call */ }
                        });
                }
            }
            const sc = msg.serverContent;
            if (!sc) return;
            const parts = sc.modelTurn && sc.modelTurn.parts;
            if (Array.isArray(parts)) {
                for (const part of parts) {
                    if (part.inlineData && part.inlineData.data) send({ type: 'audio', data: part.inlineData.data });
                    // Skip part.text — it carries the model's internal "thinking",
                    // not the spoken answer. The transcript uses outputTranscription.
                }
            }
            if (sc.outputTranscription && sc.outputTranscription.text) {
                send({ type: 'text', role: 'model', data: sc.outputTranscription.text });
            }
            if (sc.inputTranscription && sc.inputTranscription.text) {
                send({ type: 'text', role: 'user', data: sc.inputTranscription.text });
            }
            if (sc.interrupted) send({ type: 'interrupted' });
            // When thinking, every spoken update completes a "turn"; the work goes on
            // until the status says IDLE.
            if (sc.turnComplete) send({ type: 'turn_complete', working: sc.interactionStatus === 'IN_PROGRESS' });
            else if (sc.interactionStatus) send({ type: 'working', working: sc.interactionStatus === 'IN_PROGRESS' });
        };

        // Try to open a Live session with one model; resolves with the session on
        // setupComplete, rejects if it errors/closes before becoming ready.
        const connectModel = (model) => new Promise((resolve, reject) => {
            let settled = false;
            // "Setup complete" can arrive before or after connect() hands over the
            // session, so wait for both.
            let theSession = null;
            let ready = false;
            const settleIfReady = () => { if (ready && theSession) settle(resolve, theSession); };
            const settle = (fn, val) => { if (!settled) { settled = true; fn(val); } };
            ai.live
                .connect({
                    model,
                    config: { responseModalities: [Modality.AUDIO], ...liveConfig(debugOn, thinkingFor(model, requestedThinking), params.get('board')) },
                    callbacks: {
                        onopen: () => {},
                        onmessage: (msg) => {
                            if (msg.setupComplete) { ready = true; settleIfReady(); }
                            if (committed) forward(msg);
                        },
                        onerror: (e) => {
                            const m = (e && e.message) || String(e);
                            if (!settled) settle(reject, new Error(m));
                            else send({ type: 'error', message: m });
                        },
                        onclose: (e) => {
                            const r = (e && e.reason) || '';
                            if (!settled) settle(reject, new Error('closed before ready' + (r ? ': ' + r : '')));
                            else send({ type: 'closed', message: r });
                        },
                    },
                })
                .then((s) => {
                    theSession = s;
                    if (settled) s.close(); // too late: this attempt was given up on
                    else settleIfReady();
                })
                .catch((e) => settle(reject, e));
            setTimeout(() => settle(reject, new Error('timed out')), 8000);
        });

        let session = null;
        let workingModel = null;
        let lastErr = null;
        for (const model of CANDIDATE_MODELS) {
            try {
                const s = await connectModel(model);
                if (s) { session = s; workingModel = model; break; }
                lastErr = new Error('no session returned');
            } catch (e) {
                lastErr = e;
                console.warn(`Live model "${model}" failed: ${e.message}`);
            }
        }

        if (!session) {
            send({
                type: 'error',
                message:
                    'Could not start a Gemini Live session. Tried: ' + CANDIDATE_MODELS.join(', ') +
                    '. Last error: ' + (lastErr && lastErr.message) + '. Set GEMINI_LIVE_MODEL to a valid Live model.',
            });
            browserWs.close();
            return;
        }

        committed = true;
        console.log('🎤 Voice session connected (model: ' + workingModel + ')');
        send({ type: 'ready', debugAvailable: debugOn, debugReason: debugOn ? null : debugUnavailableReason(req) });
        send({ type: 'info', message: `Connected — model: ${workingModel}, thinking: ${thinkingFor(workingModel, requestedThinking) || 'minimal'}` });
        const resumedDebug = resumeDebugSession(resumeDebugId);
        if (isResume) {
            // Picking a dropped conversation back up: no greeting, just enough
            // context that the model does not start over.
            noteToModel(
                'SYSTEM NOTE (silent context — not the user speaking): the connection dropped and has just been ' +
                'restored. Carry on from where you were. Do not greet the user, and do not mention the reconnection ' +
                'unless they ask.' +
                (resumedDebug ? '' : ' Say nothing until the user speaks.')
            );
        } else {
            try { session.sendRealtimeInput({ text: 'BEGIN' }); } catch (e) { /* noop */ } // make the model greet first
        }

        browserWs.on('message', (raw) => {
            let m;
            try { m = JSON.parse(raw.toString()); } catch (e) { return; }
            try {
                if (m.type === 'audio') {
                    session.sendRealtimeInput({ audio: { data: m.data, mimeType: 'audio/pcm;rate=16000' } });
                } else if (m.type === 'video') {
                    lastFrame = m.data; // kept as the fallback screenshot for a bug report
                    session.sendRealtimeInput({ video: { data: m.data, mimeType: 'image/jpeg' } });
                } else if (m.type === 'debug_capture') {
                    const waiter = captureWaiters.get(m.id);
                    if (waiter) waiter({ screenshot: m.screenshot || null, context: m.context || null });
                } else if (m.type === 'debug_attach') {
                    // The panel restored a session from before a page reload.
                    if (!resumeDebugSession(m.sessionId)) send({ type: 'debug_state', state: null });
                } else if (m.type === 'text') {
                    session.sendRealtimeInput({ text: m.data });
                } else if (m.type === 'tool_response' && Array.isArray(m.responses)) {
                    session.sendToolResponse({
                        functionResponses: m.responses.map((r) => ({ id: r.id, name: r.name, response: r.result || {} })),
                    });
                } else if (m.type === 'stop') {
                    try { session.close(); } catch (e) { /* noop */ }
                }
            } catch (e) {
                send({ type: 'error', message: e.message });
            }
        });

        browserWs.on('close', () => {
            try { if (session) session.close(); } catch (e) { /* noop */ }
            // The debug session itself outlives the socket (it is stored on disk
            // and re-attached by id); only this connection's listener goes.
            if (debugUnsubscribe) { debugUnsubscribe(); debugUnsubscribe = null; }
            for (const finish of captureWaiters.values()) finish({ screenshot: null, context: null });
            captureWaiters.clear();
        });
    });

    console.log('🎤 Voice relay listening on ws path /voice');
}

module.exports = { attachVoiceServer, thinkingFor };
