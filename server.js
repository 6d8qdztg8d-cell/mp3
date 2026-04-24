require('dotenv').config();

const express    = require('express');
const cors       = require('cors');
const archiver   = require('archiver');
const fs         = require('fs');
const path       = require('path');
const crypto     = require('crypto');
const jwt        = require('jsonwebtoken');
const { execFile } = require('child_process');
const OpenAI     = require('openai');
const multer     = require('multer');

// ─── Redis (Upstash) — used on Vercel; falls back to file storage locally ─────
let redis = null;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
  const { Redis } = require('@upstash/redis');
  redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
}

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── Directories (local dev only) ────────────────────────────────────────────

const IS_VERCEL    = !!process.env.VERCEL;
const TEMP_DIR     = IS_VERCEL ? '/tmp/wavify_temp'      : path.join(__dirname, 'temp');
const PLAYLIST_DIR = IS_VERCEL ? '/tmp/wavify_playlists' : path.join(__dirname, 'playlists');
const DATA_DIR     = IS_VERCEL ? '/tmp/wavify_data'      : path.join(__dirname, 'data');
const DATA_FILE    = path.join(DATA_DIR, 'playlists.json');
const USERS_FILE   = path.join(DATA_DIR, 'users.json');

for (const dir of [TEMP_DIR, PLAYLIST_DIR, DATA_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
if (!fs.existsSync(DATA_FILE))  fs.writeFileSync(DATA_FILE,  '{}');
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '{}');

// ─── Auth ─────────────────────────────────────────────────────────────────────

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').toLowerCase();
const hashPw = pw => crypto.createHash('sha256').update(pw + 'salt_mp3app_v1').digest('hex');

// Storage: Redis when on Vercel, JSON files locally
async function loadUsers() {
  if (redis) {
    const data = await redis.hgetall('users').catch(() => null);
    if (!data) return {};
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'string' ? JSON.parse(v) : v]));
  }
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return {}; }
}

async function saveUsers(data) {
  if (redis) {
    if (!Object.keys(data).length) return;
    const entries = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, JSON.stringify(v)]));
    await redis.hset('users', entries);
    return;
  }
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2));
}

async function loadPlaylists() {
  if (redis) {
    const data = await redis.hgetall('playlists').catch(() => null);
    if (!data) return {};
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'string' ? JSON.parse(v) : v]));
  }
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return {}; }
}

async function savePlaylists(data) {
  if (redis) {
    if (!Object.keys(data).length) return;
    const entries = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, JSON.stringify(v)]));
    await redis.hset('playlists', entries);
    return;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

async function deletePlaylistFromStore(id) {
  if (redis) { await redis.hdel('playlists', id); return; }
  const data = await loadPlaylists();
  delete data[id];
  await savePlaylists(data);
}

// JWT auth middleware — stateless, works on serverless
function authMiddleware(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '') || req.query.token;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { userId } = jwt.verify(token, JWT_SECRET);
    loadUsers().then(users => {
      const user = users[userId];
      if (!user)          return res.status(401).json({ error: 'Unauthorized' });
      if (!user.approved) return res.status(403).json({ error: 'Account pending approval' });
      req.user = user;
      next();
    }).catch(() => res.status(500).json({ error: 'Storage error' }));
  } catch { return res.status(401).json({ error: 'Invalid token' }); }
}

const adminOnly = (req, res, next) =>
  req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });

// POST /auth/register
app.post('/auth/register', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username?.trim() || !password?.trim())
      return res.status(400).json({ error: 'username and password required' });

    const users = await loadUsers();
    if (Object.values(users).some(u => u.username.toLowerCase() === username.toLowerCase()))
      return res.status(400).json({ error: 'Username already taken' });

    const id      = `u_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const isAdmin = username.toLowerCase() === ADMIN_USERNAME;
    const user    = {
      id, username: username.trim(), password: hashPw(password),
      role: isAdmin ? 'admin' : 'user', approved: isAdmin,
      createdAt: new Date().toISOString(),
    };
    users[id] = user;
    await saveUsers(users);

    if (isAdmin) {
      const token = jwt.sign({ userId: id }, JWT_SECRET, { expiresIn: '90d' });
      const { password: _, ...safe } = user;
      return res.json({ token, user: safe });
    }
    res.json({ pending: true, message: 'Account created. Waiting for admin approval.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /auth/login
app.post('/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const users = await loadUsers();
    const user  = Object.values(users).find(u => u.username.toLowerCase() === username?.toLowerCase());
    if (!user || user.password !== hashPw(password))
      return res.status(401).json({ error: 'Invalid credentials' });
    if (!user.approved)
      return res.status(403).json({ error: 'Account pending approval' });

    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '90d' });
    const { password: _, ...safe } = user;
    res.json({ token, user: safe });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/auth/logout', authMiddleware, (_req, res) => res.json({ ok: true }));

app.get('/auth/me', authMiddleware, (req, res) => {
  const { password: _, ...safe } = req.user;
  res.json(safe);
});

// ─── Admin ────────────────────────────────────────────────────────────────────

app.get('/admin/users', authMiddleware, adminOnly, async (_req, res) => {
  try { res.json(Object.values(await loadUsers()).map(({ password: _, ...u }) => u)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/users/:id/approve', authMiddleware, adminOnly, async (req, res) => {
  try {
    const users = await loadUsers();
    if (!users[req.params.id]) return res.status(404).json({ error: 'Not found' });
    users[req.params.id].approved = true;
    await saveUsers(users);
    const { password: _, ...safe } = users[req.params.id];
    res.json(safe);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/admin/users/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const users = await loadUsers();
    const u = users[req.params.id];
    if (!u) return res.status(404).json({ error: 'Not found' });
    if (u.role === 'admin') return res.status(400).json({ error: 'Cannot remove admin' });
    delete users[req.params.id];
    await saveUsers(users);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const makeId     = () => `pl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const makeSongId = () => `s_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

// ─── OpenAI: Generate song list ───────────────────────────────────────────────

const OPENAI_CHUNK = 50;

async function generateSongList(genre, mood, count, filters = {}) {
  if (count > OPENAI_CHUNK) {
    const chunks = [];
    let rem = count;
    while (rem > 0) { chunks.push(Math.min(rem, OPENAI_CHUNK)); rem -= OPENAI_CHUNK; }
    const lists = await Promise.all(chunks.map(n => generateSongList(genre, mood, n, filters)));
    const seen = new Set();
    return lists.flat().filter(s => { const k = s.toLowerCase(); return seen.has(k) ? false : seen.add(k); });
  }

  const extras = [];
  if (filters.era)                      extras.push(`from the ${filters.era}`);
  if (filters.tempo)                    extras.push(`with a ${filters.tempo} tempo`);
  if (filters.language)                 extras.push(`sung in ${filters.language}`);
  if (filters.explicit === 'clean')     extras.push(`(clean / no explicit lyrics)`);
  if (filters.explicit === 'explicit')  extras.push(`(explicit lyrics are fine)`);
  if (filters.custom)                   extras.push(filters.custom);
  const extraStr = extras.length ? ` ${extras.join(', ')}` : '';

  const isAlbanianWar = genre.toLowerCase().includes('albanian war');
  let prompt;

  if (isAlbanianWar) {
    prompt =
      `Give me ${count} real Albanian patriotic war songs${filters.artist ? ` by ${filters.artist}` : ''} — ` +
      `këngë luftarake dhe patriotike shqiptare. ` +
      `Include songs about Gjergj Kastrioti Skënderbeu, the League of Prizren (Lidhja e Prizrenit), ` +
      `Albanian independence heroes, Kosovo Liberation Army (UÇK) hymns, ` +
      `songs like "Hymni i Flamurit", "Marshi i Flamurit", powerful këngë trimërie and këngë kreshnikësh. ` +
      `These must be real Albanian national war songs. ` +
      `Return ONLY a clean list, one song per line, format "Song Title - Artist Name". No extra text.`;
  } else if (filters.artist) {
    prompt =
      `Give me ${count} real songs by ${filters.artist} in the ${genre} genre with a ${mood} mood${extraStr}. ` +
      `Return ONLY a clean list, one song per line, format "Song Title - ${filters.artist}". No extra text.`;
  } else {
    prompt =
      `Give me ${count} real songs in the ${genre} genre with a ${mood} mood${extraStr}. ` +
      `Return ONLY a clean list, one song per line, format "Song Title - Artist Name". No extra text.`;
  }

  const response = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.8,
  });

  const raw = (response.choices[0].message.content || '').trim();
  if (!raw) throw new Error('OpenAI returned an empty response.');

  return raw.split('\n')
    .map(l => l.trim()
      .replace(/^[\d]+[.)]\s*/, '')
      .replace(/^[•\-\*]\s*/, '')
      .replace(/\s*[–—]\s*/g, ' - ')
      .trim())
    .filter(l => l.includes(' - ') && l.length > 4);
}

// ─── yt-dlp: download one song ────────────────────────────────────────────────

function downloadWithYtDlp(song, outputDir, index) {
  return new Promise((resolve, reject) => {
    const prefix  = String(index + 1).padStart(3, '0');
    const outTmpl = path.join(outputDir, `${prefix}_%(title)s.%(ext)s`);
    const parts   = song.split(' - ');
    const title   = parts[0]?.trim() || song;
    const artist  = parts[1]?.trim() || '';
    const q       = artist ? `"${title}" "${artist}" official audio` : `"${title}" official audio`;

    const args = [
      `ytsearch5:${q}`, '--max-downloads', '1',
      '-x', '--audio-format', 'mp3', '--audio-quality', '5',
      '--concurrent-fragments', '8',
      '--no-playlist', '--no-warnings', '--quiet', '--no-part',
      '--restrict-filenames', '--socket-timeout', '8', '--retries', '2',
      '--print', 'thumbnail',
      '-o', outTmpl,
    ];

    execFile('yt-dlp', args, { timeout: 60_000 }, (err, stdout, stderr) => {
      if (err && err.code !== 101) { reject(new Error(stderr || err.message)); return; }
      const files = fs.readdirSync(outputDir).filter(f => f.startsWith(`${prefix}_`) && f.endsWith('.mp3'));
      if (files.length > 0) {
        resolve({
          filename: files[0],
          path: path.join(outputDir, files[0]),
          thumbnail: stdout?.trim().split('\n')[0] || null,
        });
      } else {
        reject(new Error(`No file found for: ${song}`));
      }
    });
  });
}

// ─── Concurrency pool ─────────────────────────────────────────────────────────

const CONCURRENCY = 25;

async function runPool(songList, outputDir, indexOffset = 0) {
  const results = new Array(songList.length).fill(null);
  await new Promise(resolve => {
    let active = 0, next_i = 0;
    const pump = () => {
      while (active < CONCURRENCY && next_i < songList.length) {
        const i = next_i++; active++;
        downloadWithYtDlp(songList[i], outputDir, indexOffset + i)
          .then(r => { results[i] = { ...r, song: songList[i], index: indexOffset + i }; })
          .catch(err => console.error(`  [err] "${songList[i]}": ${err.message}`))
          .finally(() => { active--; if (next_i < songList.length) pump(); else if (active === 0) resolve(); });
      }
      if (next_i >= songList.length && active === 0) resolve();
    };
    pump();
  });
  return results.filter(Boolean);
}

// ─── YouTube search ───────────────────────────────────────────────────────────

app.get('/search', authMiddleware, (req, res) => {
  const q = req.query.q?.trim();
  if (!q) return res.status(400).json({ error: 'q required' });

  execFile('yt-dlp', [
    `ytsearch10:${q}`, '--dump-json', '--flat-playlist', '--no-download', '--no-warnings',
  ], { timeout: 30_000 }, (err, stdout) => {
    if (err && !stdout) return res.status(500).json({ error: 'Search failed' });

    const results = (stdout || '').trim().split('\n').filter(Boolean).map(line => {
      try {
        const d = JSON.parse(line);
        const thumb = Array.isArray(d.thumbnails)
          ? d.thumbnails.slice().sort((a, b) => (b.width || 0) - (a.width || 0)).find(t => t.url)?.url
          : d.thumbnail;
        return { id: d.id, title: d.title, artist: d.uploader || d.channel || '', duration: d.duration, thumbnail: thumb };
      } catch { return null; }
    }).filter(Boolean);

    res.json(results);
  });
});

// ─── Playlist API ─────────────────────────────────────────────────────────────

app.get('/playlists', authMiddleware, async (req, res) => {
  try { res.json(Object.values(await loadPlaylists()).filter(p => p.userId === req.user.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/playlists', authMiddleware, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name required' });
    const playlists = await loadPlaylists();
    const id        = makeId();
    const playlist  = { id, name: name.trim(), userId: req.user.id, createdAt: new Date().toISOString(), lastDownloadAt: null, songs: [] };
    playlists[id]   = playlist;
    await savePlaylists(playlists);
    try { fs.mkdirSync(path.join(PLAYLIST_DIR, id), { recursive: true }); } catch (_) {}
    res.json(playlist);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/playlists/:id', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const p = playlists[req.params.id];
    if (!p) return res.status(404).json({ error: 'not found' });
    if (p.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    try { const dir = path.join(PLAYLIST_DIR, req.params.id); if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    delete playlists[req.params.id];
    await savePlaylists(playlists);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/playlists/:id/songs/:songId', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const playlist  = playlists[req.params.id];
    if (!playlist) return res.status(404).json({ error: 'not found' });
    if (playlist.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    const song = playlist.songs.find(s => s.id === req.params.songId);
    if (song?.filePath) try { fs.unlinkSync(song.filePath); } catch (_) {}
    playlist.songs = playlist.songs.filter(s => s.id !== req.params.songId);
    await savePlaylists(playlists);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /playlists/:id/songs/add — single song from YouTube search
app.post('/playlists/:id/songs/add', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const playlist  = playlists[req.params.id];
    if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
    if (playlist.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });

    const { videoId, title, artist, thumbnail } = req.body;
    if (!videoId) return res.status(400).json({ error: 'videoId required' });

    const songDir  = path.join(PLAYLIST_DIR, playlist.id);
    try { fs.mkdirSync(songDir, { recursive: true }); } catch (_) {}
    const songId   = makeSongId();
    const outTmpl  = path.join(songDir, `${songId}_%(title)s.%(ext)s`);

    execFile('yt-dlp', [
      `https://www.youtube.com/watch?v=${videoId}`,
      '-x', '--audio-format', 'mp3', '--audio-quality', '5',
      '--no-playlist', '--no-warnings', '--quiet', '--no-part',
      '--restrict-filenames', '--socket-timeout', '10', '--retries', '2',
      '-o', outTmpl,
    ], { timeout: 120_000 }, async (err, _o, stderr) => {
      if (err && err.code !== 101) return res.status(500).json({ error: 'Download failed: ' + stderr });
      const files = fs.existsSync(songDir) ? fs.readdirSync(songDir).filter(f => f.startsWith(`${songId}_`) && f.endsWith('.mp3')) : [];
      if (!files.length) return res.status(500).json({ error: 'No file downloaded' });
      const filename = files[0];
      const song = {
        id: songId, title: title || filename.replace(/\.mp3$/, ''),
        artist: artist || '', thumbnail: thumbnail || null,
        filename, filePath: path.join(songDir, filename),
        addedAt: new Date().toISOString(),
      };
      playlist.songs.push(song);
      await savePlaylists(playlists);
      res.json(song);
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /playlists/:id/generate — AI generate songs
app.post('/playlists/:id/generate', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const playlist  = playlists[req.params.id];
    if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
    if (playlist.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });

    const { genre, mood, count, era, tempo, language, explicit, artist, custom } = req.body;
    if (!genre || !mood || !count) return res.status(400).json({ error: 'genre, mood, count required' });

    const songCount = Math.min(Math.max(parseInt(count, 10) || 1, 1), 200);
    const songDir   = path.join(PLAYLIST_DIR, playlist.id);
    try { fs.mkdirSync(songDir, { recursive: true }); } catch (_) {}

    const songList = await generateSongList(genre, mood, songCount, { era, tempo, language, explicit, artist, custom });
    if (!songList.length) return res.status(500).json({ error: 'OpenAI returned an empty song list.' });

    const downloaded = await runPool(songList, songDir, playlist.songs.length);
    const now = new Date().toISOString();
    const newSongs = downloaded.map(r => {
      const parts = r.song.split(' - ');
      return {
        id: makeSongId(), title: parts[0]?.trim() || r.song, artist: parts[1]?.trim() || '',
        thumbnail: r.thumbnail || null, filename: r.name, filePath: r.path, addedAt: now,
      };
    });
    playlist.songs.push(...newSongs);
    await savePlaylists(playlists);
    res.json({ added: newSongs.length, songs: newSongs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /playlists/:id/download
app.get('/playlists/:id/download', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const playlist  = playlists[req.params.id];
    if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
    if (playlist.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });

    const mode = req.query.mode === 'new' ? 'new' : 'all';
    const now  = new Date().toISOString();
    let songs  = playlist.songs;
    if (mode === 'new' && playlist.lastDownloadAt)
      songs = songs.filter(s => s.addedAt > playlist.lastDownloadAt);

    const files = songs.filter(s => s.filePath && fs.existsSync(s.filePath)).map(s => ({ path: s.filePath, name: s.filename }));
    if (!files.length) return res.status(404).json({ error: 'No songs to download.' });

    const safe    = s => s.replace(/[^a-zA-Z0-9_\-]/g, '_').substring(0, 40);
    const zipName = `${safe(playlist.name)}_${mode}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', err => { throw err; });
    archive.pipe(res);
    for (const f of files) archive.file(f.path, { name: f.name });
    archive.finalize().then(async () => { playlist.lastDownloadAt = now; await savePlaylists(playlists); });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// GET /playlists/:id/songs/:songId/stream  (token via query param for <audio src>)
app.get('/playlists/:id/songs/:songId/stream', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const playlist  = playlists[req.params.id];
    if (!playlist) return res.status(404).end();
    if (playlist.userId !== req.user.id) return res.status(403).end();

    const song = playlist.songs.find(s => s.id === req.params.songId);
    if (!song || !song.filePath || !fs.existsSync(song.filePath)) return res.status(404).end();

    const stat     = fs.statSync(song.filePath);
    const fileSize = stat.size;
    const range    = req.headers.range;

    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(startStr, 10);
      const end   = endStr ? parseInt(endStr, 10) : fileSize - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': 'audio/mpeg',
      });
      fs.createReadStream(song.filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' });
      fs.createReadStream(song.filePath).pipe(res);
    }
  } catch (e) { res.status(500).end(); }
});

// POST /playlists/:id/apple-music
app.post('/playlists/:id/apple-music', authMiddleware, async (req, res) => {
  try {
    const playlists = await loadPlaylists();
    const playlist  = playlists[req.params.id];
    if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
    if (playlist.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });

    const songs = playlist.songs.filter(s => s.filePath && fs.existsSync(s.filePath));
    if (!songs.length) return res.status(400).json({ error: 'No songs found' });

    const esc      = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const fileList = songs.map(s => `POSIX file "${esc(s.filePath)}"`).join(', ');
    const script   = [
      `tell application "Music"`, `  activate`,
      `  if not (exists user playlist "${esc(playlist.name)}") then`,
      `    make new user playlist with properties {name:"${esc(playlist.name)}"}`,
      `  end if`,
      `  set thePlaylist to user playlist "${esc(playlist.name)}"`,
      `  add {${fileList}} to thePlaylist`,
      `end tell`,
    ].join('\n');

    const tmpFile = path.join(TEMP_DIR, `apple_${Date.now()}.scpt`);
    fs.writeFileSync(tmpFile, script, 'utf8');
    execFile('osascript', [tmpFile], { timeout: 300_000 }, (err, _o, stderr) => {
      fs.unlink(tmpFile, () => {});
      if (err) return res.status(500).json({ error: stderr || err.message });
      res.json({ ok: true, count: songs.length });
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Health ───────────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => res.json({ status: 'ok', openai: !!process.env.OPENAI_API_KEY, redis: !!redis }));

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\nWavify → http://localhost:${PORT}`);
    console.log(`Admin username : ${ADMIN_USERNAME}`);
    console.log(`OpenAI key     : ${process.env.OPENAI_API_KEY ? 'set' : 'MISSING'}`);
    console.log(`Redis (Upstash): ${redis ? 'connected' : 'not configured (using files)'}\n`);
  });
}

module.exports = app;
