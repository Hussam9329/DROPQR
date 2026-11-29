// Presence: background requests stop while the person is away (tab hidden,
// or nothing touched for 15 minutes) and run once when they are back.
// Uses a fake window/document and fake time.
// Run with: npm test
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPresence, IDLE_MS } = require('../public/presence.js');

function fakePage() {
  const listeners = {};
  const target = () => ({
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  });
  const win = target();
  const doc = { ...target(), hidden: false };
  const fire = (type) => (listeners[type] || []).forEach((fn) => fn());
  return {
    win,
    doc,
    touch: () => fire('pointermove'),
    hide: () => { doc.hidden = true; fire('visibilitychange'); },
    show: () => { doc.hidden = false; fire('visibilitychange'); },
  };
}

const flush = () => new Promise(setImmediate); // let the awaited fn settle

test.beforeEach((t) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }));

// What app.js does for the result card: one request per run.
function poller(presence, ms = 15000) {
  const calls = { n: 0 };
  presence.every(ms, async () => { calls.n++; });
  return calls;
}

async function wait(t, ms, step = 15000) {
  for (let left = ms; left > 0; left -= step) {
    t.mock.timers.tick(Math.min(step, left));
    await flush();
  }
}

test('while here it runs every interval', async (t) => {
  const page = fakePage();
  const p = createPresence(page.win, page.doc);
  const calls = poller(p);
  for (let i = 0; i < 4; i++) {
    page.touch();
    await wait(t, 15000);
  }
  assert.equal(calls.n, 4);
});

test('a hidden tab makes no requests, then one at once on return', async (t) => {
  const page = fakePage();
  const p = createPresence(page.win, page.doc);
  const calls = poller(p);
  page.hide();
  assert.equal(p.isAway(), true);
  await wait(t, 60 * 60 * 1000); // an hour hidden
  assert.equal(calls.n, 0);
  page.show();
  await flush();
  assert.equal(calls.n, 1); // right away on return
  await wait(t, 15000);
  assert.equal(calls.n, 2); // and resumes
});

test('nobody touching the page for 15 minutes counts as away', async (t) => {
  const page = fakePage();
  const p = createPresence(page.win, page.doc);
  const calls = poller(p);
  await wait(t, IDLE_MS);
  const beforeAway = calls.n;
  assert.ok(beforeAway <= IDLE_MS / 15000);
  assert.equal(p.isAway(), true);
  await wait(t, 60 * 60 * 1000); // an idle hour on a visible tab
  assert.equal(calls.n, beforeAway);
  page.touch();
  await flush();
  assert.equal(calls.n, beforeAway + 1); // the first touch brings one at once
  assert.equal(p.isAway(), false);
});

test('a touch while here does not add extra runs', async (t) => {
  const page = fakePage();
  const p = createPresence(page.win, page.doc);
  const calls = poller(p);
  for (let i = 0; i < 10; i++) page.touch();
  await flush();
  assert.equal(calls.n, 0);
});

test('returning false stops it for good, and stop() stops it too', async (t) => {
  const page = fakePage();
  const p = createPresence(page.win, page.doc);
  let n = 0;
  p.every(1000, async () => { n++; return false; }); // e.g. the link expired
  const stop = p.every(1000, async () => { n++; });
  stop();
  await wait(t, 5000, 1000);
  page.hide();
  page.show();
  await flush();
  assert.equal(n, 1);
});

test('the result card polls through Presence, never on its own timer', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const app = read('public/app.js');
  assert.match(app, /Presence\.every\(STATS_EVERY_MS, pollStats\)/);
  assert.match(app, /const STATS_EVERY_MS = 15000;/);
  assert.doesNotMatch(app, /setTimeout\(pollStats|setInterval\(pollStats/);
  assert.match(read('public/recent-links.js'), /Presence\.every\(REFRESH_MS, refresh\)/);
  // presence.js loads before the scripts that use it
  for (const [file, user] of [['public/index.html', 'app.js'], ['public/html.html', 'recent-links.js'], ['views/text-page.js', 'recent-links.js']]) {
    const html = read(file);
    const at = html.indexOf('src="/presence.js"');
    assert.ok(at >= 0 && at < html.indexOf(`src="/${user}"`), file);
  }
});
