// InHuman AI — single Node server for the droplet.
// Runs every /api/*.js function the same way Vercel does, and serves the app (index.html, admin, sw.js, etc.).
// Reads settings from a .env file in this folder (the same values you set on Vercel).
//   npm install          (installs express, dotenv, nodemailer, web-push)
//   node server.js       (or run it under pm2 / systemd — see README-DROPLET.md)
require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');

const ROOT = __dirname;
const API_DIR = path.join(ROOT, 'api');
const PORT = process.env.PORT || 3000;
const BIND = process.env.BIND || '127.0.0.1';   // nginx sits in front; keep it local

const app = express();
app.disable('x-powered-by');

// Parse JSON bodies (the functions read req.body); keep the raw body too, just in case.
app.use(express.json({ limit: '4mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));

// ---- /api/<name> -> api/<name>.js (exactly like Vercel's file-based functions) ----
const handlerCache = {};
function loadHandler(name) {
  if (handlerCache[name] !== undefined) return handlerCache[name];
  const file = path.join(API_DIR, name + '.js');
  if (!file.startsWith(API_DIR) || !fs.existsSync(file)) return (handlerCache[name] = null);
  try {
    const mod = require(file);
    handlerCache[name] = typeof mod === 'function' ? mod : (typeof mod.default === 'function' ? mod.default : null);
  } catch (e) {
    console.error('Failed to load api/' + name + '.js:', e.message);
    handlerCache[name] = null;
  }
  return handlerCache[name];
}

app.all('/api/:name', async (req, res) => {
  const name = String(req.params.name || '').replace(/[^a-z0-9_-]/gi, '');
  if (!name || name.startsWith('_')) return res.status(404).json({ error: 'Not found' });
  const handler = loadHandler(name);
  if (!handler) return res.status(404).json({ error: 'Not found' });
  try {
    await handler(req, res);
  } catch (e) {
    console.error('api/' + name, e);
    if (!res.headersSent) res.status(500).json({ error: 'Server error' });
  }
});

// ---- static app files ----
app.use(express.static(ROOT, { index: false, extensions: ['html'], setHeaders: (res, fp) => {
  if (fp.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
} }));
app.get('/admin', (req, res) => res.sendFile(path.join(ROOT, 'admin', 'index.html')));
app.get('/admin/', (req, res) => res.sendFile(path.join(ROOT, 'admin', 'index.html')));
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
// Anything else that isn't an api call or a real file: fall back to the app shell.
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(ROOT, 'index.html'));
});

app.listen(PORT, BIND, () => console.log(`InHuman AI server on http://${BIND}:${PORT}`));
