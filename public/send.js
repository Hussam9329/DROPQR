// The phone's side of "send to another device". Opened by a file's send QR
// (?f=<file>): scans the QR on the receiving screen and sends the file to it.
// Opened by a receiving QR (?to=<code>, scanned with the phone's own camera):
// uses the file this phone opened last, with the code already filled in.
document.title = `${t('sendTitle')} — DropQR`;

const params = new URLSearchParams(location.search);
const LAST_FILE_KEY = 'dropqr:sending';
const LAST_FILE_MS = 15 * 60 * 1000;
const fileId = params.get('f') || lastFile();
let password = ''; // kept only in this page, for protected files
let stream = null;
let starting = false;
let sending = false;
let refused = ''; // a code that just failed, so the camera doesn't send to it again and again

function lastFile() {
  try {
    const last = JSON.parse(localStorage.getItem(LAST_FILE_KEY));
    return last && Date.now() - last.at < LAST_FILE_MS ? last.id : '';
  } catch { return ''; }
}

function show(name) {
  for (const id of ['loading', 'locked', 'scan', 'message']) $(`#${id}`).hidden = id !== name;
}

function showMessage(titleKey, textKey, done = false) {
  stopCamera();
  $('#message-title').textContent = t(titleKey);
  $('#message-text').textContent = t(textKey);
  $('#message-check').hidden = !done;
  $('#again').hidden = !done;
  show('message');
}

function goneFor(status) {
  if (status === 404) return showMessage('goneNotFoundTitle', 'goneNotFoundText');
  if (status === 451) return showMessage('goneRemovedTitle', 'goneRemovedText');
  return showMessage('goneExpiredTitle', 'goneExpiredText');
}

async function post(action, body) {
  const r = await fetch(`/api/files/${encodeURIComponent(fileId)}/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(errorText(data, 'noServer')), { status: r.status, code: data.code });
  return data;
}

const fileGone = (err) => ['not_found', 'expired', 'removed'].includes(err.code);
const say = (key) => { $('#status').textContent = t(key); };

// ---------- Camera ----------
// The code inside a receiving QR, or '' for any other QR.
function receiveCodeIn(text) {
  try {
    const url = new URL(text);
    return url.host === location.host && url.pathname === '/send.html' ? url.searchParams.get('to') || '' : '';
  } catch { return ''; }
}

async function startCamera() {
  if (stream || starting) return;
  starting = true;
  $('#camera-start').hidden = true;
  say('cameraStarting');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    $('#video').srcObject = stream;
    await $('#video').play();
    $('#camera').hidden = false;
    say('cameraReady');
    scanFrames(stream);
  } catch {
    stopCamera();
    $('#camera').hidden = true;
    $('#camera-start').hidden = false;
    say('cameraBlocked');
  } finally {
    starting = false;
  }
}

function stopCamera() {
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
}

// Looks for a QR a few times a second, in a small copy of the picture so it
// stays fast on older phones.
async function scanFrames(current) {
  const video = $('#video');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  while (stream === current) {
    if (!sending && video.videoWidth) {
      const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const found = jsQR(data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
      if (found?.data) {
        const code = receiveCodeIn(found.data);
        if (!code) say('notReceiver');
        else if (code !== refused) await send(code);
      }
    }
    await new Promise((resolve) => { setTimeout(resolve, 150); });
  }
}

// The phone turns the camera off in the background; turn it back on when the page is seen again.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCamera();
  else if (!$('#scan').hidden && $('#camera-start').hidden) startCamera();
});

// ---------- Sending ----------
async function send(code) {
  if (sending) return;
  sending = true;
  $('#code-send').disabled = true;
  say('sending');
  try {
    await post('send', { to: code, password });
    navigator.vibrate?.(80);
    showMessage('sentTitle', 'sentText', true);
  } catch (err) {
    if (fileGone(err)) return goneFor(err.status);
    if (err.code === 'receiver_not_found') refused = code;
    $('#status').textContent = err.message;
    // Wait before the camera tries again after a connection or limit error.
    if (err.code !== 'receiver_not_found') await new Promise((resolve) => { setTimeout(resolve, 3000); });
  } finally {
    sending = false;
    $('#code-send').disabled = false;
  }
}

$('#code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  send($('#code').value);
});
$('#camera-start').onclick = startCamera;
$('#again').onclick = () => { refused = ''; $('#code').value = ''; openScan(); };

function openScan() {
  show('scan');
  startCamera();
}

function showFile(meta) {
  try { localStorage.setItem(LAST_FILE_KEY, JSON.stringify({ id: fileId, at: Date.now() })); } catch {}
  const [first] = meta.files;
  $('#file-name').textContent = meta.files.length > 1 ? t('moreFiles', { name: first.name, n: meta.files.length - 1 }) : first.name;
  $('#file-size').textContent = formatBytes(meta.size);
  $('#code').value = params.get('to') || '';
  openScan();
}

$('#unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    const meta = await post('unlock', { password: $('#pw').value });
    password = $('#pw').value;
    showFile(meta);
  } catch (err) {
    if (fileGone(err)) return goneFor(err.status);
    toast(err.message);
    $('#pw').select();
  } finally {
    btn.disabled = false;
  }
});

(async () => {
  if (!fileId) return showMessage('sendNoFileTitle', 'sendNoFileText');
  try {
    const r = await fetch(`/api/files/${encodeURIComponent(fileId)}`);
    if (!r.ok) return goneFor(r.status);
    const meta = await r.json();
    if (!meta.hasPassword) return showFile(meta);
    show('locked');
    $('#pw').focus();
  } catch {
    showMessage('goneNetTitle', 'goneNetText');
  }
})();
