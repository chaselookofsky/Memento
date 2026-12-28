// Memento — travel souvenirs as keys to the trip's photos.
// Every person has an account. A memento is a physical object the camera has learned, linked to one trip.
// The trip's owner can gift a memento by invite; whoever claims it can view that trip's guest-safe photos
// until the owner removes their access.
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const exifr = require('exifr');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const archiver = require('archiver');
const piexif = require('piexifjs');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || 'memento@example.com';
const BETA_CODE = (process.env.BETA_CODE || '').trim();   // if set, new accounts need it (or a gift invite)
const ANTHROPIC_API_KEY = (process.env.ANTHROPIC_API_KEY || '').trim(); // writes each album's opening summary
const ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
const SUMMARY_MODEL = process.env.SUMMARY_MODEL || 'claude-haiku-5-5';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
const fileSize = f => { try { return fs.statSync(path.join(PHOTO_DIR, f)).size; } catch { return 0; } };
if (SESSION_SECRET === 'dev-secret-change-me') console.warn('WARNING: set SESSION_SECRET before deploying.');

// ---------- Database ----------
const db = new Database(path.join(DATA_DIR, 'memento.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pass TEXT NOT NULL,
  home TEXT, created_at INTEGER
);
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
const addCol = (table, col, def) => {
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
};
addCol('trips', 'owner_id', 'TEXT');
addCol('keys', 'photo', 'INTEGER DEFAULT 0');
addCol('keys', 'owner_id', 'TEXT');        // who made it (the trip's owner)
addCol('keys', 'holder_id', 'TEXT');       // whose shelf it is on; null while a gift waits to be claimed
addCol('keys', 'active', 'INTEGER DEFAULT 1'); // the owner can remove and restore the holder's access
addCol('keys', 'invite_token', 'TEXT');
addCol('keys', 'claimed_at', 'INTEGER');
addCol('keys', 'learned', 'TEXT');         // views picked up while scanning, kept apart from the taught ones
addCol('replies', 'user_id', 'TEXT');
addCol('groups', 'user_id', 'TEXT');
addCol('trips', 'summary', 'TEXT');                 // {headline, text, highlights[], source: 'ai'|'auto'|'edited'}
addCol('trips', 'summary_edited', 'INTEGER DEFAULT 0');
// Who can scan a memento: 'private' (only the person who has it, and the album owner)
// or 'home' (any signed-in guest whose phone is at the holder's home). 'home' keeps a copy of where that is.
addCol('keys', 'visibility', "TEXT DEFAULT 'private'");
addCol('keys', 'home', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS guest_passes (user_id TEXT NOT NULL, key_id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (user_id, key_id))`);
// 'travel' is for things you wear or carry (a ring, a watch): private until the holder taps Share nearby,
// which pins sharing to where their phone is for a set time. home then holds that spot.
addCol('keys', 'share_until', 'INTEGER');
// The owner's chosen slideshow order. Photos without one (new uploads, or after "Sort by date") follow by date.
addCol('photos', 'sort_order', 'INTEGER');
addCol('trips', 'custom_order', 'INTEGER DEFAULT 0');
// Admin and support.
addCol('users', 'is_admin', 'INTEGER DEFAULT 0');
addCol('users', 'suspended', 'INTEGER DEFAULT 0');
addCol('users', 'last_seen', 'INTEGER');
addCol('users', 'plan', 'TEXT');                 // null = Free; 'base' | 'standard' | 'pro' | 'proplus'
addCol('users', 'plan_paid', 'INTEGER DEFAULT 0'); // 1 only when billing charges for it; admin-given plans are complimentary
// Free months from support: the plan given runs until plan_until, then the account goes back to what it had before.
addCol('users', 'plan_until', 'INTEGER');
addCol('users', 'plan_prev', 'TEXT');
addCol('users', 'plan_prev_paid', 'INTEGER DEFAULT 0');
// Old plan names from before the launch tiers.
db.prepare("UPDATE users SET plan='base' WHERE plan='creator'").run();
db.prepare("UPDATE users SET plan='standard' WHERE plan='plus'").run();
addCol('users', 'reset_hash', 'TEXT');
addCol('users', 'reset_expires', 'INTEGER');
addCol('keys', 'allow_download', 'INTEGER DEFAULT 0'); // the owner lets the recipient save the album's photos
addCol('keys', 'allow_album', 'INTEGER DEFAULT 0');    // the owner lets the recipient keep the album in their Albums
addCol('photos', 'bytes', 'INTEGER');
addCol('photos', 'place', 'TEXT');
addCol('photos', 'note', 'TEXT');                    // the owner's note: who's in it, what you ordered, an inside joke
addCol('photos', 'note_show', 'INTEGER DEFAULT 1');  // 1 = show the note in the slideshow                   // name of a place the owner picked by hand
addCol('photos', 'loc_manual', 'INTEGER DEFAULT 0'); // 1 when the location was added by hand, not from the camera
addCol('trips', 'show_route', 'INTEGER DEFAULT 1');  // show the route map in the slideshow
addCol('trips', 'start_place', 'TEXT');              // optional city the trip started from: {name, lat, lng}, city-level only
addCol('trips', 'end_place', 'TEXT');                // optional city the trip ended in
// Layovers: { out: [{name,lat,lng,by}], back: [...], arrive_by, home_by }. "by" is how you got to that stop.
addCol('trips', 'itinerary', 'TEXT');
addCol('photos', 'thumb_bytes', 'INTEGER');
db.exec(`
CREATE TABLE IF NOT EXISTS events (t INTEGER NOT NULL, user_id TEXT, type TEXT NOT NULL, n INTEGER DEFAULT 1);
CREATE INDEX IF NOT EXISTS events_t ON events(t);
CREATE TABLE IF NOT EXISTS admin_log (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, admin_id TEXT, action TEXT NOT NULL, target_id TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS support_grants (trip_id TEXT PRIMARY KEY, expires INTEGER NOT NULL, granted_at INTEGER NOT NULL);
`);
const NEARBY_KM = 0.3;            // how close a guest's phone must be to the holder's home
const TRAVEL_KM = 0.15;           // how close a friend must be to the holder's phone while sharing nearby
const GUEST_PASS_MS = 6 * 3600e3; // how long a guest can watch after a successful scan at someone's home
// A memento others can scan right now. Pass Date.now() for the ? placeholder.
const SHAREABLE = `k.active=1 AND k.home IS NOT NULL AND (k.visibility='home' OR (k.visibility='travel' AND k.share_until>?))`;
const shareRadius = m => m.visibility === 'travel' ? TRAVEL_KM : NEARBY_KM;
const shareableNow = m => !!m && !!m.active && !!m.home && (m.visibility === 'home' || (m.visibility === 'travel' && m.share_until > Date.now()));
// NFC gift tags are retired: every memento is now recognized by the camera in the app.
for (const k of db.prepare("SELECT id FROM keys WHERE type='nfc'").all()) {
  db.prepare('DELETE FROM replies WHERE key_id=?').run(k.id);
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(k.id);
  db.prepare('DELETE FROM keys WHERE id=?').run(k.id);
}

const id = (n = 10) => {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(n), b => abc[b % abc.length]).join('');
};
const getSetting = k => { const r = db.prepare('SELECT v FROM settings WHERE k=?').get(k); return r ? JSON.parse(r.v) : null; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
// Photos uploaded before sizes were recorded.
for (const p of db.prepare('SELECT id FROM photos WHERE bytes IS NULL').all())
  db.prepare('UPDATE photos SET bytes=?, thumb_bytes=? WHERE id=?').run(fileSize(p.id + '.jpg'), fileSize(p.id + '_t.jpg'), p.id);
const logEvent = (uid, type, n = 1) => db.prepare('INSERT INTO events(t,user_id,type,n) VALUES(?,?,?,?)').run(Date.now(), uid || null, type, n);

// ---------- Accounts and sessions ----------
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  return safeEq(crypto.scryptSync(pw, salt, 64).toString('hex'), hash);
}
function currentUser(req) {
  if (req._user !== undefined) return req._user;
  const c = Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(p => p.length === 2));
  req._user = null;
  if (c.ms) {
    const [uid, exp, sig] = decodeURIComponent(c.ms).split('.');
    if (uid && exp && Number(exp) > Date.now() && safeEq(sig, sign(`session:${uid}:${exp}`))) {
      const u = db.prepare('SELECT id, email, name, home, created_at, is_admin, suspended, last_seen FROM users WHERE id=?').get(uid);
      // A suspended account is signed out everywhere.
      req._user = u && !u.suspended ? u : null;
      if (req._user && !(u.last_seen > Date.now() - 600e3)) db.prepare('UPDATE users SET last_seen=? WHERE id=?').run(Date.now(), u.id);
    }
  }
  return req._user;
}
const requireUser = (req, res, next) => currentUser(req) ? next() : res.status(401).json({ error: 'Sign in first.' });
// The ADMIN_EMAIL account is always an admin (or, without one, the first account); it can make others admins.
const isOwnerAdmin = u => !!u && (ADMIN_EMAIL ? u.email === ADMIN_EMAIL : db.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').get()?.id === u.id);
const isAdmin = u => !!u && (!!u.is_admin || isOwnerAdmin(u));
const requireAdmin = (req, res, next) => isAdmin(currentUser(req)) ? next() : res.status(404).json({ error: 'Not found' });
function startSession(req, res, uid) {
  const exp = String(Date.now() + 30 * 864e5);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `ms=${encodeURIComponent(`${uid}.${exp}.${sign(`session:${uid}:${exp}`)}`)}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax${secure}`);
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));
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
const upload = multer({ dest: path.join(DATA_DIR, 'tmp'), limits: { fileSize: 40 * 1024 * 1024, files: 60 } });

const hits = new Map();
function limited(bucket, key, max, windowMs) {
  const k = bucket + ':' + key, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 3600e3) hits.delete(k); }, 600e3).unref();

const cleanEmail = e => String(e || '').trim().toLowerCase().slice(0, 200);
app.post('/api/signup', (req, res) => {
  if (limited('signup', req.ip, 10, 3600e3)) return res.status(429).json({ error: 'Too many sign-ups from here. Try later.' });
  const email = cleanEmail(req.body.email), name = String(req.body.name || '').trim().slice(0, 60), pw = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (!name) return res.status(400).json({ error: 'Enter your name.' });
  if (pw.length < 10) return res.status(400).json({ error: 'Use a password of at least 10 characters.' });
  const invite = req.body.invite ? db.prepare('SELECT id FROM keys WHERE invite_token=?').get(String(req.body.invite)) : null;
  if (BETA_CODE && !invite && !safeEq(String(req.body.code || '').trim(), BETA_CODE)) return res.status(403).json({ error: 'Memento is invite-only right now. Enter your invite code.' });
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return res.status(409).json({ error: 'That email already has an account. Sign in instead.' });
  const first = !db.prepare('SELECT 1 FROM users LIMIT 1').get();
  const uid = id(12);
  db.prepare('INSERT INTO users(id,email,name,pass,created_at) VALUES(?,?,?,?,?)').run(uid, email, name, hashPassword(pw), Date.now());
  if (first) adoptLegacyData(uid);
  logEvent(uid, 'signup');
  startSession(req, res, uid);
  res.json({ ok: true });
});
// Data made before accounts existed belongs to the first account created.
function adoptLegacyData(uid) {
  db.prepare('UPDATE trips SET owner_id=? WHERE owner_id IS NULL').run(uid);
  db.prepare('UPDATE keys SET owner_id=? WHERE owner_id IS NULL').run(uid);
  db.prepare('UPDATE keys SET holder_id=? WHERE holder_id IS NULL AND invite_token IS NULL').run(uid);
  db.prepare('UPDATE groups SET user_id=? WHERE user_id IS NULL').run(uid);
  const home = getSetting('home');
  if (home) db.prepare('UPDATE users SET home=? WHERE id=?').run(JSON.stringify(home), uid);
}
app.post('/api/login', (req, res) => {
  if (limited('login', req.ip, 10, 15 * 60e3)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const u = db.prepare('SELECT id, pass, suspended FROM users WHERE email=?').get(cleanEmail(req.body.email));
  if (!u || !checkPassword(String(req.body.password || ''), u.pass)) return res.status(401).json({ error: 'Wrong email or password.' });
  if (u.suspended) return res.status(403).json({ error: `This account is paused. Contact ${CONTACT_EMAIL} for help.` });
  startSession(req, res, u.id);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', 'ms=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/me', (req, res) => {
  const u = currentUser(req);
  if (u) endFreeMonths();
  const pl = u && db.prepare('SELECT plan, plan_until, plan_prev FROM users WHERE id=?').get(u.id);
  res.json({ user: u && { id: u.id, name: u.name, email: u.email }, home: u?.home ? JSON.parse(u.home) : null, admin: isAdmin(u), beta: !!BETA_CODE,
    plan: pl && { key: pl.plan, name: planName(pl.plan), free_until: pl.plan_until || null, then: pl.plan_until ? planName(pl.plan_prev) : null } });
});
app.put('/api/home', requireUser, (req, res) => {
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'No location.' });
  const home = { lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4, set_at: Date.now() };
  db.prepare('UPDATE users SET home=? WHERE id=?').run(JSON.stringify(home), currentUser(req).id);
  // Mementos shared with guests move with you.
  db.prepare("UPDATE keys SET home=? WHERE holder_id=? AND visibility='home'").run(JSON.stringify(home), currentUser(req).id);
  // Maps leave out the area around home, so redraw them for the new spot.
  (async () => { for (const t of db.prepare('SELECT id FROM trips WHERE owner_id=?').all(currentUser(req).id)) await refreshRecap(t.id).catch(() => {}); })();
  res.json({ ok: true });
});

// ---------- Access rules ----------
const myTrip = (req, tripId) => db.prepare('SELECT * FROM trips WHERE id=? AND owner_id=?').get(tripId, currentUser(req).id);
// 'owner' sees every photo; 'holder' (an active memento of this trip on their shelf) sees guest-safe photos.
function tripAccess(user, tripId) {
  if (!user) return null;
  if (db.prepare('SELECT 1 FROM trips WHERE id=? AND owner_id=?').get(tripId, user.id)) return 'owner';
  if (db.prepare('SELECT 1 FROM keys WHERE trip_id=? AND holder_id=? AND active=1').get(tripId, user.id)) return 'holder';
  if (db.prepare(`SELECT 1 FROM guest_passes g JOIN keys k ON k.id=g.key_id
      WHERE g.user_id=? AND k.trip_id=? AND g.expires>? AND ${SHAREABLE}`).get(user.id, tripId, Date.now(), Date.now())) return 'holder';
  return null;
}
// Support staff see a customer's photos only while the customer has opened that album to support.
const supportUntil = tripId => db.prepare('SELECT expires FROM support_grants WHERE trip_id=? AND expires>?').get(tripId, Date.now())?.expires || null;
const supportCanSee = (u, tripId) => isAdmin(u) && !!supportUntil(tripId);
// Who may save an album's photos: the owner (everything, with locations), or a recipient the owner allowed
// (the photos they can see, with dates but not locations). Guests and support never can.
function downloadAccess(u, tripId) {
  if (!u) return null;
  if (db.prepare('SELECT 1 FROM trips WHERE id=? AND owner_id=?').get(tripId, u.id)) return { all: true, gps: true };
  if (db.prepare('SELECT 1 FROM keys WHERE trip_id=? AND holder_id=? AND active=1 AND allow_download=1').get(tripId, u.id)) return { all: false, gps: false };
  return null;
}
const hasGuestPass = (uid, kid) => !!db.prepare(`SELECT 1 FROM guest_passes g JOIN keys k ON k.id=g.key_id WHERE g.user_id=? AND g.key_id=? AND g.expires>? AND ${SHAREABLE}`).get(uid, kid, Date.now(), Date.now());
const mementoRow = mid => db.prepare('SELECT k.*, t.owner_id AS trip_owner FROM keys k JOIN trips t ON t.id=k.trip_id WHERE k.id=?').get(mid);

// ---------- Trips (owner only) ----------
const tripPhotos = (tripId, guestOnly) => db.prepare(
  `SELECT id, taken_at, lat, lng, width, height, guest_safe, place, loc_manual, note, note_show FROM photos WHERE trip_id=? ${guestOnly ? 'AND guest_safe=1' : ''}
   ORDER BY sort_order IS NULL, sort_order, COALESCE(taken_at, created_at), created_at`
).all(tripId);
const tripOut = t => t && { ...t, recap: JSON.parse(t.recap || '{}'), show_route: t.show_route !== 0,
  start_place: t.start_place ? JSON.parse(t.start_place) : null, end_place: t.end_place ? JSON.parse(t.end_place) : null,
  itinerary: itineraryOf(t) };
const MODES = ['plane', 'train', 'car', 'bus', 'boat', 'other'];
const itineraryOf = t => { const v = t.itinerary ? JSON.parse(t.itinerary) : {}; return { out: v.out || [], back: v.back || [], arrive_by: v.arrive_by || null, home_by: v.home_by || null }; };
// What the slideshow gets: no route when the owner turned it off.
const viewRecap = t => t.show_route ? t.recap : { ...t.recap, route: [], places: (t.recap.places || []).map(({ name }) => ({ name })) };
// Each photo's spot for the follow-along map: rounded, and never near the owner's home.
const ownerHome = tripId => { const h = db.prepare('SELECT u.home FROM trips t JOIN users u ON u.id=t.owner_id WHERE t.id=?').get(tripId)?.home; return h ? JSON.parse(h) : null; };
const HOME_KM = 1;
const nearHome = (home, p) => !!home && hav(home, p) < HOME_KM;
const viewPhotos = (t, all) => {
  const home = ownerHome(t.id);
  return tripPhotos(t.id, !all).map(p => ({ id: p.id, w: p.width, h: p.height, taken_at: p.taken_at, url: `/media/${p.id}.jpg`, thumb: `/media/${p.id}_t.jpg`,
    note: p.note && p.note_show ? p.note : null,
    at: t.show_route && p.lat != null && p.lng != null && !nearHome(home, p) ? [Math.round(p.lat * 1e3) / 1e3, Math.round(p.lng * 1e3) / 1e3] : null }));
};
const firstPhoto = tripId => db.prepare('SELECT id FROM photos WHERE trip_id=? AND guest_safe=1 ORDER BY taken_at LIMIT 1').get(tripId)?.id || null;

app.get('/api/trips', requireUser, (req, res) => {
  if (req.query.shared === '1') return res.json(sharedAlbums(currentUser(req).id));
  const trips = db.prepare('SELECT * FROM trips WHERE owner_id=? ORDER BY created_at DESC').all(currentUser(req).id).map(tripOut);
  for (const t of trips) {
    t.photo_count = db.prepare('SELECT COUNT(*) n FROM photos WHERE trip_id=?').get(t.id).n;
    t.memento_count = db.prepare('SELECT COUNT(*) n FROM keys WHERE trip_id=?').get(t.id).n;
    if (!t.cover_photo) t.cover_photo = firstPhoto(t.id);
  }
  res.json(trips);
});
// Albums other people gave you a memento for and let you keep in your Albums. Read-only: they open the slideshow,
// with only the photos the owner shows to recipients. They go away if the owner turns this off or removes access.
function sharedAlbums(uid) {
  const rows = db.prepare(`SELECT k.id AS key_id, k.label, k.from_name, k.claimed_at, t.id AS trip_id, t.title, t.subtitle, t.recap, t.cover_photo, o.name AS owner_name
    FROM keys k JOIN trips t ON t.id=k.trip_id JOIN users o ON o.id=t.owner_id
    WHERE k.holder_id=? AND k.active=1 AND k.allow_album=1 AND t.owner_id!=? ORDER BY COALESCE(k.claimed_at, k.created_at) DESC`).all(uid, uid);
  const seen = new Set(), out = [];
  for (const r of rows) {
    if (seen.has(r.trip_id)) continue; seen.add(r.trip_id);
    const shown = tripPhotos(r.trip_id, true);
    const cover = shown.some(p => p.id === r.cover_photo) ? r.cover_photo : shown[0]?.id || null;
    const recap = JSON.parse(r.recap || '{}');
    out.push({ shared: true, href: `/m/${r.key_id}?from=albums`, title: r.title, subtitle: r.subtitle, from: r.from_name || r.owner_name, memento: r.label,
      cover_photo: cover, photo_count: shown.length, recap: { start: recap.start, end: recap.end } });
  }
  return out;
}
app.post('/api/trips', requireUser, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'Give the album a name.' });
  const tid = id();
  db.prepare('INSERT INTO trips(id,title,subtitle,created_at,owner_id) VALUES(?,?,?,?,?)').run(tid, title, String(req.body.subtitle || '').slice(0, 200), Date.now(), currentUser(req).id);
  res.json({ id: tid });
});
app.get('/api/trips/:id', requireUser, (req, res) => {
  const t = tripOut(myTrip(req, req.params.id));
  if (!t) return res.status(404).json({ error: 'Not found' });
  t.photos = tripPhotos(t.id, false);
  t.summary = summaryOf(t);
  t.ai_summaries = !!ANTHROPIC_API_KEY;
  t.support_until = supportUntil(t.id);
  t.mementos = db.prepare(`SELECT k.id, k.label, k.from_name, k.message, k.photo, k.active, k.invite_token, k.claimed_at, k.created_at,
      k.holder_id, k.allow_download, k.allow_album, k.embeddings IS NOT NULL AS enrolled, u.name AS holder_name, u.email AS holder_email
    FROM keys k LEFT JOIN users u ON u.id=k.holder_id WHERE k.trip_id=? ORDER BY k.created_at`).all(t.id).map(m => ({
    id: m.id, label: m.label, from_name: m.from_name, message: m.message, enrolled: !!m.enrolled, active: !!m.active, allow_download: !!m.allow_download, allow_album: !!m.allow_album,
    photo: m.photo ? `/memento/m_${m.id}.jpg?v=${m.photo}` : null,
    status: m.holder_id === currentUser(req).id ? (m.invite_token ? 'mine-invited' : 'mine') : m.holder_id ? 'claimed' : m.invite_token ? 'invited' : 'unassigned',
    holder: m.holder_id && m.holder_id !== currentUser(req).id ? { name: m.holder_name, email: m.holder_email } : null,
    invite_path: m.invite_token ? `/claim/${m.invite_token}` : null, claimed_at: m.claimed_at,
    replies: db.prepare('SELECT name, text, created_at FROM replies WHERE key_id=? ORDER BY created_at DESC').all(m.id)
  }));
  res.json(t);
});
app.patch('/api/trips/:id', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const title = req.body.title !== undefined ? String(req.body.title).slice(0, 120) : t.title;
  const subtitle = req.body.subtitle !== undefined ? String(req.body.subtitle).slice(0, 200) : t.subtitle;
  let cover = t.cover_photo;
  if (req.body.cover_photo !== undefined && db.prepare('SELECT 1 FROM photos WHERE id=? AND trip_id=?').get(req.body.cover_photo, t.id)) cover = req.body.cover_photo;
  db.prepare('UPDATE trips SET title=?, subtitle=?, cover_photo=? WHERE id=?').run(title, subtitle, cover, t.id);
  res.json({ ok: true });
});
function removeMemento(mid) {
  db.prepare('DELETE FROM replies WHERE key_id=?').run(mid);
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(mid);
  db.prepare('DELETE FROM guest_passes WHERE key_id=?').run(mid);
  db.prepare('DELETE FROM keys WHERE id=?').run(mid);
  fs.rm(path.join(PHOTO_DIR, `m_${mid}.jpg`), { force: true }, () => {});
}
function removePhotoFiles(pid) {
  for (const s of ['', '_t']) fs.rm(path.join(PHOTO_DIR, `${pid}${s}.jpg`), { force: true }, () => {});
}
function removeTrip(tid) {
  for (const p of db.prepare('SELECT id FROM photos WHERE trip_id=?').all(tid)) removePhotoFiles(p.id);
  for (const k of db.prepare('SELECT id FROM keys WHERE trip_id=?').all(tid)) removeMemento(k.id);
  db.prepare('DELETE FROM photos WHERE trip_id=?').run(tid);
  db.prepare('DELETE FROM trips WHERE id=?').run(tid);
}
app.delete('/api/trips/:id', requireUser, (req, res) => {
  if (!myTrip(req, req.params.id)) return res.status(404).json({ error: 'Not found' });
  removeTrip(req.params.id);
  res.json({ ok: true });
});

// ---------- Photos ----------
app.post('/api/trips/:id/photos', requireUser, upload.array('photos', 60), async (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) { for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {}); return res.status(404).json({ error: 'Not found' }); }
  const added = [], failed = [];
  // Photos shrunk on the phone arrive without their metadata, so the page sends it alongside, in the same order.
  let sent = [];
  try { sent = JSON.parse(req.body.meta || '[]'); } catch {}
  for (const [i, f] of (req.files || []).entries()) {
    try {
      let meta = {};
      const given = sent[i];
      if (given && typeof given === 'object') {
        const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(given.taken || ''));
        // Read the same way as dates taken from the file itself, so old and new photos line up.
        if (m) meta.DateTimeOriginal = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        const lat = Number(given.lat), lng = Number(given.lng);
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { meta.latitude = lat; meta.longitude = lng; }
      }
      if (!meta.DateTimeOriginal && meta.latitude == null) {
        try { meta = (await exifr.parse(f.path, { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false })) || {}; } catch {}
      }
      const pid = id(12);
      const img = sharp(f.path, { failOn: 'none' }).rotate();
      // Re-encoding strips GPS and camera details from the files people download.
      const info = await img.clone().resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(path.join(PHOTO_DIR, pid + '.jpg'));
      const thumb = await img.clone().resize(480, 480, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 72 }).toFile(path.join(PHOTO_DIR, pid + '_t.jpg'));
      const when = meta.DateTimeOriginal || meta.CreateDate;
      const lat = Number.isFinite(meta.latitude) ? meta.latitude : null;
      const lng = Number.isFinite(meta.longitude) ? meta.longitude : null;
      db.prepare('INSERT INTO photos(id,trip_id,taken_at,lat,lng,width,height,guest_safe,created_at,bytes,thumb_bytes) VALUES(?,?,?,?,?,?,?,1,?,?,?)')
        .run(pid, t.id, when instanceof Date && !isNaN(when) ? when.getTime() : null, lat, lng, info.width, info.height, Date.now(), info.size, thumb.size);
      added.push(pid);
    } catch { failed.push(f.originalname); }
    finally { fs.rm(f.path, { force: true }, () => {}); }
  }
  refreshRecap(t.id).catch(e => console.error('recap', e.message));
  if (added.length) logEvent(currentUser(req).id, 'upload', added.length);
  res.json({ added: added.length, failed });
});
const myPhoto = (req, pid) => db.prepare('SELECT p.* FROM photos p JOIN trips t ON t.id=p.trip_id WHERE p.id=? AND t.owner_id=?').get(pid, currentUser(req).id);
app.patch('/api/photos/:id', requireUser, (req, res) => {
  const p = myPhoto(req, req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  if ('note' in req.body || 'note_show' in req.body) {
    const note = 'note' in req.body ? String(req.body.note || '').trim().slice(0, 500) || null : p.note;
    const show = 'note_show' in req.body ? (req.body.note_show ? 1 : 0) : p.note_show;
    db.prepare('UPDATE photos SET note=?, note_show=? WHERE id=?').run(note, show, p.id);
    return res.json({ ok: true });
  }
  db.prepare('UPDATE photos SET guest_safe=? WHERE id=?').run(req.body.guest_safe ? 1 : 0, p.id);
  refreshRecap(p.trip_id).catch(() => {}); // hidden photos must not shape the map or place names others see
  res.json({ ok: true });
});
app.delete('/api/photos/:id', requireUser, (req, res) => {
  const p = myPhoto(req, req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM photos WHERE id=?').run(p.id);
  removePhotoFiles(p.id);
  refreshRecap(p.trip_id).catch(() => {});
  res.json({ ok: true });
});
// Photos load only for a signed-in person allowed to see that trip.
app.get('/media/:file', (req, res) => {
  const m = /^([a-z0-9]{12})(_t)?\.jpg$/.exec(req.params.file);
  if (!m) return res.sendStatus(404);
  const p = db.prepare('SELECT trip_id, guest_safe FROM photos WHERE id=?').get(m[1]);
  const u = currentUser(req);
  const access = p && (tripAccess(u, p.trip_id) || (supportCanSee(u, p.trip_id) ? 'owner' : null));
  if (!access || (access === 'holder' && !p.guest_safe)) return res.sendStatus(404);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.join(PHOTO_DIR, req.params.file));
});

// Reorder the slideshow. photo_ids lists every photo of the album in the new order.
app.put('/api/trips/:id/order', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const ids = Array.isArray(req.body.photo_ids) ? req.body.photo_ids.map(String) : [];
  const have = new Set(db.prepare('SELECT id FROM photos WHERE trip_id=?').all(t.id).map(p => p.id));
  if (ids.length !== have.size || new Set(ids).size !== ids.length || !ids.every(x => have.has(x)))
    return res.status(409).json({ error: 'The album changed while you were reordering. Reload and try again.' });
  const set = db.prepare('UPDATE photos SET sort_order=? WHERE id=?');
  db.transaction(() => { ids.forEach((pid, k) => set.run(k, pid)); db.prepare('UPDATE trips SET custom_order=1 WHERE id=?').run(t.id); })();
  res.json({ ok: true });
});
// Back to date order.
app.delete('/api/trips/:id/order', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE photos SET sort_order=NULL WHERE trip_id=?').run(t.id);
  db.prepare('UPDATE trips SET custom_order=0 WHERE id=?').run(t.id);
  res.json({ ok: true });
});

// ---------- Trip recap: dates, distance, places ----------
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
      { headers: { 'User-Agent': `Memento/0.1 (${CONTACT_EMAIL})`, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(8000) });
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
  const located = photos.filter(p => p.lat != null && p.lng != null).sort((a, b) => (a.taken_at || 0) - (b.taken_at || 0));
  let km = 0;
  for (let i = 1; i < located.length; i++) { const d = hav(located[i - 1], located[i]); if (d > 0.3) km += d; }
  // Photos taken around the owner's home never appear on the map or as a place, so recipients can't see where they live.
  const home = ownerHome(tripId);
  const pts = located.filter(p => !nearHome(home, p));
  // The owner's start city, stops on the way there, the photos, stops on the way home, and end city.
  // These are city centres, never an address, so they aren't filtered by home.
  const tr = db.prepare('SELECT start_place, end_place, itinerary FROM trips WHERE id=?').get(tripId) || {};
  const start = tr.start_place ? JSON.parse(tr.start_place) : null, end = tr.end_place ? JSON.parse(tr.end_place) : null;
  const it = itineraryOf(tr);
  const pre = [...(start ? [{ ...start, kind: 'start' }] : []), ...it.out.map(v => ({ ...v, kind: 'via' }))];
  const post = [...it.back.map(v => ({ ...v, kind: 'via' })), ...(end ? [{ ...end, kind: 'end', by: it.home_by }] : [])];
  const chain = list => { let d = 0; for (let i = 1; i < list.length; i++) d += hav(list[i - 1], list[i]); return d; };
  // Distance adds the legs before the first photo and after the last one.
  km += located.length ? chain([...pre, located[0]]) + chain([located[located.length - 1], ...post]) : chain([...pre, ...post]);
  const stops = [];
  for (const p of pts) {
    const near = stops.find(s => hav(s, p) < 25);
    if (near) near.n++; else stops.push({ lat: p.lat, lng: p.lng, n: 1 });
  }
  let photoRoute = pts.map(p => [Number(p.lat.toFixed(4)), Number(p.lng.toFixed(4))]);
  if (photoRoute.length > 400) photoRoute = photoRoute.filter((_, i) => i % Math.ceil(photoRoute.length / 400) === 0);
  // modes[i] is how you travelled to route[i]: a chosen mode, or 'auto' (the slideshow treats long jumps as flights).
  const route = [...pre.map(v => [v.lat, v.lng]), ...photoRoute, ...post.map(v => [v.lat, v.lng])];
  const modes = [...pre.map(v => v.kind === 'start' ? null : v.by || 'auto'), ...photoRoute.map((_, i) => i === 0 && pre.length ? it.arrive_by || 'auto' : 'auto'),
    ...post.map(v => v.by || 'auto')];
  if (!photoRoute.length && post.length && pre.length) modes[pre.length] = post[0].by || it.arrive_by || 'auto';
  const recap = {
    start: dated.length ? Math.min(...dated) : null,
    end: dated.length ? Math.max(...dated) : null,
    days: dated.length ? Math.round((Math.max(...dated) - Math.min(...dated)) / 864e5) + 1 : null,
    km: Math.round(km), photos: photos.length, located: located.length,
    route, modes,
    // Which part of the route is the trip itself (the photos), between the travel there and back.
    span: photoRoute.length ? [pre.length, pre.length + photoRoute.length - 1] : null,
    places: [], countries: []
  };
  for (const s of stops.slice(0, 10)) {
    const p = await placeName(s.lat, s.lng);
    if (p.city && !recap.places.some(x => x.name === p.city)) recap.places.push({ name: p.city, lat: s.lat, lng: s.lng });
    if (p.country && !recap.countries.includes(p.country)) recap.countries.push(p.country);
  }
  // Start city and stops on the way there come first, then the trip's places, then stops on the way home and the end city.
  // Each place is listed once (London on the way there and back is one place).
  const same = (a, b) => a.name.toLowerCase() === b.name.toLowerCase() || hav(a, b) < 15;
  const placed = [];
  for (const v of [...pre, ...recap.places, ...post]) {
    const twin = placed.find(x => same(x, v));
    if (!twin) placed.push({ name: v.name, lat: v.lat, lng: v.lng, ...(v.kind ? { kind: v.kind } : {}) });
    else if (twin.kind === 'start' && v.kind === 'end') twin.kind = 'start-end';
    else if (v.kind && !twin.kind) twin.kind = v.kind; // a photo place that was also a layover isn't a destination
  }
  recap.places = placed;
  db.prepare('UPDATE trips SET recap=? WHERE id=?').run(JSON.stringify(recap), tripId);
  scheduleSummary(tripId);
  return recap;
}
app.post('/api/trips/:id/recap', requireUser, async (req, res) => {
  if (!myTrip(req, req.params.id)) return res.status(404).json({ error: 'Not found' });
  res.json(await refreshRecap(req.params.id));
});

// ---------- Album summary: the opening card of every slideshow ----------
// Written by Claude from the album's facts and a few of its visible photos (hidden photos are never sent).
// Without an API key, a plain summary is built from the dates and places. The owner can edit either.
const fmtDay = ms => new Date(ms).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
function albumFacts(tripId) {
  const t = db.prepare('SELECT * FROM trips WHERE id=?').get(tripId);
  const recap = JSON.parse(t.recap || '{}');
  const photos = tripPhotos(tripId, true);
  const perDay = {};
  for (const p of photos) if (p.taken_at) { const d = new Date(p.taken_at).toISOString().slice(0, 10); perDay[d] = (perDay[d] || 0) + 1; }
  const busiest = Object.entries(perDay).sort((a, b) => b[1] - a[1])[0];
  return { t, recap, photos, facts: {
    album_name: t.title,
    dates: recap.start ? (recap.days > 1 ? `${fmtDay(recap.start)} to ${fmtDay(recap.end)}` : fmtDay(recap.start)) : null,
    days: recap.days || null,
    // The start and end cities are where the trip began and finished, not where it went.
    places_in_order: (recap.places || []).filter(p => !p.kind).map(p => p.name),
    countries: recap.countries || [],
    distance: recap.km ? `${recap.km} km (${Math.round(recap.km * 0.621)} miles)` : null,
    photo_count: photos.length,
    busiest_day: busiest && busiest[1] >= 3 && Object.keys(perDay).length > 1 ? `${fmtDay(Date.parse(busiest[0]))} (${busiest[1]} photos)` : null
  } };
}
function autoSummary({ t, facts }) {
  const bits = [];
  if (facts.days > 1) bits.push(`${facts.days} days`);
  if (facts.places_in_order.length) bits.push(facts.places_in_order.length > 1 ? `from ${facts.places_in_order[0]} to ${facts.places_in_order.at(-1)}` : `in ${facts.places_in_order[0]}`);
  const text = [bits.length ? bits.join(' ') + '.' : '', facts.dates ? `${facts.dates}.` : ''].filter(Boolean).join(' ');
  const highlights = [];
  if (facts.places_in_order.length > 2) highlights.push(`${facts.places_in_order.length} places: ${facts.places_in_order.slice(0, 4).join(', ')}${facts.places_in_order.length > 4 ? '…' : ''}`);
  if (facts.distance) highlights.push(`${facts.distance} covered`);
  if (facts.busiest_day) highlights.push(`Busiest day: ${facts.busiest_day}`);
  if (facts.photo_count) highlights.push(`${facts.photo_count} photos`);
  return { headline: t.title, text: text || 'Photos and memories.', highlights: highlights.slice(0, 4), source: 'auto' };
}
async function aiSummary(ctx) {
  const { facts, photos } = ctx;
  // Up to 8 visible photos, spread across the album, as small thumbnails.
  const pick = photos.length <= 8 ? photos : Array.from({ length: 8 }, (_, i) => photos[Math.floor(i * photos.length / 8)]);
  const content = [];
  for (const [i, p] of pick.entries()) {
    try {
      const data = fs.readFileSync(path.join(PHOTO_DIR, `${p.id}_t.jpg`)).toString('base64');
      content.push({ type: 'text', text: `Photo ${i + 1}${p.taken_at ? ` (${fmtDay(p.taken_at)})` : ''}:` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
    } catch {}
  }
  content.push({ type: 'text', text: `You write the opening card of a photo slideshow. The album may be a trip, an event or any occasion.
Facts (trust these; anything null is unknown):
${JSON.stringify(facts, null, 2)}

Write in a warm, plain voice, as if from the person who took the photos. Use only the facts above and what is clearly visible in the photos. Do not invent names, people, events or details you cannot see. No clichés or exclamation marks.

Reply with only this JSON:
{"headline": "<at most 8 words>", "text": "<1 or 2 sentences, at most 40 words>", "highlights": ["<3 or 4 items, each at most 8 words>"]}` });
  const r = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: SUMMARY_MODEL, max_tokens: 400, messages: [{ role: 'user', content }] }),
    signal: AbortSignal.timeout(45000)
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message || `Summary service error ${r.status}`);
  const raw = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const out = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  const clip = (s, n) => String(s || '').trim().slice(0, n);
  return { headline: clip(out.headline, 80) || facts.album_name, text: clip(out.text, 300),
    highlights: (Array.isArray(out.highlights) ? out.highlights : []).map(h => clip(h, 80)).filter(Boolean).slice(0, 4), source: 'ai' };
}
async function generateSummary(tripId) {
  if (!db.prepare('SELECT 1 FROM trips WHERE id=?').get(tripId)) return null;
  const ctx = albumFacts(tripId);
  let summary;
  if (ANTHROPIC_API_KEY && ctx.photos.length) {
    try { summary = await aiSummary(ctx); } catch (e) { console.error('summary', e.message); }
  }
  summary = summary || autoSummary(ctx);
  summary.at = Date.now();
  // An owner's edit always wins over a background rewrite.
  db.prepare('UPDATE trips SET summary=? WHERE id=? AND summary_edited=0').run(JSON.stringify(summary), tripId);
  return summary;
}
// Photos arrive in batches, so wait for a quiet moment before writing the summary.
const summaryTimers = new Map();
function scheduleSummary(tripId, ms = 15000) {
  clearTimeout(summaryTimers.get(tripId));
  summaryTimers.set(tripId, setTimeout(() => { summaryTimers.delete(tripId); generateSummary(tripId).catch(() => {}); }, ms));
}
const summaryOf = t => t.summary ? JSON.parse(t.summary) : null;
app.put('/api/trips/:id/summary', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const clip = (s, n) => String(s || '').trim().slice(0, n);
  const summary = { headline: clip(req.body.headline, 80), text: clip(req.body.text, 400),
    highlights: (Array.isArray(req.body.highlights) ? req.body.highlights : []).map(h => clip(h, 80)).filter(Boolean).slice(0, 6), source: 'edited', at: Date.now() };
  db.prepare('UPDATE trips SET summary=?, summary_edited=1 WHERE id=?').run(JSON.stringify(summary), t.id);
  res.json(summary);
});
// Rewrite it now (replaces any edits).
app.post('/api/trips/:id/summary', requireUser, async (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  if (limited('summary', currentUser(req).id, 30, 3600e3)) return res.status(429).json({ error: 'Too many rewrites this hour. Try later.' });
  clearTimeout(summaryTimers.get(t.id));
  db.prepare('UPDATE trips SET summary_edited=0 WHERE id=?').run(t.id);
  res.json(await generateSummary(t.id));
});

// ---------- Mementos ----------
// The trip owner creates a memento by teaching the camera an object. It goes on their own shelf,
// or (gift) waits for someone to claim it with an invite link.
app.post('/api/trips/:id/mementos', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const me = currentUser(req).id, mid = id(12), gift = !!req.body.gift;
  db.prepare(`INSERT INTO keys(id,trip_id,type,label,from_name,message,created_at,owner_id,holder_id,active,invite_token,allow_album)
              VALUES(?,?,?,?,?,?,?,?,?,1,?,?)`)
    .run(mid, t.id, 'object', String(req.body.label || '').slice(0, 80), String(req.body.from_name || '').slice(0, 80),
      String(req.body.message || '').slice(0, 1000), Date.now(), me, gift ? null : me, gift ? id(24) : null, gift && req.body.allow_album ? 1 : 0);
  res.json({ id: mid });
});
// The trip owner manages every memento of their trips.
const ownedMemento = (req, mid) => { const m = mementoRow(mid); return m && m.trip_owner === currentUser(req).id ? m : null; };
// The trip owner or the current holder can add the object's photo and teach the camera more views.
const touchableMemento = (req, mid) => { const m = mementoRow(mid), u = currentUser(req).id; return m && (m.trip_owner === u || (m.holder_id === u && m.active)) ? m : null; };

app.patch('/api/mementos/:id', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  const v = f => req.body[f] !== undefined ? String(req.body[f]).slice(0, f === 'message' ? 1000 : 80) : m[f];
  db.prepare('UPDATE keys SET label=?, from_name=?, message=? WHERE id=?').run(v('label'), v('from_name'), v('message'), m.id);
  res.json({ ok: true });
});
app.delete('/api/mementos/:id', requireUser, (req, res) => {
  if (!ownedMemento(req, req.params.id)) return res.status(404).json({ error: 'Not found' });
  removeMemento(req.params.id);
  res.json({ ok: true });
});
// Invite someone to claim it. A new invite replaces any old link.
app.post('/api/mementos/:id/invite', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  if (m.holder_id && m.holder_id !== currentUser(req).id) return res.status(400).json({ error: 'Someone already has this memento. Remove their access first.' });
  const token = id(24);
  db.prepare('UPDATE keys SET invite_token=?, active=1 WHERE id=?').run(token, m.id);
  res.json({ path: `/claim/${token}` });
});
app.delete('/api/mementos/:id/invite', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE keys SET invite_token=NULL WHERE id=?').run(m.id);
  res.json({ ok: true });
});
// Remove or restore the holder's access to the photos. Removing also cancels any open invite.
app.post('/api/mementos/:id/access', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  if (req.body.active) db.prepare('UPDATE keys SET active=1 WHERE id=?').run(m.id);
  else db.prepare('UPDATE keys SET active=0, invite_token=NULL WHERE id=?').run(m.id);
  res.json({ ok: true });
});
// Take it back entirely: off their shelf, back to unassigned, so it can be re-gifted.
app.post('/api/mementos/:id/reclaim', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(m.id);
  db.prepare("UPDATE keys SET holder_id=?, active=1, invite_token=NULL, claimed_at=NULL, visibility='private', home=NULL, share_until=NULL WHERE id=?").run(currentUser(req).id, m.id);
  db.prepare('DELETE FROM guest_passes WHERE key_id=?').run(m.id);
  res.json({ ok: true });
});
app.post('/api/mementos/:id/embeddings', requireUser, (req, res) => {
  const m = touchableMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  const vecs = Array.isArray(req.body.vectors) ? req.body.vectors.filter(v => Array.isArray(v) && v.length >= 64 && v.length <= 2048).slice(0, 40) : [];
  if (!vecs.length) return res.status(400).json({ error: 'No images captured.' });
  const round = v => v.map(x => Math.round(x * 1e4) / 1e4);
  // "Teach more" adds views (for example, in the recipient's own lighting), keeping the newest 40 taught views.
  // "Retrain from scratch" (replace) starts over and also forgets everything learned while scanning.
  const prior = req.body.replace ? [] : JSON.parse(m.embeddings || '[]');
  db.prepare('UPDATE keys SET embeddings=? WHERE id=?').run(JSON.stringify([...prior, ...vecs.map(round)].slice(-TAUGHT_MAX)), m.id);
  if (req.body.replace) db.prepare('UPDATE keys SET learned=NULL WHERE id=?').run(m.id);
  res.json({ ok: true });
});

// Learning while scanning. Taught views are never touched; learned views live in their own pool of up to 30.
// Confirmed near misses ("Yes, that's it") take priority: confident auto-matches fill the rest and are dropped first.
const TAUGHT_MAX = 40, LEARNED_MAX = 30;
const dot = (a, b) => { let x = 0; for (let i = 0; i < a.length; i++) x += a[i] * b[i]; return x; };
app.post('/api/mementos/:id/learn', requireUser, (req, res) => {
  const u = currentUser(req), m = mementoRow(req.params.id);
  // Only the person whose shelf it's on teaches it by scanning, so guests can't skew someone else's memento.
  if (!m || m.holder_id !== u.id || !m.active || !m.embeddings) return res.status(404).json({ error: 'Not found' });
  if (limited('learn', u.id, 120, 3600e3)) return res.status(429).json({ error: 'Too many updates; try later.' });
  const kind = req.body.kind === 'confirm' ? 'confirm' : 'auto';
  const taught = JSON.parse(m.embeddings);
  const v = req.body.vector;
  if (!Array.isArray(v) || v.length !== taught[0]?.length || !v.every(Number.isFinite)) return res.status(400).json({ error: 'Bad view.' });
  const n = Math.hypot(...v) || 1, vec = v.map(x => Math.round(x / n * 1e4) / 1e4);
  let pool = JSON.parse(m.learned || '[]');
  // Skip a view that's nearly identical to one we already have: it adds nothing.
  // A confirmed view can upgrade a matching auto one, so it's protected from being dropped.
  const twin = pool.find(p => dot(p.v, vec) > 0.97);
  if (twin) { if (kind === 'confirm' && twin.k !== 'confirm') { twin.k = 'confirm'; twin.t = Date.now(); } }
  else if (kind === 'confirm' || !taught.some(t => dot(t, vec) > 0.97)) pool.push({ v: vec, k: kind, t: Date.now() });
  while (pool.length > LEARNED_MAX) {
    const autos = pool.filter(p => p.k === 'auto');
    const drop = (autos.length ? autos : pool).reduce((a, b) => (b.t < a.t ? b : a));
    pool = pool.filter(p => p !== drop);
  }
  db.prepare('UPDATE keys SET learned=? WHERE id=?').run(JSON.stringify(pool), m.id);
  res.json({ ok: true, learned: pool.length });
});
app.post('/api/mementos/:id/photo', requireUser, upload.single('photo'), async (req, res) => {
  const m = touchableMemento(req, req.params.id);
  if (!m || !req.file) { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); return res.status(400).json({ error: 'No photo.' }); }
  try {
    await sharp(req.file.path, { failOn: 'none' }).rotate().resize(800, 800, { fit: 'cover' }).jpeg({ quality: 80 }).toFile(path.join(PHOTO_DIR, `m_${m.id}.jpg`));
    db.prepare('UPDATE keys SET photo=? WHERE id=?').run(Date.now(), m.id);
    res.json({ ok: true });
  } catch { res.status(400).json({ error: "Couldn't read that photo." }); }
  finally { fs.rm(req.file.path, { force: true }, () => {}); }
});
// The object's own picture: for the trip owner, the holder, or someone looking at a live invite for it.
app.get('/memento/:file', (req, res) => {
  const mm = /^m_([a-z0-9]{8,12})\.jpg$/.exec(req.params.file);
  if (!mm) return res.sendStatus(404);
  const m = mementoRow(mm[1]), u = currentUser(req);
  const ok = m && ((u && (m.trip_owner === u.id || m.holder_id === u.id)) || (m.invite_token && safeEq(String(req.query.t || ''), m.invite_token)));
  if (!ok) return res.sendStatus(404);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(path.join(PHOTO_DIR, req.params.file), err => err && !res.headersSent && res.sendStatus(404));
});

// What the holder (or the owner, previewing) sees when a memento is opened.
app.get('/api/mementos/:id/view', requireUser, (req, res) => {
  const m = mementoRow(req.params.id), u = currentUser(req);
  if (!m) return res.status(404).json({ error: 'This memento no longer exists.' });
  const owner = m.trip_owner === u.id, guest = !owner && m.holder_id !== u.id;
  if (guest && !hasGuestPass(u.id, m.id)) return res.status(404).json({ error: "This memento isn't on your shelf. To see it, scan it while its owner is sharing it with you." });
  if (!owner && !m.active) return res.status(403).json({ error: 'The owner has removed access to these photos.' });
  const t = tripOut(db.prepare('SELECT * FROM trips WHERE id=?').get(m.trip_id));
  const all = owner && req.query.all === '1';
  logEvent(u.id, 'open');
  res.json({
    title: t.title, subtitle: t.subtitle, recap: viewRecap(t), summary: summaryOf(t),
    can_download: owner || (!guest && !!m.active && !!m.allow_download),
    photos: viewPhotos(t, all),
    memento: { id: m.id, label: m.label, from_name: m.from_name, message: guest ? '' : m.message, can_reply: !owner && !guest,
      shared_by: guest ? db.prepare('SELECT name FROM users WHERE id=?').get(m.holder_id)?.name : null }
  });
});
// The owner can preview the trip without a memento.
app.get('/api/trips/:id/view', requireUser, (req, res) => {
  const t = tripOut(myTrip(req, req.params.id));
  if (!t) return res.status(404).json({ error: 'Not found' });
  const all = req.query.all === '1';
  res.json({ title: t.title, subtitle: t.subtitle, recap: viewRecap(t), summary: summaryOf(t), can_download: true, photos: viewPhotos(t, all) });
});
app.post('/api/mementos/:id/reply', requireUser, (req, res) => {
  const m = mementoRow(req.params.id), u = currentUser(req);
  const text = String(req.body.text || '').trim().slice(0, 600);
  if (!m || m.holder_id !== u.id || !m.active) return res.status(404).json({ error: 'Not found' });
  if (!text) return res.status(400).json({ error: 'Write a message first.' });
  if (limited('reply', u.id, 20, 3600e3)) return res.status(429).json({ error: 'Too many notes; try later.' });
  db.prepare('INSERT INTO replies(key_id,name,text,created_at,user_id) VALUES(?,?,?,?,?)').run(m.id, u.name, text, Date.now(), u.id);
  res.json({ ok: true });
});

// ---------- Claiming a gift ----------
app.get('/api/invites/:token', (req, res) => {
  if (limited('invite', req.ip, 60, 600e3)) return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
  const m = db.prepare('SELECT k.*, u.name AS owner_name FROM keys k JOIN trips t ON t.id=k.trip_id JOIN users u ON u.id=t.owner_id WHERE k.invite_token=?').get(req.params.token);
  if (!m) return res.status(404).json({ error: 'This invite has been used or cancelled. Ask the person who sent it for a new one.' });
  res.json({ label: m.label, from_name: m.from_name || m.owner_name, owner_name: m.owner_name,
    photo: m.photo ? `/memento/m_${m.id}.jpg?v=${m.photo}&t=${m.invite_token}` : null });
});
app.post('/api/invites/:token/claim', requireUser, (req, res) => {
  const u = currentUser(req);
  const m = db.prepare('SELECT k.*, t.owner_id AS trip_owner FROM keys k JOIN trips t ON t.id=k.trip_id WHERE k.invite_token=?').get(req.params.token);
  if (!m) return res.status(404).json({ error: 'This invite has been used or cancelled.' });
  if (m.trip_owner === u.id) return res.status(400).json({ error: "This is your own invite. Send the link to the person you're giving the memento to." });
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(m.id);
  db.prepare("UPDATE keys SET holder_id=?, invite_token=NULL, active=1, claimed_at=?, visibility='private', home=NULL, share_until=NULL WHERE id=?").run(u.id, Date.now(), m.id);
  db.prepare('DELETE FROM guest_passes WHERE key_id=?').run(m.id);
  res.json({ id: m.id });
});

// ---------- Shelf and groups (each person's own) ----------
app.get('/api/shelf', requireUser, (req, res) => {
  const u = currentUser(req);
  const mementos = db.prepare(`
    SELECT k.id, k.label, k.from_name, k.photo, k.active, k.allow_download, k.created_at, k.visibility, k.share_until, k.embeddings IS NOT NULL AS enrolled,
           COALESCE(json_array_length(k.embeddings), 0) AS taught, COALESCE(json_array_length(k.learned), 0) AS learned,
           t.id AS trip_id, t.title AS trip, t.recap, t.cover_photo, t.owner_id, o.name AS owner_name
    FROM keys k JOIN trips t ON t.id=k.trip_id JOIN users o ON o.id=t.owner_id
    WHERE k.holder_id=? ORDER BY COALESCE(k.claimed_at, k.created_at) DESC`).all(u.id).map(m => {
    const recap = JSON.parse(m.recap || '{}'), mine = m.owner_id === u.id;
    const cover = m.active ? (m.cover_photo && db.prepare('SELECT guest_safe FROM photos WHERE id=?').get(m.cover_photo)?.guest_safe ? m.cover_photo : firstPhoto(m.trip_id)) : null;
    return { id: m.id, label: m.label, from_name: m.from_name, active: !!m.active, enrolled: !!m.enrolled, taught: m.taught, learned: m.learned, mine, visibility: m.visibility || 'private',
      sharing_until: m.visibility === 'travel' && m.share_until > Date.now() ? m.share_until : null,
      download: mine ? `/api/trips/${m.trip_id}/download` : m.active && m.allow_download ? `/api/mementos/${m.id}/download` : null,
      trip_id: mine ? m.trip_id : null, trip: m.trip, from: mine ? null : (m.from_name || m.owner_name), start: recap.start || null,
      photo: m.photo ? `/memento/m_${m.id}.jpg?v=${m.photo}` : null, cover: cover ? `/media/${cover}_t.jpg` : null,
      groups: db.prepare('SELECT gm.group_id FROM group_members gm JOIN groups g ON g.id=gm.group_id WHERE gm.key_id=? AND g.user_id=?').all(m.id, u.id).map(g => g.group_id) };
  });
  const groups = db.prepare(`SELECT g.id, g.name, COUNT(k.id) AS count FROM groups g
    LEFT JOIN group_members gm ON gm.group_id=g.id LEFT JOIN keys k ON k.id=gm.key_id AND k.holder_id=?
    WHERE g.user_id=? GROUP BY g.id ORDER BY g.name COLLATE NOCASE`).all(u.id, u.id);
  res.json({ mementos, groups });
});
const myGroup = (req, gid) => db.prepare('SELECT * FROM groups WHERE id=? AND user_id=?').get(gid, currentUser(req).id);
const heldIds = (req, ids) => (Array.isArray(ids) ? ids : []).map(String).filter(k => db.prepare('SELECT 1 FROM keys WHERE id=? AND holder_id=?').get(k, currentUser(req).id));
app.post('/api/groups', requireUser, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'Name the group.' });
  const gid = id(8);
  db.prepare('INSERT INTO groups(id,name,created_at,user_id) VALUES(?,?,?,?)').run(gid, name, Date.now(), currentUser(req).id);
  for (const k of heldIds(req, req.body.key_ids)) db.prepare('INSERT OR IGNORE INTO group_members(group_id,key_id) VALUES(?,?)').run(gid, k);
  res.json({ id: gid });
});
app.patch('/api/groups/:id', requireUser, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'Name the group.' });
  if (!myGroup(req, req.params.id)) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE groups SET name=? WHERE id=?').run(name, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/groups/:id', requireUser, (req, res) => {
  if (!myGroup(req, req.params.id)) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM group_members WHERE group_id=?').run(req.params.id);
  db.prepare('DELETE FROM groups WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
app.post('/api/groups/:id/members', requireUser, (req, res) => {
  if (!myGroup(req, req.params.id)) return res.status(404).json({ error: 'Not found' });
  const stmt = req.body.remove ? db.prepare('DELETE FROM group_members WHERE group_id=? AND key_id=?') : db.prepare('INSERT OR IGNORE INTO group_members(group_id,key_id) VALUES(?,?)');
  for (const k of heldIds(req, req.body.key_ids)) stmt.run(req.params.id, k);
  res.json({ ok: true });
});
app.put('/api/mementos/:id/groups', requireUser, (req, res) => {
  const [mid] = heldIds(req, [req.params.id]);
  if (!mid) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM group_members WHERE key_id=? AND group_id IN (SELECT id FROM groups WHERE user_id=?)').run(mid, currentUser(req).id);
  for (const g of (Array.isArray(req.body.group_ids) ? req.body.group_ids : [])) if (myGroup(req, String(g))) db.prepare('INSERT OR IGNORE INTO group_members(group_id,key_id) VALUES(?,?)').run(String(g), mid);
  res.json({ ok: true });
});

// ---------- Scanning: my own mementos, plus ones shared with guests at the home I'm standing in ----------
app.get('/api/objects', requireUser, (req, res) => {
  const u = currentUser(req), home = u.home ? JSON.parse(u.home) : null;
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  const here = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  const distance = home && here ? hav(home, here) : null;
  const rows = db.prepare(`SELECT k.id, k.label, k.embeddings, k.learned, t.title FROM keys k JOIN trips t ON t.id=k.trip_id
    WHERE k.holder_id=? AND k.active=1 AND k.embeddings IS NOT NULL`).all(u.id);
  const objects = rows.map(r => ({ id: r.id, label: r.label, trip: r.title, vectors: [...JSON.parse(r.embeddings), ...JSON.parse(r.learned || '[]').map(p => p.v)], mine: true }));
  // Guests get only what's needed to match: no names or titles until a scan succeeds on the spot.
  let nearby = 0;
  if (here && !limited('nearby', u.id, 60, 600e3)) {
    for (const k of db.prepare(`SELECT k.id, k.embeddings, k.learned, k.home, k.visibility FROM keys k WHERE ${SHAREABLE} AND k.embeddings IS NOT NULL AND k.holder_id IS NOT NULL AND k.holder_id<>?`).all(Date.now(), u.id)) {
      if (hav(JSON.parse(k.home), here) <= shareRadius(k)) {
        objects.push({ id: k.id, label: 'A memento here', trip: k.visibility === 'travel' ? 'Shared by someone nearby' : 'Shared by your host', vectors: [...JSON.parse(k.embeddings), ...JSON.parse(k.learned || '[]').map(p => p.v)], mine: false });
        nearby++;
      }
    }
  }
  res.json({ home, distance_km: distance, near_home: distance == null ? null : distance < 1, located: !!here, nearby, objects });
});
// A guest's successful scan, checked again on the server: the memento must be shared with guests and the phone at its home.
app.post('/api/mementos/:id/pass', requireUser, (req, res) => {
  const u = currentUser(req), m = mementoRow(req.params.id);
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (m && (m.holder_id === u.id || m.trip_owner === u.id)) return res.json({ ok: true, own: true });
  if (limited('pass', u.id, 30, 600e3)) return res.status(429).json({ error: 'Too many scans. Try again shortly.' });
  if (!shareableNow(m) || !Number.isFinite(lat) || !Number.isFinite(lng) || hav(JSON.parse(m.home), { lat, lng }) > shareRadius(m))
    return res.status(403).json({ error: "This memento isn't being shared here right now." });
  // Nearby sharing ends for everyone when the holder's window ends.
  const expires = m.visibility === 'travel' ? m.share_until : Date.now() + GUEST_PASS_MS;
  db.prepare('INSERT INTO guest_passes(user_id,key_id,expires) VALUES(?,?,?) ON CONFLICT(user_id,key_id) DO UPDATE SET expires=excluded.expires').run(u.id, m.id, expires);
  res.json({ ok: true });
});
// The person who has a memento decides who can scan it.
app.put('/api/mementos/:id/visibility', requireUser, (req, res) => {
  const u = currentUser(req), m = mementoRow(req.params.id);
  if (!m || m.holder_id !== u.id || !m.active) return res.status(404).json({ error: 'Not found' });
  if (req.body.visibility === 'home') {
    if (!u.home) return res.status(400).json({ error: 'Set your home location first, while you are at home.', needs_home: true });
    db.prepare("UPDATE keys SET visibility='home', home=?, share_until=NULL WHERE id=?").run(u.home, m.id);
  } else {
    // 'travel' starts private: nothing is shared until the holder taps Share nearby.
    db.prepare("UPDATE keys SET visibility=?, home=NULL, share_until=NULL WHERE id=?").run(req.body.visibility === 'travel' ? 'travel' : 'private', m.id);
  }
  db.prepare('DELETE FROM guest_passes WHERE key_id=?').run(m.id);
  res.json({ ok: true });
});
// Share nearby: friends within ~150 m of the holder's phone can scan it until the time runs out.
// Calling it again while sharing moves the spot to where the phone is now (the page does this as you move).
app.post('/api/mementos/:id/share', requireUser, (req, res) => {
  const u = currentUser(req), m = mementoRow(req.params.id);
  if (!m || m.holder_id !== u.id || !m.active) return res.status(404).json({ error: 'Not found' });
  if (m.visibility !== 'travel') return res.status(400).json({ error: 'Set Who can scan it to Travels with me first.' });
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'Sharing nearby needs your location.' });
  const spot = JSON.stringify({ lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4, set_at: Date.now() });
  const keepGoing = req.body.refresh && m.share_until > Date.now();
  if (req.body.refresh && !keepGoing) return res.status(409).json({ error: 'Sharing has ended.' });
  const minutes = Math.min(240, Math.max(15, Number(req.body.minutes) || 120));
  const until = keepGoing ? m.share_until : Date.now() + minutes * 60e3;
  db.prepare('UPDATE keys SET home=?, share_until=? WHERE id=?').run(spot, until, m.id);
  res.json({ ok: true, until });
});
app.delete('/api/mementos/:id/share', requireUser, (req, res) => {
  const u = currentUser(req), m = mementoRow(req.params.id);
  if (!m || m.holder_id !== u.id) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE keys SET home=NULL, share_until=NULL WHERE id=?').run(m.id);
  db.prepare('DELETE FROM guest_passes WHERE key_id=?').run(m.id);
  res.json({ ok: true });
});


// ---------- Downloads ----------
// Stored photos have their details stripped; a download puts the date (and, for the owner, the location) back.
const pad = n => String(n).padStart(2, '0');
const exifDate = ms => { const d = new Date(ms); return `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const dayStamp = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
function photoFile(p, gps) {
  const buf = fs.readFileSync(path.join(PHOTO_DIR, p.id + '.jpg'));
  const zeroth = { [piexif.ImageIFD.Software]: 'Memento' }, exif = {}, g = {};
  if (p.taken_at) { const d = exifDate(p.taken_at); zeroth[piexif.ImageIFD.DateTime] = d; exif[piexif.ExifIFD.DateTimeOriginal] = d; exif[piexif.ExifIFD.DateTimeDigitized] = d; }
  if (gps && p.lat != null && p.lng != null) {
    g[piexif.GPSIFD.GPSLatitudeRef] = p.lat < 0 ? 'S' : 'N'; g[piexif.GPSIFD.GPSLatitude] = piexif.GPSHelper.degToDmsRational(Math.abs(p.lat));
    g[piexif.GPSIFD.GPSLongitudeRef] = p.lng < 0 ? 'W' : 'E'; g[piexif.GPSIFD.GPSLongitude] = piexif.GPSHelper.degToDmsRational(Math.abs(p.lng));
  }
  try { return Buffer.from(piexif.insert(piexif.dump({ '0th': zeroth, Exif: exif, GPS: g }), buf.toString('binary')), 'binary'); }
  catch { return buf; }
}
const safeName = s => String(s || '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Album';
const attachment = (res, name) => res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
const photoName = (title, p, i) => `${safeName(title)} ${p.taken_at ? dayStamp(p.taken_at) + ' ' : ''}${String(i + 1).padStart(3, '0')}.jpg`;
const zipOut = (res, name) => {
  const zip = archiver('zip', { store: true });   // photos are already compressed
  res.setHeader('Content-Type', 'application/zip'); attachment(res, name);
  zip.on('error', e => { console.error('zip', e.message); res.destroy(); });
  zip.pipe(res); return zip;
};
function addAlbum(zip, t, acc, folder = '') {
  const photos = tripPhotos(t.id, !acc.all);
  photos.forEach((p, i) => { try { zip.append(photoFile(p, acc.gps), { name: folder + photoName(t.title, p, i), date: new Date(p.taken_at || Date.now()) }); } catch {} });
  return photos;
}

app.get('/api/photos/:id/download', requireUser, (req, res) => {
  const u = currentUser(req), p = db.prepare('SELECT * FROM photos WHERE id=?').get(req.params.id);
  const acc = p && downloadAccess(u, p.trip_id);
  if (!acc || (!acc.all && !p.guest_safe)) return res.status(404).json({ error: 'Not found' });
  if (limited('dl', u.id, 600, 3600e3)) return res.status(429).json({ error: 'Too many downloads; try again later.' });
  const t = db.prepare('SELECT title FROM trips WHERE id=?').get(p.trip_id);
  const i = tripPhotos(p.trip_id, !acc.all).findIndex(x => x.id === p.id);
  res.setHeader('Content-Type', 'image/jpeg'); attachment(res, photoName(t.title, p, Math.max(0, i)));
  res.send(photoFile(p, acc.gps));
});
function sendAlbumZip(req, res, tripId) {
  const u = currentUser(req), acc = downloadAccess(u, tripId);
  const t = acc && db.prepare('SELECT * FROM trips WHERE id=?').get(tripId);
  if (!t) return res.status(404).json({ error: 'Not found' });
  if (limited('zip', u.id, 30, 3600e3)) return res.status(429).json({ error: 'Too many downloads; try again later.' });
  logEvent(u.id, 'download');
  const zip = zipOut(res, `${safeName(t.title)}.zip`);
  addAlbum(zip, t, acc); zip.finalize();
}
app.get('/api/trips/:id/download', requireUser, (req, res) => sendAlbumZip(req, res, req.params.id));
app.get('/api/mementos/:id/download', requireUser, (req, res) => {
  const m = mementoRow(req.params.id);
  if (!m || (m.holder_id !== currentUser(req).id && m.trip_owner !== currentUser(req).id)) return res.status(404).json({ error: 'Not found' });
  sendAlbumZip(req, res, m.trip_id);
});
// Everything you made: one folder per album, the memento pictures, and a file listing titles, summaries and mementos.
app.get('/api/export', requireUser, (req, res) => {
  const u = currentUser(req);
  if (limited('export', u.id, 5, 3600e3)) return res.status(429).json({ error: 'You can export a few times an hour. Try again later.' });
  logEvent(u.id, 'export');
  const zip = zipOut(res, `Memento export ${dayStamp(Date.now())}.zip`);
  const used = new Set(), out = { exported_at: new Date().toISOString(), account: { name: u.name, email: u.email }, albums: [] };
  for (const t of db.prepare('SELECT * FROM trips WHERE owner_id=? ORDER BY created_at').all(u.id)) {
    let folder = safeName(t.title), n = 2; while (used.has(folder.toLowerCase())) folder = `${safeName(t.title)} ${n++}`; used.add(folder.toLowerCase());
    const photos = addAlbum(zip, t, { all: true, gps: true }, folder + '/');
    const mementos = db.prepare('SELECT k.*, h.name AS holder FROM keys k LEFT JOIN users h ON h.id=k.holder_id WHERE k.trip_id=?').all(t.id);
    for (const k of mementos) if (k.photo) { try { zip.append(fs.readFileSync(path.join(PHOTO_DIR, `m_${k.id}.jpg`)), { name: `${folder}/Mementos/${safeName(k.label || 'Memento')} ${k.id.slice(0, 4)}.jpg` }); } catch {} }
    out.albums.push({ folder, title: t.title, subtitle: t.subtitle, created: new Date(t.created_at).toISOString(), summary: (s => s && { headline: s.headline, text: s.text })(summaryOf(t)),
      photos: photos.map((p, i) => ({ file: photoName(t.title, p, i), taken: p.taken_at ? exifDate(p.taken_at).replace(/^(\d+):(\d+):/, '$1-$2-') : null, lat: p.lat, lng: p.lng, shown_to_recipients: !!p.guest_safe, note: p.note || null, note_in_slideshow: !!(p.note && p.note_show) })),
      mementos: mementos.map(k => ({ label: k.label, from: k.from_name, message: k.message, on_shelf_of: k.holder || null })) });
  }
  zip.append(JSON.stringify(out, null, 2), { name: 'memento-export.json' });
  zip.finalize();
});
// The owner decides whether a recipient may keep the album in their Albums.
app.put('/api/mementos/:id/album', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE keys SET allow_album=? WHERE id=?').run(req.body.allow ? 1 : 0, m.id);
  res.json({ ok: true });
});
// The owner decides whether a recipient may save the album's photos.
app.put('/api/mementos/:id/download', requireUser, (req, res) => {
  const m = ownedMemento(req, req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE keys SET allow_download=? WHERE id=?').run(req.body.allow ? 1 : 0, m.id);
  res.json({ ok: true });
});

// ---------- Route switch and places added by hand ----------
app.put('/api/trips/:id/route', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE trips SET show_route=? WHERE id=?').run(req.body.show ? 1 : 0, t.id);
  res.json({ ok: true });
});
// Optional start and end cities for the route. Only a city name and its centre are kept, never an address.
const cityOf = v => {
  if (!v) return null;
  const lat = Number(v.lat), lng = Number(v.lng), name = String(v.name || '').trim().slice(0, 80);
  if (!name || !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return undefined;
  return { name, lat: Math.round(lat * 100) / 100, lng: Math.round(lng * 100) / 100 };
};
app.put('/api/trips/:id/ends', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const out = {};
  for (const k of ['start', 'end']) if (k in req.body) {
    const c = cityOf(req.body[k]);
    if (c === undefined) return res.status(400).json({ error: 'Pick a city from the list.' });
    out[k] = c;
  }
  if ('itinerary' in req.body) {
    const v = req.body.itinerary || {}, mode = m => (MODES.includes(m) ? m : null);
    const list = arr => { const o = []; for (const x of (Array.isArray(arr) ? arr : []).slice(0, 8)) { const c = cityOf(x); if (!c) return null; o.push({ ...c, by: mode(x.by) }); } return o; };
    const it = { out: list(v.out), back: list(v.back), arrive_by: mode(v.arrive_by), home_by: mode(v.home_by) };
    if (!it.out || !it.back) return res.status(400).json({ error: 'Pick each stop from the list.' });
    db.prepare('UPDATE trips SET itinerary=? WHERE id=?').run(JSON.stringify(it), t.id);
  }
  if ('start' in out) db.prepare('UPDATE trips SET start_place=? WHERE id=?').run(out.start ? JSON.stringify(out.start) : null, t.id);
  if ('end' in out) db.prepare('UPDATE trips SET end_place=? WHERE id=?').run(out.end ? JSON.stringify(out.end) : null, t.id);
  refreshRecap(t.id).catch(e => console.error('recap', e.message));
  res.json({ ok: true });
});
// Search for a place by name (OpenStreetMap). Shares the one-request-a-second limit with place names.
// With cities=1, only cities, towns and villages come back.
const searchCache = new Map();
app.get('/api/places', requireUser, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 2) return res.json({ places: [] });
  if (limited('places', currentUser(req).id, 40, 600e3)) return res.status(429).json({ error: 'Too many searches. Wait a minute and try again.' });
  const cities = req.query.cities === '1';
  const key = (cities ? 'c:' : '') + q.toLowerCase();
  if (searchCache.has(key)) return res.json({ places: searchCache.get(key) });
  const wait = 1100 - (Date.now() - lastGeo); if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastGeo = Date.now();
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6${cities ? '&featureType=settlement&addressdetails=1' : ''}&q=${encodeURIComponent(q)}`,
      { headers: { 'User-Agent': `Memento/0.1 (${CONTACT_EMAIL})`, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const places = (Array.isArray(j) ? j : []).map(x => {
      if (cities) {
        const a = x.address || {}, city = a.city || a.town || a.village || a.municipality || x.name;
        return { name: city, detail: [a.state, a.country].filter(Boolean).join(', '), lat: Number(Number(x.lat).toFixed(2)), lng: Number(Number(x.lon).toFixed(2)) };
      }
      const parts = String(x.display_name || '').split(',').map(s => s.trim());
      return { name: x.name || parts[0], detail: parts.slice(1).filter((v, i, a) => a.indexOf(v) === i).slice(-3).join(', '), lat: Number(Number(x.lat).toFixed(5)), lng: Number(Number(x.lon).toFixed(5)) };
    }).filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    if (searchCache.size > 2000) searchCache.clear();
    searchCache.set(key, places);
    res.json({ places });
  } catch { res.status(502).json({ error: "Place search isn't answering right now. Try again in a moment." }); }
});
// Put a place on one or more photos (or take a hand-added place off).
app.post('/api/trips/:id/locate', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const ids = (Array.isArray(req.body.photo_ids) ? req.body.photo_ids : []).map(String).slice(0, 2000);
  const mine = new Set(db.prepare('SELECT id FROM photos WHERE trip_id=?').all(t.id).map(p => p.id));
  const target = ids.filter(i => mine.has(i));
  if (!target.length) return res.status(400).json({ error: 'Pick at least one photo.' });
  if (req.body.clear) {
    const st = db.prepare('UPDATE photos SET lat=NULL, lng=NULL, place=NULL, loc_manual=0 WHERE id=? AND loc_manual=1');
    db.transaction(() => target.forEach(i => st.run(i)))();
  } else {
    const lat = Number(req.body.lat), lng = Number(req.body.lng);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return res.status(400).json({ error: 'Pick a place from the list.' });
    const place = String(req.body.place || '').trim().slice(0, 120) || null;
    const st = db.prepare('UPDATE photos SET lat=?, lng=?, place=?, loc_manual=1 WHERE id=?');
    db.transaction(() => target.forEach(i => st.run(Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5, place, i)))();
  }
  refreshRecap(t.id).catch(e => console.error('recap', e.message));
  res.json({ ok: true, updated: target.length });
});

// ---------- Support access: a customer opens one album to support for 7 days ----------
const logAdmin = (adminId, action, targetId = null, detail = '') =>
  db.prepare('INSERT INTO admin_log(t,admin_id,action,target_id,detail) VALUES(?,?,?,?,?)').run(Date.now(), adminId, action, targetId, String(detail).slice(0, 300));
app.post('/api/trips/:id/support', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const expires = Date.now() + 7 * 864e5;
  db.prepare('INSERT INTO support_grants(trip_id,expires,granted_at) VALUES(?,?,?) ON CONFLICT(trip_id) DO UPDATE SET expires=excluded.expires, granted_at=excluded.granted_at').run(t.id, expires, Date.now());
  logAdmin(null, 'Customer let support see an album', currentUser(req).id, `"${t.title}" for 7 days`);
  res.json({ support_until: expires });
});
app.delete('/api/trips/:id/support', requireUser, (req, res) => {
  const t = myTrip(req, req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM support_grants WHERE trip_id=?').run(t.id);
  logAdmin(null, 'Customer ended support access', currentUser(req).id, `"${t.title}"`);
  res.json({ ok: true });
});

// ---------- Password reset links (made by support until reset emails exist) ----------
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
app.post('/api/reset', (req, res) => {
  if (limited('reset', req.ip, 10, 3600e3)) return res.status(429).json({ error: 'Too many attempts. Try later.' });
  const pw = String(req.body.password || '');
  const u = db.prepare('SELECT id FROM users WHERE reset_hash=? AND reset_expires>?').get(tokenHash(req.body.token || ''), Date.now());
  if (!u) return res.status(400).json({ error: 'This link has expired or was already used. Ask support for a new one.' });
  if (pw.length < 10) return res.status(400).json({ error: 'Use a password of at least 10 characters.' });
  db.prepare('UPDATE users SET pass=?, reset_hash=NULL, reset_expires=NULL WHERE id=?').run(hashPassword(pw), u.id);
  logAdmin(null, 'Customer reset their password', u.id);
  startSession(req, res, u.id);
  res.json({ ok: true });
});

// ---------- Admin (every route checks admin rights; the mode switch only changes what the page shows) ----------
// Launch tiers. Free = no plan (viewing gifts and shared albums).
const PLAN_DEFAULTS = {
  base: { name: 'Base', price: 1.99, photos: 20000, video_min: 30 },
  standard: { name: 'Standard', price: 4.99, photos: 50000, video_min: 180 },
  pro: { name: 'Pro', price: 7.99, photos: 50000, video_min: 600 },
  proplus: { name: 'Pro Plus', price: 19.99, photos: 50000, video_min: 900, high_res: true }
};
const planName = k => (k && PLAN_DEFAULTS[k]?.name) || 'Free';
// End free months that have run out: back to the plan (and billing) the account had before.
function endFreeMonths() {
  for (const u of db.prepare('SELECT id, email, plan, plan_prev, plan_prev_paid FROM users WHERE plan_until IS NOT NULL AND plan_until<=?').all(Date.now())) {
    db.prepare('UPDATE users SET plan=?, plan_paid=?, plan_until=NULL, plan_prev=NULL, plan_prev_paid=0 WHERE id=?').run(u.plan_prev, u.plan_prev_paid ? 1 : 0, u.id);
    logAdmin(null, 'Free months ended', u.id, `${planName(u.plan)} → ${planName(u.plan_prev)}${u.plan_prev_paid ? ' (billing resumes)' : ''}`);
  }
}
setInterval(() => { try { endFreeMonths(); } catch (e) { console.error('plans', e.message); } }, 10 * 60e3).unref();
const RATE_DEFAULTS = { storage_gb_month: 0.015, storage_copies: 2, hosting_month: 7, other_month: 0, store_fee_pct: 15 };
const adminRates = () => ({ ...RATE_DEFAULTS, ...(getSetting('admin_rates') || {}) });
const adminPlans = () => { const p = getSetting('admin_plans') || {}; return Object.fromEntries(Object.entries(PLAN_DEFAULTS).map(([k, v]) => [k, { ...v, ...(p[k] || {}) }])); };
const GB = 1024 ** 3;
const userBytes = () => db.prepare('SELECT t.owner_id AS uid, SUM(COALESCE(p.bytes,0)+COALESCE(p.thumb_bytes,0)) AS b FROM photos p JOIN trips t ON t.id=p.trip_id GROUP BY t.owner_id').all();
const admin = (req) => currentUser(req);

app.get('/api/admin/stats', requireUser, requireAdmin, (req, res) => {
  endFreeMonths();
  const now = Date.now(), D = 864e5, one = (q, ...a) => Object.values(db.prepare(q).get(...a))[0] || 0;
  const users = {
    total: one('SELECT COUNT(*) FROM users'), new_7: one('SELECT COUNT(*) FROM users WHERE created_at>?', now - 7 * D), new_30: one('SELECT COUNT(*) FROM users WHERE created_at>?', now - 30 * D),
    active_7: one('SELECT COUNT(*) FROM users WHERE last_seen>?', now - 7 * D), active_30: one('SELECT COUNT(*) FROM users WHERE last_seen>?', now - 30 * D),
    suspended: one('SELECT COUNT(*) FROM users WHERE suspended=1')
  };
  // Day buckets for the last 30 days, oldest first (UTC days).
  const days = [...Array(30)].map((_, i) => new Date(now - (29 - i) * D).toISOString().slice(0, 10));
  const byDay = rows => { const m = Object.fromEntries(rows.map(r => [r.d, r.n])); return days.map(d => m[d] || 0); };
  const signups = byDay(db.prepare("SELECT date(created_at/1000,'unixepoch') d, COUNT(*) n FROM users WHERE created_at>? GROUP BY d").all(now - 31 * D));
  const opens = byDay(db.prepare("SELECT date(t/1000,'unixepoch') d, SUM(n) n FROM events WHERE type='open' AND t>? GROUP BY d").all(now - 31 * D));
  const content = {
    albums: one('SELECT COUNT(*) FROM trips'), photos: one("SELECT COUNT(*) FROM photos WHERE kind!='video'"), videos: one("SELECT COUNT(*) FROM photos WHERE kind='video'"),
    mementos: one('SELECT COUNT(*) FROM keys'), gifts_claimed: one('SELECT COUNT(*) FROM keys k JOIN trips t ON t.id=k.trip_id WHERE k.holder_id IS NOT NULL AND k.holder_id!=t.owner_id'),
    invites_open: one('SELECT COUNT(*) FROM keys WHERE invite_token IS NOT NULL'),
    opens_7: one("SELECT SUM(n) FROM events WHERE type='open' AND t>?", now - 7 * D), uploads_30: one("SELECT SUM(n) FROM events WHERE type='upload' AND t>?", now - 30 * D),
    downloads_30: one("SELECT COUNT(*) FROM events WHERE type IN ('download','export') AND t>?", now - 30 * D)
  };
  const mementoPics = fs.readdirSync(PHOTO_DIR).filter(f => f.startsWith('m_')).reduce((a, f) => a + fileSize(f), 0);
  const dbBytes = ['memento.db', 'memento.db-wal'].reduce((a, f) => { try { return a + fs.statSync(path.join(DATA_DIR, f)).size; } catch { return a; } }, 0);
  const storage = {
    photos: one("SELECT SUM(bytes) FROM photos WHERE kind!='video'"), thumbnails: one('SELECT SUM(thumb_bytes) FROM photos'),
    videos: one("SELECT SUM(bytes) FROM photos WHERE kind='video'"), memento_pictures: mementoPics, database: dbBytes
  };
  storage.total = Object.values(storage).reduce((a, b) => a + b, 0);
  const per = userBytes(), all = Object.fromEntries(per.map(r => [r.uid, r.b]));
  const list = db.prepare('SELECT id FROM users').all().map(u => all[u.id] || 0).sort((a, b) => a - b);
  const median = list.length ? (list.length % 2 ? list[(list.length - 1) / 2] : (list[list.length / 2 - 1] + list[list.length / 2]) / 2) : 0;
  const top = per.sort((a, b) => b.b - a.b).slice(0, 10).map(r => { const u = db.prepare('SELECT id, name, email FROM users WHERE id=?').get(r.uid); return u && { ...u, bytes: r.b }; }).filter(Boolean);
  const n = Math.max(1, users.total);
  const averages = {
    storage_per_user: list.reduce((a, b) => a + b, 0) / n, storage_median: median,
    albums_per_user: content.albums / n, photos_per_user: content.photos / n, mementos_per_user: content.mementos / n,
    photos_per_album: content.photos / Math.max(1, content.albums)
  };
  const rates = adminRates(), plans = adminPlans();
  const tiers = Object.entries(plans).map(([k, p]) => ({ key: k, name: p.name, price: p.price,
    paid: one('SELECT COUNT(*) FROM users WHERE plan=? AND plan_paid=1', k), comp: one('SELECT COUNT(*) FROM users WHERE plan=? AND plan_paid=0', k),
    comp_ending: one('SELECT COUNT(*) FROM users WHERE plan=? AND plan_until IS NOT NULL', k) }));
  tiers.unshift({ key: 'free', name: 'Free', price: 0, paid: 0, comp: one('SELECT COUNT(*) FROM users WHERE plan IS NULL'), comp_ending: 0 });
  const gross = tiers.reduce((a, t) => a + t.paid * t.price, 0), fees = gross * rates.store_fee_pct / 100;
  const storageCost = storage.total / GB * rates.storage_gb_month * rates.storage_copies;
  const costs = { storage: storageCost, hosting: rates.hosting_month, other: rates.other_month };
  costs.total = costs.storage + costs.hosting + costs.other;
  const revenue = { gross, fees, net: gross - fees, paying: tiers.reduce((a, t) => a + t.paid, 0), billing_connected: false };
  res.json({ users, signups, opens, days, content, storage, averages, top, tiers, revenue, costs, rates, plans,
    per_user: { cost: costs.total / n, revenue: revenue.net / n }, margin: revenue.net - costs.total });
});
app.put('/api/admin/rates', requireUser, requireAdmin, (req, res) => {
  const r = {}, b = req.body.rates || {};
  for (const k of Object.keys(RATE_DEFAULTS)) { const v = Number(b[k]); if (Number.isFinite(v) && v >= 0 && v < 1e6) r[k] = v; }
  const plans = {};
  for (const k of Object.keys(PLAN_DEFAULTS)) { const v = Number(req.body.plans?.[k]?.price); if (Number.isFinite(v) && v >= 0 && v < 1000) plans[k] = { price: v }; }
  setSetting('admin_rates', { ...adminRates(), ...r }); setSetting('admin_plans', { ...(getSetting('admin_plans') || {}), ...plans });
  logAdmin(admin(req).id, 'Changed cost rates or plan prices', null, JSON.stringify({ ...r, ...Object.fromEntries(Object.entries(plans).map(([k, v]) => [k, v.price])) }));
  res.json({ ok: true });
});

const userSummary = u => {
  const one = (q, ...a) => Object.values(db.prepare(q).get(...a))[0] || 0;
  return { id: u.id, name: u.name, email: u.email, created_at: u.created_at, last_seen: u.last_seen, plan: u.plan, plan_name: planName(u.plan), plan_paid: !!u.plan_paid,
    plan_until: u.plan_until || null, plan_after: u.plan_until ? planName(u.plan_prev) + (u.plan_prev_paid ? ' (paying)' : '') : null,
    suspended: !!u.suspended, admin: isAdmin(u), owner_admin: isOwnerAdmin(u),
    albums: one('SELECT COUNT(*) FROM trips WHERE owner_id=?', u.id),
    photos: one('SELECT COUNT(*) FROM photos p JOIN trips t ON t.id=p.trip_id WHERE t.owner_id=?', u.id),
    bytes: one('SELECT SUM(COALESCE(p.bytes,0)+COALESCE(p.thumb_bytes,0)) FROM photos p JOIN trips t ON t.id=p.trip_id WHERE t.owner_id=?', u.id) };
};
app.get('/api/admin/users', requireUser, requireAdmin, (req, res) => {
  endFreeMonths();
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  const rows = q
    ? db.prepare("SELECT * FROM users WHERE lower(email) LIKE ? OR lower(name) LIKE ? ORDER BY COALESCE(last_seen, created_at) DESC LIMIT 50").all(`%${q}%`, `%${q}%`)
    : db.prepare('SELECT * FROM users ORDER BY COALESCE(last_seen, created_at) DESC LIMIT 50').all();
  res.json({ users: rows.map(userSummary) });
});
const targetUser = id => db.prepare('SELECT * FROM users WHERE id=?').get(String(id));
app.get('/api/admin/users/:id', requireUser, requireAdmin, (req, res) => {
  endFreeMonths();
  const u = targetUser(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  // Names, counts and sizes only: no photos, captions or messages.
  const albums = db.prepare(`SELECT t.id, t.title, t.created_at, COUNT(p.id) AS photos, SUM(COALESCE(p.bytes,0)+COALESCE(p.thumb_bytes,0)) AS bytes
    FROM trips t LEFT JOIN photos p ON p.trip_id=t.id WHERE t.owner_id=? GROUP BY t.id ORDER BY t.created_at DESC`).all(u.id)
    .map(a => ({ ...a, bytes: a.bytes || 0, mementos: db.prepare('SELECT COUNT(*) n FROM keys WHERE trip_id=?').get(a.id).n, support_until: supportUntil(a.id) }));
  const given = db.prepare(`SELECT k.id, k.label, k.active, k.invite_token IS NOT NULL AS invited, t.title AS album, h.id AS holder_id, h.name AS holder_name, h.email AS holder_email
    FROM keys k JOIN trips t ON t.id=k.trip_id LEFT JOIN users h ON h.id=k.holder_id WHERE t.owner_id=? ORDER BY k.created_at DESC`).all(u.id)
    .map(k => ({ id: k.id, label: k.label, album: k.album, active: !!k.active, invited: !!k.invited,
      holder: k.holder_id ? (k.holder_id === u.id ? 'own shelf' : `${k.holder_name} (${k.holder_email})`) : k.invited ? 'invite not yet claimed' : 'not on a shelf' }));
  const held = db.prepare(`SELECT k.id, k.label, k.active, t.title AS album, o.name AS owner_name, o.email AS owner_email
    FROM keys k JOIN trips t ON t.id=k.trip_id JOIN users o ON o.id=t.owner_id WHERE k.holder_id=? AND t.owner_id!=?`).all(u.id, u.id)
    .map(k => ({ id: k.id, label: k.label, album: k.album, active: !!k.active, from: `${k.owner_name} (${k.owner_email})` }));
  const log = db.prepare('SELECT l.t, l.action, l.detail, a.name AS admin FROM admin_log l LEFT JOIN users a ON a.id=l.admin_id WHERE l.target_id=? ORDER BY l.t DESC LIMIT 20').all(u.id);
  res.json({ user: { ...userSummary(u), home_set: !!u.home }, albums, given, held, log });
});
app.post('/api/admin/users/:id/reset', requireUser, requireAdmin, (req, res) => {
  const u = targetUser(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  const token = id(24);
  db.prepare('UPDATE users SET reset_hash=?, reset_expires=? WHERE id=?').run(tokenHash(token), Date.now() + 864e5, u.id);
  logAdmin(admin(req).id, 'Made a password-reset link', u.id, u.email);
  res.json({ path: `/reset/${token}`, expires: Date.now() + 864e5 });
});
app.post('/api/admin/users/:id/suspend', requireUser, requireAdmin, (req, res) => {
  const u = targetUser(req.params.id), me = admin(req);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.id === me.id || isOwnerAdmin(u)) return res.status(400).json({ error: "You can't pause this account." });
  db.prepare('UPDATE users SET suspended=? WHERE id=?').run(req.body.suspended ? 1 : 0, u.id);
  logAdmin(me.id, req.body.suspended ? 'Paused an account' : 'Restored an account', u.id, u.email);
  res.json({ ok: true });
});
app.post('/api/admin/users/:id/admin', requireUser, requireAdmin, (req, res) => {
  const u = targetUser(req.params.id), me = admin(req);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (isOwnerAdmin(u)) return res.status(400).json({ error: 'The main admin account always stays an admin.' });
  db.prepare('UPDATE users SET is_admin=? WHERE id=?').run(req.body.admin ? 1 : 0, u.id);
  logAdmin(me.id, req.body.admin ? 'Made someone an admin' : 'Removed admin rights', u.id, u.email);
  res.json({ ok: true });
});
// Free access to a plan: for 1–6 months (then back to what they had, billing included), or with no end date.
// Paid plans themselves come from billing, not from here.
app.post('/api/admin/users/:id/plan', requireUser, requireAdmin, (req, res) => {
  endFreeMonths();
  const u = targetUser(req.params.id), plan = req.body.plan ? String(req.body.plan) : null;
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (plan && !PLAN_DEFAULTS[plan]) return res.status(400).json({ error: 'Unknown plan.' });
  const months = req.body.months == null || req.body.months === '' ? 0 : Number(req.body.months);
  if (!Number.isInteger(months) || months < 0 || months > 6) return res.status(400).json({ error: 'Pick 1 to 6 months, or no end date.' });
  const me = admin(req);
  if (!plan) {
    // End free access now: back to what they had before (or Free).
    if (u.plan_until) db.prepare('UPDATE users SET plan=plan_prev, plan_paid=plan_prev_paid, plan_until=NULL, plan_prev=NULL, plan_prev_paid=0 WHERE id=?').run(u.id);
    else if (u.plan_paid) return res.status(400).json({ error: 'This person pays for their plan; change it through billing.' });
    else db.prepare('UPDATE users SET plan=NULL, plan_paid=0 WHERE id=?').run(u.id);
    logAdmin(me.id, 'Ended free access', u.id, u.email);
    return res.json({ ok: true });
  }
  // Remember what they had (the first time), so it comes back when the free months end.
  const prev = u.plan_until ? u.plan_prev : u.plan, prevPaid = u.plan_until ? u.plan_prev_paid : u.plan_paid;
  if (months) {
    const end = new Date(); end.setMonth(end.getMonth() + months);
    db.prepare('UPDATE users SET plan=?, plan_paid=0, plan_until=?, plan_prev=?, plan_prev_paid=? WHERE id=?').run(plan, end.getTime(), prev, prevPaid ? 1 : 0, u.id);
    logAdmin(me.id, `Gave ${months} month${months === 1 ? '' : 's'} of ${planName(plan)} free`, u.id,
      `${u.email}; until ${end.toISOString().slice(0, 10)}, then ${planName(prev)}${prevPaid ? ' with billing resumed' : ''}`);
  } else {
    if (u.plan_paid && !u.plan_until) return res.status(400).json({ error: 'This person pays for their plan. Give free months instead, so billing resumes after.' });
    db.prepare('UPDATE users SET plan=?, plan_paid=0, plan_until=NULL, plan_prev=NULL, plan_prev_paid=0 WHERE id=?').run(plan, u.id);
    logAdmin(me.id, `Gave ${planName(plan)} free, no end date`, u.id, u.email);
  }
  res.json({ ok: true });
});

// Move a memento to someone else's shelf (for example, a gift claimed by the wrong account).
app.post('/api/admin/mementos/:id/move', requireUser, requireAdmin, (req, res) => {
  const m = mementoRow(req.params.id), to = db.prepare('SELECT id, email FROM users WHERE email=?').get(cleanEmail(req.body.email));
  if (!m) return res.status(404).json({ error: 'Not found' });
  if (!to) return res.status(400).json({ error: 'No account uses that email.' });
  const from = m.holder_id && db.prepare('SELECT email FROM users WHERE id=?').get(m.holder_id)?.email;
  db.prepare('DELETE FROM group_members WHERE key_id=?').run(m.id);
  db.prepare('DELETE FROM guest_passes WHERE key_id=?').run(m.id);
  db.prepare("UPDATE keys SET holder_id=?, active=1, invite_token=NULL, claimed_at=?, visibility='private', home=NULL, share_until=NULL WHERE id=?")
    .run(to.id, to.id === m.trip_owner ? null : Date.now(), m.id);
  logAdmin(admin(req).id, 'Moved a memento', m.trip_owner, `"${m.label || 'Memento'}" from ${from || 'no shelf'} to ${to.email}`);
  if (to.id !== m.trip_owner) logAdmin(admin(req).id, 'Moved a memento to this shelf', to.id, `"${m.label || 'Memento'}"`);
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', requireUser, requireAdmin, (req, res) => {
  const u = targetUser(req.params.id), me = admin(req);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.id === me.id || isOwnerAdmin(u)) return res.status(400).json({ error: "You can't delete this account." });
  if (cleanEmail(req.body.confirm) !== u.email) return res.status(400).json({ error: "Type the account's email to confirm." });
  for (const t of db.prepare('SELECT id FROM trips WHERE owner_id=?').all(u.id)) { removeTrip(t.id); db.prepare('DELETE FROM support_grants WHERE trip_id=?').run(t.id); }
  // Gifts they held go back to the shelf of the person who gave them.
  for (const k of db.prepare('SELECT k.id, t.owner_id FROM keys k JOIN trips t ON t.id=k.trip_id WHERE k.holder_id=?').all(u.id)) {
    db.prepare('DELETE FROM group_members WHERE key_id=?').run(k.id);
    db.prepare("UPDATE keys SET holder_id=?, active=1, invite_token=NULL, claimed_at=NULL, visibility='private', home=NULL, share_until=NULL, allow_download=0 WHERE id=?").run(k.owner_id, k.id);
  }
  for (const g of db.prepare('SELECT id FROM groups WHERE user_id=?').all(u.id)) { db.prepare('DELETE FROM group_members WHERE group_id=?').run(g.id); db.prepare('DELETE FROM groups WHERE id=?').run(g.id); }
  db.prepare('DELETE FROM guest_passes WHERE user_id=?').run(u.id);
  db.prepare('DELETE FROM events WHERE user_id=?').run(u.id);
  db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  logAdmin(me.id, 'Deleted an account', u.id, u.email);
  res.json({ ok: true });
});
app.get('/api/admin/log', requireUser, requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT l.t, l.action, l.detail, l.target_id, a.name AS admin, u.email AS target_email FROM admin_log l
    LEFT JOIN users a ON a.id=l.admin_id LEFT JOIN users u ON u.id=l.target_id ORDER BY l.t DESC LIMIT 300`).all();
  res.json({ log: rows });
});
// A customer's photos, only while they've opened that album to support. Every look is logged.
app.get('/api/admin/trips/:id/photos', requireUser, requireAdmin, (req, res) => {
  const t = db.prepare('SELECT * FROM trips WHERE id=?').get(req.params.id), until = t && supportUntil(t.id);
  if (!t || !until) return res.status(403).json({ error: "The customer hasn't opened this album to support, or their permission has ended." });
  logAdmin(admin(req).id, 'Viewed an album with the customer\'s permission', t.owner_id, `"${t.title}"`);
  res.json({ title: t.title, support_until: until, photos: tripPhotos(t.id, false).map(p => ({ id: p.id, thumb: `/media/${p.id}_t.jpg`, url: `/media/${p.id}.jpg`, hidden: !p.guest_safe, taken_at: p.taken_at })) });
});

// ---------- Development only: wipe all trips, photos, mementos and groups (accounts stay). Remove before launch. ----------
app.post('/api/wipe', requireUser, (req, res) => {
  if (!isAdmin(currentUser(req))) return res.status(403).json({ error: 'Only the admin account can do this.' });
  if (req.body.confirm !== 'WIPE') return res.status(400).json({ error: 'Type WIPE to confirm.' });
  logAdmin(currentUser(req).id, 'Wiped all albums, photos and mementos');
  db.exec("DELETE FROM support_grants; DELETE FROM guest_passes; DELETE FROM replies; DELETE FROM group_members; DELETE FROM groups; DELETE FROM keys; DELETE FROM photos; DELETE FROM trips; DELETE FROM settings; UPDATE users SET home=NULL;");
  for (const f of fs.readdirSync(PHOTO_DIR)) fs.rmSync(path.join(PHOTO_DIR, f), { force: true });
  geoCache.clear();
  res.json({ ok: true });
});

// ---------- Pages ----------
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/m/:id', page('play.html'));
app.get('/play/:trip', page('play.html'));
app.get('/album/:id', page('album.html'));
app.get('/trip/:id', (req, res) => res.redirect(`/album/${req.params.id}`));
app.get('/claim/:token', page('claim.html'));
app.get('/scan', page('scan.html'));
app.get('/shelf', page('shelf.html'));
app.get('/albums', page('albums.html'));
app.get('/account', page('account.html'));
app.get('/admin', page('admin.html'));
app.get('/reset/:token', page('reset.html'));
app.get('/k/:code', (req, res) => res.redirect('/'));   // old NFC links
app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

if (!getSetting('summaries_v1')) {
  setSetting('summaries_v1', true);
  for (const t of db.prepare('SELECT id FROM trips WHERE summary IS NULL').all()) scheduleSummary(t.id, 5000);
}
if (getSetting('recap_version') !== 2) {
  (async () => { for (const t of db.prepare('SELECT id FROM trips').all()) await refreshRecap(t.id).catch(() => {}); setSetting('recap_version', 2); })();
}

app.listen(PORT, () => console.log(`Memento running on http://localhost:${PORT}`));
