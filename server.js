require('dotenv').config();
const express = require('express');
const session = require('express-session');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const low = require('lowdb');
const FileSync = require('lowdb/adapters/FileSync');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;

// ── DIRECTORIES ───────────────────────────────────────────────────────────
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const TRASH_DIR   = path.join(__dirname, 'trash');
const DATA_DIR    = path.join(__dirname, 'data');
[UPLOADS_DIR, TRASH_DIR, DATA_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// ── DATABASE ──────────────────────────────────────────────────────────────
const db = low(new FileSync(path.join(DATA_DIR, 'db.json')));
db.defaults({
  folders: {},   // { [folderId]: { id, name, parentId, allowedEmails[], createdAt, createdBy } }
  files: {},     // { [fileId]: { id, name, diskName, folderId, size, uploadedAt, uploadedBy, allowedEmails[] } }
  trash: {},     // { [itemId]: { ...file/folder, trashedAt, trashedBy, type:'file'|'folder' } }
  users: {},     // { [email]: { email, name, avatar, firstSeen, lastSeen } }
  activity: []   // [{ id, type, who, what, when, detail }]
}).write();

// ── CONFIG ────────────────────────────────────────────────────────────────
const ADMIN_PASSWORD       = process.env.ADMIN_PASSWORD       || 'changeme123';
const ADMIN_EMAILS         = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
const SESSION_SECRET       = process.env.SESSION_SECRET       || 'vault-dev-secret';
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const BASE_URL             = process.env.BASE_URL             || `http://localhost:${PORT}`;

// ── MIDDLEWARE ────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({ secret: SESSION_SECRET, resave: false, saveUninitialized: false, cookie: { secure: false, maxAge: 7*24*60*60*1000 } }));
app.use(passport.initialize());
app.use(passport.session());

// ── PASSPORT ──────────────────────────────────────────────────────────────
if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleStrategy({
    clientID: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET,
    callbackURL: `${BASE_URL}/auth/google/callback`
  }, (at, rt, profile, done) => {
    const email = profile.emails[0].value.toLowerCase();
    const user = { id: profile.id, email, name: profile.displayName, avatar: profile.photos[0]?.value || '' };
    const now = new Date().toISOString();
    const existing = db.get(`users.${email}`).value();
    db.set(`users.${email}`, { ...user, firstSeen: existing?.firstSeen || now, lastSeen: now }).write();
    return done(null, user);
  }));
}
passport.serializeUser((u, d) => d(null, u));
passport.deserializeUser((u, d) => d(null, u));

// ── HELPERS ───────────────────────────────────────────────────────────────
const isAdmin = req => !!(req.session?.adminAuth || (req.user && ADMIN_EMAILS.includes(req.user.email)));
const requireAdmin = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Admin required' });
const requireUser  = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Sign in required' });

function logActivity(type, who, what, detail = '') {
  const entry = { id: uuidv4(), type, who, what, when: new Date().toISOString(), detail };
  const log = db.get('activity').value();
  log.unshift(entry);
  if (log.length > 500) log.splice(500); // Keep last 500
  db.set('activity', log).write();
}

function diskPath(diskName) { return path.join(UPLOADS_DIR, diskName); }
function trashPath(diskName) { return path.join(TRASH_DIR, diskName); }

function canAccessFolder(folderId, userEmail, admin) {
  if (admin) return true;
  const folder = db.get(`folders.${folderId}`).value();
  if (!folder) return false;
  return (folder.allowedEmails || []).includes(userEmail);
}

function canAccessFile(fileId, userEmail, admin) {
  if (admin) return true;
  const file = db.get(`files.${fileId}`).value();
  if (!file) return false;
  // Check file-level access
  if ((file.allowedEmails || []).includes(userEmail)) return true;
  // Inherit from folder
  if (file.folderId) return canAccessFolder(file.folderId, userEmail, false);
  return false;
}

function folderSize(folderId) {
  return db.get('files').value()
    ? Object.values(db.get('files').value()).filter(f => f.folderId === folderId).reduce((s, f) => s + (f.size || 0), 0)
    : 0;
}

function totalStorageUsed() {
  const files = Object.values(db.get('files').value() || {});
  return files.reduce((s, f) => s + (f.size || 0), 0);
}

// ── AUTH ROUTES ───────────────────────────────────────────────────────────
app.get('/auth/google', passport.authenticate('google', { scope: ['profile', 'email'] }));
app.get('/auth/google/callback',
  passport.authenticate('google', { failureRedirect: '/?error=auth_failed' }),
  (req, res) => { const r = req.session.returnTo || '/'; delete req.session.returnTo; res.redirect(r); }
);
app.post('/auth/logout', (req, res) => { req.session.destroy(); res.json({ success: true }); });
app.post('/auth/admin-password', (req, res) => {
  if (req.body.password === ADMIN_PASSWORD) { req.session.adminAuth = true; res.json({ success: true }); }
  else res.status(401).json({ error: 'Wrong password' });
});
app.get('/api/me', (req, res) => res.json({ user: req.user || null, isAdmin: isAdmin(req) }));

// ── FOLDERS ───────────────────────────────────────────────────────────────
// Create folder
app.post('/api/folders', requireAdmin, (req, res) => {
  const { name, parentId = null } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const id = uuidv4();
  const folder = { id, name: name.trim(), parentId, allowedEmails: [], createdAt: new Date().toISOString(), createdBy: req.user?.email || 'admin' };
  db.set(`folders.${id}`, folder).write();
  logActivity('folder_create', req.user?.email || 'admin', name.trim(), `Folder created`);
  res.json(folder);
});

// List folders (user sees only accessible ones)
app.get('/api/folders', requireUser, (req, res) => {
  const admin = isAdmin(req);
  const email = req.user.email;
  const all = Object.values(db.get('folders').value() || {});
  const visible = admin ? all : all.filter(f => canAccessFolder(f.id, email, false));
  res.json(visible);
});

// Update folder (rename / permissions)
app.put('/api/folders/:id', requireAdmin, (req, res) => {
  const folder = db.get(`folders.${req.params.id}`).value();
  if (!folder) return res.status(404).json({ error: 'Not found' });
  const updates = {};
  if (req.body.name) updates.name = req.body.name.trim();
  if (req.body.allowedEmails !== undefined) updates.allowedEmails = req.body.allowedEmails.map(e => e.trim().toLowerCase()).filter(e => e.includes('@'));
  db.set(`folders.${req.params.id}`, { ...folder, ...updates }).write();
  logActivity('folder_update', req.user?.email || 'admin', folder.name, `Folder updated`);
  res.json({ ...folder, ...updates });
});

// Trash folder
app.delete('/api/folders/:id', requireAdmin, (req, res) => {
  const folder = db.get(`folders.${req.params.id}`).value();
  if (!folder) return res.status(404).json({ error: 'Not found' });
  db.set(`trash.${folder.id}`, { ...folder, type: 'folder', trashedAt: new Date().toISOString(), trashedBy: req.user?.email || 'admin' }).write();
  db.unset(`folders.${folder.id}`).write();
  logActivity('folder_trash', req.user?.email || 'admin', folder.name, `Moved to trash`);
  res.json({ success: true });
});

// ── FILES ─────────────────────────────────────────────────────────────────
// Multer
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._\-]/g, '_');
    const ext = path.extname(safe);
    cb(null, uuidv4() + ext);
  }
});
const upload = multer({ storage, limits: { fileSize: 2 * 1024 * 1024 * 1024 } });

// Upload file
app.post('/api/files', requireAdmin, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  const folderId = req.body.folderId || null;
  const id = uuidv4();
  const fileEntry = {
    id, name: req.file.originalname.replace(/[^a-zA-Z0-9._\-\s]/g, '_'),
    diskName: req.file.filename, folderId,
    size: req.file.size, uploadedAt: new Date().toISOString(),
    uploadedBy: req.user?.email || 'admin', allowedEmails: []
  };
  db.set(`files.${id}`, fileEntry).write();
  logActivity('upload', req.user?.email || 'admin', fileEntry.name, `Uploaded to ${folderId ? 'folder' : 'root'}`);
  res.json(fileEntry);
});

// List files
app.get('/api/files', requireUser, (req, res) => {
  const admin = isAdmin(req);
  const email = req.user.email;
  const folderId = req.query.folderId || null;
  const all = Object.values(db.get('files').value() || {}).filter(f => f.folderId === folderId);
  const result = admin ? all : all.filter(f => canAccessFile(f.id, email, false));
  res.json(result.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt)));
});

// Rename file
app.patch('/api/files/:id', requireAdmin, (req, res) => {
  const file = db.get(`files.${req.params.id}`).value();
  if (!file) return res.status(404).json({ error: 'Not found' });
  if (req.body.name) {
    db.set(`files.${req.params.id}.name`, req.body.name.trim()).write();
    logActivity('rename', req.user?.email || 'admin', file.name, `Renamed to ${req.body.name}`);
  }
  if (req.body.folderId !== undefined) {
    db.set(`files.${req.params.id}.folderId`, req.body.folderId).write();
    logActivity('move', req.user?.email || 'admin', file.name, `Moved to folder`);
  }
  res.json(db.get(`files.${req.params.id}`).value());
});

// Update file permissions
app.put('/api/files/:id/permissions', requireAdmin, (req, res) => {
  const file = db.get(`files.${req.params.id}`).value();
  if (!file) return res.status(404).json({ error: 'Not found' });
  const emails = (req.body.emails || []).map(e => e.trim().toLowerCase()).filter(e => e.includes('@'));
  db.set(`files.${req.params.id}.allowedEmails`, emails).write();
  res.json({ success: true, allowedEmails: emails });
});

// Download file
app.get('/download/:id', requireUser, (req, res) => {
  const file = db.get(`files.${req.params.id}`).value();
  if (!file) return res.status(404).send('File not found');
  if (!canAccessFile(file.id, req.user.email, isAdmin(req))) return res.status(403).send('Access denied');
  const fp = diskPath(file.diskName);
  if (!fs.existsSync(fp)) return res.status(404).send('File missing from disk');
  logActivity('download', req.user.email, file.name, `Downloaded`);
  res.download(fp, file.name);
});

// Trash file
app.delete('/api/files/:id', requireAdmin, (req, res) => {
  const file = db.get(`files.${req.params.id}`).value();
  if (!file) return res.status(404).json({ error: 'Not found' });
  db.set(`trash.${file.id}`, { ...file, type: 'file', trashedAt: new Date().toISOString(), trashedBy: req.user?.email || 'admin' }).write();
  db.unset(`files.${file.id}`).write();
  logActivity('trash', req.user?.email || 'admin', file.name, `Moved to trash`);
  res.json({ success: true });
});

// ── TRASH ─────────────────────────────────────────────────────────────────
app.get('/api/trash', requireAdmin, (req, res) => {
  const items = Object.values(db.get('trash').value() || {});
  res.json(items.sort((a, b) => new Date(b.trashedAt) - new Date(a.trashedAt)));
});

// Restore from trash
app.post('/api/trash/:id/restore', requireAdmin, (req, res) => {
  const item = db.get(`trash.${req.params.id}`).value();
  if (!item) return res.status(404).json({ error: 'Not in trash' });
  const { type, trashedAt, trashedBy, ...original } = item;
  if (type === 'file') db.set(`files.${item.id}`, original).write();
  else db.set(`folders.${item.id}`, original).write();
  db.unset(`trash.${item.id}`).write();
  logActivity('restore', req.user?.email || 'admin', item.name, `Restored from trash`);
  res.json({ success: true });
});

// Permanently delete from trash
app.delete('/api/trash/:id', requireAdmin, (req, res) => {
  const item = db.get(`trash.${req.params.id}`).value();
  if (!item) return res.status(404).json({ error: 'Not in trash' });
  if (item.type === 'file' && item.diskName) {
    const fp = trashPath(item.diskName);
    // Move actual file to trash dir first if not there
    const orig = diskPath(item.diskName);
    if (fs.existsSync(orig)) try { fs.renameSync(orig, fp); } catch(e) {}
    if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch(e) {}
  }
  db.unset(`trash.${item.id}`).write();
  logActivity('delete', req.user?.email || 'admin', item.name, `Permanently deleted`);
  res.json({ success: true });
});

// Empty trash
app.delete('/api/trash', requireAdmin, (req, res) => {
  const items = Object.values(db.get('trash').value() || {});
  items.forEach(item => {
    if (item.type === 'file' && item.diskName) {
      const fp = diskPath(item.diskName);
      if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch(e) {}
    }
  });
  db.set('trash', {}).write();
  logActivity('empty_trash', req.user?.email || 'admin', 'Trash', `Emptied trash (${items.length} items)`);
  res.json({ success: true });
});

// ── USERS ─────────────────────────────────────────────────────────────────
app.get('/api/users', requireAdmin, (req, res) => {
  const users = Object.values(db.get('users').value() || {});
  res.json(users.sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen)));
});

// ── ACTIVITY ─────────────────────────────────────────────────────────────
app.get('/api/activity', requireAdmin, (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  res.json(db.get('activity').value().slice(0, limit));
});

// ── STATS ─────────────────────────────────────────────────────────────────
app.get('/api/stats', requireAdmin, (req, res) => {
  const files   = Object.values(db.get('files').value() || {});
  const folders = Object.values(db.get('folders').value() || {});
  const users   = Object.values(db.get('users').value() || {});
  const trash   = Object.values(db.get('trash').value() || {});
  const activity = db.get('activity').value();
  const totalStorage = files.reduce((s, f) => s + (f.size || 0), 0);
  const downloads = activity.filter(a => a.type === 'download').length;
  const uploads   = activity.filter(a => a.type === 'upload').length;
  res.json({ files: files.length, folders: folders.length, users: users.length, trash: trash.length, totalStorage, downloads, uploads });
});

// ── PING ──────────────────────────────────────────────────────────────────
app.get('/ping', (req, res) => res.send('pong'));

// ── SPA ───────────────────────────────────────────────────────────────────
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`\n🔐 Private Digital Vault v3 — http://localhost:${PORT}`);
  console.log(`   Admin: ${ADMIN_EMAILS.join(', ') || '(password only)'}\n`);
});