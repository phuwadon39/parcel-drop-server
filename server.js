const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');

// ---------- Config (override with environment variables) ----------
const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB || 500); // per-file limit
const EXPIRE_HOURS = Number(process.env.EXPIRE_HOURS || 24); // codes auto-expire after this long
// UPLOAD_DIR / DATA_FILE can be pointed at a mounted persistent volume in production
// (e.g. Railway: set UPLOAD_DIR=/data/uploads and DATA_FILE=/data/data.json, mount a volume at /data)
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const dataDir = path.dirname(DATA_FILE);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// ---------- Tiny JSON-file metadata store ----------
// Maps 6-digit code -> { storedName, originalName, mimeType, size, createdAt }
class Store {
  constructor(file) {
    this.file = file;
    this.data = {};
    this.load();
  }
  load() {
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (_) {
      this.data = {};
    }
  }
  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
  get(code) {
    return this.data[code];
  }
  set(code, value) {
    this.data[code] = value;
    this.save();
  }
  delete(code) {
    delete this.data[code];
    this.save();
  }
  all() {
    return this.data;
  }
}

const store = new Store(DATA_FILE);

function generateUniqueCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!store.get(code)) return code;
  }
  throw new Error('Could not generate a free code, please try again.');
}

function removeParcel(code) {
  const record = store.get(code);
  if (!record) return;
  const filePath = path.join(UPLOAD_DIR, record.storedName);
  fs.unlink(filePath, () => {}); // best effort, ignore if already gone
  store.delete(code);
}

// Periodic cleanup of expired, unclaimed parcels
setInterval(() => {
  const expireMs = EXPIRE_HOURS * 60 * 60 * 1000;
  const now = Date.now();
  for (const [code, record] of Object.entries(store.all())) {
    if (now - record.createdAt > expireMs) removeParcel(code);
  }
}, 15 * 60 * 1000); // check every 15 minutes

// ---------- Express app ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, crypto.randomUUID()),
  }),
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024 },
});

// Send a file -> get a pickup code
app.post('/api/parcels', (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `File is larger than the ${MAX_FILE_SIZE_MB} MB limit.` });
      }
      return res.status(400).json({ error: err.message || 'Upload failed.' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file was received.' });

    let code;
    try {
      code = generateUniqueCode();
    } catch (e) {
      fs.unlink(req.file.path, () => {});
      return res.status(500).json({ error: e.message });
    }

    store.set(code, {
      storedName: req.file.filename,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype || 'application/octet-stream',
      size: req.file.size,
      createdAt: Date.now(),
    });

    res.json({ code, expiresInHours: EXPIRE_HOURS });
  });
});

// Peek at a parcel's info without consuming the code
app.get('/api/parcels/:code', (req, res) => {
  const record = store.get(req.params.code);
  if (!record) return res.status(404).json({ error: 'No parcel found for that code.' });
  res.json({
    name: record.originalName,
    size: record.size,
    type: record.mimeType,
  });
});

// Download and consume the code (one-time pickup)
app.get('/api/parcels/:code/download', (req, res) => {
  const code = req.params.code;
  const record = store.get(code);
  if (!record) return res.status(404).json({ error: 'No parcel found for that code.' });

  const filePath = path.join(UPLOAD_DIR, record.storedName);
  res.download(filePath, record.originalName, (err) => {
    // Whether it succeeded or the client aborted mid-stream, this code is spent.
    removeParcel(code);
    if (err && !res.headersSent) {
      res.status(500).json({ error: 'Could not read the file.' });
    }
  });
});

app.listen(PORT, () => {
  console.log(`Parcel Drop server running at http://localhost:${PORT}`);
  console.log(`Max file size: ${MAX_FILE_SIZE_MB} MB | Codes expire after ${EXPIRE_HOURS}h if unclaimed`);
});
