// Send to a receiving screen: the real server against an in-memory Postgres
// (PGlite) and a fake Blob store. Never touches production.
// Run with: npm test
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.CRON_SECRET = 'test-secret';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore123_abcdefghijklmnopqrstuvwxyz';
process.env.VERCEL = '1'; // visitors are told apart by the x-real-ip header
delete process.env.DATABASE_URL;

const pg = new PGlite();
const blobs = new Map();
let signingFails = false;

function mock(name, exports) {
  const file = require.resolve(name);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
mock('@neondatabase/serverless', {
  neon: () => ({ query: async (text, params) => (await pg.query(text, params)).rows }),
});
mock('@vercel/blob', {
  head: async (p) => { if (!blobs.has(p)) throw new Error('not found'); return blobs.get(p); },
  del: async (p) => { for (const x of [].concat(p)) blobs.delete(x); },
  get: async () => null,
  issueSignedToken: async () => { if (signingFails) throw new Error('signing down'); return {}; },
  presignUrl: async (_t, { pathname }) => ({ presignedUrl: `https://store.private.blob.vercel-storage.com/${pathname}` }),
});

const app = require('../server.js');
let server;
let base;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

let ip = 0;
test.beforeEach(() => { ip++; }); // a new visitor per test, so limits don't add up
async function call(method, url, body, headers = {}) {
  const r = await fetch(base + url, {
    method, headers: { 'content-type': 'application/json', 'x-real-ip': `10.1.0.${ip}`, ...headers }, body: body && JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function share({ files = [{ name: 'note.txt', size: 1000 }], maxDownloads = 4, password } = {}) {
  const { body } = await call('POST', '/api/uploads', { files, expiry: '1h', maxDownloads, password });
  body.items.forEach((it, i) => blobs.set(it.pathname, { size: files[i].size, contentType: 'text/plain' }));
  return (await call('POST', `/api/uploads/${body.id}/complete`, { deleteToken: body.deleteToken })).body;
}
const screen = async () => (await call('POST', '/api/receives')).body;
const state = async (s) => (await call('POST', '/api/receives/poll', { sessions: [{ id: s.id, token: s.token }] })).body.sessions[0].state;
const send = (file, s, password) => call('POST', `/api/files/${file.id}/send`, { to: s.id, password });
const claim = (s, token = s.token) => call('POST', `/api/receives/${s.id}/claim`, { token });
const downloads = async (file) => (await call('GET', `/api/files/${file.id}`)).body.downloads;

test('a new link comes with a send QR as well as the download QR', async () => {
  const file = await share();
  assert.match(file.sendUrl, new RegExp(`/send\\.html\\?f=${file.id}$`));
  assert.match(file.sendQrSvg, /^<svg/);
  assert.notEqual(file.sendQrSvg, file.qrSvg);
  assert.ok((await call('GET', `/api/files/${file.id}?share=1`)).body.sendQrSvg);
});

test('a scanned screen gets every file, as one download', async () => {
  const file = await share({ files: [{ name: 'a.txt', size: 10 }, { name: 'ملف.pdf', size: 20 }] });
  const s = await screen();
  assert.equal(await state(s), 'waiting');
  assert.equal((await send(file, s)).status, 200);
  assert.equal(await downloads(file), 0); // sending alone uses nothing
  assert.equal(await state(s), 'sent');
  const got = await claim(s);
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.files.map((f) => f.name), ['a.txt', 'ملف.pdf']);
  assert.equal(got.body.urls.length, 2);
  assert.equal(await downloads(file), 1);
  assert.equal((await claim(s)).status, 200); // asking again is the same download
  assert.equal(await downloads(file), 1);
});

test('the last allowed download can still be asked for again', async () => {
  const file = await share({ maxDownloads: 1 });
  const s = await screen();
  await send(file, s);
  assert.equal((await claim(s)).status, 200);
  assert.equal((await claim(s)).status, 200);
  assert.equal((await send(file, await screen())).status, 410);
});

test('only the screen itself can see or pick up what was sent', async () => {
  const file = await share();
  const s = await screen();
  await send(file, s);
  assert.equal(await state({ id: s.id, token: 'wrong' }), 'gone');
  assert.equal((await claim(s, 'wrong')).status, 404);
  assert.equal((await claim(s, '')).status, 404);
  assert.equal(await downloads(file), 0);
});

test('nothing can be picked up before a file is sent', async () => {
  assert.equal((await claim(await screen())).status, 404);
});

test('a code takes one file, works however it is typed, and expires', async () => {
  const file = await share();
  const s = await screen();
  const typed = `${s.id.slice(0, 4)}-${s.id.slice(4)}`.toLowerCase();
  assert.equal((await call('POST', `/api/files/${file.id}/send`, { to: typed })).status, 200);
  assert.equal((await send(file, s)).body.code, 'receiver_not_found');

  const old = await screen();
  await pg.query("UPDATE receives SET expires_at = now() - interval '1 second' WHERE id = $1", [old.id]);
  assert.equal(await state(old), 'gone');
  assert.equal((await send(file, old)).body.code, 'receiver_not_found');
  assert.equal((await call('POST', `/api/files/${file.id}/send`, {})).body.code, 'receiver_not_found');
});

test('a protected file needs its password to be sent', async () => {
  const file = await share({ password: 'secret1' });
  const s = await screen();
  assert.equal((await send(file, s)).body.code, 'wrong_password');
  assert.equal((await send(file, s, 'nope')).body.code, 'wrong_password');
  assert.equal(await state(s), 'waiting');
  assert.equal((await send(file, s, 'secret1')).status, 200);
  assert.equal((await claim(s)).status, 200); // the screen is not asked for it
});

test('a file blocked or used up after sending is not handed over', async () => {
  const file = await share({ maxDownloads: 1 });
  const s = await screen();
  await send(file, s);
  await call('POST', `/api/files/${file.id}/download`);
  assert.equal((await claim(s)).status, 410);

  const bad = await share();
  const s2 = await screen();
  await send(bad, s2);
  assert.equal((await claim(s2)).status, 200);
  await pg.query("UPDATE files SET status = 'blocked' WHERE id = $1", [bad.id]);
  assert.equal((await claim(s2)).status, 410);
});

test('if storage links fail, the download is given back and can be tried again', async () => {
  const file = await share({ maxDownloads: 1 });
  const s = await screen();
  await send(file, s);
  signingFails = true;
  assert.equal((await claim(s)).status, 500);
  signingFails = false;
  assert.equal(await downloads(file), 0);
  assert.equal((await claim(s)).status, 200);
});

test('deleting a file frees the screen, and cleanup removes old codes', async () => {
  const file = await share();
  const s = await screen();
  await send(file, s);
  await call('DELETE', `/api/files/${file.id}`, null, { 'x-delete-token': file.deleteToken });
  assert.equal(await state(s), 'gone');

  await screen();
  await pg.query("UPDATE receives SET expires_at = now() - interval '1 second'");
  await call('GET', '/api/cron/cleanup', null, { authorization: 'Bearer test-secret' });
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM receives')).rows[0].n, 0);
});
