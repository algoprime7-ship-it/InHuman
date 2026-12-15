// PayPal webhook: when a payment is captured, auto-approve the client and add their credits.
// Set these in Vercel → Settings → Environment Variables:
//   PAYPAL_CLIENT_ID   your PayPal app's client id
//   PAYPAL_SECRET      your PayPal app's secret
//   PAYPAL_WEBHOOK_ID  the webhook id PayPal gives you when you add the webhook
//   PAYPAL_ENV         "live" (default) or "sandbox"
// In PayPal → Apps & Credentials → your app → Webhooks, add this URL:
//   https://inhuman56.vercel.app/api/client?action=paypal-webhook
// and subscribe to "Payment capture completed" and "Checkout order approved".
const { cmd, getJSON } = require('./_db');
const B = require('./_billing');
const Mail = require('./_mail');
const Push = require('./_push');

function base() {
  return (process.env.PAYPAL_ENV || 'live').toLowerCase() === 'sandbox'
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com';
}

async function token() {
  const id = process.env.PAYPAL_CLIENT_ID, secret = process.env.PAYPAL_SECRET;
  if (!id || !secret) return null;
  const r = await fetch(`${base()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  const d = await r.json().catch(() => ({}));
  return d.access_token || null;
}

// Ask PayPal to confirm the webhook really came from them
async function verify(headers, event, access) {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) return false;
  const body = {
    transmission_id: headers['paypal-transmission-id'],
    transmission_time: headers['paypal-transmission-time'],
    cert_url: headers['paypal-cert-url'],
    auth_algo: headers['paypal-auth-algo'],
    transmission_sig: headers['paypal-transmission-sig'],
    webhook_id: webhookId,
    webhook_event: event
  };
  if (!body.transmission_id || !body.transmission_sig) return false;
  const r = await fetch(`${base()}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  return d.verification_status === 'SUCCESS';
}

// Pull the amount, the client reference and the payer email out of whatever event shape PayPal sent
function details(event) {
  const r = (event && event.resource) || {};
  const pu = (r.purchase_units && r.purchase_units[0]) || {};
  const amount = Number(
    (r.amount && r.amount.value) || (pu.amount && pu.amount.value) || (r.seller_receivable_breakdown && r.seller_receivable_breakdown.gross_amount && r.seller_receivable_breakdown.gross_amount.value) || 0
  );
  const customId = r.custom_id || pu.custom_id || '';
  const email = (r.payer && r.payer.email_address) || (event.resource && event.resource.payer && event.resource.payer.email_address) || (pu.payee && pu.payee.email_address) || '';
  return { amount, customId: String(customId || '').trim(), email: String(email || '').trim().toLowerCase() };
}

async function findClient(customId, email) {
  if (customId) {
    const byId = await getJSON(`client:${customId}`);
    if (byId) return byId;
  }
  if (email) {
    const all = await B.allClients();
    const hit = all.find((c) => String(c.email || '').toLowerCase() === email);
    if (hit) return hit;
  }
  return null;
}

async function credit(req, client, amount) {
  const cfg = await B.getConfig();
  const rate = Number(cfg.creditRate) || 30;
  const pending = client.pending;
  let tier, credits, plan;
  if (pending && pending.tier && cfg.tiers[pending.tier]) {
    tier = pending.tier;
    credits = Number(pending.credits) || cfg.tiers[tier].credits;
    plan = tier;
  } else {
    // custom top-up: credits from the dollar amount
    credits = Math.round(amount * rate);
    plan = client.plan && client.plan !== 'free' ? client.plan : 'credits';
  }
  client.plan = plan;
  client.balance = B.round2((client.balance || 0) + credits);
  client.totalPaid = B.round2((client.totalPaid || 0) + amount);
  client.paidAt = Date.now();
  client.pending = null;
  await B.saveClient(client);
  await cmd('SREM', 'pending', client.id);
  await B.addIncome(amount, 'credits');
  await cmd('LPUSH', 'payments', JSON.stringify({ id: client.id, email: client.email, tier: tier || 'custom', credits, amount, kind: 'paypal', at: Date.now() }));
  await cmd('LTRIM', 'payments', '0', '499');
  try { await B.addNotification(client.id, { title: tier ? `${cfg.tiers[tier].name} active` : 'Credits added', body: `${credits.toLocaleString()} credits are now on your account.`, url: '/' }); } catch (e) {}
  try { await Push.sendToClient(client.id, { title: tier ? `${cfg.tiers[tier].name} active` : 'Credits added', body: `${credits.toLocaleString()} credits are now on your account.`, icon: '/icon-192.png', badge: '/icon-192.png' }); } catch (e) {}
  try { await Mail.activated(req, client, tier ? (cfg.tiers[tier].name) : 'Credits', credits); } catch (e) {}
  return { credits, plan };
}

async function webhook(req, res) {
  let event = {};
  try { event = typeof req.body === 'object' && req.body ? req.body : JSON.parse(req.body || '{}'); } catch (e) { event = {}; }
  // PayPal only needs a 200 to stop retrying; always answer 200
  try {
    const h = req.headers || {};
    const access = await token();
    if (!access) return res.status(200).json({ ok: false, error: 'PayPal keys not set' });
    const ok = await verify(h, event, access);
    if (!ok) return res.status(200).json({ ok: false, error: 'not verified' });

    const type = event.event_type || '';
    const paidTypes = ['PAYMENT.CAPTURE.COMPLETED', 'CHECKOUT.ORDER.APPROVED', 'PAYMENT.SALE.COMPLETED'];
    if (!paidTypes.includes(type)) return res.status(200).json({ ok: true, ignored: type });

    // don't credit the same event twice (PayPal retries)
    const eid = String(event.id || '').slice(0, 80);
    if (eid) {
      const seen = await cmd('SADD', 'pp:done', eid);
      if (seen === 0 || seen === '0') return res.status(200).json({ ok: true, duplicate: true });
      await cmd('EXPIRE', 'pp:done', 60 * 60 * 24 * 60);
    }

    const { amount, customId, email } = details(event);
    if (!amount) return res.status(200).json({ ok: false, error: 'no amount' });
    const client = await findClient(customId, email);
    if (!client) {
      await cmd('LPUSH', 'pp:unmatched', JSON.stringify({ amount, email, customId, at: Date.now() }));
      await cmd('LTRIM', 'pp:unmatched', '0', '99');
      return res.status(200).json({ ok: false, error: 'no matching client', email });
    }
    const out = await credit(req, client, amount);
    return res.status(200).json({ ok: true, credited: out.credits, email: client.email });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String(e.message || e) });
  }
}

module.exports = { webhook };
