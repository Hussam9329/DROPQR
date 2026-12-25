// The phone's side of "receive a link": opened by the QR on the receiving screen
// (?to=<code>). Paste a link, send it, and it opens on that screen.
document.title = `${t('linkTitle')} — DropQR`;

const code = new URLSearchParams(location.search).get('to') || '';
$('#code').value = code;
$('#code').required = true;
$('#code-box').hidden = Boolean(code); // typed by hand only when no QR was scanned

// Reading the clipboard needs a tap and is not offered by every browser.
$('#paste').hidden = !navigator.clipboard?.readText;
$('#paste').onclick = async () => {
  try {
    $('#link').value = (await navigator.clipboard.readText()).trim();
    $('#error').textContent = '';
  } catch {
    $('#link').focus(); // refused: paste by hand
  }
};

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#submit').disabled = true;
  $('#error').textContent = '';
  try {
    const r = await fetch(`/api/receives/${encodeURIComponent($('#code').value)}/link`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: $('#link').value }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(errorText(data, 'noServer'));
    navigator.vibrate?.(80);
    $('#form').hidden = true;
    $('#done').hidden = false;
  } catch (err) {
    $('#error').textContent = err instanceof TypeError ? t('noServer') : err.message;
  } finally {
    $('#submit').disabled = false;
  }
});
