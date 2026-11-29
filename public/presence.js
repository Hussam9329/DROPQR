// Is anyone at this page? The person is "away" when the tab is hidden, or
// when nobody has touched the page (pointer, keyboard, wheel, touch, scroll)
// for 15 minutes. Background requests made with Presence.every() stop while
// the person is away, run once as soon as they are back, then carry on.
(function (root) {
  const IDLE_MS = 15 * 60 * 1000;
  const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'];

  function createPresence(win, doc, idleMs = IDLE_MS) {
    let lastActive = Date.now();
    const onBack = new Set();

    const isAway = () => doc.hidden || Date.now() - lastActive >= idleMs;

    function active(cameBack) {
      if (doc.hidden) return;
      const back = cameBack || Date.now() - lastActive >= idleMs;
      lastActive = Date.now();
      if (back) for (const fn of [...onBack]) fn();
    }
    // Capture, so scrolling inside any element counts too.
    for (const type of ACTIVITY) win.addEventListener(type, () => active(false), { capture: true, passive: true });
    doc.addEventListener('visibilitychange', () => active(true));

    // Runs `fn` every `ms` while the person is here. While away nothing runs;
    // on return `fn` runs at once and the interval starts again from there.
    // `fn` may return a promise; returning false stops it for good.
    // Returns a function that stops it.
    function every(ms, fn) {
      let timer = null;
      let running = false;
      let stopped = false;

      async function run() {
        clearTimeout(timer);
        timer = null;
        if (stopped || running || isAway()) return; // away: wait for onBack
        running = true;
        let keep = true;
        try {
          keep = await fn();
        } finally {
          running = false;
          if (keep === false) stop();
          else if (!stopped) timer = setTimeout(run, ms);
        }
      }

      function stop() {
        stopped = true;
        clearTimeout(timer);
        onBack.delete(run);
      }

      onBack.add(run);
      timer = setTimeout(run, ms);
      return stop;
    }

    return { isAway, every };
  }

  if (typeof module === 'object' && module.exports) module.exports = { createPresence, IDLE_MS };
  else root.Presence = createPresence(root, root.document);
})(typeof window === 'undefined' ? globalThis : window);
