// Bundled into public/vendor/jsqr.js by `npm run bundle`.
// Reads QR codes from camera frames on the send page. Used in every browser,
// because Safari on iPhone has no QR reader of its own.
import jsQR from 'jsqr';

window.jsQR = jsQR;
