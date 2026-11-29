// Dance layer: drag the music player onto a face and its particles form a dancer that copies the uploaded moves.
// The moves come from /api/client?action=motion (the admin's playlist). Plays them in order, then loops.
(function () {
  'use strict';
  // ---- tune here ----
  const ZONE_RX = 0.26, ZONE_RY = 0.34;   // drop zone around the middle of the screen (fraction of width/height)
  const FORM_S = 1.6;                      // seconds for the particles to form the body
  const DISSOLVE_S = 1.2;                  // seconds to dissolve back into the player
  const BODY_M = 1.8;                      // real body height in metres
  const BODY_FRAC = 0.5;                   // dancer height as a fraction of the screen height
  const COLOR = 0x9fd8ff;

  // ---- particle body (same shape as the admin preview) ----
  const BODY_LIMBS = [[11, 13, 0.05, 140], [13, 15, 0.04, 110], [12, 14, 0.05, 140], [14, 16, 0.04, 110], [23, 25, 0.075, 190], [25, 27, 0.05, 150], [24, 26, 0.075, 190], [26, 28, 0.05, 150]];
  const BODY_TORSO = 420, BODY_HEAD = 160;
  const SPOTS = (() => {
    const rnd = Math.random, spots = [];
    BODY_LIMBS.forEach(([a, b, r, n]) => {
      for (let k = 0; k < n; k++) spots.push({ kind: 0, a, b, r, t: rnd(), th: rnd() * Math.PI * 2, rr: 0.75 + 0.25 * rnd() });
    });
    for (let k = 0; k < BODY_TORSO; k++) spots.push({ kind: 1, u: rnd(), w: rnd(), d: (rnd() - 0.5) * 0.14 });
    for (let k = 0; k < BODY_HEAD; k++) {
      const z = rnd() * 2 - 1, p = rnd() * Math.PI * 2, s = Math.sqrt(1 - z * z);
      spots.push({ kind: 2, x: s * Math.cos(p), y: z, zz: s * Math.sin(p) });
    }
    return spots;
  })();
  const N = SPOTS.length;

  function bodyPositions(frame, out) {
    const sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
    const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const norm = (p) => { const l = Math.hypot(p[0], p[1], p[2]) || 1; return [p[0] / l, p[1] / l, p[2] / l]; };
    const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];
    const shL = frame[11], shR = frame[12], hpL = frame[23];
    const torsoN = norm(cross(sub(shR, shL), sub(hpL, shL)));
    const headC = lerp(frame[0], lerp(frame[7], frame[8], 0.5), 0.5);
    const headR = 0.11;
    SPOTS.forEach((s, i) => {
      let q;
      if (s.kind === 0) {
        const A = frame[s.a], B = frame[s.b];
        const d = norm(sub(B, A));
        const ref = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        const u = norm(cross(d, ref)), v = cross(d, u);
        const c = lerp(A, B, s.t), rad = s.r * s.rr, cs = Math.cos(s.th), sn = Math.sin(s.th);
        q = [0, 1, 2].map((j) => c[j] + rad * (cs * u[j] + sn * v[j]));
      } else if (s.kind === 1) {
        const top = lerp(shL, shR, s.u), bot = lerp(hpL, frame[24], s.u);
        const c = lerp(top, bot, s.w);
        q = [0, 1, 2].map((j) => c[j] + torsoN[j] * s.d);
      } else {
        q = [headC[0] + headR * s.x, headC[1] + headR * s.y, headC[2] + headR * s.zz];
      }
      out[i * 3] = q[0];
      out[i * 3 + 1] = -q[1];   // MediaPipe y points down; the body is built y-up
      out[i * 3 + 2] = -q[2];
    });
    return out;
  }

  // ---- state ----
  let clips = null, loading = null, mode = 'idle';
  let renderer, scene, cam, pts, mat, layer, stopBtn, toastEl, raf = 0;
  let W = 0, H = 0, S = 300, anchor = { x: 0, y: 0 }, srcPt = { x: 0, y: 0 };
  let tForm = 0, tDance = 0, tDiss = 0, rel = 0;
  let cur, src, tgt, body, delay, lastTgt = null;

  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const ease = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };

  function ensureView() {
    if (renderer) return;
    layer = document.createElement('div');
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;display:none';
    document.body.appendChild(layer);
    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    layer.appendChild(renderer.domElement);
    scene = new THREE.Scene();
    cam = new THREE.OrthographicCamera(0, 1, 0, 1, -100, 100);   // reset on resize: pixel coordinates, y down
    cur = new Float32Array(N * 3); src = new Float32Array(N * 3); tgt = new Float32Array(N * 3); body = new Float32Array(N * 3);
    delay = new Float32Array(N);
    for (let i = 0; i < N; i++) delay[i] = Math.random() * 0.4;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(cur, 3));
    mat = new THREE.PointsMaterial({ color: COLOR, size: 2.2, sizeAttenuation: false, transparent: true, opacity: 1 });
    pts = new THREE.Points(geo, mat);
    scene.add(pts);

    stopBtn = document.createElement('button');
    stopBtn.textContent = '■ Stop dance';
    stopBtn.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:60;display:none;padding:10px 16px;border-radius:14px;border:1px solid rgba(255,255,255,.25);background:rgba(0,0,0,.6);color:#fff;font:12px monospace';
    stopBtn.addEventListener('click', () => window.DANCE.stop());
    document.body.appendChild(stopBtn);

    toastEl = document.createElement('div');
    toastEl.style.cssText = 'position:fixed;left:50%;top:24px;transform:translateX(-50%);z-index:70;display:none;padding:10px 14px;border-radius:12px;background:rgba(0,0,0,.75);color:#fff;font:12px monospace;max-width:90vw;text-align:center';
    document.body.appendChild(toastEl);
    resize();
    window.addEventListener('resize', resize);
  }

  function resize() {
    if (!renderer) return;
    W = window.innerWidth; H = window.innerHeight;
    renderer.setSize(W, H, false);
    cam.left = 0; cam.right = W; cam.top = 0; cam.bottom = H;
    cam.updateProjectionMatrix();
    S = (BODY_FRAC * H) / BODY_M;
  }

  let bannerEl = null, bannerT = 0;
  function banner(msg, ms) {
    if (!bannerEl) {
      bannerEl = document.createElement('div');
      bannerEl.style.cssText = 'position:fixed;left:50%;top:70px;transform:translateX(-50%);z-index:80;display:none;padding:8px 12px;border-radius:12px;background:rgba(0,0,0,.8);color:#9fd8ff;font:12px monospace;max-width:92vw;text-align:center;pointer-events:none';
      document.body.appendChild(bannerEl);
    }
    bannerEl.textContent = msg;
    bannerEl.style.display = 'block';
    clearTimeout(bannerT);
    bannerT = setTimeout(() => { bannerEl.style.display = 'none'; }, ms || 4000);
  }

  function say(msg) {
    toastEl.textContent = msg;
    toastEl.style.display = 'block';
    clearTimeout(say.t);
    say.t = setTimeout(() => { toastEl.style.display = 'none'; }, 4000);
  }

  function loadClips() {
    if (clips) return Promise.resolve(clips);
    if (loading) return loading;
    const base = typeof API_BASE !== 'undefined' ? API_BASE : '';
    loading = fetch(`${base}/api/client?action=motion`)
      .then((r) => r.json())
      .then((d) => { clips = (d.clips || []).filter((c) => c.frames && c.frames.length && c.seconds > 0); loading = null; return clips; })
      .catch(() => { loading = null; return []; });
    return loading;
  }

  // The dance clock runs through the playlist in order: first clip, then the next, then back to the first
  function frameAt(sec) {
    const total = clips.reduce((s, c) => s + c.seconds, 0);
    if (total <= 0) return null;
    let t = sec % total;
    for (const c of clips) {
      if (t < c.seconds) {
        const n = c.frames.length;
        const i = Math.min(n - 1, Math.floor(t * c.fps));
        for (let k = 0; k < n; k++) { const f = c.frames[(i - k + n) % n]; if (f) return f; }  // hold the last good pose
        return null;
      }
      t -= c.seconds;
    }
    return null;
  }

  function setPointsFromBody(frame) {
    bodyPositions(frame, body);
    for (let i = 0; i < N; i++) {
      tgt[i * 3] = anchor.x + body[i * 3] * S;
      tgt[i * 3 + 1] = anchor.y - body[i * 3 + 1] * S;
      tgt[i * 3 + 2] = 0;
    }
    lastTgt = true;
  }

  function tick() {
    raf = requestAnimationFrame(tick);
    const now = performance.now() / 1000;
    if (mode === 'forming') {
      const k = (now - tForm) / FORM_S;
      for (let i = 0; i < N; i++) {
        const e = ease((k - delay[i]) / (1 - 0.4));
        for (let j = 0; j < 3; j++) cur[i * 3 + j] = src[i * 3 + j] + (tgt[i * 3 + j] - src[i * 3 + j]) * e;
      }
      if (k >= 1) { mode = 'dancing'; tDance = now; stopBtn.style.display = 'block'; }
    }
    if (mode === 'dancing') {
      const f = frameAt(now - tDance);
      if (f) setPointsFromBody(f);
      for (let i = 0; i < N * 3; i++) cur[i] = tgt[i];
    }
    if (mode === 'dissolving') {
      const k = (now - tDiss) / DISSOLVE_S;
      const e = ease(k);
      for (let i = 0; i < N; i++) {
        const d = clamp01((k - delay[i] * 0.5) / 1);
        const f = ease(d);
        for (let j = 0; j < 3; j++) cur[i * 3 + j] = lastTgt ? tgt[i * 3 + j] + (src[i * 3 + j] - tgt[i * 3 + j]) * f : cur[i * 3 + j];
      }
      mat.opacity = 1 - e;
      if (k >= 1) finish();
    }
    pts.geometry.attributes.position.needsUpdate = true;
    if (renderer) renderer.render(scene, cam);
  }

  function finish() {
    mode = 'idle';
    cancelAnimationFrame(raf); raf = 0;
    layer.style.display = 'none';
    stopBtn.style.display = 'none';
    mat.opacity = 1;
  }

  function start(dropX, dropY, fromX, fromY) {
    ensureView();
    loadClips().then((list) => {
      if (!list.length) { say('No dance uploaded yet. Upload one on the admin page.'); return; }
      anchor = { x: dropX, y: dropY };
      srcPt = { x: fromX, y: fromY };
      for (let i = 0; i < N; i++) {
        src[i * 3] = srcPt.x + (Math.random() - 0.5) * 60;
        src[i * 3 + 1] = srcPt.y + (Math.random() - 0.5) * 60;
        src[i * 3 + 2] = 0;
      }
      const f = frameAt(0);
      if (f) setPointsFromBody(f);
      else { for (let i = 0; i < N * 3; i++) tgt[i] = src[i]; }
      for (let i = 0; i < N * 3; i++) cur[i] = src[i];
      mat.opacity = 1;
      layer.style.display = 'block';
      mode = 'forming';
      tForm = performance.now() / 1000;
      if (!raf) raf = requestAnimationFrame(tick);
    });
  }

  function stop() {
    if (mode !== 'dancing' && mode !== 'forming') return;
    mode = 'dissolving';
    tDiss = performance.now() / 1000;
    stopBtn.style.display = 'none';
  }

  // ---- drag the music player ----
  function inZone(x, y) {
    const w = window.innerWidth, h = window.innerHeight;
    const dx = (x - w / 2) / (ZONE_RX * w), dy = (y - h * 0.45) / (ZONE_RY * h);
    return dx * dx + dy * dy <= 1;
  }

  // Music is playing: the local audio or a YouTube track
  function musicPlaying() {
    const a = document.getElementById('local-audio-element');
    if (a && !a.paused) return true;
    try { if (typeof ytPlayer !== 'undefined' && ytPlayer && ytPlayer.getPlayerState && ytPlayer.getPlayerState() === 1) return true; } catch (e) {}
    return false;
  }

  // Double tap on the face while music plays: the dancer forms there. Double tap again to stop.
  let lastTap = null;
  document.addEventListener('pointerup', (e) => {
    if (e.target.closest && e.target.closest('#spotify-player-bar, button, input, a, select, textarea')) { lastTap = null; return; }
    if (!inZone(e.clientX, e.clientY)) { lastTap = null; return; }
    const now = performance.now();
    if (lastTap && now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
      lastTap = null;
      if (mode === 'dancing' || mode === 'forming') { window.DANCE.stop(); return; }
      if (!musicPlaying()) { say('Play a song first, then double tap the face'); return; }
      banner('Double tap: starting the dancer', 2500);
      const bar = document.getElementById('spotify-player-bar');
      const r = bar ? bar.getBoundingClientRect() : { left: e.clientX, top: e.clientY, width: 0, height: 0 };
      start(e.clientX, e.clientY, r.left + r.width / 2, r.top + r.height / 2);
    } else {
      lastTap = { t: now, x: e.clientX, y: e.clientY };
    }
  }, true);

  function setupDrag() {
    const bar = document.getElementById('spotify-player-bar');
    banner('Dance v4 loaded', 2500);
    if (!bar) { banner('Dance: player bar not found', 6000); return; }
    bar.style.touchAction = 'none';
    let down = null, moved = false, justDragged = false;
    const reset = () => { bar.style.position = ''; bar.style.left = ''; bar.style.top = ''; bar.style.zIndex = ''; bar.style.pointerEvents = ''; };

    bar.addEventListener('pointerdown', (e) => {
      if (mode === 'forming' || mode === 'dissolving') return;
      const r = bar.getBoundingClientRect();
      down = { x: e.clientX, y: e.clientY, ox: r.left, oy: r.top, w: r.width, h: r.height };
      moved = false;
    });
    bar.addEventListener('pointermove', (e) => {
      if (!down) return;
      const dx = e.clientX - down.x, dy = e.clientY - down.y;
      if (!moved && Math.hypot(dx, dy) < 8) return;
      moved = true;
      bar.style.position = 'fixed';
      bar.style.zIndex = '50';
      bar.style.left = `${down.ox + dx}px`;
      bar.style.top = `${down.oy + dy}px`;
    });
    const end = (e) => {
      if (!down) return;
      const wasMoved = moved;
      if (wasMoved) e.stopImmediatePropagation();   // a drag must not also skip the song or pause it
      const r = bar.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      down = null; moved = false;
      if (!wasMoved) return;            // a tap: the normal player click handles it
      justDragged = true;
      setTimeout(() => { justDragged = false; }, 300);
      reset();                           // the player always returns to the top
      if (inZone(e.clientX, e.clientY)) { banner('Dropped on the face: dancing', 3000); start(e.clientX, e.clientY, cx, cy); }
      else banner('Drop the player in the middle of the screen', 3000);
    };
    bar.addEventListener('pointerup', end, true);
    bar.addEventListener('pointercancel', () => { down = null; moved = false; reset(); });
    bar.addEventListener('click', (e) => {
      if (justDragged) { e.stopImmediatePropagation(); e.preventDefault(); justDragged = false; }
    }, true);
  }

  window.DANCE = { start, stop, get mode() { return mode; } };
  document.addEventListener('DOMContentLoaded', setupDrag);
  if (document.readyState !== 'loading') setupDrag();
})();
