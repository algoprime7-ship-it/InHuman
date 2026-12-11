/* InHuman AI embed for connected apps.
 *
 * 1) In the InHuman admin, open "Connected Apps", add the app and copy its key.
 * 2) In the connected app, on its AI / voice assistant page:
 *      <div data-inhuman></div>
 *      <script src="https://inhuman56.vercel.app/embed.js" data-key="ih_..."></script>
 * 3) Optional, from the app's own code:
 *      InHuman.setUser('client-id-or-email');             // limits are counted per user
 *      InHuman.setContext({ mt5: { login, balance, equity, positions } });   // live data the face can read
 *      InHuman.register('getOpenTrades', { description: 'List open MT5 trades' }, async () => myBridge.positions());
 *      InHuman.register('closeTrade', { description: 'Close a trade by ticket', params: { ticket: 'number' }, confirm: true },
 *                       async ({ ticket }) => myBridge.close(ticket));
 *      InHuman.ask('what are my open trades', { mode: 'voice' });   // hand the app's own voice input to the face
 * The face only runs commands the app registered here, so it can only control that app.
 */
(function () {
  'use strict';
  if (window.InHuman && window.InHuman.__ready) return;
  const me = document.currentScript || document.querySelector('script[data-key][src*="embed.js"]');
  const KEY = (me && me.getAttribute('data-key')) || '';
  const BASE = me ? new URL(me.src).origin : 'https://inhuman56.vercel.app';
  const FACE_NAMES = ['jarvis', 'friday', 'aether', 'specter', 'matrix', 'ultron', 'him', 'sentinel'];
  const VOICE = { jarvis: [0.92, 1.0], friday: [1.05, 1.03, 1], aether: [0.88, 0.97], specter: [0.62, 1.1], matrix: [0.72, 1.06], ultron: [0.5, 0.86], him: [0.7, 0.95], sentinel: [0.3, 0.8] };

  const state = {
    user: '', context: null, commands: new Map(), history: [], cfg: null, face: 'jarvis',
    colors: ['#7fd8ff'], listening: false, speaking: 0, busy: false, pending: null, mounts: []
  };
  try { state.user = localStorage.getItem('inhuman_uid') || ''; } catch (e) {}
  if (!state.user) {
    state.user = 'g' + Math.random().toString(36).slice(2, 12);
    try { localStorage.setItem('inhuman_uid', state.user); } catch (e) {}
  }

  // ---------- theme: the admin's colours, or read them from the app itself ----------
  function pageColors() {
    const out = [];
    const root = getComputedStyle(document.documentElement);
    ['--primary', '--accent', '--brand', '--color-primary', '--theme', '--secondary'].forEach((v) => {
      const c = root.getPropertyValue(v).trim();
      if (c) out.push(c);
    });
    document.querySelectorAll('button, a, .btn, [class*="primary"]').forEach((el, i) => {
      if (i > 40 || out.length >= 3) return;
      const c = getComputedStyle(el).backgroundColor;
      if (c && !/rgba?\(\s*0,\s*0,\s*0(,\s*0)?\)|transparent|rgb\(255, 255, 255\)/.test(c)) out.push(c);
    });
    return Array.from(new Set(out)).slice(0, 3);
  }
  function toRGB(c) {
    const cv = document.createElement('canvas').getContext('2d');
    cv.fillStyle = '#000'; cv.fillStyle = c;
    const h = cv.fillStyle;
    if (h[0] === '#') return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const m = h.match(/\d+/g) || [127, 216, 255];
    return [+m[0], +m[1], +m[2]];
  }
  function palette() { return state.colors.map(toRGB); }
  function colorAt(t) {       // blend through the app's colours top to bottom (many-colour apps)
    const p = palette();
    if (p.length === 1) return p[0];
    const x = Math.max(0, Math.min(0.999, t)) * (p.length - 1), i = Math.floor(x), f = x - i;
    return [0, 1, 2].map((k) => Math.round(p[i][k] + (p[i + 1][k] - p[i][k]) * f));
  }

  // ---------- particle face (each persona keeps its own shape) ----------
  function makePoints(face) {
    const pts = [];
    const R = Math.random;
    const add = (x, y, z, kind) => pts.push({ x, y, z, kind: kind || 0 });
    if (face === 'specter') {        // diamond head
      for (let i = 0; i < 1400; i++) {
        let x = R() * 2 - 1, y = R() * 2 - 1, z = R() * 2 - 1;
        const s = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
        add(x / s * 0.85, y / s * 1.15, z / s * 0.85);
      }
    } else {
      for (let i = 0; i < 1500; i++) {          // head: skull + jaw
        const u = R() * 2 - 1, a = R() * Math.PI * 2, r = Math.sqrt(1 - u * u);
        let x = r * Math.cos(a) * 0.78, y = u, z = r * Math.sin(a) * 0.85;
        if (y < -0.35) { x *= 0.8 + (y + 1) * 0.3; z *= 0.9; }
        add(x, y * 1.05, z);
      }
      if (face === 'friday') {                  // hair and ponytail
        for (let i = 0; i < 700; i++) {
          const u = R() * 0.9 + 0.1, a = R() * Math.PI * 2, r = Math.sqrt(1 - u * u);
          add(r * Math.cos(a) * 0.86, u * 1.12 + 0.02, r * Math.sin(a) * 0.92 - 0.03, 2);
        }
        for (let i = 0; i < 350; i++) { const t = R(); add((R() - 0.5) * 0.18, 0.7 - t * 1.9, -0.95 - Math.sin(t * 2.2) * 0.35, 2); }
      }
      if (face === 'jarvis') {                  // rings of light
        for (let i = 0; i < 500; i++) { const a = R() * Math.PI * 2, rr = R() < 0.5 ? 1.3 : 1.48; add(Math.cos(a) * rr, Math.sin(a) * rr * 0.25, Math.sin(a) * rr, 3); }
      }
      if (face === 'ultron' || face === 'sentinel') {
        for (let i = 0; i < 300; i++) { const a = R() * Math.PI * 2; add(Math.cos(a) * 1.35, 1.25, Math.sin(a) * 1.35, 3); }
      }
    }
    return pts;
  }

  function mount(el) {
    const host = el.attachShadow ? el.attachShadow({ mode: 'open' }) : el;
    host.innerHTML = `
      <style>
        :host{display:block}
        .w{position:relative;display:flex;flex-direction:column;align-items:center;gap:10px;padding:14px;font:13px system-ui,sans-serif;color:#fff}
        .pill{border:1px solid var(--c);color:var(--c);border-radius:999px;padding:4px 12px;font-size:11px;letter-spacing:.04em;background:transparent}
        canvas{width:min(78vw,320px);height:min(78vw,320px)}
        .say{min-height:18px;max-width:420px;text-align:center;opacity:.9}
        .row{display:flex;gap:6px;width:100%;max-width:440px}
        input{flex:1;min-width:0;border-radius:14px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.06);color:inherit;padding:10px 12px;font:inherit}
        button{border-radius:14px;border:1px solid var(--c);background:transparent;color:var(--c);padding:0 12px;font:inherit;cursor:pointer}
        button.on{background:var(--c);color:#000}
        .confirm{display:none;gap:6px}
        .left{font-size:10px;opacity:.55}
      </style>
      <div class="w">
        <div class="pill">Powered by InHuman AI</div>
        <canvas></canvas>
        <div class="say"></div>
        <div class="confirm"><button data-yes>Confirm</button><button data-no>Cancel</button></div>
        <div class="row"><button data-mic title="Listen">&#127897;</button><input placeholder="Ask&hellip;" maxlength="2000"><button data-send>Send</button></div>
        <div class="left"></div>
      </div>`;
    const m = {
      root: host.querySelector('.w'), canvas: host.querySelector('canvas'), say: host.querySelector('.say'),
      input: host.querySelector('input'), mic: host.querySelector('[data-mic]'), left: host.querySelector('.left'),
      confirm: host.querySelector('.confirm'), pts: null, face: ''
    };
    host.querySelector('[data-send]').onclick = () => { const v = m.input.value.trim(); m.input.value = ''; if (v) ask(v, { mode: 'text' }); };
    m.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); host.querySelector('[data-send]').click(); } });
    m.mic.onclick = () => (state.listening ? stopListening() : startListening());
    host.querySelector('[data-yes]').onclick = () => confirmPending(true);
    host.querySelector('[data-no]').onclick = () => confirmPending(false);
    state.mounts.push(m);
    applyTheme();
    return m;
  }

  function applyTheme() {
    const c = `rgb(${colorAt(0.2).join(',')})`;
    state.mounts.forEach((m) => {
      m.root.style.setProperty('--c', c);
      if (state.cfg) m.left.textContent = `${state.cfg.left.messages} messages \u00b7 ${state.cfg.left.credits} voice credits left today`;
      m.mic.classList.toggle('on', state.listening);
      if (state.cfg && state.cfg.voice === false) m.mic.style.display = 'none';
    });
  }

  function show(text) { state.mounts.forEach((m) => { m.say.textContent = text; }); }

  let t0 = performance.now();
  function draw() {
    requestAnimationFrame(draw);
    const t = (performance.now() - t0) / 1000;
    state.mounts.forEach((m) => {
      if (m.face !== state.face) { m.face = state.face; m.pts = makePoints(state.face); }
      const cv = m.canvas, dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = cv.clientWidth * dpr, H = cv.clientHeight * dpr;
      if (!W) return;
      if (cv.width !== W) { cv.width = W; cv.height = H; }
      const g = cv.getContext('2d');
      g.clearRect(0, 0, W, H);
      const rot = Math.sin(t * 0.5) * 0.45, cr = Math.cos(rot), sr = Math.sin(rot);
      const S = W * 0.3, open = state.speaking ? 0.06 + Math.abs(Math.sin(t * 14)) * 0.12 : 0;
      for (const p of m.pts) {
        let x = p.x, y = p.y, z = p.z;
        if (p.kind === 3) { const a = t * 0.6; const nx = x * Math.cos(a) - z * Math.sin(a); z = x * Math.sin(a) + z * Math.cos(a); x = nx; }
        if (open && y < -0.38 && y > -0.75 && z > 0.3 && Math.abs(x) < 0.35) y -= open * (1 - Math.abs(x) / 0.35);   // mouth moves while talking
        const X = x * cr + z * sr, Z = -x * sr + z * cr;
        const k = 3 / (3 - Z);
        const sx = W / 2 + X * S * k, sy = H / 2 - y * S * k;
        const c = p.kind === 2 ? [Math.round(colorAt(0.9)[0] * 0.5), Math.round(colorAt(0.9)[1] * 0.5), Math.round(colorAt(0.9)[2] * 0.5)] : colorAt((1 - y) / 2);
        const a = 0.25 + Math.max(0, Z + 0.4) * 0.6;
        g.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${Math.min(1, a)})`;
        g.fillRect(sx, sy, 1.6 * dpr, 1.6 * dpr);
      }
      if (state.face !== 'specter') {             // glowing eyes
        const c = colorAt(0.1);
        [-0.3, 0.3].forEach((ex) => {
          const X = ex * cr + 0.75 * sr, sx = W / 2 + X * S, sy = H / 2 - 0.12 * S;
          const gr = g.createRadialGradient(sx, sy, 0, sx, sy, 10 * dpr);
          gr.addColorStop(0, `rgba(255,255,255,0.95)`); gr.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`);
          g.fillStyle = gr; g.beginPath(); g.arc(sx, sy, 10 * dpr, 0, Math.PI * 2); g.fill();
        });
      }
      if (state.face === 'matrix') {              // rain keeps falling
        g.fillStyle = 'rgba(80,255,130,.7)';
        g.font = `${10 * dpr}px monospace`;
        for (let i = 0; i < 26; i++) { const x = (i * 97) % W, y = ((t * 120 * dpr + i * 53) % H); g.fillText(String.fromCharCode(0x30a0 + ((i * 7 + Math.floor(t * 6)) % 90)), x, y); }
      }
    });
  }

  // ---------- speaking ----------
  function speak(text) {
    show(text);
    if (!('speechSynthesis' in window) || !text) return;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      const v = VOICE[state.face] || VOICE.jarvis;
      u.pitch = v[0]; u.rate = v[1];
      const vs = speechSynthesis.getVoices();
      const pick = vs.find((x) => /en/i.test(x.lang) && (v[2] ? /female|zira|samantha|google uk english female/i.test(x.name) : /male|daniel|google uk english male/i.test(x.name)));
      if (pick) u.voice = pick;
      u.onstart = () => { state.speaking = 1; };
      u.onend = u.onerror = () => { state.speaking = 0; };
      speechSynthesis.speak(u);
    } catch (e) {}
  }

  // ---------- talking to InHuman ----------
  async function call(body) {
    const r = await fetch(`${BASE}/api/client?action=connect-ask`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({
        key: KEY, user: state.user, face: state.face, history: state.history.slice(-8),
        page: { title: document.title, path: location.pathname }, context: state.context,
        commands: Array.from(state.commands.values()).map((c) => c.def)
      }, body))
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'InHuman AI is not reachable');
    return d;
  }

  async function runCommand(cmd) {
    const c = state.commands.get(cmd.name);
    if (!c) return speak("This app hasn't given me that command.");
    let result;
    try { result = await c.handler(cmd.args || {}); } catch (e) { result = { error: String(e && e.message || e) }; }
    try {
      const d = await call({ ran: cmd.name, result: result === undefined ? null : result });
      state.history.push({ role: 'assistant', content: d.say });
      speak(d.say);
    } catch (e) { speak(e.message); }
  }

  function confirmPending(yes) {
    const p = state.pending;
    state.pending = null;
    state.mounts.forEach((m) => { m.confirm.style.display = 'none'; });
    if (!p) return;
    if (yes) runCommand(p); else speak('Cancelled.');
  }

  async function ask(text, opts) {
    const mode = opts && opts.mode === 'voice' ? 'voice' : 'text';
    if (state.pending) {                          // a spoken yes / no answers the confirm question
      if (/^(yes|yeah|yep|confirm|do it|go ahead)\b/i.test(text)) return confirmPending(true);
      if (/^(no|nope|cancel|stop)\b/i.test(text)) return confirmPending(false);
    }
    if (state.busy) return;
    state.busy = true;
    show('\u2026');
    state.history.push({ role: 'user', content: text });
    try {
      const d = await call({ message: text, mode });
      state.history.push({ role: 'assistant', content: d.say });
      if (d.say) speak(d.say);
      if (d.command) {
        if (d.command.confirm) {
          state.pending = d.command;
          state.mounts.forEach((m) => { m.confirm.style.display = 'flex'; });
          speak(`${d.say ? d.say + ' ' : ''}Say yes or tap Confirm to go ahead.`);
        } else await runCommand(d.command);
      }
      loadConfig();
    } catch (e) { speak(e.message); }
    state.busy = false;
  }

  // ---------- listening the whole time the page is open (after one tap on the mic) ----------
  let rec = null;
  function startListening() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { show("This browser can't listen. Type instead, or let the app pass its own voice input."); return; }
    state.listening = true;
    applyTheme();
    rec = new SR();
    rec.continuous = true; rec.interimResults = false; rec.lang = 'en-US';
    rec.onresult = (e) => {
      const t = e.results[e.results.length - 1][0].transcript.trim();
      const low = t.toLowerCase();
      const called = FACE_NAMES.find((n) => low.includes(n));
      if (called && called !== state.face) {      // calling another face swaps it
        state.face = called;
        const rest = t.slice(low.indexOf(called) + called.length).replace(/^[\s,.!?]+/, '');
        rest ? ask(rest, { mode: 'voice' }) : speak('Yes?');
      } else if (called) {
        const rest = t.slice(low.indexOf(called) + called.length).replace(/^[\s,.!?]+/, '');
        rest ? ask(rest, { mode: 'voice' }) : speak('Yes?');
      } else if (state.pending) ask(t, { mode: 'voice' });
    };
    rec.onend = () => { if (state.listening) { try { rec.start(); } catch (e) {} } };
    rec.onerror = (e) => { if (e.error === 'not-allowed') stopListening(); };
    try { rec.start(); } catch (e) {}
    show(`Listening. Say "${state.face}" then your request.`);
  }
  function stopListening() {
    state.listening = false;
    applyTheme();
    if (rec) { try { rec.stop(); } catch (e) {} rec = null; }
  }

  async function loadConfig() {
    try {
      const r = await fetch(`${BASE}/api/client?action=connect-config&key=${encodeURIComponent(KEY)}&user=${encodeURIComponent(state.user)}`);
      const d = await r.json();
      if (!r.ok) { show(d.error || 'Not connected'); return; }
      const first = !state.cfg;
      state.cfg = d;
      if (first) {
        state.face = d.face || 'jarvis';
        const admin = (d.colors || []).filter((c) => c.toLowerCase() !== '#7fd8ff');
        state.colors = admin.length ? admin : (pageColors().length ? pageColors() : d.colors);
      }
      applyTheme();
    } catch (e) { show('InHuman AI is not reachable'); }
  }

  // ---------- public API for the connected app ----------
  window.InHuman = {
    __ready: true,
    setUser(id) { state.user = String(id || state.user); loadConfig(); },
    setContext(obj) { state.context = obj; },
    register(name, def, handler) {
      if (!/^[\w.-]{1,40}$/.test(name) || typeof handler !== 'function') return;
      state.commands.set(name, { def: Object.assign({ name }, def || {}), handler });
    },
    unregister(name) { state.commands.delete(name); },
    ask(text, opts) { return ask(String(text || ''), opts); },
    say: speak,
    setFace(f) { if (FACE_NAMES.includes(f)) state.face = f; },
    listen: startListening,
    stopListening
  };

  function boot() {
    if (!KEY) { console.warn('InHuman embed: missing data-key'); return; }
    document.querySelectorAll('[data-inhuman]').forEach((el) => { if (!el.__inhuman) { el.__inhuman = 1; mount(el); } });
    loadConfig();
    requestAnimationFrame(draw);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
