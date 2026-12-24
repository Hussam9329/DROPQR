// Send to a receiving screen: the real server against an in-memory Postgres
// (PGlite) and a fake Blob store. Never touches production.
// Run with: npm test
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');

process.env.CRON_SECRET = 'test-secret';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore123_abcdefghijklmnopqrstuvwxyz';
process.env.VERCEL = '1'; // visitors are told apart by the x-real-ip header
delete process.env.DATABASE_URL;

const pg = new PGlite();
const blobs = new Map();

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
  issueSignedToken: async () => ({}),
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
const poll = async (s) => (await call('POST', '/api/receives/poll', { sessions: [{ id: s.id, token: s.token }] })).body.sessions[0];
const state = async (s) => (await poll(s)).state;
const send = (file, s) => call('POST', `/api/files/${file.id}/send`, { to: s.id });
const downloads = async (file) => (await call('GET', `/api/files/${file.id}`)).body.downloads;

test('a new link comes with a send QR as well as the download QR', async () => {
  const file = await share();
  assert.match(file.sendUrl, new RegExp(`/send\\.html\\?f=${file.id}$`));
  assert.match(file.sendQrSvg, /^<svg/);
  assert.notEqual(file.sendQrSvg, file.qrSvg);
  assert.ok((await call('GET', `/api/files/${file.id}?share=1`)).body.sendQrSvg);
});

test('a scanned screen gets the link, and sending uses no download', async () => {
  const file = await share({ maxDownloads: 1 });
  const s = await screen();
  assert.deepEqual(await poll(s), { id: s.id, state: 'waiting' });
  assert.equal((await send(file, s)).status, 200);
  assert.deepEqual(await poll(s), { id: s.id, state: 'sent', fileId: file.id });
  assert.equal((await poll(s)).fileId, file.id); // an answer lost on the way can be asked again
  assert.equal(await downloads(file), 0);
  assert.equal((await call('POST', `/api/files/${file.id}/download`)).status, 200); // still all there
});

test('only the screen itself can see what was sent', async () => {
  const file = await share();
  const s = await screen();
  await send(file, s);
  assert.deepEqual(await poll({ id: s.id, token: 'wrong' }), { id: s.id, state: 'gone' });
  assert.deepEqual(await poll({ id: s.id, token: '' }), { id: s.id, state: 'gone' });
});

test('a code takes one link, works however it is typed, and expires', async () => {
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

test('a protected file can be sent, but still needs its password to open', async () => {
  const file = await share({ password: 'secret1' });
  const s = await screen();
  assert.equal((await send(file, s)).status, 200);
  assert.equal((await call('POST', `/api/files/${file.id}/download`)).body.code, 'wrong_password');
  assert.equal((await call('POST', `/api/files/${file.id}/download`, { password: 'secret1' })).status, 200);
});

test('a used-up or missing file cannot be sent', async () => {
  const file = await share({ maxDownloads: 1 });
  await call('POST', `/api/files/${file.id}/download`);
  const s = await screen();
  assert.equal((await send(file, s)).status, 410);
  assert.equal((await send({ id: 'nothing1' }, s)).status, 404);
  assert.equal(await state(s), 'waiting');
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

test('page scripts parse, and the texts they use exist in both languages', () => {
  const dir = path.join(__dirname, '..', 'public');
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  for (const f of fs.readdirSync(dir).filter((name) => name.endsWith('.js'))) new vm.Script(read(f), { filename: f });

  const start = read('i18n.js').split('// Pages that exist only in English')[0];
  const strings = vm.runInNewContext(`${start}; STRINGS`);
  const used = [...`${read('receive.js')}${read('send.js')}`.matchAll(/\b(?:t|say|setStatus|showMessage)\('(\w+)'(?:, '(\w+)')?/g)].flatMap((m) => [m[1], m[2]]);
  const inHtml = ['receive.html', 'send.html', 'index.html'].flatMap((f) => [
    ...[...read(f).matchAll(/data-i18n="(\w+)"/g)].map((m) => m[1]),
    ...[...read(f).matchAll(/data-i18n-attr="([^"]+)"/g)].flatMap((m) => m[1].split(',').map((p) => p.split(':')[1])),
  ]);
  for (const key of [...used, ...inHtml].filter(Boolean)) {
    assert.ok(key in strings.en, `en: ${key}`);
    assert.ok(key in strings.ar, `ar: ${key}`);
  }
});
