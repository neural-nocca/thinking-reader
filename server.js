// server-v2.js — виправлена версія thinking-reader
// Зміни порівняно з server.js:
//  1. PORT 3001 → 3303
//  2. lastBlockCount: глобальний int → Map<sessionPath, count>
//     (правильний reset при перемиканні сесій)
//  3. Додано endpoint /health для швидкої перевірки стану
//  4. Розширене логування з префіксом [v2]
//  5. Reset лічильника на 'add' конкретно для того файлу, що з'явився
//
// Архівний файл (data/thinking-archive.json) — спільний з v1.
// Дедуп по ID запобігає конфліктам.

const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { watch } = require('chokidar');

const PORT = 3303;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
const ARCHIVE_PATH = path.join(__dirname, 'data', 'thinking-archive.json');

// Директорії з JSONL-файлами Claude Code
// #9: Sanitize WSL_USER — дозволяємо тільки безпечні символи (літери, цифри, -, _)
const WSL_USER = (process.env.WSL_USER || '').replace(/[^a-zA-Z0-9_-]/g, '');
const SCAN_DIRS = [
  path.join(process.env.USERPROFILE || process.env.HOME, '.claude', 'projects'),
  `\\\\wsl.localhost\\Ubuntu\\home\\${WSL_USER}\\.claude\\projects`,
].filter(d => { try { fs.accessSync(d); return true; } catch { return false; } });

console.log('[v2] Сканую директорії:');
SCAN_DIRS.forEach(d => console.log('[v2]   -', d));

// --- Архів ---
let archive = [];

function loadArchive() {
  try {
    if (fs.existsSync(ARCHIVE_PATH)) {
      archive = JSON.parse(fs.readFileSync(ARCHIVE_PATH, 'utf-8'));
      console.log(`[v2] Архів завантажено: ${archive.length} записів`);
    }
  } catch (e) {
    console.error('[v2] Помилка завантаження архіву:', e.message);
    archive = [];
  }
}

function saveArchive() {
  try {
    fs.mkdirSync(path.dirname(ARCHIVE_PATH), { recursive: true });
    fs.writeFileSync(ARCHIVE_PATH, JSON.stringify(archive, null, 2));
  } catch (e) {
    console.error('[v2] Помилка збереження архіву:', e.message);
  }
}

// --- Парсинг JSONL ---
// #5: Кеш результатів парсингу по mtime (уникнення повторного sync I/O)
const parseCache = new Map(); // filePath → { mtime, results }

function parseThinkingFromFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = parseCache.get(filePath);
    if (cached && cached.mtime === stat.mtimeMs) {
      return cached.results;
    }
  } catch { return []; }

  const results = [];
  try {
    const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
    let currentTimestamp = null;
    let currentModel = null;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const data = JSON.parse(line);
        if (data.timestamp) currentTimestamp = data.timestamp;

        const msg = data.message;
        if (msg && typeof msg === 'object') {
          if (msg.model) currentModel = msg.model;
          const content = msg.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block && block.type === 'thinking' && block.thinking && block.thinking.trim()) {
                const ts = currentTimestamp || new Date().toISOString();
                results.push({
                  timestamp: ts,
                  date: ts.slice(0, 10),
                  model: currentModel || '?',
                  thinking: block.thinking.trim(),
                  session: path.basename(filePath, '.jsonl'),
                });
              }
            }
          }
        }
      } catch {}
    }
  } catch {}

  try {
    const stat = fs.statSync(filePath);
    parseCache.set(filePath, { mtime: stat.mtimeMs, results });
  } catch {}

  return results;
}

function getAllSessions() {
  const sessions = [];
  for (const dir of SCAN_DIRS) {
    try {
      const walkDir = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walkDir(full);
          else if (entry.name.endsWith('.jsonl')) sessions.push(full);
        }
      };
      walkDir(dir);
    } catch {}
  }
  return sessions;
}

function buildArchive() {
  console.log('[v2] Будую архів...');
  const existingIds = new Set(archive.map(b => b.id));
  let added = 0;

  for (const file of getAllSessions()) {
    const blocks = parseThinkingFromFile(file);
    for (const b of blocks) {
      const id = `${b.session}:${b.timestamp}:${b.thinking.slice(0, 50)}`;
      if (!existingIds.has(id)) {
        existingIds.add(id);
        archive.push({ id, ...b });
        added++;
      }
    }
  }

  archive.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  if (added > 0) {
    saveArchive();
    console.log(`[v2] Архів оновлено: +${added} нових, всього ${archive.length}`);
  } else {
    console.log(`[v2] Архів актуальний: ${archive.length} записів`);
  }
}

// --- API helpers ---
function getHistory() {
  const dateMap = {};
  for (const b of archive) {
    if (!dateMap[b.date]) dateMap[b.date] = { count: 0, models: new Set() };
    dateMap[b.date].count++;
    dateMap[b.date].models.add(b.model);
  }
  return Object.entries(dateMap)
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, info]) => ({
      date,
      count: info.count,
      models: [...info.models].join(', '),
    }));
}

function getThinkingByDate(date) {
  return archive.filter(b => b.date === date);
}

function getThinkingByModel(model) {
  return archive.filter(b => b.model.includes(model));
}

function getLatestSession() {
  const sessions = getAllSessions();
  if (!sessions.length) return null;
  sessions.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
  });
  return sessions[0];
}

// --- Allowed hosts (для захисту від DNS Rebinding) ---
const ALLOWED_HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];

// --- HTTP сервер ---
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // #1: DNS Rebinding protection — перевіряємо Host header ДО маршрутизації
  const host = (req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.includes(host)) {
    res.writeHead(403);
    return res.end('403 Forbidden: invalid host');
  }

  // #8: Security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:*; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'");

  // CORS: тільки локальні запити
  const origin = req.headers.origin || '';
  if (origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}` || !origin) {
    res.setHeader('Access-Control-Allow-Origin', origin || `http://localhost:${PORT}`);
  }

  // Новий: /health для швидкої перевірки
  if (url.pathname === '/health') {
    const sessions = getAllSessions();
    const latest = getLatestSession();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      status: 'ok',
      version: 'v2',
      port: PORT,
      archiveCount: archive.length,
      scanDirs: SCAN_DIRS,
      sessionsTotal: sessions.length,
      latestSession: latest ? path.basename(latest) : null,
      latestSessionMtime: latest ? new Date(fs.statSync(latest).mtimeMs).toISOString() : null,
    }));
  }

  if (url.pathname === '/api/history') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(getHistory()));
  }
  if (url.pathname.startsWith('/api/date/')) {
    const date = url.pathname.split('/api/date/')[1];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(getThinkingByDate(date)));
  }
  if (url.pathname.startsWith('/api/model/')) {
    const model = decodeURIComponent(url.pathname.split('/api/model/')[1]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(getThinkingByModel(model)));
  }
  if (url.pathname === '/api/stats') {
    const models = [...new Set(archive.map(b => b.model))];
    const dates = [...new Set(archive.map(b => b.date))].sort();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      total: archive.length,
      models,
      dateRange: [dates[0], dates[dates.length - 1]],
      daysCount: dates.length,
    }));
  }
  if (url.pathname === '/api/archive') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(archive));
  }
  // #2: CSRF protection — rebuild тільки через POST + кастомний заголовок
  if (url.pathname === '/api/rebuild') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Method not allowed. Use POST.' }));
    }
    if (!req.headers['x-requested-with']) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing X-Requested-With header' }));
    }
    buildArchive();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', total: archive.length }));
  }
  if (url.pathname === '/api/live') {
    const latest = getLatestSession();
    if (!latest) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('[]');
    }
    const blocks = parseThinkingFromFile(latest);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(blocks.slice(-20)));
  }

  // Статичні файли (з захистом від path traversal)
  // #4: використовуємо path.sep для правильної containment-перевірки
  const publicRoot = path.join(__dirname, 'public') + path.sep;
  const safePath = path.normalize(url.pathname).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(__dirname, 'public',
    url.pathname === '/' ? 'index.html' : safePath);
  if (!filePath.startsWith(publicRoot) && filePath !== publicRoot.slice(0, -1)) {
    res.writeHead(403); return res.end('403 Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('404'); }
    // #7: fallback MIME = octet-stream замість text/html
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// --- WebSocket ---
// #3: WebSocket — дозволяємо тільки локальні origins + перевіряємо Host
const wss = new WebSocket.Server({
  server,
  verifyClient: ({ req }) => {
    const wsHost = (req.headers.host || '').toLowerCase();
    if (!ALLOWED_HOSTS.includes(wsHost)) return false;
    const wsOrigin = req.headers.origin || '';
    if (!wsOrigin) return false; // #3: блокуємо без origin (локальні процеси/malware)
    return wsOrigin === `http://localhost:${PORT}` || wsOrigin === `http://127.0.0.1:${PORT}`;
  },
});

// FIX: per-session counter замість глобального
const lastBlockCounts = new Map();

function broadcastNewThinking() {
  const latest = getLatestSession();
  if (!latest) return;
  const blocks = parseThinkingFromFile(latest);
  const lastCount = lastBlockCounts.get(latest) || 0;

  if (blocks.length > lastCount) {
    const newBlocks = blocks.slice(lastCount);
    lastBlockCounts.set(latest, blocks.length);

    // Додати нові блоки в архів
    const existingIds = new Set(archive.map(b => b.id));
    let added = 0;
    for (const b of newBlocks) {
      const id = `${b.session}:${b.timestamp}:${b.thinking.slice(0, 50)}`;
      if (!existingIds.has(id)) {
        archive.push({ id, ...b });
        existingIds.add(id);
        added++;
      }
    }
    if (added > 0) {
      saveArchive();
      console.log(`[v2] +${added} нових блоків з ${path.basename(latest)} (всього в архіві: ${archive.length})`);
    }

    const msg = JSON.stringify({ type: 'new', blocks: newBlocks });
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    }
  }
}

// --- File watching ---
for (const dir of SCAN_DIRS) {
  if (dir.startsWith('\\\\')) {
    console.log('[v2] Skip watch для UNC (setInterval компенсує):', dir);
    continue;
  }
  try {
    const watcher = watch(dir, { ignoreInitial: true, depth: 3 });
    watcher.on('change', () => broadcastNewThinking());
    watcher.on('add', (newPath) => {
      // FIX: ресетимо лічильник саме для цього файлу
      lastBlockCounts.delete(newPath);
      broadcastNewThinking();
    });
    watcher.on('error', (err) => console.log('[v2] Watcher error (ігнорую):', err.message));
    console.log('[v2] Watch активовано для:', dir);
  } catch (e) {
    console.log('[v2] Watch failed для:', dir, '—', e.message);
  }
}

setInterval(broadcastNewThinking, 3000);

// --- Старт ---
loadArchive();
buildArchive();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n[v2] Thinking Reader (v2) запущено!`);
  console.log(`[v2] Архів: ${archive.length} думок`);
  console.log(`[v2] → http://localhost:${PORT}`);
  console.log(`[v2] → http://localhost:${PORT}/health  (швидка перевірка)`);
});
