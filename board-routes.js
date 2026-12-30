// board-routes.js — boards kept on the server, so that they can be opened on any device.
//
// Everyone has their own. Who it is comes from the reverse proxy's sign-in, a header that can
// only be trusted because nothing but the proxy reaches this server (HOST); without a proxy
// there is one person, "local". How the browser keeps in step is in src/boards.js.

const path = require('path');
const { BoardStore, BOARD_ID, personOf } = require('./board-store');

const cleanName = (name) => (typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 200) : '');

function attachBoardRoutes(app, { env = process.env, store = new BoardStore(env.BOARDS_DIR || path.join(__dirname, '.boards')) } = {}) {
    // Find out who asks and for which board, run `act`, and explain when it goes wrong.
    const route = (act) => (req, res) => {
        res.set('Cache-Control', 'no-store');
        const missing = () => res.status(404).json({ message: 'There is no such board.' });
        const { id } = req.params;
        if (id !== undefined && !BOARD_ID.test(id)) return missing();
        const person = personOf(req.get('X-Auth-Request-Email'));
        const meant = req.get('X-Board-Person');
        if (meant && meant !== person) return res.status(412).json({ message: 'Someone else has signed in.' });
        try {
            const answer = act(person, id, req);
            if (!answer) return missing();
            if (typeof answer === 'string') return res.type('json').send(answer);
            return res.status(answer.conflict ? 409 : 200).json(answer);
        } catch (e) {
            console.error('Boards:', e.message);
            return res.status(500).json({ message: 'The server could not save or read the board.' });
        }
    };
    const isContent = (data) => data && typeof data === 'object' && Array.isArray(data.objects);

    // `person` lets a browser that two people use keep their boards apart.
    app.get('/boards', route((person) => ({ person, ...store.list(person) })));
    app.get('/boards/:id', route((person, id) => {
        const text = store.read(person, id);
        return text && `{"rev":${store.live(person, id).rev},"data":${text}}`;
    }));
    app.get('/boards/:id/versions', route((person, id) => {
        const versions = store.versions(person, id);
        return versions && { versions };
    }));
    app.get('/boards/:id/versions/:rev', route((person, id, req) => {
        const text = store.read(person, id, Number(req.params.rev));
        return text && `{"data":${text}}`;
    }));
    // { base, name, by, keep, data } -> { rev, createdAt, updatedAt }, or 409 { conflict }
    app.put('/boards/:id', (req, res, next) => {
        if (isContent(req.body && req.body.data)) return next();
        return res.status(400).json({ message: 'That is not a board.' });
    }, route((person, id, { body }) => store.write(person, id, {
        base: Number(body.base) || 0,
        name: cleanName(body.name),
        by: String(body.by || '').slice(0, 64),
        keep: body.keep === true,
        text: JSON.stringify(body.data),
    })));
    // { name } or { deleted: false }
    app.patch('/boards/:id', route((person, id, { body }) => {
        const { name, deleted } = body || {};
        const done = deleted === false ? store.bringBack(person, id) : cleanName(name) && store.rename(person, id, cleanName(name));
        return done && { ok: true };
    }));
    app.delete('/boards/:id', route((person, id) => store.remove(person, id) && { ok: true }));
}

module.exports = { attachBoardRoutes };
