// src/board-server.js — the calls to board-routes.js.
//
// Failures carry `kind`: 'offline' (no answer), 'signed-out' (the proxy wants a new sign-in),
// or 'refused' with the HTTP `status` and the server's explanation.

const TIMEOUT_MS = 20000;
const KEEPALIVE_BYTES = 60000; // browsers finish requests up to 64 KB after the page is closed

const failure = (kind, message, more) => Object.assign(new Error(message), { kind, ...more });

// Whose boards this page has. The server refuses if someone else has signed in since.
let _person = null;
export function setPerson(person) {
  _person = person;
}

async function call(method, path, body, timeout = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(`/boards${path}`, {
      method,
      body,
      headers: { ...(body && { 'Content-Type': 'application/json' }), ...(path && _person && { 'X-Board-Person': _person }) },
      redirect: 'manual', // the way to the sign-in page
      keepalive: !!body && new Blob([body]).size < KEEPALIVE_BYTES,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw failure('offline', 'The server could not be reached.');
  }
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 412) throw failure('signed-out', 'You are signed out.');
  if (res.status >= 502 && res.status <= 504) throw failure('offline', 'The server could not be reached.');
  const answer = await res.json().catch(() => null);
  if (res.status === 409 && answer) return answer;
  if (!res.ok || !answer) {
    throw failure('refused', (answer && answer.message) || (res.status === 413 ? 'The board is too large for the server.' : `The server answered ${res.status}.`), { status: res.status });
  }
  return answer;
}

export const fetchList = (timeout) => call('GET', '', undefined, timeout);
export const fetchBoard = (id) => call('GET', `/${id}`);
export const fetchVersions = async (id) => (await call('GET', `/${id}/versions`)).versions;
export const fetchVersion = async (id, rev) => (await call('GET', `/${id}/versions/${rev}`)).data;
// `text` is the content as JSON already.
export const sendBoard = (id, { base, name, by, keep, text }) =>
  call('PUT', `/${id}`, `${JSON.stringify({ base, name, by, keep }).slice(0, -1)},"data":${text}}`);
export const sendName = (id, name) => call('PATCH', `/${id}`, JSON.stringify({ name }));
export const sendDelete = (id) => call('DELETE', `/${id}`);
export const bringBack = (id) => call('PATCH', `/${id}`, JSON.stringify({ deleted: false }));
