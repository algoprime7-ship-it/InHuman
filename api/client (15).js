// App users — /api/client?action=...
//   GET  public            → tiers, prices, PayPal links, free limits, which keys the admin filled in
//   POST visit             { deviceId }                       counts a daily visit
//   GET  me                ?token=&deviceId=                  account + credits
//   POST signup            { email, first, last, deviceId }  free account (no password)
//   POST usage             { token, deviceId, kinds:['message','song','action'] }  check + take credits
//   POST pay               { token, tier }                    "I've paid" → waits for admin approval
//   GET  data              ?token=                            saved history / playlists / settings
//   POST save              { token, data }                    save them
const { dbReady, cmd, pipeline, getJSON, setJSON } = require('./_db');
const B = require('./_billing');
const Mail = require('./_mail');
const Push = require('./_push');
const { cors, readBody } = require('./_ai');

const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

module.exports = async (req, res) => {
  if (String((req.query || {}).action || '').startsWith('connect-')) return require('./_connect')(req, res);
  if (String((req.query || {}).action || '') === 'paypal-webhook') return require('./_paypal').webhook(req, res);
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  const q = req.query || {};
  const action = String(q.action || '');
  let b = {}, cfg;
  try {
    b = req.method === 'POST' ? readBody(req) : {};
    cfg = await B.getConfig();
    if (action === 'ping') {
      // open /api/client?action=ping to test the database (shows only names, never values)
      const names = Object.keys(process.env).filter((k) => /REDIS|KV_|UPSTASH/.test(k));
      let test = 'not tried';
      if (dbReady()) {
        try { await cmd('SET', 'ping', String(Date.now())); test = 'OK: ' + (await cmd('GET', 'ping')); }
        catch (e) { test = 'FAILED: ' + String(e.message || e); }
      }
      return res.status(200).json({ database: dbReady(), test, variables: names, smtp: !!(process.env.SMTP_USER && process.env.SMTP_PASS) });
    }
    if (action === 'public') {
      return res.status(200).json({ ...B.publicConfig(cfg), database: dbReady() });
    }
    // ---- Voice API: other apps call this with a key to get a face speaking a line (great for pre-recorded lines)
    //   GET/POST /api/client?action=voice&key=vk_...&text=Welcome%20back&face=jarvis  -> audio/mpeg
    if (action === 'voice') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Voice-Key');
      if (req.method === 'OPTIONS') return res.status(204).end();
      const p2 = Object.assign({}, req.query || {}, b || {});
      const key = String(req.headers['x-voice-key'] || p2.key || '').trim();
      const text = String(p2.text || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600);
      const FACES = ['aether', 'jarvis', 'ultron', 'him', 'matrix', 'sentinel', 'specter', 'friday'];
      const face = FACES.includes(String(p2.face || '').toLowerCase()) ? String(p2.face).toLowerCase() : 'jarvis';
      if (!/^vk_[0-9a-f]{32}$/.test(key)) return res.status(401).json({ error: 'Add a valid voice API key.' });
      if (!text) return res.status(400).json({ error: 'Add text to speak.' });
      const keys = (await getJSON('voice:apikeys')) || [];
      const rec = keys.find((k) => k.key === key && !k.revoked);
      if (!rec) return res.status(403).json({ error: 'This voice key is not valid.' });
      const base = String(process.env.VOICE_SERVER_URL || '').trim().replace(/\/+$/, '');
      const vkey = String(process.env.VOICE_SERVER_KEY || '').trim();
      if (!base || !vkey) return res.status(503).json({ error: 'The voice server is not set up yet.' });
      // per-key daily cap
      const day = new Date().toISOString().slice(0, 10);
      const used = Number(await cmd('GET', `vkuse:${rec.id}:${day}`)) || 0;
      const cap = Number(rec.dailyCap) || 5000;
      if (used >= cap) return res.status(429).json({ error: 'This key has reached today\'s limit.' });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      try {
        const r = await fetch(`${base}/tts`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Key': vkey },
          body: JSON.stringify({ text, face }), signal: ctrl.signal
        });
        if (!r.ok) return res.status(502).json({ error: `Voice server ${r.status}` });
        const buf = Buffer.from(await r.arrayBuffer());
        await cmd('INCR', `vkuse:${rec.id}:${day}`);
        await cmd('EXPIRE', `vkuse:${rec.id}:${day}`, 60 * 60 * 26);
        await cmd('INCR', `vkcalls:${rec.id}`);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');   // pre-recorded lines are cached
        return res.status(200).send(buf);
      } catch (e) {
        return res.status(504).json({ error: e.name === 'AbortError' ? 'Voice server too slow' : 'Voice server offline' });
      } finally { clearTimeout(timer); }
    }

    if (action === 'broadcast') {
      const raw = await cmd('GET', 'broadcast:now');
      if (!raw) return res.status(200).json({ song: null });
      let d; try { d = JSON.parse(raw); } catch (e) { d = null; }
      return res.status(200).json(d && d.song ? { song: d.song, at: d.at || 0, by: d.by || '' } : { song: null });
    }

    if (action === 'motion') {
      // public: the dance playlist, in the order the admin set. Faces play these one after another.
      if (!dbReady()) return res.status(200).json({ clips: [] });
      const idx = (await getJSON('motion:index')) || { clips: [], playlist: [] };
      const clips = [];
      for (const id of idx.playlist) {
        const clip = idx.clips.find((c) => c.id === id);
        if (!clip) continue;
        let frames = [];
        for (let i = 0; i < clip.chunks; i++) frames = frames.concat((await getJSON(`motion:${id}:${i}`)) || []);
        clips.push({ name: clip.name, fps: clip.fps, seconds: clip.seconds, frames });
      }
      return res.status(200).json({ clips });
    }
    if (!dbReady()) return res.status(200).json({ error: 'Accounts are not switched on yet (database not connected).', database: false });

    if (action === 'visit') {
      await B.visit(b.deviceId);
      return res.status(200).json({ ok: true });
    }

    if (action === 'me') {
      const sub = await B.subjectFor({ token: q.token, deviceId: q.deviceId });
      const gate = await B.check(sub, cfg);
      return res.status(200).json({ client: B.publicClient(sub.client), usage: gate.usage, ok: gate.ok, message: gate.message || '' });
    }

    // public settings for the sign-up page
    if (action === 'config') {
      return res.status(200).json({ googleClientId: process.env.GOOGLE_CLIENT_ID || '', voiceServer: !!(process.env.VOICE_SERVER_URL && process.env.VOICE_SERVER_KEY) });
    }

    // Google sign-in: { credential } from the Google button → same account as email sign-up (created if new)
    if (action === 'google') {
      const cid = process.env.GOOGLE_CLIENT_ID || '';
      if (!cid) return res.status(200).json({ error: 'Google sign-in is not set up yet (GOOGLE_CLIENT_ID on Vercel).' });
      const cred = String(b.credential || '');
      if (!cred) return res.status(400).json({ error: 'No Google credential' });
      let g;
      try {
        const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(cred)}`);
        g = await r.json();
        if (!r.ok) throw new Error(g.error_description || 'invalid token');
      } catch (e) {
        return res.status(200).json({ error: 'Google sign-in failed: ' + e.message });
      }
      if (g.aud !== cid || !/accounts\.google\.com$/.test(String(g.iss || '')) || String(g.email_verified) !== 'true' || Number(g.exp) * 1000 < Date.now()) {
        return res.status(200).json({ error: 'Google sign-in could not be verified.' });
      }
      const email = B.cleanEmail(g.email);
      let id = await cmd('GET', `email:${email}`);
      let client = id ? await getJSON(`client:${id}`) : null;
      let created = false;
      if (!client) {
        id = B.rid(8);
        client = {
          id, email, first: String(g.given_name || g.name || email.split('@')[0]).slice(0, 40), last: String(g.family_name || '').slice(0, 40),
          createdAt: Date.now(), plan: 'free', balance: 0, pending: null, totalPaid: 0, devices: [], google: true
        };
        await cmd('SET', `email:${email}`, id);
        await cmd('SADD', 'clients', id);
        await cmd('INCR', `signups:${B.today()}`);
        created = true;
      }
      if (b.deviceId) client.devices = Array.from(new Set([...(client.devices || []), String(b.deviceId).slice(0, 64)])).slice(-20);
      client.google = true;
      await B.saveClient(client);
      const token = B.rid(24);
      await cmd('SET', `tok:${token}`, client.id);
      if (created && b.deviceId) {
        const dev = await getJSON(`usage:d:${String(b.deviceId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64)}`);
        if (dev) await setJSON(`usage:c:${client.id}`, dev, 8 * 24 * 3600);
      }
      const sub = { key: `usage:c:${client.id}`, client };
      const gate = await B.check(sub, cfg);
      let mail = { sent: false };
      if (created) mail = await Mail.welcome(req, client);
      return res.status(200).json({ token, client: B.publicClient(client), usage: gate.usage, login: !created, emailSent: !!mail.sent });
    }

    if (action === 'signup') {
      const email = B.cleanEmail(b.email);
      const first = String(b.first || '').trim().slice(0, 40);
      const last = String(b.last || '').trim().slice(0, 40);
      if (!EMAIL_RE.test(email) || !first || !last) return res.status(400).json({ error: 'Enter your email, first name and last name.' });
      const existingId = await cmd('GET', `email:${email}`);
      if (existingId) {
        // already signed up: the same form signs them in on this device (names must match)
        const old = await getJSON(`client:${existingId}`);
        if (!old) return res.status(404).json({ error: 'Account not found. Contact support.' });
        const same = (x, y) => String(x || '').trim().toLowerCase() === String(y || '').trim().toLowerCase();
        if (!same(old.first, first) || !same(old.last, last)) {
          return res.status(403).json({ error: 'This email is already signed up with a different name. Type your first and last name exactly as you signed up.' });
        }
        const token = B.rid(24);
        await cmd('SET', `tok:${token}`, old.id);
        if (b.deviceId) {
          const dev = String(b.deviceId).slice(0, 64);
          old.devices = Array.from(new Set([...(old.devices || []), dev])).slice(-20);
          await B.saveClient(old);
        }
        const sub = { key: `usage:c:${old.id}`, client: old };
        const gate = await B.check(sub, cfg);
        return res.status(200).json({ token, client: B.publicClient(old), usage: gate.usage, login: true });
      }
      const id = B.rid(8);
      const token = B.rid(24);
      const client = {
        id, email, first, last, createdAt: Date.now(), plan: 'free', balance: 0, pending: null, totalPaid: 0,
        devices: b.deviceId ? [String(b.deviceId).slice(0, 64)] : []
      };
      await B.saveClient(client);
      await cmd('SET', `email:${email}`, id);
      await cmd('SET', `tok:${token}`, id);
      await cmd('SADD', 'clients', id);
      await cmd('INCR', `signups:${B.today()}`);
      // carry over what this device already used today, so signing up doesn't reset free limits
      if (b.deviceId) {
        const dev = await getJSON(`usage:d:${String(b.deviceId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64)}`);
        if (dev) await setJSON(`usage:c:${id}`, dev, 8 * 24 * 3600);
      }
      const sub = { key: `usage:c:${id}`, client };
      const gate = await B.check(sub, cfg);
      const mail = await Mail.welcome(req, client);   // "Welcome to InHuman" email (skipped if SMTP isn't set)
      return res.status(200).json({ token, client: B.publicClient(client), usage: gate.usage, emailSent: !!mail.sent });
    }

    if (action === 'notif-list') {
      const client = await B.clientByToken(q.token || b.token);
      if (!client) return res.status(200).json({ notifications: [], unread: 0 });
      const list = await B.listNotifications(client.id);
      return res.status(200).json({ notifications: list, unread: list.filter((n) => !n.read).length, vapidPublic: cfg.vapidPublic || (B.publicConfig(cfg).vapidPublic) });
    }

    if (action === 'notif-read') {
      const client = await B.clientByToken(b.token);
      if (client) await B.markNotificationsRead(client.id);
      return res.status(200).json({ ok: true });
    }

    if (action === 'notif-subscribe') {
      const client = await B.clientByToken(b.token);
      if (!client) return res.status(401).json({ error: 'Sign in first.' });
      await Push.saveSub(client.id, b.sub);
      return res.status(200).json({ ok: true });
    }

    if (action === 'usage') {
      const kinds = Array.isArray(b.kinds) ? b.kinds : [b.kind];
      const sub = await B.subjectFor({ token: b.token, deviceId: b.deviceId });
      const gate = await B.check(sub, cfg);
      if (!gate.ok) return res.status(200).json({ ok: false, message: gate.message, usage: gate.usage });
      let messages = 0, credits = 0;
      const face = B.cleanFace(b.face, sub);
      kinds.forEach((k) => {
        if (k === 'message') credits += B.faceCredits(face, cfg);
        if (k === 'message') messages += 1;
        else if (k === 'song') credits += cfg.costs.song;
        else if (k === 'action') credits += cfg.costs.action;
      });
      const usage = await B.charge(sub, cfg, { messages, credits });
      return res.status(200).json({ ok: true, usage });
    }

    if (action === 'pay') {
      const client = await B.clientByToken(b.token);
      if (!client) return res.status(401).json({ error: 'Create a free account first so we know who paid.' });
      if (b.custom) {
        const rate = Number(cfg.creditRate) || 30;
        const amount = Math.round(Number(b.amount) * 100) / 100;
        if (!(amount > 0)) return res.status(400).json({ error: 'Enter how much you are paying (USD).' });
        if (amount > 100000) return res.status(400).json({ error: 'That amount is too large.' });
        client.pending = { custom: true, price: amount, credits: Math.round(amount * rate), at: Date.now() };
      } else {
        const tier = String(b.tier || '');
        if (!cfg.tiers[tier]) return res.status(400).json({ error: 'Unknown plan.' });
        client.pending = { tier, credits: cfg.tiers[tier].credits, price: cfg.tiers[tier].price, at: Date.now() };
      }
      await B.saveClient(client);
      await cmd('SADD', 'pending', client.id);
      return res.status(200).json({ ok: true, client: B.publicClient(client), creditRate: Number(cfg.creditRate) || 30 });
    }

    if (action === 'data') {
      const client = await B.clientByToken(q.token);
      if (!client) return res.status(401).json({ error: 'Not signed in' });
      return res.status(200).json({ data: (await getJSON(`cdata:${client.id}`)) || null });
    }

    // ---------------- devices on the same account: status + remote commands ----------------
    //   POST heartbeat { token, deviceId, name, platform, model, screenOn, battery, charging, canLock, app }
    //        → saves this device, returns commands waiting for it
    //   POST devices   { token }                         → every device on the account
    //   POST command   { token, target, command, arg, from }   command: lock | wake | play | stop | open | say
    //   POST rename    { token, deviceId, name }
    if (['heartbeat', 'devices', 'command', 'rename', 'forget'].includes(action)) {
      const client = await B.clientByToken(b.token);
      if (!client) return res.status(200).json({ error: 'Sign in to link your devices.', devices: [] });
      const hk = `devs:${client.id}`;
      const dev = String(b.deviceId || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64);
      const list = async () => {
        const h = (await cmd('HGETALL', hk)) || [];
        const out = [];
        const pairs = Array.isArray(h) ? h : Object.entries(h).flat();
        for (let i = 0; i < pairs.length; i += 2) { try { out.push(JSON.parse(pairs[i + 1])); } catch (e) {} }
        const now = Date.now();
        return out.map((d) => ({ ...d, online: now - (d.lastSeen || 0) < (d.platform === 'android-app' ? 150000 : 60000) }))
          .sort((x, y) => (y.lastSeen || 0) - (x.lastSeen || 0));
      };
      if (action === 'heartbeat') {
        if (!dev) return res.status(400).json({ error: 'deviceId is required' });
        const old = JSON.parse((await cmd('HGET', hk, dev)) || 'null') || {};
        const d = {
          id: dev,
          name: String(old.custom ? old.name : (b.name || old.name || 'Device')).slice(0, 40),
          custom: !!old.custom,
          platform: String(b.platform || old.platform || 'web').slice(0, 20),
          model: String(b.model || old.model || '').slice(0, 60),
          screenOn: b.screenOn === undefined ? true : !!b.screenOn,
          battery: b.battery == null ? null : Math.round(Number(b.battery)),
          charging: !!b.charging,
          canLock: !!b.canLock,
          app: String(b.app || '').slice(0, 20),
          // where its sound is going: car / speaker / headphones / bluetooth / phone, plus the device's name
          audio: b.audio && b.audio.kind ? { kind: String(b.audio.kind).slice(0, 12), name: String(b.audio.name || '').slice(0, 40) } : (old.audio || null),
          lastSeen: Date.now()
        };
        const qk = `cmdq:${client.id}:${dev}`;
        const got = await pipeline([['HSET', hk, dev, JSON.stringify(d)], ['LRANGE', qk, '0', '20'], ['DEL', qk]]);
        const commands = ((got && got[1]) || []).map((x) => { try { return JSON.parse(x); } catch (e) { return null; } })
          .filter((c) => c && Date.now() - c.at < 10 * 60000);
        return res.status(200).json({ ok: true, commands, device: d });
      }
      if (action === 'devices') return res.status(200).json({ devices: await list() });
      if (action === 'rename') {
        const old = JSON.parse((await cmd('HGET', hk, dev)) || 'null');
        if (!old) return res.status(200).json({ error: 'Device not found' });
        old.name = String(b.name || '').trim().slice(0, 40) || old.name;
        old.custom = true;
        await cmd('HSET', hk, dev, JSON.stringify(old));
        return res.status(200).json({ ok: true, devices: await list() });
      }
      if (action === 'forget') {
        await cmd('HDEL', hk, dev);
        return res.status(200).json({ ok: true, devices: await list() });
      }
      // command: target = device id, or a spoken name like "my iphone", "samsung", "tablet"
      const all = await list();
      const want = String(b.target || '').toLowerCase().replace(/\b(my|the|on|phone's)\b/g, ' ').replace(/\s+/g, ' ').trim();
      const score = (d) => {
        if (d.id === b.target) return 100;
        const hay = `${d.name} ${d.model} ${d.platform}`.toLowerCase();
        let sc = 0;
        want.split(' ').filter(Boolean).forEach((w) => {
          if (hay.includes(w)) sc += 3;
          if (w === 'iphone' && /iphone|ios/.test(hay)) sc += 3;
          if (w === 'ipad' && /ipad/.test(hay)) sc += 3;
          if (/^(android|samsung|galaxy)$/.test(w) && /android/.test(hay)) sc += 2;
          if (/^(phone|cell|mobile)$/.test(w) && /iphone|android|phone/.test(hay)) sc += 1;
          if (/^(laptop|computer|pc|desktop|mac)$/.test(w) && /windows|mac|linux|desktop|computer/.test(hay)) sc += 2;
        });
        return sc;
      };
      const ranked = all.filter((d) => d.id !== dev || b.allowSelf).map((d) => [score(d), d]).sort((x, y) => y[0] - x[0] || (y[1].lastSeen || 0) - (x[1].lastSeen || 0));
      if (!ranked.length) return res.status(200).json({ error: 'No other device is linked to your account yet. Sign in on it first.' });
      const best = ranked[0][0] > 0 || !want || ranked.length === 1 ? ranked[0][1] : null;
      if (!best) return res.status(200).json({ error: `I couldn't find a device called "${b.target}".`, devices: all.map((d) => d.name) });
      const c = { command: String(b.command || '').slice(0, 20), arg: String(b.arg || '').slice(0, 200), from: String(b.from || '').slice(0, 40), at: Date.now() };
      if (!['lock', 'wake', 'play', 'stop', 'open', 'say'].includes(c.command)) return res.status(200).json({ error: 'Unknown device command' });
      const qk = `cmdq:${client.id}:${best.id}`;
      await pipeline([['RPUSH', qk, JSON.stringify(c)], ['EXPIRE', qk, '900']]);
      return res.status(200).json({ ok: true, device: best });
    }

    if (action === 'save') {
      const client = await B.clientByToken(b.token);
      if (!client) return res.status(401).json({ error: 'Not signed in' });
      const json = JSON.stringify(b.data || {});
      if (json.length > 400000) return res.status(413).json({ error: 'Too much data to save' });
      await setJSON(`cdata:${client.id}`, { ...(b.data || {}), savedAt: Date.now() });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
};
