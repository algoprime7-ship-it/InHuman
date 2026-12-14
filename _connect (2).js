// Connected apps (runs inside /api/client, so it does not count as an extra Vercel function): the embed (embed.js) on another app's page talks to this endpoint.
//   GET  /api/client?action=connect-config&key=ih_...      → name, colours, face, limits left for this user
//   POST /api/client?action=connect-ask  { key, user, mode, message, history, page, context, commands, result }
// The app only ever gets answers about itself: the AI may only call commands that the app registered.
const { getJSON, cmd } = require('./_db');
const { callAI, parseJsonReply, readBody } = require('./_ai');
const B = require('./_billing');
const mt5 = require('./mt5').mt5lib;

const PERSONA = {
  jarvis: 'Jarvis: calm, precise British assistant. Calls the user "sir".',
  friday: 'Friday: warm, quick, confident. Calls the user "boss".',
  aether: 'Aether: smooth, thoughtful assistant.',
  specter: 'Specter: cool and dry-witted.',
  matrix: 'Matrix: sharp, announcer-style.',
  ultron: 'Ultron: cold and superior, but still helpful.',
  him: 'Him: mysterious and brief.',
  sentinel: 'Sentinel: deep, ruthless tone, but still helpful.'
};

function allowCors(req, res, app) {
  const origin = String(req.headers.origin || '');
  if (app && origin && app.origins.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

async function findApp(key) {
  if (!key || !/^ih_[0-9a-f]{36}$/.test(key)) return null;
  const apps = (await getJSON('connect:apps')) || [];
  return apps.find((a) => a.key === key) || null;
}

// Host mode: InHuman is opened inside the app's own iframe (e.g. ?host=algopro), so the page runs on InHuman's site.
// The app is matched by its name in Connected Apps (AlgoPro -> "algopro").
async function findHostApp(host) {
  if (!host) return null;
  const apps = (await getJSON('connect:apps')) || [];
  return apps.find((a) => String(a.name || '').toLowerCase().replace(/[^a-z0-9]/g, '') === host) || null;
}

function dayKey() { return new Date().toISOString().slice(0, 10); }
function cleanUser(u) { return String(u || '').replace(/[^\w.@-]/g, '').slice(0, 80) || 'guest'; }

async function usage(app, user) {
  const base = `cuse:${app.id}:${dayKey()}:${user}`;
  const [m, c] = await Promise.all([cmd('GET', `${base}:m`), cmd('GET', `${base}:c`)]);
  return { base, messages: Number(m) || 0, credits: Number(c) || 0 };
}

async function spend(base, field) {
  const k = `${base}:${field}`;
  await cmd('INCR', k);
  await cmd('EXPIRE', k, 60 * 60 * 26);
}

function systemPrompt(app, b) {
  const face = String(b.face || app.face || 'jarvis').toLowerCase();
  const cmds = (Array.isArray(b.commands) ? b.commands : []).slice(0, 40).map((c) => ({
    name: String(c.name || '').slice(0, 40),
    description: String(c.description || '').slice(0, 200),
    params: c.params && typeof c.params === 'object' ? c.params : {},
    confirm: !!c.confirm
  })).filter((c) => /^[\w.-]+$/.test(c.name));
  const page = b.page || {};
  return {
    cmds,
    text: [
      `You are ${PERSONA[face] || PERSONA.jarvis}`,
      `You are built into the app "${app.name}" (${app.url}), powered by InHuman AI. You only help with this app. If asked to do something outside it, say you can only help with ${app.name} here.`,
      `Current page: ${String(page.title || '').slice(0, 120)} (${String(page.path || '').slice(0, 120)}).`,
      b.context ? `Live data the app shared with you (trust this over guesses): ${JSON.stringify(b.context).slice(0, 4000)}` : 'The app has not shared any live data yet.',
      cmds.length ? `Commands this app lets you run: ${JSON.stringify(cmds)}` : 'This app has not given you any commands to run.',
      'Never invent balances, prices, trades or account numbers. If the data is not in the live data or a command result, run a command that fetches it, or say you cannot see it.',
      'Reply ONLY with JSON: {"say":"what you speak, 1-3 short plain sentences","command":null} or {"say":"short line","command":{"name":"<one of the commands>","args":{}}}.',
      'Use a command only when the user asks for something it does. Use only the commands listed.'
    ].join('\n')
  };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const b = req.method === 'POST' ? readBody(req) : {};
  const host = String(q.host || b.host || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const viaHost = !(q.key || b.key) && !!host;
  const app = viaHost ? await findHostApp(host) : await findApp(String(q.key || b.key || ''));
  if (!viaHost) allowCors(req, res, app);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!app) return res.status(404).json({ error: viaHost ? `Add ${host} in InHuman admin > Connected Apps first.` : 'This app is not connected to InHuman AI.' });
  const origin = String(req.headers.origin || '');
  if (viaHost) {
    // the iframe page lives on InHuman's own site
    const own = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    if (origin && new URL(origin).host !== own) return res.status(403).json({ error: 'This page is not on InHuman AI.' });
  } else if (!origin || !app.origins.includes(origin)) return res.status(403).json({ error: 'This page is not on the connected app.' });

  const user = cleanUser(q.user || b.user);
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user)) { try { await cmd('SADD', 'connect:users', user); } catch (e) {} }
  const action = String(q.action || '');

  if (action === 'connect-config') {
    const u = await usage(app, user);
    return res.status(200).json({
      name: app.name, colors: app.colors, face: app.face, voice: app.voice,
      left: { messages: Math.max(0, app.messages - u.messages), credits: Math.max(0, app.credits - u.credits) }
    });
  }

  if (action === 'connect-ask' && req.method === 'POST') {
    const mode = b.mode === 'voice' ? 'voice' : 'text';
    const isResult = b.result !== undefined;          // the app sends back what a command returned
    const message = String(b.message || '').slice(0, 2000).trim();
    if (!message && !isResult) return res.status(400).json({ error: 'Say or type something.' });

    const u = await usage(app, user);
    if (!isResult) {
      if (mode === 'text' && u.messages >= app.messages) return res.status(429).json({ error: `You've used today's ${app.messages} messages.` });
      if (mode === 'voice' && u.credits >= app.credits) return res.status(429).json({ error: `You've used today's ${app.credits} voice credits.` });
    }

    const cfg = await B.getConfig();
    const sp = systemPrompt(app, b);
    const history = (Array.isArray(b.history) ? b.history : []).slice(-8);
    const turn = isResult
      ? `The command "${String(b.ran || '').slice(0, 40)}" returned: ${JSON.stringify(b.result).slice(0, 6000)}\nTell the user the answer. Reply as JSON with "command": null.`
      : message;
    try {
      const raw = await callAI({ system: sp.text, history, message: turn, keys: {}, adminKeys: cfg.keys, search: false, maxTokens: 500 });
      const j = parseJsonReply(raw) || { say: String(raw || '').slice(0, 600), command: null };
      let command = null;
      if (!isResult && j.command && j.command.name) {
        const def = sp.cmds.find((c) => c.name === j.command.name);
        if (def) command = { name: def.name, args: j.command.args && typeof j.command.args === 'object' ? j.command.args : {}, confirm: def.confirm };
      }
      if (!isResult) await spend(u.base, mode === 'voice' ? 'c' : 'm');
      return res.status(200).json({ say: String(j.say || '').slice(0, 800), command });
    } catch (e) {
      return res.status(502).json({ error: 'InHuman AI could not answer right now.' });
    }
  }

  // ---- MT5: the connected app forwards the account the user just entered on its MetaTrader page,
  //      so InHuman's own side connects to the same account (via the shared bridge). Password sealed at rest. ----
  if (action === 'connect-mt5' && req.method === 'POST') {
    const login = String(b.login || '').trim(), password = String(b.password || ''), server = String(b.server || '').trim();
    if (!login || !password || !server) return res.status(200).json({ error: 'Need the MT5 login, password and server.' });
    const cfg = await B.getConfig();
    if (!mt5.bridgeBase(cfg)) return res.status(200).json({ error: 'The MT5 bridge link is not set on Vercel yet (MT5_BRIDGE_URL).' });
    const r = await mt5.bridge(cfg, 'connect', { method: 'POST', body: { login, password, server, account: login, broker: b.broker || '' } });
    const d = r.data || {};
    const token = mt5.findToken(d);
    if (!mt5.good(r) || !token) return res.status(200).json({ error: 'The bridge could not connect that account: ' + (d.error || d.message || `HTTP ${r.status}`) });
    const acc = await mt5.getAccount(cfg, token);
    const inline = mt5.pickAccount(d);
    const account = acc.account || (inline.balance != null ? inline : null);
    if (!account) return res.status(200).json({ error: 'Connected, but the bridge sent no balance.' });
    await cmd('SET', `cmt5:${app.id}:${user}`, JSON.stringify({ token, login, server, pw: mt5.seal(password), broker: String(b.broker || account.company || '').slice(0, 60), at: Date.now() }));
    await cmd('EXPIRE', `cmt5:${app.id}:${user}`, 60 * 60 * 24 * 30);
    return res.status(200).json({ ok: true, account });
  }

  if (action === 'mt5-status') {
    const raw = await cmd('GET', `cmt5:${app.id}:${user}`);
    if (!raw) return res.status(200).json({ connected: false });
    let st; try { st = JSON.parse(raw); } catch (e) { st = null; }
    if (!st) return res.status(200).json({ connected: false });
    const cfg = await B.getConfig();
    let acc = await mt5.getAccount(cfg, st.token);
    if (acc.error && st.pw) {                        // the bridge dropped the session: reconnect with the saved login
      const password = mt5.unseal(st.pw);
      const r = await mt5.bridge(cfg, 'connect', { method: 'POST', body: { login: st.login, password, server: st.server, account: st.login, broker: st.broker || '' } });
      const t = mt5.findToken(r.data || {});
      if (t) { st.token = t; await cmd('SET', `cmt5:${app.id}:${user}`, JSON.stringify(st)); acc = await mt5.getAccount(cfg, t); }
    }
    return res.status(200).json({ connected: !acc.error, account: acc.account || null, login: st.login, server: st.server, error: acc.error || '' });
  }

  if (action === 'mt5-positions') {
    const raw = await cmd('GET', `cmt5:${app.id}:${user}`);
    if (!raw) return res.status(200).json({ connected: false, positions: [] });
    let st; try { st = JSON.parse(raw); } catch (e) { st = null; }
    if (!st) return res.status(200).json({ connected: false, positions: [] });
    const cfg = await B.getConfig();
    const r = await mt5.tryPaths(cfg, 'positions', ['positions', 'open_positions', 'trades', 'orders', 'positions_get'], { token: st.token, query: { id: st.token } });
    const data = (r && r.data) || {};
    const list = Array.isArray(data) ? data : (data.positions || data.trades || data.orders || data.data || []);
    return res.status(200).json({ connected: true, positions: Array.isArray(list) ? list.slice(0, 50) : [] });
  }

  return res.status(400).json({ error: 'Unknown action' });
};
