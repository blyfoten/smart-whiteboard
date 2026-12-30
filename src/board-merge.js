// src/board-merge.js — this browser's list of boards brought in line with the server's (pure).
//
// An entry here: { id, name, updatedAt } and, for keeping in step,
//   rev      the server's revision that this browser's copy comes from; 0 = never sent
//   dirty    there are changes the server does not have yet
//   renamed  there is a new name the server does not have yet
//   latest   the server's revision when last heard of

export function uniqueName(name, taken) {
  if (!taken.includes(name)) return name;
  let n = 2;
  while (taken.includes(`${name} (${n})`)) n += 1;
  return `${name} (${n})`;
}

// `remote`: { boards, deleted } from the server. `gone`: ids deleted here that the server may not
// know of yet. `hasCopy(id)`: is the content in this browser? `isBlank(id)`: is nothing drawn on it?
// At the start (`start`) blank boards that were never sent go away if there are others: every new
// browser makes one.
export function mergeBoards(local, remote, { gone = [], hasCopy, isBlank, start = false }) {
  const theirs = new Map(remote.boards.filter((b) => !gone.includes(b.id)).map((b) => [b.id, b]));
  const deleted = new Set(remote.deleted.map((b) => b.id));
  const names = [...theirs.values()].map((b) => b.name);
  const known = new Map();
  const unsent = [];
  for (const e of local) {
    const b = theirs.get(e.id);
    if (b) {
      known.set(e.id, { ...e, name: e.renamed ? e.name : b.name, updatedAt: e.dirty ? e.updatedAt : b.updatedAt, latest: Math.max(b.rev, e.rev || 0) });
    } else if (deleted.has(e.id)) {
      if (e.dirty) unsent.push(e); // changed here after it was deleted there: sending it makes a copy
    } else if (e.rev) {
      // The server has lost it. Give it back what is here.
      if (hasCopy(e.id)) unsent.push({ ...e, rev: 0, latest: 0, dirty: true });
    } else if (!isBlank(e.id) || e.renamed) {
      const name = uniqueName(e.name, names);
      names.push(name);
      unsent.push({ ...e, name, rev: 0, dirty: true });
    } else if (!start || !theirs.size) {
      unsent.push(e);
    }
  }
  const sent = [...theirs.values()].map((b) => known.get(b.id)
    || { id: b.id, name: b.name, updatedAt: b.updatedAt, rev: 0, latest: b.rev });
  return [...sent, ...unsent];
}
