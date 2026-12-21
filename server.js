// Memento — travel souvenirs as keys to the trip's photos.
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const exifr = require('exifr');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || 'changeme';
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || 'memento@example.com';
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });

if (OWNER_PASSWORD === 'changeme') console.warn('WARNING: set OWNER_PASSWORD before deploying.');

// ---------- Database ----------
const db = new Database(path.join(DATA_DIR, 'memento.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT DEFAULT '',
  created_at INTEGER, recap TEXT DEFAULT '{}', cover_photo TEXT
);
CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY, trip_id TEXT NOT NULL, taken_at INTEGER, lat REAL, lng REAL,
  width INTEGER, height INTEGER, guest_safe INTEGER DEFAULT 1, kind TEXT DEFAULT 'photo',
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY, trip_id TEXT NOT NULL, type TEXT NOT NULL, label TEXT DEFAULT '',
  from_name TEXT DEFAULT '', message TEXT DEFAULT '', embeddings TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT NOT NULL, name TEXT, text TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER);
CREATE TABLE IF NOT EXISTS group_members (group_id TEXT NOT NULL, key_id TEXT NOT NULL, PRIMARY KEY (group_id, key_id));
`);
// Mementos can have their own photo (taken when the camera learns it, or uploaded).
if (!db.prepare("SELECT 1 FROM pragma_table_info('keys') WHERE name='photo'").get()) db.exec('ALTER TABLE keys ADD COLUMN photo INTEGER DEFAULT 0');

const id = (n = 10) => {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(n), b => abc[b % abc.length]).join('');
};
const getSetting = k => { const r = db.prepare('SELECT v FROM settings WHERE k=?').get(k); return r ? JSON.parse(r.v) : null; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));

// ---------- Auth (single owner for the prototype) ----------
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
function isOwner(req) {
  const c = Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(p => p.length === 2));
  if (!c.ks) return false;
  const [exp, sig] = decodeURIComponent(c.ks).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign('owner:' + exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const requireOwner = (req, res, next) => isOwner(req) ? next() : res.status(401).json({ error: 'Sign in first.' });

// ---------- App ----------
const app = express();
app.set('trust proxy', 1); // Render sits in front of the app; use the visitor's real IP for rate limits
app.use(express.json({ limit: '5mb' }));
// Don't tell other sites (map tiles, fonts, CDNs) which page a visitor came from: that page address is a private gift link.
app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

// Simple in-memory rate limits (one server instance).
const hits = new Map();
function limited(bucket, key, max, windowMs) {
  const k = bucket + ':' + key, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 3600e3) hits.delete(k); }, 600e3).unref();
const upload = multer({ dest: path.join(DATA_DIR, 'tmp'), limits: { fileSize: 40 * 1024 * 1024, files: 60 } });

app.post('/api/login', (req, res) => {
  if (limited('login', req.ip, 8, 15 * 60e3)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const pw = String(req.body.password || '');
  const ok = pw.length === OWNER_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(OWNER_PASSWORD));
  if (!ok) return res.status(401).json({ error: 'Wrong password.' });
  const exp = String(Date.now() + 30 * 864e5);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `ks=${encodeURIComponent(exp + '.' + sign('owner:' + exp))}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax${secure}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', 'ks=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json({ owner: isOwner(req), home: getSetting('home') }));

// ----- Trips -----
const tripPhotos = (tripId, guestOnly) => db.prepare(
  `SELECT id, taken_at, lat, lng, width, height, guest_safe FROM photos WHERE trip_id=? ${guestOnly ? 'AND guest_safe=1' : ''} ORDER BY COALESCE(taken_at, created_at), created_at`
).all(tripId);
const tripOut = t => t && { ...t, recap: JSON.parse(t.recap || '{}') };

app.get('/api/trips', requireOwner, (req, res) => {
  const trips = db.prepare('SELECT * FROM trips ORDER BY created_at DESC').all().map(tripOut);
  for (const t of trips) {
    t.photo_count = db.prepare('SELECT COUNT(*) n FROM photos WHERE trip_id=?').get(t.id).n;
    t.key_count = db.prepare('SELECT COUNT(*) n FROM keys WHERE trip_id=?').get(t.id).n;
    if (!t.cover_photo) t.cover_photo = db.prepare('SELECT id FROM photos WHERE trip_id=? AND guest_safe=1 ORDER BY taken_at LIMIT 1').get(t.id)?.id || null;
  }
  res.json(trips);
});
app.post('/api/trips', requireOwner, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'Give the trip a name.' });
  const tid = id();
  db.prepare('INSERT INTO trips(id,title,subtitle,created_at) VALUES(?,?,?,?)').run(tid, title, String(req.body.subtitle || '').slice(0, 200), Date.now());
  res.json({ id: tid });
});
app.get('/api/trips/:id', requireOwner, (req, res) => {
  const t = tripOut(db.prepare('SELECT * FROM trips WHERE id=?').get(req.params.id));
  if (!t) return res.status(404).json({ error: 'Not found' });
  t.photos = tripPhotos(t.id, false);
  t.keys = db.prepare('SELECT id,type,label,from_name,message,created_at,photo, embeddings IS NOT NULL AS enrolled FROM keys WHERE trip_id=? ORDER BY created_at').all(t.id);
  for (const k of t.keys) k.replies = db.prepare('SELECT name,text,created_at FROM replies WHERE key_id=? ORDER BY created_at DESC').all(k.id);
  res.json(t);
});
app.patch('/api/trips/:id', requireOwner, (req, res) => {
  const t = db.prepare('SELECT * FROM trips WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const title = req.body.title !== undefined ? String(req.body.title).slice(0, 120) : t.title;
  const subtitle = req.body.subtitle !== undefined ? String(req.body.subtitle).slice(0, 200) : t.subtitle;
  const cover = req.body.cover_photo !== undefined ? req.body.cover_photo : t.cover_photo;
  db.prepare('UPDATE trips SET title=?, subtitle=?, cover_photo=? WHERE id=?').run(title, subtitle, cover, t.id);
  res.json({ ok: true });
});
app.delete('/api/trips/:id', requireOwner, (req, res) => {
  for (const p of db.prepare('SELECT id FROM photos WHERE trip_id=?').all(req.params.id)) removePhotoFiles(p.id);
  for (const k of db.prepare('SELECT id FROM keys WHERE trip_id=?').all(req.params.id)) removeKey(k.id);
  db.prepare('DELETE FROM photos WHERE trip_id=?').run(req.params.id);
  db.prepare('DELETE FROM trips WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ----- Photos -----
function removePhotoFiles(pid) {
  for (const s of ['', '_t']) fs.rm(path.join(PHOTO_DIR, `${pid}${s}.jpg`), { force: true }, () => {});
}
app.post('/api/trips/:id/photos', requireOwner, upload.array('photos', 60), async (req, res) => {
  const t = db.prepare('SELECT id FROM trips WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const added = [], failed = [];
  for (const f of req.files || []) {
    try {
      let meta = {};
      try { meta = (await exifr.parse(f.path, { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false })) || {}; } catch {}
      const pid = id(12);
      const img = sharp(f.path, { failOn: 'none' }).rotate();
      const info = await img.clone().resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82, mozjpeg: true }).toFile(path.join(PHOTO_DIR, pid + '.jpg'));
      await img.clone().resize(480, 480, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 72 }).toFile(path.join(PHOTO_DIR, pid + '_t.jpg'));
      const when = meta.DateTimeOriginal || meta.CreateDate;
      const lat = Number.isFinite(meta.latitude) ? meta.latitude : null;
      const lng = Number.isFinite(meta.longitude) ? meta.longitude : null;
      db.prepare('INSERT INTO photos(id,trip_id,taken_at,lat,lng,width,height,guest_safe,created_at) VALUES(?,?,?,?,?,?,?,1,?)')
        .run(pid, t.id, when instanceof Date && !isNaN(when) ? when.getTime() : null, lat, lng, info.width, info.height, Date.now());
      added.push(pid);
    } catch (e) {
      failed.push(f.originalname);
    } finally {
      fs.rm(f.path, { force: true }, () => {});
    }
  }
  refreshRecap(t.id).catch(e => console.error('recap', e.message));
  res.json({ added: added.length, failed });
});
app.patch('/api/photos/:id', requireOwner, (req, res) => {
  db.prepare('UPDATE photos SET guest_safe=? WHERE id=?').run(req.body.guest_safe ? 1 : 0, req.params.id);
  const p = db.prepare('SELECT trip_id FROM photos WHERE id=?').get(req.params.id);
  if (p) refreshRecap(p.trip_id).catch(() => {}); // hidden photos must not shape the guest map or place names
  res.json({ ok: true });
});
app.delete('/api/photos/:id', requireOwner, (req, res) => {
  const p = db.prepare('SELECT trip_id FROM photos WHERE id=?').get(req.params.id);
  db.prepare('DELETE FROM photos WHERE id=?').run(req.params.id);
  removePhotoFiles(req.params.id);
  if (p) refreshRecap(p.trip_id).catch(() => {});
  res.json({ ok: true });
});
// Photos are served to the signed-in owner, or to a guest holding a live memento link for that trip.
// Guest URLs are signed per memento, so removing a memento cuts off every photo address it handed out.
const mediaSig = (keyId, photoId) => sign(`media:${keyId}:${photoId}`).slice(0, 24);
const guestMediaUrl = (keyId, photoId, thumb) => `/media/${photoId}${thumb ? '_t' : ''}.jpg?k=${keyId}&s=${mediaSig(keyId, photoId)}`;
app.get('/media/:file', (req, res) => {
  const m = /^([a-z0-9]{12})(_t)?\.jpg$/.exec(req.params.file);
  if (!m) return res.sendStatus(404);
  const p = db.prepare('SELECT trip_id, guest_safe FROM photos WHERE id=?').get(m[1]);
  if (!p) return res.sendStatus(404);
  let ok = isOwner(req);
  if (!ok && p.guest_safe && typeof req.query.k === 'string' && typeof req.query.s === 'string') {
    const k = db.prepare('SELECT trip_id FROM keys WHERE id=?').get(req.query.k);
    const good = mediaSig(req.query.k, m[1]);
    ok = !!k && k.trip_id === p.trip_id && req.query.s.length === good.length && crypto.timingSafeEqual(Buffer.from(req.query.s), Buffer.from(good));
  }
  if (!ok) return res.sendStatus(404);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(path.join(PHOTO_DIR, req.params.file));
});

// ----- Trip recap: dates, distance, places (from photo metadata) -----
const R = 6371;
const hav = (a, b) => {
  const r = x => x * Math.PI / 180, dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const geoCache = new Map();
let lastGeo = 0;
async function placeName(lat, lng) {
  const k = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  if (geoCache.has(k)) return geoCache.get(k);
  const wait = 1100 - (Date.now() - lastGeo); // OpenStreetMap Nominatim allows 1 request per second
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastGeo = Date.now();
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&lat=${lat}&lon=${lng}`,
      { headers: { 'User-Agent': `Memento/0.1 (${CONTACT_EMAIL})`, 'Accept-Language': 'en' } });
    const j = await r.json();
    const a = j.address || {};
    const out = { city: a.city || a.town || a.village || a.municipality || a.county || a.state || null, country: a.country || null };
    geoCache.set(k, out);
    return out;
  } catch { return { city: null, country: null }; }
}
async function refreshRecap(tripId) {
  const photos = tripPhotos(tripId, true); // guest-safe photos only, so hidden photos never reveal where or when
  const dated = photos.filter(p => p.taken_at).map(p => p.taken_at);
  const pts = photos.filter(p => p.lat != null && p.lng != null).sort((a, b) => (a.taken_at || 0) - (b.taken_at || 0));
  let km = 0;
  for (let i = 1; i < pts.length; i++) { const d = hav(pts[i - 1], pts[i]); if (d > 0.3) km += d; }
  // Group points into ~25 km clusters in time order, so each place is looked up once.
  const stops = [];
  for (const p of pts) {
    const near = stops.find(s => hav(s, p) < 25);
    if (near) near.n++; else stops.push({ lat: p.lat, lng: p.lng, n: 1 });
  }
  const route = pts.map(p => [Number(p.lat.toFixed(4)), Number(p.lng.toFixed(4))]);
  const recap = {
    start: dated.length ? Math.min(...dated) : null,
    end: dated.length ? Math.max(...dated) : null,
    days: dated.length ? Math.round((Math.max(...dated) - Math.min(...dated)) / 864e5) + 1 : null,
    km: Math.round(km), photos: photos.length,
    route: route.length > 400 ? route.filter((_, i) => i % Math.ceil(route.length / 400) === 0) : route,
    places: [], countries: []
  };
  for (const s of stops.slice(0, 10)) {
    const p = await placeName(s.lat, s.lng);
    if (p.city && !recap.places.some(x => x.name === p.city)) recap.places.push({ name: p.city, lat: s.lat, lng: s.lng });
    if (p.country && !recap.countries.includes(p.country)) recap.countries.push(p.country);
  }
  db.prepare('UPDATE trips SET recap=? WHERE id=?').run(JSON.stringify(recap), tripId);
  return recap;
}
app.post('/api/trips/:id/recap', requireOwner, async (req, res) => res.json(await refreshRecap(req.params.id)));

// ----- Keys: NFC gifts and recognized objects -----
app.post('/api/trips/:id/keys', requireOwner, (req, res) => {
  const type = req.body.type === 'object' ? 'object' : 'nfc';
  const kid = id(12); // the link on a tag is the key to the trip, so make it unguessable
  db.prepare('INSERT INTO keys(id,trip_id,type,label,from_name,message,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(kid, req.params.id, type, String(req.body.label || '').slice(0, 80), String(req.body.from_name || '').slice(0, 80), String(req.body.message || '').slice(0, 1000), Date.now());
  res.json({ id: kid });
});
app.patch('/api/keys/:id', requireOwner, (req, res) => {
  const k = db.prepare('SELECT * FROM keys WHERE id=?').get(req.params.id);
  if (!k) return res.status(404).json({ error: 'Not found' });
  const v = f => req.body[f] !== undefined ? String(req.body[f]).slice(0, f === 'message' ? 1000 : 80) : k[f];
  db.prepare('UPDATE keys SET label=?, from_name=?, message=? WHERE id=?').run(v('label'), v('from_name'), v('message'), k.id);
  res.json({ ok: true });
});
function removeKey(kid) {
  db.prepare('DELETE FROM replies WHERE key_id=?').run(kid);
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(kid);
  db.prepare('DELETE FROM keys WHERE id=?').run(kid);
  fs.rm(path.join(PHOTO_DIR, `m_${kid}.jpg`), { force: true }, () => {});
}
app.delete('/api/keys/:id', requireOwner, (req, res) => { removeKey(req.params.id); res.json({ ok: true }); });

// Photo of the memento itself, shown on the shelf.
app.post('/api/keys/:id/photo', requireOwner, upload.single('photo'), async (req, res) => {
  const k = db.prepare('SELECT id FROM keys WHERE id=?').get(req.params.id);
  if (!k || !req.file) { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); return res.status(400).json({ error: 'No photo.' }); }
  try {
    await sharp(req.file.path, { failOn: 'none' }).rotate().resize(800, 800, { fit: 'cover' }).jpeg({ quality: 80 }).toFile(path.join(PHOTO_DIR, `m_${k.id}.jpg`));
    db.prepare('UPDATE keys SET photo=? WHERE id=?').run(Date.now(), k.id);
    res.json({ ok: true });
  } catch { res.status(400).json({ error: "Couldn't read that photo." }); }
  finally { fs.rm(req.file.path, { force: true }, () => {}); }
});
app.get('/memento/:file', (req, res) => {
  const m = /^m_([a-z0-9]{8,12})\.jpg$/.exec(req.params.file);
  if (!m) return res.sendStatus(404);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(PHOTO_DIR, req.params.file), err => err && !res.headersSent && res.sendStatus(404));
});

// ----- Shelf: every memento in one place, and groups of them -----
app.get('/api/shelf', requireOwner, (req, res) => {
  const mementos = db.prepare(`
    SELECT k.id, k.type, k.label, k.from_name, k.photo, k.created_at, k.embeddings IS NOT NULL AS enrolled,
           t.id AS trip_id, t.title AS trip, t.recap, t.cover_photo
    FROM keys k JOIN trips t ON t.id = k.trip_id ORDER BY k.created_at DESC`).all().map(m => {
    const recap = JSON.parse(m.recap || '{}');
    const cover = m.cover_photo || db.prepare('SELECT id FROM photos WHERE trip_id=? AND guest_safe=1 ORDER BY taken_at LIMIT 1').get(m.trip_id)?.id || null;
    const groups = db.prepare('SELECT group_id FROM group_members WHERE key_id=?').all(m.id).map(g => g.group_id);
    return { id: m.id, type: m.type, label: m.label, from_name: m.from_name, enrolled: !!m.enrolled, trip_id: m.trip_id, trip: m.trip,
      start: recap.start || null, photo: m.photo ? `/memento/m_${m.id}.jpg?v=${m.photo}` : null, cover: cover ? `/media/${cover}_t.jpg` : null, groups };
  });
  const groups = db.prepare('SELECT g.id, g.name, COUNT(m.key_id) AS count FROM groups g LEFT JOIN group_members m ON m.group_id=g.id GROUP BY g.id ORDER BY g.name COLLATE NOCASE').all();
  res.json({ mementos, groups });
});
app.post('/api/groups', requireOwner, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'Name the group.' });
  const gid = id(8);
  db.prepare('INSERT INTO groups(id,name,created_at) VALUES(?,?,?)').run(gid, name, Date.now());
  const add = db.prepare('INSERT OR IGNORE INTO group_members(group_id,key_id) SELECT ?, id FROM keys WHERE id=?');
  for (const k of (Array.isArray(req.body.key_ids) ? req.body.key_ids : [])) add.run(gid, String(k));
  res.json({ id: gid });
});
app.patch('/api/groups/:id', requireOwner, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'Name the group.' });
  db.prepare('UPDATE groups SET name=? WHERE id=?').run(name, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/groups/:id', requireOwner, (req, res) => {
  db.prepare('DELETE FROM group_members WHERE group_id=?').run(req.params.id);
  db.prepare('DELETE FROM groups WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
// Add or remove several mementos at once.
app.post('/api/groups/:id/members', requireOwner, (req, res) => {
  if (!db.prepare('SELECT 1 FROM groups WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const ids = (Array.isArray(req.body.key_ids) ? req.body.key_ids : []).map(String);
  const stmt = req.body.remove
    ? db.prepare('DELETE FROM group_members WHERE group_id=? AND key_id=?')
    : db.prepare('INSERT OR IGNORE INTO group_members(group_id,key_id) SELECT ?, id FROM keys WHERE id=?');
  for (const k of ids) stmt.run(req.params.id, k);
  res.json({ ok: true });
});
// Set exactly which groups one memento is in.
app.put('/api/keys/:id/groups', requireOwner, (req, res) => {
  const kid = req.params.id;
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(kid);
  const add = db.prepare('INSERT OR IGNORE INTO group_members(group_id,key_id) SELECT id, ? FROM groups WHERE id=?');
  for (const g of (Array.isArray(req.body.group_ids) ? req.body.group_ids : [])) add.run(kid, String(g));
  res.json({ ok: true });
});
app.post('/api/keys/:id/embeddings', requireOwner, (req, res) => {
  const vecs = Array.isArray(req.body.vectors) ? req.body.vectors.filter(v => Array.isArray(v) && v.length >= 64 && v.length <= 2048).slice(0, 40) : [];
  if (!vecs.length) return res.status(400).json({ error: 'No images captured.' });
  db.prepare('UPDATE keys SET embeddings=? WHERE id=?').run(JSON.stringify(vecs.map(v => v.map(x => Math.round(x * 1e4) / 1e4))), req.params.id);
  res.json({ ok: true, count: vecs.length });
});
// Objects registered at a home near the scanner's location (all, if no location given).
app.get('/api/objects', requireOwner, (req, res) => {
  const home = getSetting('home');
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  const here = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  const distance = home && here ? hav(home, here) : null;
  const rows = db.prepare(`SELECT k.id, k.label, k.embeddings, t.title FROM keys k JOIN trips t ON t.id=k.trip_id WHERE k.type='object' AND k.embeddings IS NOT NULL`).all();
  res.json({ home, distance_km: distance, near_home: distance == null ? null : distance < 1, objects: rows.map(r => ({ id: r.id, label: r.label, trip: r.title, vectors: JSON.parse(r.embeddings) })) });
});
app.put('/api/home', requireOwner, (req, res) => {
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'No location.' });
  setSetting('home', { lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4, set_at: Date.now() }); // ~10 m precision
  res.json({ ok: true });
});

// ----- Development only: wipe every trip, photo, memento, reply and setting. Remove before launch. -----
app.post('/api/wipe', requireOwner, (req, res) => {
  if (req.body.confirm !== 'WIPE') return res.status(400).json({ error: 'Type WIPE to confirm.' });
  db.exec('DELETE FROM replies; DELETE FROM group_members; DELETE FROM groups; DELETE FROM keys; DELETE FROM photos; DELETE FROM trips; DELETE FROM settings;');
  for (const f of fs.readdirSync(PHOTO_DIR)) fs.rmSync(path.join(PHOTO_DIR, f), { force: true });
  geoCache.clear();
  res.json({ ok: true });
});

// ----- Public: what a guest or gift recipient sees -----
function publicTrip(tripId, owner, keyId) {
  const t = tripOut(db.prepare('SELECT * FROM trips WHERE id=?').get(tripId));
  if (!t) return null;
  return { title: t.title, subtitle: t.subtitle, recap: t.recap, photos: tripPhotos(tripId, !owner).map(p => ({
    id: p.id, w: p.width, h: p.height, taken_at: p.taken_at,
    url: keyId ? guestMediaUrl(keyId, p.id, false) : `/media/${p.id}.jpg`,
    thumb: keyId ? guestMediaUrl(keyId, p.id, true) : `/media/${p.id}_t.jpg`
  })) };
}
app.get('/api/public/key/:code', (req, res) => {
  if (limited('key', req.ip, 120, 60e3) || (hits.get('keymiss:' + req.ip) || []).filter(t => Date.now() - t < 600e3).length >= 30)
    return res.status(429).json({ error: 'Too many requests. Try again in a few minutes.' });
  const k = db.prepare('SELECT * FROM keys WHERE id=?').get(req.params.code);
  if (!k) { limited('keymiss', req.ip, 1e9, 600e3); return res.status(404).json({ error: 'This memento is not linked to a trip.' }); }
  const trip = publicTrip(k.trip_id, false, k.id);
  res.json({ ...trip, key: { id: k.id, label: k.label, from_name: k.from_name, message: k.message, type: k.type } });
});
app.get('/api/public/trip/:id', requireOwner, (req, res) => {
  const trip = publicTrip(req.params.id, req.query.all === '1');
  trip ? res.json(trip) : res.status(404).json({ error: 'Not found' });
});
app.post('/api/public/key/:code/reply', (req, res) => {
  const k = db.prepare('SELECT id FROM keys WHERE id=?').get(req.params.code);
  const text = String(req.body.text || '').trim().slice(0, 600);
  if (!k || !text) return res.status(400).json({ error: 'Write a message first.' });
  const recent = db.prepare('SELECT COUNT(*) n FROM replies WHERE key_id=? AND created_at>?').get(k.id, Date.now() - 3600e3).n;
  if (recent >= 10) return res.status(429).json({ error: 'Too many replies; try later.' });
  db.prepare('INSERT INTO replies(key_id,name,text,created_at) VALUES(?,?,?,?)').run(k.id, String(req.body.name || '').slice(0, 60), text, Date.now());
  res.json({ ok: true });
});

// ----- Pages -----
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/k/:code', page('play.html'));          // the URL written to an NFC tag
app.get('/play/:trip', page('play.html'));
app.get('/trip/:id', page('trip.html'));
app.get('/scan', page('scan.html'));
app.get('/shelf', page('shelf.html'));
app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// One-time: rebuild old recaps so hidden photos stop shaping guest maps.
if (getSetting('recap_version') !== 2) {
  (async () => { for (const t of db.prepare('SELECT id FROM trips').all()) await refreshRecap(t.id).catch(() => {}); setSetting('recap_version', 2); })();
}

app.listen(PORT, () => console.log(`Memento running on http://localhost:${PORT}`));
