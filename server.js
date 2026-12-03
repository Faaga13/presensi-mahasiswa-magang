require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { addMinutesToTime, minutesBetween, isLate } = require('./lib/attendance-rules');
const { WORK_START: workStart, isWorkday, dayRules, targetCheckout, actualEffectiveMinutes } = require('./lib/work-schedule');

const app = express();
app.set('trust proxy', 'loopback');
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const QR_SECRET = process.env.QR_SECRET;
if (!JWT_SECRET || !QR_SECRET || !process.env.ADMIN_PASSWORD) {
  console.error('Konfigurasi wajib belum lengkap. Salin .env.example menjadi .env dan isi secret/password.');
  process.exit(1);
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '8mb' })); // SICK_LEAVE_FEATURE_V1: unggah surat dokter
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, 'public')));

const db = new Database(path.join(__dirname, 'presensi.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nim TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  attendance_date TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('masuk','pulang')),
  timestamp_utc TEXT NOT NULL,
  local_time TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  accuracy REAL,
  point_id INTEGER NOT NULL,
  distance_m REAL NOT NULL,
  UNIQUE(student_id, attendance_date, type)
);
CREATE TABLE IF NOT EXISTS sick_leaves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  file_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  admin_note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sick_leaves_student_dates ON sick_leaves(student_id, start_date, end_date);
CREATE TABLE IF NOT EXISTS annual_leaves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  file_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  admin_note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_annual_leaves_student_dates ON annual_leaves(student_id,start_date,end_date);
CREATE TABLE IF NOT EXISTS approved_leave_days (
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  leave_date TEXT NOT NULL,
  leave_code TEXT NOT NULL CHECK(leave_code IN ('CT','CS')),
  source_type TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  PRIMARY KEY(student_id,leave_date)
);
CREATE TABLE IF NOT EXISTS holidays (
  holiday_date TEXT PRIMARY KEY,
  description TEXT
);

CREATE TABLE IF NOT EXISTS wfh_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_date TEXT NOT NULL,
  student_id INTEGER NOT NULL REFERENCES students(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(assignment_date, student_id)
);

CREATE TABLE IF NOT EXISTS wfh_attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  attendance_date TEXT NOT NULL,
  checkin_time TEXT,
  checkout_time TEXT,
  checkin_latitude REAL,
  checkin_longitude REAL,
  checkin_accuracy REAL,
  checkout_latitude REAL,
  checkout_longitude REAL,
  checkout_accuracy REAL,
  target_checkout TEXT,
  late INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(student_id, attendance_date)
);

CREATE INDEX IF NOT EXISTS idx_wfh_assignments_date
ON wfh_assignments(assignment_date);

CREATE INDEX IF NOT EXISTS idx_wfh_attendance_date
ON wfh_attendance(attendance_date);

CREATE TABLE IF NOT EXISTS workday_settings (
  weekday INTEGER PRIMARY KEY CHECK(weekday BETWEEN 0 AND 6),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))
);

CREATE TABLE IF NOT EXISTS attendance_holidays (
  holiday_date TEXT PRIMARY KEY,
  description TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS student_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  work_date TEXT NOT NULL,
  schedule_type TEXT NOT NULL CHECK(schedule_type IN ('WFO','WFH','OFF')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(student_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_student_schedules_date ON student_schedules(work_date);
CREATE TABLE IF NOT EXISTS dl_requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER NOT NULL REFERENCES students(id),
 start_date TEXT NOT NULL, end_date TEXT NOT NULL, reason TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 admin_note TEXT, file_name TEXT, stored_name TEXT, mime_type TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dl_requests_dates ON dl_requests(student_id,start_date,end_date);
CREATE TABLE IF NOT EXISTS approved_dl_days (
 student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
 work_date TEXT NOT NULL, request_id INTEGER NOT NULL REFERENCES dl_requests(id) ON DELETE CASCADE,
 PRIMARY KEY(student_id,work_date)
);


INSERT OR IGNORE INTO workday_settings (weekday, enabled) VALUES
(0, 0),
(1, 1),
(2, 1),
(3, 1),
(4, 1),
(5, 1),
(6, 0);
`);


// Migration: allow DL in the individual schedule while preserving existing rows.
const scheduleSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='student_schedules'").get()?.sql || '';
if (!scheduleSql.includes("'DL'")) {
  db.pragma('foreign_keys = OFF');
  db.exec(`ALTER TABLE student_schedules RENAME TO student_schedules_old;
    CREATE TABLE student_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      work_date TEXT NOT NULL,
      schedule_type TEXT NOT NULL CHECK(schedule_type IN ('WFO','WFH','OFF','DL')),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(student_id, work_date)
    );
    INSERT INTO student_schedules(id,student_id,work_date,schedule_type,updated_at)
      SELECT id,student_id,work_date,schedule_type,updated_at FROM student_schedules_old;
    DROP TABLE student_schedules_old;
    CREATE INDEX IF NOT EXISTS idx_student_schedules_date ON student_schedules(work_date);`);
  db.pragma('foreign_keys = ON');
}


const dlAttachmentDir = path.join(__dirname, 'private', 'dinas-luar');
fs.mkdirSync(dlAttachmentDir, {recursive:true});
const dlColumnNames = db.prepare('PRAGMA table_info(dl_requests)').all().map(c => c.name);
for (const column of ['file_name', 'stored_name', 'mime_type']) {
  if (!dlColumnNames.includes(column)) db.exec(`ALTER TABLE dl_requests ADD COLUMN ${column} TEXT`);
}

app.post('/api/student/dl-requests', auth('student'), (req,res)=>{
 const {startDate,endDate,reason,fileName,mimeType,fileData}=req.body||{};
 if(!validDate(startDate)||!validDate(endDate)||endDate<startDate) return res.status(400).json({error:'Tanggal dinas luar tidak valid.'});
 if(typeof reason!=='string'||!reason.trim()||reason.trim().length>1000) return res.status(400).json({error:'Tujuan/alasan dinas luar wajib diisi.'});
 const overlap=db.prepare("SELECT id FROM dl_requests WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate);
 const leaveOverlap=db.prepare("SELECT id FROM sick_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?) UNION SELECT id FROM annual_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate,req.user.id,startDate,endDate);
 if(overlap||leaveOverlap)return res.status(409).json({error:'Tanggal bertabrakan dengan pengajuan lain yang masih diproses atau disetujui.'});
 if(typeof fileName!=='string'||!fileName.trim()||typeof mimeType!=='string'||typeof fileData!=='string') return res.status(400).json({error:'Dokumen pendukung wajib diunggah.'});
 const ext=path.extname(fileName).toLowerCase();
 if(!Object.prototype.hasOwnProperty.call(sickMimeByExt,ext)||sickMimeByExt[ext]!==mimeType) return res.status(400).json({error:'Dokumen harus JPG, PNG, atau PDF.'});
 const match=fileData.match(/^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/);
 if(!match||match[1]!==mimeType)return res.status(400).json({error:'Format dokumen tidak valid.'});
 const buffer=Buffer.from(match[2],'base64');
 if(!buffer.length||buffer.length>5*1024*1024)return res.status(400).json({error:'Ukuran dokumen maksimal 5 MB.'});
 const storedName=crypto.randomBytes(20).toString('hex')+ext;
 try{
  fs.writeFileSync(path.join(dlAttachmentDir,storedName),buffer,{flag:'wx'});
  const info=db.prepare('INSERT INTO dl_requests(student_id,start_date,end_date,reason,file_name,stored_name,mime_type) VALUES(?,?,?,?,?,?,?)').run(req.user.id,startDate,endDate,reason.trim(),path.basename(fileName).slice(0,180),storedName,mimeType);
  res.status(201).json({message:'Pengajuan Dinas Luar (DL) berhasil dikirim.',id:info.lastInsertRowid});
 }catch(e){try{fs.unlinkSync(path.join(dlAttachmentDir,storedName))}catch{};console.error(e);res.status(500).json({error:'Gagal menyimpan pengajuan DL.'});}
});
app.delete('/api/student/dl-requests/:id',auth('student'),(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
 const row=db.prepare("SELECT id,stored_name FROM dl_requests WHERE id=? AND student_id=?").get(id,req.user.id);
 if(!row)return res.status(404).json({error:'Pengajuan tidak ditemukan.'});
 const result=db.prepare("DELETE FROM dl_requests WHERE id=? AND student_id=? AND status='pending'").run(id,req.user.id);
 if(!result.changes)return res.status(409).json({error:'Hanya pengajuan yang masih menunggu yang dapat dihapus.'});
 db.prepare('DELETE FROM approved_dl_days WHERE request_id=?').run(id);
 if(row.stored_name){try{fs.unlinkSync(path.join(dlAttachmentDir,path.basename(row.stored_name)));}catch(e){if(e.code!=='ENOENT')console.error(e);}}
 res.json({message:'Pengajuan Dinas Luar berhasil dihapus.'});
});
app.get('/api/student/dl-requests',auth('student'),(req,res)=>res.json(db.prepare('SELECT id,start_date,end_date,reason,status,admin_note,created_at,reviewed_at FROM dl_requests WHERE student_id=? ORDER BY created_at DESC').all(req.user.id)));
app.get('/api/admin/dl-requests',auth('admin'),(req,res)=>res.json(db.prepare("SELECT d.*,s.nim,s.name FROM dl_requests d JOIN students s ON s.id=d.student_id ORDER BY CASE d.status WHEN 'pending' THEN 0 ELSE 1 END,d.created_at DESC").all()));
app.get('/api/admin/dl-requests/:id/file',auth('admin'),(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
 const row=db.prepare('SELECT file_name,stored_name,mime_type FROM dl_requests WHERE id=?').get(id);
 if(!row||!row.stored_name)return res.status(404).json({error:'Dokumen tidak ditemukan.'});
 const filePath=path.join(dlAttachmentDir,path.basename(row.stored_name));
 if(!fs.existsSync(filePath))return res.status(404).json({error:'File dokumen tidak ditemukan.'});
 res.setHeader('Content-Type',row.mime_type);
 res.setHeader('Content-Disposition',"inline; filename*=UTF-8''"+encodeURIComponent(path.basename(row.file_name||'dokumen')));
 res.setHeader('X-Content-Type-Options','nosniff');
 res.sendFile(filePath);
});

app.patch('/api/admin/dl-requests/:id',auth('admin'),(req,res)=>{
 const id=Number(req.params.id),{status,adminNote}=req.body||{};
 if(!Number.isInteger(id)||!['pending','approved','rejected'].includes(status))return res.status(400).json({error:'Status pengajuan tidak valid.'});
 const row=db.prepare('SELECT * FROM dl_requests WHERE id=?').get(id);if(!row)return res.status(404).json({error:'Pengajuan tidak ditemukan.'});
 const tx=db.transaction(()=>{db.prepare("UPDATE dl_requests SET status=?,admin_note=?,reviewed_at=CASE WHEN ?='pending' THEN NULL ELSE CURRENT_TIMESTAMP END WHERE id=?").run(status,typeof adminNote==='string'?adminNote.trim().slice(0,500):null,status,id);db.prepare('DELETE FROM approved_dl_days WHERE request_id=?').run(id);if(status==='approved'){let d=new Date(row.start_date+'T12:00:00Z'),end=new Date(row.end_date+'T12:00:00Z');for(;d<=end;d.setUTCDate(d.getUTCDate()+1)){const date=d.toISOString().slice(0,10);db.prepare('INSERT OR REPLACE INTO approved_dl_days(student_id,work_date,request_id) VALUES(?,?,?)').run(row.student_id,date,id);}}});tx();
 res.json({message:status==='approved'?'Dinas Luar disetujui dan disinkronkan ke kalender (DL).':status==='rejected'?'Pengajuan Dinas Luar ditolak.':'Pengajuan dikembalikan ke status menunggu.'});
});

app.delete('/api/admin/dl-requests/:id',auth('admin'),(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
 const row=db.prepare('SELECT id,stored_name FROM dl_requests WHERE id=?').get(id);
 if(!row)return res.status(404).json({error:'Pengajuan Dinas Luar tidak ditemukan.'});
 db.prepare('DELETE FROM approved_dl_days WHERE request_id=?').run(id);
 db.prepare('DELETE FROM dl_requests WHERE id=?').run(id);
 if(row.stored_name){try{fs.unlinkSync(path.join(dlAttachmentDir,path.basename(row.stored_name)));}catch(e){if(e.code!=='ENOENT')console.error(e);}}
 res.json({message:'Pengajuan Dinas Luar berhasil dihapus.'});
});

const points = [
  { id: 1, name: 'Titik 1', lat: -6.253380747309959, lng: 106.80758682140858 },
  { id: 2, name: 'Titik 2', lat: -6.303307995191641, lng: 106.89567714747835 },
  { id: 3, name: 'Titik 3', lat: -6.170888085305883, lng: 106.80531900435598 }
];
const RADIUS_M = 150;
const earliestCheckin = '05:00';
const deadline = process.env.CHECKIN_DEADLINE || '08:30';
const effectiveWorkMinutes = Number(process.env.EFFECTIVE_WORK_MINUTES || 495);
const breakMinutes = Number(process.env.BREAK_DURATION_MINUTES || 30);
if (!Number.isInteger(effectiveWorkMinutes) || effectiveWorkMinutes < 1 || !Number.isInteger(breakMinutes) || breakMinutes < 0) {
  console.error('EFFECTIVE_WORK_MINUTES dan BREAK_DURATION_MINUTES harus berupa angka menit yang valid.');
  process.exit(1);
}
const adminUsername = process.env.ADMIN_USERNAME || 'admin';

function jakartaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}
function localDateTime(date = new Date()) {
  const p = jakartaParts(date);
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}`, hourMinute: `${p.hour}:${p.minute}` };
}
function distanceMeters(aLat, aLng, bLat, bLng) {
  const rad = n => n * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const x = Math.sin(dLat/2)**2 + Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
}

function auth(role) {
  return (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (role && payload.role !== role) {
        return res.status(403).json({ error: 'Akses tidak diizinkan.' });
      }
      if (payload.role === 'student') {
        const student = db.prepare(
          'SELECT id FROM students WHERE id=? AND active=1'
        ).get(payload.id);
        if (!student) {
          return res.status(401).json({
            error: 'Akun mahasiswa sudah tidak aktif atau telah dihapus.'
          });
        }
      }
      req.user = payload;
      next();
    } catch {
      return res.status(401).json({
        error: 'Sesi tidak valid atau sudah berakhir.'
      });
    }
  };
}


// SICK_LEAVE_FEATURE_V1
const sickLeaveDir = path.join(__dirname, 'private', 'sick-leave');
fs.mkdirSync(sickLeaveDir, { recursive: true });
const sickMimeByExt = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.pdf': 'application/pdf' };
function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
function safeLeave(row) {
  return {
    id: row.id, start_date: row.start_date, end_date: row.end_date,
    reason: row.reason, file_name: row.file_name, status: row.status,
    admin_note: row.admin_note, created_at: row.created_at,
    reviewed_at: row.reviewed_at, nim: row.nim, name: row.name
  };
}
app.post('/api/student/sick-leaves', auth('student'), (req, res) => {
  const { startDate, endDate, reason, fileName, mimeType, fileData } = req.body || {};
  if (!validDate(startDate) || !validDate(endDate) || endDate < startDate) {
    return res.status(400).json({ error: 'Tanggal mulai atau selesai tidak valid.' });
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 1000) {
    return res.status(400).json({ error: 'Alasan sakit wajib diisi (maksimal 1.000 karakter).' });
  }
  if (typeof fileName !== 'string' || typeof fileData !== 'string') {
    return res.status(400).json({ error: 'Surat dokter wajib dilampirkan.' });
  }
  const ext = path.extname(fileName).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(sickMimeByExt, ext) || sickMimeByExt[ext] !== mimeType) {
    return res.status(400).json({ error: 'Lampiran harus berupa JPG, PNG, atau PDF.' });
  }
  const match = fileData.match(/^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/);
  if (!match || match[1] !== mimeType) return res.status(400).json({ error: 'Format lampiran tidak valid.' });
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
    return res.status(400).json({ error: 'Ukuran surat dokter maksimal 5 MB.' });
  }
  const overlap = db.prepare(
    "SELECT id FROM sick_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date < ? OR start_date > ?)"
  ).get(req.user.id, startDate, endDate);
  const annualOverlap = db.prepare("SELECT id FROM annual_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date < ? OR start_date > ?)").get(req.user.id,startDate,endDate);
  const dlOverlap = db.prepare("SELECT id FROM dl_requests WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date < ? OR start_date > ?)").get(req.user.id,startDate,endDate);
  if (overlap || annualOverlap || dlOverlap) return res.status(409).json({ error: 'Rentang tanggal bertabrakan dengan pengajuan cuti atau dinas luar yang masih diproses atau sudah disetujui.' });
  const storedName = crypto.randomBytes(20).toString('hex') + ext;
  fs.writeFileSync(path.join(sickLeaveDir, storedName), buffer, { flag: 'wx' });
  try {
    const info = db.prepare(
      'INSERT INTO sick_leaves (student_id,start_date,end_date,reason,file_name,stored_name,mime_type) VALUES (?,?,?,?,?,?,?)'
    ).run(req.user.id, startDate, endDate, reason.trim(), path.basename(fileName).slice(0, 180), storedName, mimeType);
    res.status(201).json({ message: 'Pengajuan izin sakit berhasil dikirim kepada admin.', id: info.lastInsertRowid });
  } catch (e) {
    try { fs.unlinkSync(path.join(sickLeaveDir, storedName)); } catch {}
    console.error('Gagal menyimpan pengajuan izin sakit:', e);
    res.status(500).json({ error: 'Gagal menyimpan pengajuan izin sakit.' });
  }
});

app.patch('/api/student/sick-leaves/:id', auth('student'), (req, res) => {
  const id = Number(req.params.id);
  const { startDate, endDate, reason, fileName, mimeType, fileData } = req.body || {};

  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'ID pengajuan tidak valid.' });
  }

  const row = db.prepare(
    'SELECT * FROM sick_leaves WHERE id=? AND student_id=?'
  ).get(id, req.user.id);

  if (!row) return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
  if (row.status !== 'pending') {
    return res.status(409).json({ error: 'Hanya pengajuan yang masih menunggu yang dapat diedit.' });
  }

  if (!validDate(startDate) || !validDate(endDate) || endDate < startDate) {
    return res.status(400).json({ error: 'Tanggal tidak valid.' });
  }

  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 1000) {
    return res.status(400).json({ error: 'Alasan sakit wajib diisi.' });
  }

  const overlap = db.prepare(
    "SELECT id FROM sick_leaves WHERE student_id=? AND id<>? AND status IN ('pending','approved') AND NOT(end_date < ? OR start_date > ?)"
  ).get(req.user.id, id, startDate, endDate);

  const annualOverlap = db.prepare("SELECT id FROM annual_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date < ? OR start_date > ?)").get(req.user.id,startDate,endDate);
  const dlOverlap = db.prepare("SELECT id FROM dl_requests WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date < ? OR start_date > ?)").get(req.user.id,startDate,endDate);
  if (overlap || annualOverlap || dlOverlap) return res.status(409).json({ error: 'Tanggal bertabrakan dengan pengajuan izin, cuti, atau dinas luar lainnya.' });

  let newStoredName = null;
  let newFileName = row.file_name;
  let newMimeType = row.mime_type;

  if (fileName !== undefined || mimeType !== undefined || fileData !== undefined) {
    if (typeof fileName !== 'string' || typeof mimeType !== 'string' || typeof fileData !== 'string') {
      return res.status(400).json({ error: 'Lampiran pengganti tidak lengkap.' });
    }

    const ext = path.extname(fileName).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(sickMimeByExt, ext) || sickMimeByExt[ext] !== mimeType) {
      return res.status(400).json({ error: 'Lampiran harus JPG, PNG, atau PDF.' });
    }

    const match = fileData.match(/^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/);
    if (!match || match[1] !== mimeType) {
      return res.status(400).json({ error: 'Format lampiran tidak valid.' });
    }

    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Ukuran lampiran maksimal 5 MB.' });
    }

    newStoredName = crypto.randomBytes(20).toString('hex') + ext;
    try {
      fs.writeFileSync(path.join(sickLeaveDir, newStoredName), buffer, { flag: 'wx' });
    } catch {
      return res.status(500).json({ error: 'Gagal menyimpan lampiran baru.' });
    }

    newFileName = path.basename(fileName).slice(0, 180);
    newMimeType = mimeType;
  }

  try {
    db.prepare(`
      UPDATE sick_leaves
      SET start_date=?, end_date=?, reason=?, file_name=?, stored_name=?, mime_type=?
      WHERE id=? AND student_id=? AND status='pending'
    `).run(
      startDate, endDate, reason.trim(),
      newFileName, newStoredName || row.stored_name,
      newMimeType, id, req.user.id
    );

    if (newStoredName) {
      try { fs.unlinkSync(path.join(sickLeaveDir, row.stored_name)); } catch {}
    }

    res.json({ message: 'Pengajuan izin sakit berhasil diperbarui.' });
  } catch (e) {
    if (newStoredName) {
      try { fs.unlinkSync(path.join(sickLeaveDir, newStoredName)); } catch {}
    }
    console.error(e);
    res.status(500).json({ error: 'Gagal memperbarui pengajuan.' });
  }
});

app.delete('/api/student/sick-leaves/:id', auth('student'), (req,res)=>{
  const id=Number(req.params.id);
  if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
  const row=db.prepare("SELECT id,stored_name FROM sick_leaves WHERE id=? AND student_id=?").get(id,req.user.id);
  if(!row)return res.status(404).json({error:'Pengajuan tidak ditemukan.'});
  const pending=db.prepare("DELETE FROM sick_leaves WHERE id=? AND student_id=? AND status='pending'").run(id,req.user.id);
  if(!pending.changes)return res.status(409).json({error:'Hanya pengajuan yang masih menunggu yang dapat dihapus.'});
  if(row.stored_name){try{fs.unlinkSync(path.join(sickLeaveDir,path.basename(row.stored_name)));}catch(e){if(e.code!=='ENOENT')console.error(e);}}
  res.json({message:'Pengajuan izin sakit berhasil dihapus.'});
});

app.get('/api/student/sick-leaves', auth('student'), (req, res) => {
  const rows = db.prepare(
    'SELECT * FROM sick_leaves WHERE student_id=? ORDER BY created_at DESC, id DESC'
  ).all(req.user.id);
  res.json(rows.map(safeLeave));
});
app.get('/api/admin/sick-leaves', auth('admin'), (req, res) => {
  const rows = db.prepare(
    'SELECT l.*,s.nim,s.name FROM sick_leaves l JOIN students s ON s.id=l.student_id ORDER BY CASE l.status WHEN \'pending\' THEN 0 ELSE 1 END, l.created_at DESC'
  ).all();
  res.json(rows.map(safeLeave));
});
app.patch('/api/admin/sick-leaves/:id', auth('admin'), (req, res) => {
  const id = Number(req.params.id);
  const { status, adminNote } = req.body || {};

  if (!Number.isInteger(id) || id < 1 || !['pending', 'approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Keputusan izin tidak valid.' });
  }

  const row = db.prepare('SELECT id FROM sick_leaves WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'Pengajuan izin tidak ditemukan.' });

  if (status === 'pending') {
    db.prepare(`
      UPDATE sick_leaves
      SET status='pending', admin_note=NULL, reviewed_at=NULL
      WHERE id=?
    `).run(id);

    return res.json({ message: 'Keputusan dibatalkan. Pengajuan kembali menunggu.' });
  }

  db.prepare(`
    UPDATE sick_leaves
    SET status=?, admin_note=?, reviewed_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(
    status,
    typeof adminNote === 'string' ? adminNote.trim().slice(0, 500) : null,
    id
  );

  db.prepare("DELETE FROM approved_leave_days WHERE source_type='sick' AND source_id=?").run(id);
  if (status === 'approved') {
    const sickRow = db.prepare('SELECT student_id,start_date,end_date FROM sick_leaves WHERE id=?').get(id);
    const d = new Date(sickRow.start_date + 'T12:00:00Z');
    const end = new Date(sickRow.end_date + 'T12:00:00Z');
    for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      db.prepare("INSERT OR REPLACE INTO approved_leave_days(student_id,leave_date,leave_code,source_type,source_id) VALUES(?,?,'CS','sick',?)").run(sickRow.student_id,d.toISOString().slice(0,10),id);
    }
  }
  res.json({ message: status === 'approved' ? 'Cuti Sakit disetujui dan disinkronkan ke kalender (CS).' : status === 'rejected' ? 'Cuti Sakit ditolak.' : 'Pengajuan dikembalikan ke status menunggu.' });
});
app.delete('/api/admin/sick-leaves/:id', auth('admin'), (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({
      error: 'ID pengajuan tidak valid.'
    });
  }

  try {
    const row = db.prepare(
      'SELECT id, stored_name FROM sick_leaves WHERE id=?'
    ).get(id);

    if (!row) {
      return res.status(404).json({
        error: 'Pengajuan izin sakit tidak ditemukan.'
      });
    }

    db.prepare("DELETE FROM approved_leave_days WHERE source_type='sick' AND source_id=?").run(id);
    db.prepare(
      'DELETE FROM sick_leaves WHERE id=?'
    ).run(id);

    if (row.stored_name) {
      try {
        fs.unlinkSync(
          path.join(sickLeaveDir, path.basename(row.stored_name))
        );
      } catch (e) {
        if (e.code !== 'ENOENT') {
          console.error('Gagal menghapus lampiran:', e);
        }
      }
    }

    res.json({
      message: 'Pengajuan izin sakit berhasil dihapus.'
    });
  } catch (e) {
    console.error('Gagal menghapus pengajuan izin sakit:', e);
    res.status(500).json({
      error: 'Gagal menghapus pengajuan izin sakit.'
    });
  }
});
app.get('/api/admin/sick-leaves/:id/file', auth('admin'), (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT file_name,stored_name,mime_type FROM sick_leaves WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'Lampiran tidak ditemukan.' });
  const filePath = path.join(sickLeaveDir, row.stored_name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Berkas surat dokter tidak ditemukan di server.' });
  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(row.file_name));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(filePath);
});

// CUTI TAHUNAN (CT): dokumen pengajuan wajib dan hanya dapat diakses admin.
const annualLeaveDir = path.join(__dirname, 'private', 'annual-leave');
fs.mkdirSync(annualLeaveDir, { recursive: true });
app.post('/api/student/annual-leaves', auth('student'), (req, res) => {
  const { startDate, endDate, reason, fileName, mimeType, fileData } = req.body || {};
  if (!validDate(startDate) || !validDate(endDate) || endDate < startDate) return res.status(400).json({error:'Tanggal cuti tidak valid.'});
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 1000) return res.status(400).json({error:'Alasan cuti wajib diisi.'});
  if (typeof fileName !== 'string' || typeof fileData !== 'string') return res.status(400).json({error:'Bukti pengajuan cuti tahunan wajib dilampirkan.'});
  const ext=path.extname(fileName).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(sickMimeByExt,ext) || sickMimeByExt[ext]!==mimeType) return res.status(400).json({error:'Lampiran harus JPG, PNG, atau PDF.'});
  const match=fileData.match(/^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/);
  if (!match || match[1]!==mimeType) return res.status(400).json({error:'Format lampiran tidak valid.'});
  const buffer=Buffer.from(match[2],'base64');
  if (!buffer.length || buffer.length>5*1024*1024) return res.status(400).json({error:'Ukuran lampiran maksimal 5 MB.'});
  const overlap=db.prepare("SELECT id FROM annual_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate);
  const sickOverlap=db.prepare("SELECT id FROM sick_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate);
  const dlOverlap=db.prepare("SELECT id FROM dl_requests WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate);
  if(overlap||sickOverlap||dlOverlap) return res.status(409).json({error:'Tanggal bertabrakan dengan pengajuan cuti/izin lain yang masih diproses atau disetujui.'});
  const stored=crypto.randomBytes(20).toString('hex')+ext; fs.writeFileSync(path.join(annualLeaveDir,stored),buffer,{flag:'wx'});
  try { const info=db.prepare('INSERT INTO annual_leaves (student_id,start_date,end_date,reason,file_name,stored_name,mime_type) VALUES (?,?,?,?,?,?,?)').run(req.user.id,startDate,endDate,reason.trim(),path.basename(fileName).slice(0,180),stored,mimeType); res.status(201).json({message:'Pengajuan Cuti Tahunan (CT) berhasil dikirim.',id:info.lastInsertRowid}); }
  catch(e){try{fs.unlinkSync(path.join(annualLeaveDir,stored))}catch{}; console.error(e); res.status(500).json({error:'Gagal menyimpan pengajuan cuti tahunan.'});}
});

app.patch('/api/student/annual-leaves/:id', auth('student'), (req,res)=>{
 const id=Number(req.params.id),{startDate,endDate,reason,fileName,mimeType,fileData}=req.body||{};
 if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
 const row=db.prepare('SELECT * FROM annual_leaves WHERE id=? AND student_id=?').get(id,req.user.id);
 if(!row)return res.status(404).json({error:'Pengajuan tidak ditemukan.'});
 if(row.status!=='pending')return res.status(409).json({error:'Hanya pengajuan yang masih menunggu yang dapat diedit.'});
 if(!validDate(startDate)||!validDate(endDate)||endDate<startDate)return res.status(400).json({error:'Tanggal cuti tidak valid.'});
 if(typeof reason!=='string'||!reason.trim()||reason.trim().length>1000)return res.status(400).json({error:'Alasan cuti wajib diisi.'});
 const sickOverlap=db.prepare("SELECT id FROM sick_leaves WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate);
 const dlOverlap=db.prepare("SELECT id FROM dl_requests WHERE student_id=? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,startDate,endDate);
 const annualOverlap=db.prepare("SELECT id FROM annual_leaves WHERE student_id=? AND id<>? AND status IN ('pending','approved') AND NOT(end_date<? OR start_date>?)").get(req.user.id,id,startDate,endDate);
 if(sickOverlap||dlOverlap||annualOverlap)return res.status(409).json({error:'Tanggal bertabrakan dengan pengajuan izin, cuti, atau dinas luar lainnya.'});
 let newStored=null,newFileName=row.file_name,newMime=row.mime_type;
 if(fileName!==undefined||mimeType!==undefined||fileData!==undefined){
  if(typeof fileName!=='string'||typeof mimeType!=='string'||typeof fileData!=='string')return res.status(400).json({error:'Lampiran pengganti tidak lengkap.'});
  const ext=path.extname(fileName).toLowerCase();
  if(!Object.prototype.hasOwnProperty.call(sickMimeByExt,ext)||sickMimeByExt[ext]!==mimeType)return res.status(400).json({error:'Lampiran harus JPG, PNG, atau PDF.'});
  const match=fileData.match(/^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/);
  if(!match||match[1]!==mimeType)return res.status(400).json({error:'Format lampiran tidak valid.'});
  const buffer=Buffer.from(match[2],'base64');
  if(!buffer.length||buffer.length>5*1024*1024)return res.status(400).json({error:'Ukuran lampiran maksimal 5 MB.'});
  newStored=crypto.randomBytes(20).toString('hex')+ext;
  try{fs.writeFileSync(path.join(annualLeaveDir,newStored),buffer,{flag:'wx'});}catch{return res.status(500).json({error:'Gagal menyimpan lampiran baru.'});}
  newFileName=path.basename(fileName).slice(0,180);newMime=mimeType;
 }
 try{
  db.prepare("UPDATE annual_leaves SET start_date=?,end_date=?,reason=?,file_name=?,stored_name=?,mime_type=? WHERE id=? AND student_id=? AND status='pending'").run(startDate,endDate,reason.trim(),newFileName,newStored||row.stored_name,newMime,id,req.user.id);
  if(newStored){try{fs.unlinkSync(path.join(annualLeaveDir,row.stored_name));}catch{}}
  res.json({message:'Pengajuan Cuti Tahunan berhasil diperbarui.'});
 }catch(e){if(newStored){try{fs.unlinkSync(path.join(annualLeaveDir,newStored));}catch{}};console.error(e);res.status(500).json({error:'Gagal memperbarui pengajuan cuti tahunan.'});}
});
app.delete('/api/student/annual-leaves/:id', auth('student'), (req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
 const row=db.prepare("SELECT * FROM annual_leaves WHERE id=? AND student_id=?").get(id,req.user.id);
 if(!row)return res.status(404).json({error:'Pengajuan tidak ditemukan.'});
 if(row.status!=='pending')return res.status(409).json({error:'Hanya pengajuan yang masih menunggu yang dapat dihapus.'});
 db.prepare("DELETE FROM annual_leaves WHERE id=? AND student_id=? AND status='pending'").run(id,req.user.id);
 try{fs.unlinkSync(path.join(annualLeaveDir,path.basename(row.stored_name)));}catch(e){if(e.code!=='ENOENT')console.error(e);}
 res.json({message:'Pengajuan Cuti Tahunan berhasil dihapus.'});
});
app.get('/api/student/annual-leaves', auth('student'), (req,res)=>res.json(db.prepare('SELECT id,start_date,end_date,reason,status,admin_note,created_at,reviewed_at,file_name FROM annual_leaves WHERE student_id=? ORDER BY created_at DESC').all(req.user.id)));
app.get('/api/admin/annual-leaves', auth('admin'), (req,res)=>res.json(db.prepare('SELECT a.*,s.nim,s.name FROM annual_leaves a JOIN students s ON s.id=a.student_id ORDER BY CASE a.status WHEN \'pending\' THEN 0 ELSE 1 END,a.created_at DESC').all()));
app.get('/api/admin/annual-leaves/:id/file', auth('admin'), (req,res)=>{const row=db.prepare('SELECT file_name,stored_name,mime_type FROM annual_leaves WHERE id=?').get(Number(req.params.id)); if(!row)return res.status(404).json({error:'Lampiran tidak ditemukan.'}); const f=path.join(annualLeaveDir,row.stored_name); if(!fs.existsSync(f))return res.status(404).json({error:'Berkas tidak ditemukan.'}); res.setHeader('Content-Type',row.mime_type);res.setHeader('Content-Disposition',"inline; filename*=UTF-8''"+encodeURIComponent(row.file_name));res.setHeader('X-Content-Type-Options','nosniff');res.sendFile(f);});
app.patch('/api/admin/annual-leaves/:id', auth('admin'), (req,res)=>{
 const id=Number(req.params.id),{status,adminNote}=req.body||{}; if(!Number.isInteger(id)||!['pending','approved','rejected'].includes(status))return res.status(400).json({error:'Keputusan tidak valid.'});
 const row=db.prepare('SELECT * FROM annual_leaves WHERE id=?').get(id);if(!row)return res.status(404).json({error:'Pengajuan tidak ditemukan.'});
 const tx=db.transaction(()=>{db.prepare('UPDATE annual_leaves SET status=?,admin_note=?,reviewed_at=CASE WHEN ?=\'pending\' THEN NULL ELSE CURRENT_TIMESTAMP END WHERE id=?').run(status,typeof adminNote==='string'?adminNote.trim().slice(0,500):null,status,id);db.prepare("DELETE FROM approved_leave_days WHERE source_type='annual' AND source_id=?").run(id);if(status==='approved'){let d=new Date(row.start_date+'T12:00:00Z'),end=new Date(row.end_date+'T12:00:00Z');for(;d<=end;d.setUTCDate(d.getUTCDate()+1)){const date=d.toISOString().slice(0,10);db.prepare("INSERT OR REPLACE INTO approved_leave_days(student_id,leave_date,leave_code,source_type,source_id) VALUES(?,?,'CT','annual',?)").run(row.student_id,date,id);}}});tx();res.json({message:status==='approved'?'Cuti Tahunan disetujui dan disinkronkan ke kalender (CT).':status==='rejected'?'Cuti Tahunan ditolak.':'Pengajuan dikembalikan ke status menunggu.'});
});

app.delete('/api/admin/annual-leaves/:id',auth('admin'),(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'ID pengajuan tidak valid.'});
 const row=db.prepare('SELECT id,stored_name FROM annual_leaves WHERE id=?').get(id);
 if(!row)return res.status(404).json({error:'Pengajuan Cuti Tahunan tidak ditemukan.'});
 db.prepare("DELETE FROM approved_leave_days WHERE source_type='annual' AND source_id=?").run(id);
 db.prepare('DELETE FROM annual_leaves WHERE id=?').run(id);
 if(row.stored_name){try{fs.unlinkSync(path.join(annualLeaveDir,path.basename(row.stored_name)));}catch(e){if(e.code!=='ENOENT')console.error(e);}}
 res.json({message:'Pengajuan Cuti Tahunan berhasil dihapus.'});
});

app.get('/api/config', (req, res) => res.json({ points, radiusMeters: RADIUS_M, earliestCheckin, workStart, checkinDeadline: deadline, effectiveWorkMinutes, breakMinutes, fridayEffectiveWorkMinutes: 420, fridayBreakMinutes: 90, fridayCheckout: '16:00', timezone: 'Asia/Jakarta' }));

const defaultWorkdays = [
  { weekday: 0, enabled: 0 },
  { weekday: 1, enabled: 1 },
  { weekday: 2, enabled: 1 },
  { weekday: 3, enabled: 1 },
  { weekday: 4, enabled: 1 },
  { weekday: 5, enabled: 1 },
  { weekday: 6, enabled: 0 }
];

const saveDefaultWorkdays = db.prepare(`
  INSERT OR IGNORE INTO workday_settings (weekday, enabled)
  VALUES (?, ?)
`);

for (const day of defaultWorkdays) {
  saveDefaultWorkdays.run(day.weekday, day.enabled);
}

app.get('/api/admin/workdays', auth('admin'), (req, res) => {
  const days = db.prepare(`
    SELECT weekday, enabled
    FROM workday_settings
    ORDER BY weekday
  `).all();

  res.json({ days });
});

app.put('/api/admin/workdays', auth('admin'), (req, res) => {
  const { days } = req.body || {};

  if (!Array.isArray(days) || days.length !== 7) {
    return res.status(400).json({ error: 'Pengaturan harus memuat 7 hari.' });
  }

  const valid = days.every(day =>
    Number.isInteger(day.weekday) &&
    day.weekday >= 0 &&
    day.weekday <= 6 &&
    (day.enabled === 0 || day.enabled === 1 || day.enabled === true || day.enabled === false)
  );

  if (!valid || new Set(days.map(day => day.weekday)).size !== 7) {
    return res.status(400).json({ error: 'Pengaturan hari kerja tidak valid.' });
  }

  const updateDay = db.prepare(`
    INSERT INTO workday_settings (weekday, enabled)
    VALUES (?, ?)
    ON CONFLICT(weekday) DO UPDATE SET enabled=excluded.enabled
  `);

  const saveDays = db.transaction(() => {
    for (const day of days) {
      updateDay.run(day.weekday, day.enabled ? 1 : 0);
    }
  });

  saveDays();

  res.json({ message: 'Pengaturan hari kerja berhasil disimpan.' });
});

app.get('/api/admin/holidays', auth('admin'), (req, res) => {
  const holidays = db.prepare(`
    SELECT holiday_date, description
    FROM holidays
    ORDER BY holiday_date
  `).all();

  res.json({ holidays });
});

app.post('/api/admin/holidays', auth('admin'), (req, res) => {
  const { date, description } = req.body || {};

  if (
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(Date.parse(`${date}T00:00:00Z`))
  ) {
    return res.status(400).json({ error: 'Tanggal libur tidak valid.' });
  }

  db.prepare(`
    INSERT INTO holidays (holiday_date, description)
    VALUES (?, ?)
    ON CONFLICT(holiday_date)
    DO UPDATE SET description=excluded.description
  `).run(date, String(description || '').trim().slice(0, 120));

  res.json({ message: 'Hari libur berhasil disimpan.' });
});

app.delete('/api/admin/holidays/:date', auth('admin'), (req, res) => {
  const date = req.params.date;

  const result = db.prepare(`
    DELETE FROM holidays WHERE holiday_date=?
  `).run(date);

  if (!result.changes) {
    return res.status(404).json({ error: 'Tanggal libur tidak ditemukan.' });
  }

  res.json({ message: 'Hari libur berhasil dihapus.' });
});

app.get('/api/admin/wfh-assignments', auth('admin'), (req, res) => {
  const assignments = db.prepare(`
    SELECT
      w.id,
      w.assignment_date,
      w.student_id,
      s.nim,
      s.name
    FROM wfh_assignments w
    JOIN students s ON s.id = w.student_id
    ORDER BY w.assignment_date DESC, s.name
  `).all();

  res.json({ assignments });
});

app.post('/api/admin/wfh-assignments', auth('admin'), (req, res) => {
  const { date, studentId } = req.body || {};
  const id = Number(studentId);

  if (
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(Date.parse(`${date}T00:00:00Z`))
  ) {
    return res.status(400).json({ error: 'Tanggal WFH tidak valid.' });
  }

  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Mahasiswa tidak valid.' });
  }

  const student = db.prepare(
    'SELECT id FROM students WHERE id=? AND active=1'
  ).get(id);

  if (!student) {
    return res.status(404).json({ error: 'Mahasiswa aktif tidak ditemukan.' });
  }

  if (db.prepare(
    'SELECT 1 FROM holidays WHERE holiday_date=?'
  ).get(date)) {
    return res.status(400).json({ error: 'Tanggal tersebut sudah ditetapkan sebagai hari libur.' });
  }
const weekday = new Date(`${date}T12:00:00+07:00`).getDay();

const workday = db.prepare(`
  SELECT enabled FROM workday_settings WHERE weekday=?
`).get(weekday);

if (!workday || !workday.enabled) {
  return res.status(400).json({
    error: 'Tanggal tersebut bukan hari kerja yang diaktifkan admin.'
  });
}
  db.prepare(`
    INSERT OR IGNORE INTO wfh_assignments (assignment_date, student_id)
    VALUES (?, ?)
  `).run(date, id);

  res.json({ message: 'Penugasan WFH berhasil disimpan.' });
});

app.delete('/api/admin/wfh-assignments/:id', auth('admin'), (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'ID penugasan tidak valid.' });
  }

  const result = db.prepare(
    'DELETE FROM wfh_assignments WHERE id=?'
  ).run(id);

  if (!result.changes) {
    return res.status(404).json({ error: 'Penugasan WFH tidak ditemukan.' });
  }

  res.json({ message: 'Penugasan WFH berhasil dibatalkan.' });
});

app.post('/api/login/student', (req, res) => {
  const { nim, password } = req.body || {};
  if (!nim || !password) return res.status(400).json({ error: 'NIM dan password wajib diisi.' });
  const student = db.prepare('SELECT * FROM students WHERE nim=? AND active=1').get(String(nim).trim());
  if (!student || !bcrypt.compareSync(String(password), student.password_hash)) return res.status(401).json({ error: 'NIM atau password salah.' });
  const token = jwt.sign({ role: 'student', id: student.id, nim: student.nim, name: student.name }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, user: { nim: student.nim, name: student.name, role: 'student' } });
});
app.post('/api/login/admin', (req, res) => {
  const { username, password } = req.body || {};
  const candidate = typeof password === 'string' ? Buffer.from(password) : Buffer.alloc(0);
  const expected = Buffer.from(String(process.env.ADMIN_PASSWORD));
  const ok = username === adminUsername && candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  if (!ok) return res.status(401).json({ error: 'Username atau password admin salah.' });
  const token = jwt.sign({ role: 'admin', username }, JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, user: { username, role: 'admin' } });
});

// QR dinamis
app.get('/api/qr', async (req, res) => {
  const ttl = Math.max(20, Math.min(180, Number(process.env.QR_TTL_SECONDS || 60)));
  const payload = jwt.sign({ purpose: 'attendance', nonce: crypto.randomBytes(12).toString('hex') }, QR_SECRET, { expiresIn: ttl });
  const dataUrl = await QRCode.toDataURL(payload, { width: 420, margin: 2 });
  res.json({ qr: dataUrl, expiresIn: ttl, serverTime: new Date().toISOString() });
});

app.get('/api/admin/qr', auth('admin'), async (req, res) => {
  const ttl = Math.max(20, Math.min(180, Number(process.env.QR_TTL_SECONDS || 60)));
  const payload = jwt.sign({ purpose: 'attendance', nonce: crypto.randomBytes(12).toString('hex') }, QR_SECRET, { expiresIn: ttl });
  const dataUrl = await QRCode.toDataURL(payload, { width: 280, margin: 2 });
  res.json({ qr: dataUrl, token: payload, expiresIn: ttl, serverTime: new Date().toISOString() });
});

app.post('/api/attendance', auth('student'), (req, res) => {
  const { qrToken, type, latitude, longitude, accuracy } = req.body || {};
  if (!['masuk','pulang'].includes(type)) return res.status(400).json({ error: 'Jenis presensi tidak valid.' });
  if (![latitude, longitude].every(v => Number.isFinite(Number(v))) || !qrToken) return res.status(400).json({ error: 'QR dan koordinat GPS wajib tersedia.' });
  try {
    const qr = jwt.verify(qrToken, QR_SECRET);
    if (qr.purpose !== 'attendance') throw new Error('purpose');
  } catch { return res.status(400).json({ error: 'QR Code tidak valid atau sudah kedaluwarsa. Silakan scan ulang.' }); }

  const lat = Number(latitude), lng = Number(longitude), acc = Number.isFinite(Number(accuracy)) ? Number(accuracy) : null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return res.status(400).json({ error: 'Koordinat GPS tidak valid.' });
  const nearest = points.map(p => ({ ...p, distance: distanceMeters(lat, lng, p.lat, p.lng) })).sort((a,b) => a.distance-b.distance)[0];
  if (nearest.distance > RADIUS_M) return res.status(403).json({ error: `Di luar area presensi. Jarak ke titik terdekat ${Math.round(nearest.distance)} meter; batas 150 meter.` });

  const now = new Date();
  const local = localDateTime(now);
  const personalSchedule = db.prepare(`
    SELECT schedule_type FROM student_schedules
    WHERE student_id=? AND work_date=?
  `).get(req.user.id, local.date);

  if (!personalSchedule) {
    const weekday = new Date(`${local.date}T12:00:00+07:00`).getDay();
    const workdaySetting = db.prepare(`
      SELECT enabled FROM workday_settings WHERE weekday=?
    `).get(weekday);

    if (!workdaySetting || !workdaySetting.enabled) {
      return res.status(403).json({
        error: 'Belum ada jadwal WFO untuk Anda pada tanggal ini.'
      });
    }

    const holiday = db.prepare(`
      SELECT holiday_date FROM holidays WHERE holiday_date=?
    `).get(local.date);

    if (holiday) {
      return res.status(403).json({
        error: 'Tanggal ini ditetapkan sebagai hari libur.'
      });
    }
  }

  const approvedDL = db.prepare('SELECT work_date FROM approved_dl_days WHERE student_id=? AND work_date=?').get(req.user.id, local.date);
  const approvedLeave = db.prepare('SELECT leave_code FROM approved_leave_days WHERE student_id=? AND leave_date=?').get(req.user.id,local.date);
  if (approvedDL || (personalSchedule && personalSchedule.schedule_type==='DL')) return res.status(403).json({error:'Jadwal Anda hari ini Dinas Luar (DL). Presensi kantor tidak dibuka.'});
  if (approvedLeave) return res.status(403).json({error:approvedLeave.leave_code==='CS'?'Anda sedang Cuti Sakit (CS). Presensi tidak dibuka.':'Anda sedang Cuti Tahunan (CT). Presensi tidak dibuka.'});

  if (personalSchedule && personalSchedule.schedule_type !== 'WFO') {
    return res.status(403).json({
      error: personalSchedule.schedule_type === 'WFH'
        ? 'Jadwal Anda hari ini WFH. Gunakan menu Presensi WFH.'
        : personalSchedule.schedule_type === 'DL' ? 'Jadwal Anda hari ini Dinas Luar (DL).' : 'Jadwal Anda hari ini OFF. Presensi tidak dibuka.'
    });
  }

  if (!personalSchedule) {
    const wfhAssignment = db.prepare(`
      SELECT id FROM wfh_assignments
      WHERE student_id=? AND assignment_date=?
    `).get(req.user.id, local.date);

    if (wfhAssignment) {
      return res.status(403).json({
        error: 'Anda mendapat jadwal WFH hari ini. Gunakan menu Presensi WFH.'
      });
    }
  }
  if (type === 'masuk' && local.hourMinute < earliestCheckin) {
    return res.status(403).json({ error: `Presensi masuk dibuka mulai pukul ${earliestCheckin} WIB.` });
  }
  const existingIn = db.prepare("SELECT id, local_time FROM attendance WHERE student_id=? AND attendance_date=? AND type='masuk'").get(req.user.id, local.date);
  if (type === 'pulang' && !existingIn) return res.status(400).json({ error: 'Presensi masuk belum tercatat.' });
  const expectedCheckout = type === 'masuk'
    ? targetCheckout(local.date, local.time)
    : (existingIn ? targetCheckout(local.date, existingIn.local_time) : null);
  const actualWorkMinutes = type === 'pulang' && existingIn ? actualEffectiveMinutes(local.date, existingIn.local_time, local.time) : null;
  const rules = dayRules(local.date);
  let revisedCheckout = false;
  try {
    if (type === 'pulang') {
      const prior = db.prepare("SELECT id FROM attendance WHERE student_id=? AND attendance_date=? AND type='pulang'").get(req.user.id, local.date);
      revisedCheckout = Boolean(prior);
      db.prepare(`INSERT INTO attendance (student_id, attendance_date, type, timestamp_utc, local_time, latitude, longitude, accuracy, point_id, distance_m)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id, attendance_date, type) DO UPDATE SET
          timestamp_utc=excluded.timestamp_utc, local_time=excluded.local_time,
          latitude=excluded.latitude, longitude=excluded.longitude, accuracy=excluded.accuracy,
          point_id=excluded.point_id, distance_m=excluded.distance_m`)
        .run(req.user.id, local.date, type, now.toISOString(), local.time, lat, lng, acc, nearest.id, nearest.distance);
    } else {
      db.prepare(`INSERT INTO attendance (student_id, attendance_date, type, timestamp_utc, local_time, latitude, longitude, accuracy, point_id, distance_m)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(req.user.id, local.date, type, now.toISOString(), local.time, lat, lng, acc, nearest.id, nearest.distance);
    }
  } catch (e) {
    if (String(e.code).includes('SQLITE_CONSTRAINT')) return res.status(409).json({ error: `Presensi ${type} hari ini sudah tercatat.` });
    throw e;
  }
  const late = type === 'masuk' && isLate(local.time, deadline);
  res.json({ message: type === 'pulang' && revisedCheckout ? 'Presensi pulang diperbarui. Waktu pulang terakhir yang disimpan.' : `Presensi ${type} berhasil.`, revisedCheckout, type, date: local.date, time: local.time, status: type === 'masuk' ? (late ? 'Terlambat' : 'Tepat waktu') : (actualWorkMinutes >= rules.effectiveWorkMinutes ? 'Durasi terpenuhi' : 'Pulang lebih awal'), expectedCheckout, actualWorkMinutes, effectiveWorkMinutes: rules.effectiveWorkMinutes, breakMinutes: rules.breakMinutes, requiredPresenceMinutes: rules.effectiveWorkMinutes + rules.breakMinutes, point: nearest.name, distanceMeters: Math.round(nearest.distance), accuracy: acc });
});

app.get('/api/student/wfh-status', auth('student'), (req, res) => {
  const local = localDateTime(new Date());

  const assignment = db.prepare(`
    SELECT id FROM wfh_assignments
    WHERE student_id=? AND assignment_date=?
  `).get(req.user.id, local.date);

  const attendance = assignment
    ? db.prepare(`
        SELECT checkin_time, checkout_time, target_checkout,
               checkin_latitude, checkin_longitude, checkin_accuracy,
               checkout_latitude, checkout_longitude, checkout_accuracy
        FROM wfh_attendance
        WHERE student_id=? AND attendance_date=?
      `).get(req.user.id, local.date)
    : null;

  res.json({
    date: local.date,
    assigned: Boolean(assignment),
    attendance: attendance || null,
    checkinOpen: local.hourMinute >= '06:00' && local.hourMinute <= '08:00'
  });
});

app.post('/api/student/wfh-attendance', auth('student'), (req, res) => {
  const { type, latitude, longitude, accuracy } = req.body || {};

  if (!['masuk', 'pulang'].includes(type)) {
    return res.status(400).json({ error: 'Jenis presensi tidak valid.' });
  }

  if (![latitude, longitude].every(v => Number.isFinite(Number(v)))) {
    return res.status(400).json({ error: 'Koordinat GPS wajib tersedia.' });
  }

  const lat = Number(latitude);
  const lng = Number(longitude);
  const acc = Number.isFinite(Number(accuracy)) ? Number(accuracy) : null;

  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Koordinat GPS tidak valid.' });
  }

  const now = new Date();
  const local = localDateTime(now);

  const personalSchedule = db.prepare(`
    SELECT schedule_type FROM student_schedules
    WHERE student_id=? AND work_date=?
  `).get(req.user.id, local.date);

  const assignment = db.prepare(`
    SELECT id FROM wfh_assignments
    WHERE student_id=? AND assignment_date=?
  `).get(req.user.id, local.date);

  if (!personalSchedule || personalSchedule.schedule_type !== 'WFH' || !assignment) {
    return res.status(403).json({ error: 'Anda tidak mendapat jadwal WFH pada tanggal ini.' });
  }

  if (type === 'masuk') {
    if (local.hourMinute < '06:00' || local.hourMinute > '08:00') {
      return res.status(403).json({ error: 'Presensi WFH masuk hanya dibuka pukul 06.00–08.00 WIB.' });
    }

    const existing = db.prepare(`
      SELECT id FROM wfh_attendance
      WHERE student_id=? AND attendance_date=?
    `).get(req.user.id, local.date);

    if (existing) {
      return res.status(409).json({ error: 'Presensi WFH masuk hari ini sudah tercatat.' });
    }

    const effectiveStart = local.hourMinute < '07:00'
      ? '07:00'
      : local.hourMinute;

    const targetCheckout = addMinutesToTime(effectiveStart, 420);

    db.prepare(`
      INSERT INTO wfh_attendance (
        student_id, attendance_date, checkin_time,
        checkin_latitude, checkin_longitude, checkin_accuracy,
        target_checkout
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.user.id, local.date, local.hourMinute,
      lat, lng, acc, targetCheckout
    );

    return res.json({
      message: 'Presensi masuk WFH berhasil.',
      type: 'masuk',
      time: local.hourMinute,
      targetCheckout
    });
  }

  const existing = db.prepare(`
    SELECT * FROM wfh_attendance
    WHERE student_id=? AND attendance_date=?
  `).get(req.user.id, local.date);

  if (!existing || !existing.checkin_time) {
    return res.status(400).json({ error: 'Presensi masuk WFH belum tercatat.' });
  }

  const effectiveStart = existing.checkin_time < '07:00'
    ? '07:00'
    : existing.checkin_time;

  if (local.hourMinute < effectiveStart) {
    return res.status(400).json({ error: 'Waktu pulang belum melewati waktu mulai perhitungan kerja.' });
  }

  const actualWorkMinutes = minutesBetween(effectiveStart, local.hourMinute);

  db.prepare(`
    UPDATE wfh_attendance
    SET checkout_time=?,
        checkout_latitude=?,
        checkout_longitude=?,
        checkout_accuracy=?,
        updated_at=CURRENT_TIMESTAMP
    WHERE student_id=? AND attendance_date=?
  `).run(
    local.hourMinute, lat, lng, acc,
    req.user.id, local.date
  );

  res.json({
    message: 'Presensi pulang WFH berhasil.',
    type: 'pulang',
    time: local.hourMinute,
    targetCheckout: existing.target_checkout,
    actualWorkMinutes,
    status: actualWorkMinutes >= 420 ? 'Durasi terpenuhi' : 'Pulang lebih awal'
  });
});

app.get('/api/student/me', auth('student'), (req, res) => {
  const rows = db.prepare('SELECT attendance_date, type, local_time, point_id, distance_m, accuracy FROM attendance WHERE student_id=? ORDER BY attendance_date DESC, id DESC LIMIT 200').all(req.user.id);
  const byDate = new Map();
  for (const row of rows) {
    if (!byDate.has(row.attendance_date)) byDate.set(row.attendance_date, { attendance_date: row.attendance_date });
    const day = byDate.get(row.attendance_date);
    day[row.type] = row.local_time;
    day[row.type + 'Point'] = row.point_id;
  }
  const attendance = [...byDate.values()].map(day => ({ ...day, expected_checkout: day.masuk ? targetCheckout(day.attendance_date, day.masuk) : null, work_minutes: day.masuk && day.pulang ? actualEffectiveMinutes(day.attendance_date, day.masuk, day.pulang) : null, late: day.masuk ? isLate(day.masuk, deadline) : false }));
  const wfhRows = db.prepare(`SELECT attendance_date, checkin_time, checkout_time, target_checkout FROM wfh_attendance WHERE student_id=? ORDER BY attendance_date DESC LIMIT 200`).all(req.user.id);
  const wfhAttendance = wfhRows.map(row => {
    const start = row.checkin_time && row.checkin_time < '07:00' ? '07:00' : row.checkin_time;
    return { ...row, work_minutes: start && row.checkout_time ? minutesBetween(start, row.checkout_time) : null };
  });
  const local = localDateTime(new Date());
  const todayScheduleBase = db.prepare('SELECT work_date, schedule_type FROM student_schedules WHERE student_id=? AND work_date=?').get(req.user.id, local.date) || null;
  const todayDL = db.prepare('SELECT work_date FROM approved_dl_days WHERE student_id=? AND work_date=?').get(req.user.id,local.date);
  const todayLeave = db.prepare('SELECT leave_code FROM approved_leave_days WHERE student_id=? AND leave_date=?').get(req.user.id,local.date);
  const todaySchedule = todayDL ? {work_date:local.date,schedule_type:'DL'} : todayLeave ? {work_date:local.date,schedule_type:todayLeave.leave_code} : todayScheduleBase;
  const upcomingSchedules = db.prepare(`SELECT work_date, schedule_type FROM student_schedules WHERE student_id=? AND work_date>=? UNION SELECT work_date,'DL' AS schedule_type FROM approved_dl_days WHERE student_id=? AND work_date>=? UNION SELECT leave_date AS work_date,leave_code AS schedule_type FROM approved_leave_days WHERE student_id=? AND leave_date>=? ORDER BY work_date LIMIT 90`).all(req.user.id,local.date,req.user.id,local.date,req.user.id,local.date).filter((r,i,a)=>a.findIndex(x=>x.work_date===r.work_date)===i).map(r=>({...r, schedule_type:db.prepare('SELECT work_date FROM approved_dl_days WHERE student_id=? AND work_date=?').get(req.user.id,r.work_date)?.work_date?'DL':(db.prepare('SELECT leave_code FROM approved_leave_days WHERE student_id=? AND leave_date=?').get(req.user.id,r.work_date)?.leave_code||r.schedule_type)}));
  const approvedLeaveDays = db.prepare("SELECT leave_date, leave_code FROM approved_leave_days WHERE student_id=? AND leave_date>=? UNION ALL SELECT work_date AS leave_date, 'DL' AS leave_code FROM approved_dl_days WHERE student_id=? AND work_date>=? ORDER BY leave_date").all(req.user.id, local.date, req.user.id, local.date);
  const todayWfoRows = db.prepare('SELECT type, local_time FROM attendance WHERE student_id=? AND attendance_date=?').all(req.user.id, local.date);
  const todayWfo = Object.fromEntries(todayWfoRows.map(x => [x.type, x.local_time]));
  const todayWfh = db.prepare('SELECT checkin_time, checkout_time, target_checkout FROM wfh_attendance WHERE student_id=? AND attendance_date=?').get(req.user.id, local.date) || null;
  const todayAttendance = todaySchedule && todaySchedule.schedule_type === 'WFH' ? (todayWfh || {}) : todayWfo;
  const targetCheckoutToday = todaySchedule && todaySchedule.schedule_type === 'WFH' ? (todayWfh?.target_checkout || null) : (todayWfo.masuk ? targetCheckout(local.date, todayWfo.masuk) : null);
  res.json({ user: { nim: req.user.nim, name: req.user.name }, attendance, wfhAttendance, today: { date: local.date, time: local.hourMinute, scheduleType: todaySchedule?.schedule_type || 'WFO', checkin: todayAttendance.masuk || todayAttendance.checkin_time || null, checkout: todayAttendance.pulang || todayAttendance.checkout_time || null, targetCheckout: targetCheckoutToday, flexMinutes: todaySchedule?.schedule_type === 'WFH' ? 0 : dayRules(local.date).breakMinutes }, upcomingSchedules, approvedLeaveDays, schedule: { checkinDeadline: deadline, workStart, effectiveWorkMinutes, breakMinutes, fridayEffectiveWorkMinutes: 420, fridayBreakMinutes: 90, fridayCheckout: '16:00' } });
});

app.get('/api/admin/student-schedules', auth('admin'), (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Bulan tidak valid.' });
  const schedules = db.prepare(`
    SELECT ss.id, ss.student_id, ss.work_date, ss.schedule_type, s.nim, s.name
    FROM student_schedules ss JOIN students s ON s.id=ss.student_id
    WHERE substr(ss.work_date,1,7)=?
    ORDER BY ss.work_date, s.name
  `).all(month);
  const leaveDays = db.prepare(`SELECT a.student_id,a.leave_date,a.leave_code,s.nim,s.name FROM approved_leave_days a JOIN students s ON s.id=a.student_id WHERE substr(a.leave_date,1,7)=? UNION ALL SELECT d.student_id,d.work_date AS leave_date,'DL' AS leave_code,s.nim,s.name FROM approved_dl_days d JOIN students s ON s.id=d.student_id WHERE substr(d.work_date,1,7)=? ORDER BY leave_date,name`).all(month,month);
  res.json({ schedules, leaveDays });
});

app.put('/api/admin/student-schedules/bulk', auth('admin'), (req, res) => {
  const { studentIds, dates, scheduleType } = req.body || {};
  const allowed = ['WFO', 'WFH', 'OFF', 'DL'];
  if (!Array.isArray(studentIds) || !studentIds.length || !Array.isArray(dates) || !dates.length || !allowed.includes(scheduleType)) {
    return res.status(400).json({ error: 'Pilih mahasiswa, tanggal, dan jenis jadwal.' });
  }
  if (studentIds.length > 300 || dates.length > 31 || !studentIds.every(x => Number.isInteger(Number(x)) && Number(x) > 0) || !dates.every(x => /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x+'T00:00:00Z')))) {
    return res.status(400).json({ error: 'Pilihan mahasiswa atau tanggal tidak valid.' });
  }
  const activeIds = new Set(db.prepare(`SELECT id FROM students WHERE active=1 AND id IN (${studentIds.map(() => '?').join(',')})`).all(...studentIds.map(Number)).map(x => x.id));
  if (activeIds.size !== new Set(studentIds.map(Number)).size) return res.status(400).json({ error: 'Pastikan semua mahasiswa yang dipilih berstatus aktif.' });
  const save = db.transaction(() => {
    for (const studentId of [...new Set(studentIds.map(Number))]) {
      for (const date of [...new Set(dates)]) {
        db.prepare(`INSERT INTO student_schedules (student_id,work_date,schedule_type) VALUES (?,?,?) ON CONFLICT(student_id,work_date) DO UPDATE SET schedule_type=excluded.schedule_type, updated_at=CURRENT_TIMESTAMP`).run(studentId,date,scheduleType);
        if (scheduleType === 'WFH') db.prepare('INSERT OR IGNORE INTO wfh_assignments (assignment_date,student_id) VALUES (?,?)').run(date,studentId);
        else db.prepare('DELETE FROM wfh_assignments WHERE assignment_date=? AND student_id=?').run(date,studentId);
      }
    }
  });
  save();
  res.json({ message: `Jadwal ${scheduleType} berhasil diterapkan pada ${new Set(studentIds).size} mahasiswa dan ${new Set(dates).size} tanggal.` });
});

app.post('/api/admin/students', auth('admin'), (req, res) => {
  const { nim, name, password } = req.body || {};
  if (!nim || !name || !password || String(password).length < 8) return res.status(400).json({ error: 'NIM, nama, dan password minimal 8 karakter wajib diisi.' });
  try {
    const info = db.prepare('INSERT INTO students (nim,name,password_hash) VALUES (?,?,?)').run(String(nim).trim(), String(name).trim(), bcrypt.hashSync(String(password), 12));
    res.status(201).json({ id: info.lastInsertRowid, nim, name });
  } catch { res.status(409).json({ error: 'NIM sudah terdaftar.' }); }
});
app.get('/api/admin/students', auth('admin'), (req, res) => {
  res.json(db.prepare('SELECT id,nim,name,active,created_at FROM students ORDER BY name').all());
});

app.patch('/api/admin/students/:id', auth('admin'), (req, res) => {
  const id = Number(req.params.id);
  const { nim, name } = req.body || {};

  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'ID mahasiswa tidak valid.' });
  }

  if (typeof nim !== 'string' || !nim.trim() || nim.trim().length > 50 ||
      typeof name !== 'string' || !name.trim() || name.trim().length > 150) {
    return res.status(400).json({ error: 'NIM dan nama wajib diisi.' });
  }

  const student = db.prepare('SELECT id FROM students WHERE id=?').get(id);
  if (!student) return res.status(404).json({ error: 'Mahasiswa tidak ditemukan.' });

  try {
    db.prepare('UPDATE students SET nim=?, name=? WHERE id=?')
      .run(nim.trim(), name.trim(), id);

    res.json({ message: 'Data mahasiswa berhasil diperbarui.' });
  } catch (e) {
    if (String(e.code).includes('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'NIM tersebut sudah digunakan mahasiswa lain.' });
    }
    console.error(e);
    res.status(500).json({ error: 'Gagal memperbarui data mahasiswa.' });
  }
});

app.patch('/api/admin/students/:id/status', auth('admin'), (req, res) => {
  const id = Number(req.params.id);
  const { active } = req.body || {};

  if (!Number.isInteger(id) || id < 1 ||
      typeof active !== 'boolean') {
    return res.status(400).json({
      error: 'Data status mahasiswa tidak valid.'
    });
  }

  const student = db.prepare(
    'SELECT id FROM students WHERE id=?'
  ).get(id);

  if (!student) {
    return res.status(404).json({
      error: 'Mahasiswa tidak ditemukan.'
    });
  }

  db.prepare(
    'UPDATE students SET active=? WHERE id=?'
  ).run(active ? 1 : 0, id);

  res.json({
    message: active
      ? 'Mahasiswa berhasil diaktifkan kembali.'
      : 'Mahasiswa berhasil dinonaktifkan.'
  });
});

app.patch('/api/admin/students/:id/password', auth('admin'), (req, res) => {
  const id = Number(req.params.id);
  const { password } = req.body || {};

  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'ID mahasiswa tidak valid.' });
  }

  if (typeof password !== 'string' || password.length < 8 || password.length > 100) {
    return res.status(400).json({
      error: 'Password baru harus terdiri dari 8 sampai 100 karakter.'
    });
  }

  const student = db.prepare(
    'SELECT id FROM students WHERE id=?'
  ).get(id);

  if (!student) {
    return res.status(404).json({ error: 'Mahasiswa tidak ditemukan.' });
  }

  const passwordHash = bcrypt.hashSync(password, 12);

  db.prepare(
    'UPDATE students SET password_hash=? WHERE id=?'
  ).run(passwordHash, id);

  res.json({ message: 'Password mahasiswa berhasil diganti.' });
});

app.delete('/api/admin/students/:id', auth('admin'), (req, res) => {
  const studentId = Number(req.params.id);

  if (!Number.isInteger(studentId) || studentId < 1) {
    return res.status(400).json({ error: 'ID mahasiswa tidak valid.' });
  }

  try {
    const removeStudent = db.transaction((id) => {
      const student = db.prepare(
        'SELECT id, nim, name FROM students WHERE id=?'
      ).get(id);

      if (!student) return null;

      const files = db.prepare(
        'SELECT stored_name FROM sick_leaves WHERE student_id=?'
      ).all(id).map(row => row.stored_name);

      const annualFiles = db.prepare('SELECT stored_name FROM annual_leaves WHERE student_id=?').all(id).map(row=>row.stored_name);
      const dlFiles = db.prepare('SELECT stored_name FROM dl_requests WHERE student_id=? AND stored_name IS NOT NULL').all(id).map(row=>row.stored_name);
      const attendance = db.prepare('DELETE FROM attendance WHERE student_id=?').run(id);
      const sickLeaves = db.prepare('DELETE FROM sick_leaves WHERE student_id=?').run(id);
      const annualLeaves = db.prepare('DELETE FROM annual_leaves WHERE student_id=?').run(id);
      const dlRequests = db.prepare('DELETE FROM dl_requests WHERE student_id=?').run(id);
      db.prepare('DELETE FROM students WHERE id=?').run(id);

      return { student, deletedAttendance: attendance.changes, deletedSickLeaves: sickLeaves.changes, files, annualFiles, dlFiles, deletedAnnualLeaves:annualLeaves.changes, deletedDLRequests:dlRequests.changes };
    });

    const result = removeStudent(studentId);

    if (!result) {
      return res.status(404).json({
        error: 'Mahasiswa tidak ditemukan.'
      });
    }

    // Hapus lampiran privat milik mahasiswa setelah catatan basis data dihapus.
    for (const file of result.files) { try { fs.unlinkSync(path.join(sickLeaveDir,path.basename(file))); } catch (e) { if(e.code!=='ENOENT') console.error('Gagal menghapus lampiran CS:',e); } }
    for (const file of result.annualFiles) { try { fs.unlinkSync(path.join(annualLeaveDir,path.basename(file))); } catch (e) { if(e.code!=='ENOENT') console.error('Gagal menghapus lampiran CT:',e); } }
    for (const file of result.dlFiles) { try { fs.unlinkSync(path.join(dlAttachmentDir,path.basename(file))); } catch (e) { if(e.code!=='ENOENT') console.error('Gagal menghapus lampiran DL:',e); } }

    res.json({
      message: `Mahasiswa ${result.student.name} berhasil dihapus permanen beserta ${result.deletedAttendance} catatan presensi dan ${result.deletedSickLeaves} pengajuan izin sakit.`,
      deletedAttendance: result.deletedAttendance,
      deletedSickLeaves: result.deletedSickLeaves
    });

  } catch (e) {
    console.error('Gagal menghapus mahasiswa:', e);
    res.status(500).json({
      error: 'Gagal menghapus mahasiswa.'
    });
  }
});

app.delete('/api/admin/attendance/:studentId/:date', auth('admin'), (req, res) => {
  const studentId = Number(req.params.studentId);
  const date = req.params.date;
  if (!Number.isInteger(studentId) || studentId < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Mahasiswa atau tanggal tidak valid.' });
  const student = db.prepare('SELECT id,nim,name FROM students WHERE id=?').get(studentId);
  if (!student) return res.status(404).json({ error: 'Mahasiswa tidak ditemukan.' });
  const result = db.prepare('DELETE FROM attendance WHERE student_id=? AND attendance_date=?').run(studentId, date);
  res.json({ message: `Berhasil menghapus ${result.changes} catatan presensi ${student.name} tanggal ${date}. Mahasiswa dapat melakukan presensi ulang.`, deleted: result.changes });
});

app.get('/api/admin/summary', auth('admin'), (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localDateTime().date.slice(0,7);
  const studentsBase = db.prepare(`SELECT id,nim,name FROM students WHERE active=1 ORDER BY name`).all();
  const dailyRows = db.prepare(`SELECT s.id,s.nim,s.name,a.attendance_date,
    MAX(CASE WHEN a.type='masuk' THEN a.local_time END) AS masuk,
    MAX(CASE WHEN a.type='pulang' THEN a.local_time END) AS pulang
    FROM students s JOIN attendance a ON a.student_id=s.id
    WHERE substr(a.attendance_date,1,7)=?
    GROUP BY s.id,s.nim,s.name,a.attendance_date
    ORDER BY a.attendance_date,s.name`).all(month);
  const daily = dailyRows.map(row => {
    const rules = dayRules(row.attendance_date);
    const workMinutes = row.masuk && row.pulang ? actualEffectiveMinutes(row.attendance_date, row.masuk, row.pulang) : null;
    const late = row.masuk ? isLate(row.masuk, deadline) : false;
    const short = workMinutes !== null && workMinutes < rules.effectiveWorkMinutes;
    return { ...row,
      target_pulang: row.masuk ? targetCheckout(row.attendance_date, row.masuk) : null,
      workMinutes, late, short, effectiveWorkMinutes: rules.effectiveWorkMinutes, breakMinutes: rules.breakMinutes,
      status: !row.masuk ? 'Belum masuk' : !row.pulang ? 'Belum pulang' : short ? 'Durasi kurang' : 'Durasi terpenuhi'
    };
  });
  const students = studentsBase.map(student => {
    const own = daily.filter(d => d.id === student.id);
    const completeDays = own.filter(d => d.workMinutes !== null && !d.short).length;
    const shortDays = own.filter(d => d.short).length;
    const lateDays = own.filter(d => d.late).length;
    const totalWorkMinutes = own.reduce((n,d) => n + (d.workMinutes || 0),0);
    return { ...student, hari_hadir: own.filter(d=>d.masuk).length, terlambat: lateDays, completeDays, shortDays, totalWorkMinutes };
  });
  const sickLeaves = db.prepare(`
    SELECT l.id,l.start_date,l.end_date,l.reason,l.status,l.admin_note,s.nim,s.name
    FROM sick_leaves l JOIN students s ON s.id=l.student_id
    WHERE l.status='approved' AND substr(l.start_date,1,7)<=? AND substr(l.end_date,1,7)>=?
    ORDER BY l.start_date,s.name
  `).all(month, month);
  const annualLeaves = db.prepare(`SELECT a.id,a.start_date,a.end_date,a.reason,a.status,a.admin_note,s.nim,s.name FROM annual_leaves a JOIN students s ON s.id=a.student_id WHERE a.status='approved' AND substr(a.start_date,1,7)<=? AND substr(a.end_date,1,7)>=? ORDER BY a.start_date,s.name`).all(month,month);
  const dlLeaves = db.prepare(`SELECT d.id,d.start_date,d.end_date,d.reason,d.status,d.admin_note,s.nim,s.name FROM dl_requests d JOIN students s ON s.id=d.student_id WHERE d.status='approved' AND substr(d.start_date,1,7)<=? AND substr(d.end_date,1,7)>=? ORDER BY d.start_date,s.name`).all(month,month);
  res.json({ month, sickLeaves, annualLeaves, dlLeaves, earliestCheckin, workStart, deadline, effectiveWorkMinutes, breakMinutes, fridayEffectiveWorkMinutes: 420, fridayBreakMinutes: 90, fridayCheckout: '16:00',
    students, days: daily,
    totals: { students: students.length, hadir: students.filter(r=>r.hari_hadir>0).length, attendanceDays: daily.filter(d=>d.masuk).length, terlambat: daily.filter(d=>d.late).length, completeDays: daily.filter(d=>d.workMinutes!==null && !d.short).length, shortDays: daily.filter(d=>d.short).length }
  });
});

app.get('/api/admin/locations', auth('admin'), (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : localDateTime().date;
  const rows = db.prepare(`SELECT s.nim,s.name,a.attendance_date,a.type,a.local_time,a.latitude,a.longitude,a.accuracy,a.point_id,a.distance_m
    FROM attendance a JOIN students s ON s.id=a.student_id
    WHERE a.attendance_date=? ORDER BY a.local_time,s.name`).all(date);
  res.json({ date, points, radiusMeters: RADIUS_M, locations: rows });
});

app.get('/api/admin/export.csv', auth('admin'), (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localDateTime().date.slice(0,7);
  const rows = db.prepare(`SELECT s.nim,s.name,a.attendance_date,a.type,a.local_time,a.latitude,a.longitude,a.accuracy,a.point_id,a.distance_m
    FROM attendance a JOIN students s ON a.student_id=s.id WHERE substr(a.attendance_date,1,7)=? ORDER BY a.attendance_date,s.name,a.type`).all(month);
  const q = v => {
    let value = String(v ?? '');
    if (/^[\s]*[=+@-]/.test(value)) value = `'${value}`;
    return '"' + value.replace(/"/g,'""') + '"';
  };
  const csv = ['NIM,Nama,Tanggal,Jenis,Waktu WIB,Target Pulang WIB,Durasi Aktual (menit),Latitude,Longitude,Akurasi GPS (m),Titik,Jarak (m)', ...rows.map(r=>[r.nim,r.name,r.attendance_date,r.type,r.local_time,r.type==='masuk'?targetCheckout(r.attendance_date,r.local_time):'',r.type==='pulang'?(db.prepare("SELECT local_time FROM attendance WHERE student_id=(SELECT id FROM students WHERE nim=?) AND attendance_date=? AND type='masuk'").get(r.nim,r.attendance_date)?.local_time ? actualEffectiveMinutes(r.attendance_date,db.prepare("SELECT local_time FROM attendance WHERE student_id=(SELECT id FROM students WHERE nim=?) AND attendance_date=? AND type='masuk'").get(r.nim,r.attendance_date).local_time,r.local_time) : ''):'',r.latitude,r.longitude,r.accuracy,r.point_id,r.distance_m].map(q).join(','))].join('\r\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',`attachment; filename="presensi-${month}.csv"`);
  res.send('\ufeff'+csv);
});

app.get('*', (req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
app.listen(PORT, () => console.log(`Presensi Magang berjalan di http://localhost:${PORT}`));
