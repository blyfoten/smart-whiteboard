// board-store.js — boards on disk, one folder per person, with old versions.
//
//   <dir>/<person>/<board id>/meta.json     name, dates, which content is current, which are kept
//   <dir>/<person>/<board id>/<rev>.json.gz the content, one file per revision
//
// The content is written first, then meta.json in one move, then files nothing points to are
// removed, so stopping halfway leaves the board as it was.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createHash } = require('crypto');

const BOARD_ID = /^[a-z0-9-]{3,64}$/i;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const KEEP_EVERY = 10 * MINUTE; // while someone is drawing
const KEEP_NEWEST = 20; // versions; of the older ones, the last of each day
const KEEP_DAYS = 40;
const KEEP_DELETED = 30 * DAY;

const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);

// The folder of the person the reverse proxy says is signed in.
const personOf = (email) => (email ? sha(String(email).trim().toLowerCase()) : 'local');

// Which versions to keep, oldest first. Goes by their order and not their age: a board left
// alone for a year must still have something to go back to.
function thin(versions) {
    const old = versions.slice(0, -KEEP_NEWEST);
    const day = (v) => Math.floor(v.savedAt / DAY);
    return [...old.filter((v, i) => !old[i + 1] || day(old[i + 1]) !== day(v)).slice(-KEEP_DAYS), ...versions.slice(-KEEP_NEWEST)];
}

class BoardStore {
    constructor(dir, now = Date.now) {
        this.dir = dir;
        this.now = now;
        this.people = new Map(); // person -> Map(board id -> meta)
    }

    boards(person) {
        let all = this.people.get(person);
        if (all) return all;
        all = new Map();
        const home = path.join(this.dir, person);
        for (const id of fs.existsSync(home) ? fs.readdirSync(home) : []) {
            try {
                all.set(id, JSON.parse(fs.readFileSync(path.join(home, id, 'meta.json'), 'utf8')));
            } catch (e) {
                console.error(`Board ${id} could not be read:`, e.message);
            }
        }
        this.people.set(person, all);
        return all;
    }

    file(person, id, rev) {
        return path.join(this.dir, person, id, `${rev}.json.gz`);
    }

    commit(person, meta) {
        const folder = path.join(this.dir, person, meta.id);
        const temporary = path.join(folder, 'meta.json.new');
        fs.writeFileSync(temporary, JSON.stringify(meta), { mode: 0o600 });
        fs.renameSync(temporary, path.join(folder, 'meta.json'));
        this.boards(person).set(meta.id, meta);
        const wanted = new Set(meta.purged ? [] : [meta.rev, ...meta.versions.map((v) => v.rev)].map((rev) => `${rev}.json.gz`));
        for (const name of fs.readdirSync(folder)) {
            if (name.endsWith('.json.gz') && !wanted.has(name)) fs.rmSync(path.join(folder, name), { force: true });
        }
    }

    // { boards, deleted }, the oldest board first. The deleted ones are listed for good, so
    // that a device that has been away learns of it.
    list(person) {
        const boards = [];
        const deleted = [];
        for (const meta of [...this.boards(person).values()].sort((a, b) => a.createdAt - b.createdAt)) {
            const { id, name, rev, createdAt, updatedAt, deletedAt } = meta;
            if (!deletedAt) { boards.push({ id, name, rev, createdAt, updatedAt }); continue; }
            if (!meta.purged && this.now() - deletedAt > KEEP_DELETED) this.commit(person, { ...meta, versions: [], purged: true });
            deleted.push({ id, name, deletedAt, restorable: !this.boards(person).get(id).purged });
        }
        return { boards, deleted };
    }

    live(person, id) {
        const meta = this.boards(person).get(id);
        return meta && !meta.deletedAt ? meta : null;
    }

    // Its content now, or as it was at an older revision: JSON text, or null.
    read(person, id, rev) {
        const meta = this.live(person, id);
        if (!meta) return null;
        const wanted = rev === undefined ? meta.rev : rev;
        if (wanted !== meta.rev && !meta.versions.some((v) => v.rev === wanted)) return null;
        return zlib.gunzipSync(fs.readFileSync(this.file(person, id, wanted))).toString('utf8');
    }

    // Save new content made from revision `base`: { rev, … }, or { conflict: 'changed' | 'deleted' } when
    // someone else got there first. `by` names the page that saves: if the answer to its last save
    // was lost, it still counts from the revision before. `keep`: keep what is replaced, however new.
    write(person, id, { base = 0, name, text, by = '', keep = false }) {
        const now = this.now();
        const old = this.boards(person).get(id);
        if (old && old.deletedAt) return { conflict: 'deleted' };
        const hash = sha(text);
        const answer = ({ rev, createdAt, updatedAt }) => ({ rev, createdAt, updatedAt });
        if (old && old.hash === hash) return answer(old);
        const own = old && by && old.by === by && old.base === base;
        if (old && old.rev !== base && !own) return { conflict: 'changed', rev: old.rev };

        let versions = old ? old.versions : [];
        if (old && !versions.some((v) => v.hash === old.hash)) {
            const last = versions[versions.length - 1];
            const pause = now - old.updatedAt >= KEEP_EVERY;
            if (keep || pause || !last || old.updatedAt - last.savedAt >= KEEP_EVERY) {
                versions = thin([...versions, { rev: old.rev, savedAt: old.updatedAt, hash: old.hash }]);
            }
        }
        const meta = {
            id,
            name: name || (old && old.name) || 'Untitled',
            rev: old ? old.rev + 1 : 1,
            hash,
            base,
            by,
            createdAt: old ? old.createdAt : this.newest(person, now),
            updatedAt: now,
            versions,
        };
        fs.mkdirSync(path.join(this.dir, person, id), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.file(person, id, meta.rev), zlib.gzipSync(text), { mode: 0o600 });
        this.commit(person, meta);
        return answer(meta);
    }

    // Boards are listed in the order they came, also when several come at once.
    newest(person, now) {
        return Math.max(now, ...[...this.boards(person).values()].map((m) => m.createdAt + 1));
    }

    rename(person, id, name) {
        const meta = this.live(person, id);
        if (!meta) return false;
        this.commit(person, { ...meta, name });
        return true;
    }

    remove(person, id) {
        const meta = this.live(person, id);
        if (!meta) return false;
        this.commit(person, { ...meta, deletedAt: this.now() });
        return true;
    }

    bringBack(person, id) {
        const meta = this.boards(person).get(id);
        if (!meta || meta.purged) return false;
        if (meta.deletedAt) this.commit(person, { ...meta, deletedAt: undefined });
        return true;
    }

    // [{ rev, savedAt }], the newest first.
    versions(person, id) {
        const meta = this.live(person, id);
        return meta && [...meta.versions].sort((a, b) => b.savedAt - a.savedAt).map(({ rev, savedAt }) => ({ rev, savedAt }));
    }
}

module.exports = { BoardStore, BOARD_ID, personOf, thin };
