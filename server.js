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
const crypto = require('crypto');
const { addMinutesToTime, minutesBetween, isLate } = require('./lib/attendance-rules');
const { WORK_START: workStart, isWorkday, dayRules, targetCheckout, actualEffectiveMinutes } = require('./lib/work-schedule');

const app = express();
// Trust only the local Cloudflare tunnel proxy; avoids trusting arbitrary client headers.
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
app.use(express.json({ limit: '100kb' }));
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
`);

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

      // Pastikan akun mahasiswa masih ada dan aktif.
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

app.get('/api/config', (req, res) => res.json({ points, radiusMeters: RADIUS_M, earliestCheckin, workStart, checkinDeadline: deadline, effectiveWorkMinutes, breakMinutes, fridayEffectiveWorkMinutes: 420, fridayBreakMinutes: 90, fridayCheckout: '16:00', timezone: 'Asia/Jakarta' }));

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

// Admin membuat QR dinamis yang berlaku singkat; token diverifikasi ulang saat presensi.
// QR publik untuk layar presensi khusus; tidak membuka dashboard/admin.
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
  if (!isWorkday(local.date)) return res.status(403).json({ error: 'Presensi reguler hanya berlaku Senin sampai Jumat.' });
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
      // Jika mahasiswa scan pulang lagi, simpan presensi pulang yang PALING AKHIR.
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
  res.json({ user: { nim: req.user.nim, name: req.user.name }, attendance, schedule: { checkinDeadline: deadline, workStart, effectiveWorkMinutes, breakMinutes, fridayEffectiveWorkMinutes: 420, fridayBreakMinutes: 90, fridayCheckout: '16:00' } });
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

// Admin menghapus akun mahasiswa beserta seluruh riwayat presensinya.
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

      const attendance = db.prepare(
        'DELETE FROM attendance WHERE student_id=?'
      ).run(id);

      db.prepare('DELETE FROM students WHERE id=?').run(id);

      return {
        student,
        deletedAttendance: attendance.changes
      };
    });

    const result = removeStudent(studentId);

    if (!result) {
      return res.status(404).json({
        error: 'Mahasiswa tidak ditemukan.'
      });
    }

    res.json({
      message: `Mahasiswa ${result.student.name} (${result.student.nim}) berhasil dihapus permanen beserta ${result.deletedAttendance} catatan presensinya.`,
      deletedAttendance: result.deletedAttendance
    });
  } catch (e) {
    console.error('Gagal menghapus mahasiswa:', e);
    res.status(500).json({
      error: 'Gagal menghapus mahasiswa.'
    });
  }
});
// Admin dapat menghapus seluruh presensi seorang mahasiswa pada tanggal tertentu agar bisa absen ulang.
app.delete('/api/admin/attendance/:studentId/:date', auth('admin'), (req, res) => {
  const studentId = Number(req.params.studentId);
  const date = req.params.date;
  if (!Number.isInteger(studentId) || studentId < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Mahasiswa atau tanggal tidak valid.' });
  }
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
    return { ...student, hari_hadir: own.filter(d=>d.masuk).length,
      terlambat: lateDays, completeDays, shortDays, totalWorkMinutes };
  });
  res.json({ month, earliestCheckin, workStart, deadline, effectiveWorkMinutes, breakMinutes, fridayEffectiveWorkMinutes: 420, fridayBreakMinutes: 90, fridayCheckout: '16:00',
    students, days: daily,
    totals: { students: students.length, hadir: students.filter(r=>r.hari_hadir>0).length,
      attendanceDays: daily.filter(d=>d.masuk).length,
      terlambat: daily.filter(d=>d.late).length,
      completeDays: daily.filter(d=>d.workMinutes!==null && !d.short).length,
      shortDays: daily.filter(d=>d.short).length }
  });
});

// Lokasi hanya berasal dari titik presensi yang direkam, bukan pelacakan terus-menerus.
app.get('/api/admin/locations', auth('admin'), (req, res) => {
  const date = /^\\d{4}-\\d{2}-\\d{2}$/.test(req.query.date || '') ? req.query.date : localDateTime().date;
  const rows = db.prepare(`SELECT s.nim,s.name,a.attendance_date,a.type,a.local_time,
    a.latitude,a.longitude,a.accuracy,a.point_id,a.distance_m
    FROM attendance a JOIN students s ON s.id=a.student_id
    WHERE a.attendance_date=? ORDER BY a.local_time,s.name`).all(date);
  res.json({ date, points, radiusMeters: RADIUS_M, locations: rows });
});

app.get('/api/admin/export.csv', auth('admin'), (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localDateTime().date.slice(0,7);
  const rows = db.prepare(`SELECT s.nim,s.name,a.attendance_date,a.type,a.local_time,a.latitude,a.longitude,a.accuracy,a.point_id,a.distance_m
    FROM attendance a JOIN students s ON s.id=a.student_id WHERE substr(a.attendance_date,1,7)=? ORDER BY a.attendance_date,s.name,a.type`).all(month);
  const q = v => {
    let value = String(v ?? '');
    if (/^[\s]*[=+@-]/.test(value)) value = `'${value}`; // cegah formula injection saat dibuka di spreadsheet
    return '"' + value.replace(/"/g,'""') + '"';
  };
  const csv = ['NIM,Nama,Tanggal,Jenis,Waktu WIB,Target Pulang WIB,Durasi Aktual (menit),Latitude,Longitude,Akurasi GPS (m),Titik,Jarak (m)', ...rows.map(r=>[r.nim,r.name,r.attendance_date,r.type,r.local_time,r.type==='masuk'?targetCheckout(r.attendance_date,r.local_time):'',r.type==='pulang'?(db.prepare("SELECT local_time FROM attendance WHERE student_id=(SELECT id FROM students WHERE nim=?) AND attendance_date=? AND type='masuk'").get(r.nim,r.attendance_date)?.local_time ? actualEffectiveMinutes(r.attendance_date,db.prepare("SELECT local_time FROM attendance WHERE student_id=(SELECT id FROM students WHERE nim=?) AND attendance_date=? AND type='masuk'").get(r.nim,r.attendance_date).local_time,r.local_time) : ''):'',r.latitude,r.longitude,r.accuracy,r.point_id,r.distance_m].map(q).join(','))].join('\r\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8'); res.setHeader('Content-Disposition',`attachment; filename="presensi-${month}.csv"`); res.send('\ufeff'+csv);
});

app.get('*', (req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
app.listen(PORT, () => console.log(`Presensi Magang berjalan di http://localhost:${PORT}`));
