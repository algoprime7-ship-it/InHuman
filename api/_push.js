// Web push (notifications outside the app). Needs the web-push package and these Vercel env vars:
//   VAPID_PUBLIC, VAPID_PRIVATE  (both printed for you when this was built)
//   VAPID_EMAIL  (optional, a contact email)
// If web-push or the keys are missing, push is skipped and in-app notifications still work.
let webpush = null;
try { webpush = require('web-push'); } catch (e) { webpush = null; }
const { cmd } = require('./_db');

function ready() { return !!(webpush && process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE); }
let inited = false;
function init() {
  if (inited || !ready()) return;
  webpush.setVapidDetails('mailto:' + (process.env.VAPID_EMAIL || 'admin@inhuman.ai'), process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
  inited = true;
}
function publicKey() { return process.env.VAPID_PUBLIC || ''; }

async function saveSub(clientId, sub) {
  if (!clientId || !sub || !sub.endpoint) return;
  await cmd('SADD', `psub:${clientId}`, JSON.stringify(sub));
  await cmd('EXPIRE', `psub:${clientId}`, 60 * 60 * 24 * 120);
}

async function sendToClient(clientId, payload) {
  if (!ready() || !clientId) return 0;
  init();
  const subs = (await cmd('SMEMBERS', `psub:${clientId}`)) || [];
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(JSON.parse(s), JSON.stringify(payload)); sent++; }
    catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) await cmd('SREM', `psub:${clientId}`, s); }
  }
  return sent;
}

module.exports = { ready, init, publicKey, saveSub, sendToClient };
