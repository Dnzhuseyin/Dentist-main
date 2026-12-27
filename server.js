require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./swagger');
const { db, initDatabase } = require('./database');

const app = express();
const PORT = Number(process.env.PORT) || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'dis-klinigi-gizli-anahtar-2026';
const USING_DEFAULT_SECRET = !process.env.JWT_SECRET;
const CLINIC_ADMIN_EMAIL = process.env.CLINIC_ADMIN_EMAIL || 'klinik@dis.com';
const CLINIC_ADMIN_PASS = process.env.CLINIC_ADMIN_PASS || '123456';
// Yerel geliştirmede yetkilendirmeyi kapatmak için AUTH_DISABLED=1
const AUTH_DISABLED = process.env.AUTH_DISABLED === '1';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const WEB_DIR = path.join(__dirname, 'web');

// Veritabanını başlat
initDatabase();

// Bölüm 6: CORS ve Hız Sınırlama (Rate Limiting)
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(cors({ origin: CORS_ORIGIN === '*' ? '*' : CORS_ORIGIN.split(',').map((o) => o.trim()) }));
app.use(express.json({ limit: '100kb' }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 dakika
  max: 500, // IP başına 500 istek
  message: { error: 'Çok fazla istek gönderildi, lütfen biraz bekleyin.', code: 429 }
});
app.use('/api/', apiLimiter);

// Giriş denemeleri için daha sıkı sınır (kaba kuvvet saldırılarını yavaşlatır)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Çok fazla giriş denemesi yaptınız, lütfen 15 dakika sonra tekrar deneyin.', code: 429 }
});

// Bölüm 4: Standartlaştırılmış Hata Yanıt Yardımcısı ({ error: string, code: number })
function sendError(res, statusCode, message) {
  return res.status(statusCode).json({ error: message, code: statusCode });
}

// ============================================================================
// YARDIMCI DOĞRULAMA FONKSİYONLARI
// ============================================================================
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Sunucunun yerel saatine göre bugünün tarihi (YYYY-AA-GG).
// toISOString() UTC döndürdüğü için 00:00-03:00 arasında bir gün geride kalıyordu.
function localToday() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// Takvimde gerçekten var olan bir tarih mi? (2026-02-30 gibi değerleri reddeder)
function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
  );
}

// Pozitif tam sayı kimlik doğrulaması.
// Number('1.0') === 1 olduğu için "1.0", "01", "1e3" gibi değerler de kabul ediliyordu;
// artık yalnızca düz rakamlardan oluşan pozitif tam sayılar geçerli.
function parseId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[1-9]\d{0,9}$/.test(trimmed)) return null;
  return Number(trimmed);
}

// "false" / "0" gibi metinleri de doğru şekilde boolean'a çevirir
function toBool(value, fallback = true) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Telefon numarasını yalnızca rakamlara indirger: "0555-999-88-77" ile "05559998877" aynı hastadır.
function normalizePhone(value) {
  return String(value ?? '').replace(/\D/g, '');
}

// TC kimlik no: boş olabilir, doluysa 11 hane rakam olmalıdır.
function isValidTc(value) {
  if (!value) return true;
  return /^\d{11}$/.test(value);
}

// LIKE sorgularında kullanıcı girdisindeki % ve _ joker karakterlerini etkisizleştirir.
// Aksi halde ?phone=% tüm hastaların randevularını döndürüyordu.
function escapeLike(value) {
  return String(value ?? '').replace(/[\\%_]/g, (c) => '\\' + c);
}

// Alan uzunluğu sınırı (veritabanına 5000 karakterlik isim yazılabiliyordu)
function tooLong(value, max) {
  return typeof value === 'string' && value.length > max;
}

const LIMITS = { name: 120, title: 40, specialty: 120, phone: 30, email: 160, notes: 1000, tc: 11 };

// Bugünün geçmiş bir saat dilimi mi? (17:00'de bugün 09:00'e randevu alınabiliyordu)
function isPastSlot(date, time) {
  const today = localToday();
  if (date < today) return true;
  if (date > today) return false;
  const [hour, minute] = time.split(':').map(Number);
  const now = new Date();
  return hour * 60 + minute <= now.getHours() * 60 + now.getMinutes();
}

// "09:00" - "17:00" aralığını verilen dakika adımıyla randevu dilimlerine böler.
// Doktorun kendi çalışma saatleri buradan üretilir; aralık dışına randevu verilemez.
function buildSlots(startTime, endTime, stepMinutes) {
  const toMinutes = (value) => {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
  };
  const start = toMinutes(startTime);
  const end = toMinutes(endTime);
  const slots = [];
  for (let minute = start; minute + stepMinutes <= end; minute += stepMinutes) {
    const hh = String(Math.floor(minute / 60)).padStart(2, '0');
    const mm = String(minute % 60).padStart(2, '0');
    slots.push(`${hh}:${mm}`);
  }
  return slots;
}

// SQLite kısıt hatalarını 500 yerine anlamlı bir HTTP durumuna çevirmek için
function isConstraintError(err) {
  return Boolean(err) && /SQLITE_CONSTRAINT|UNIQUE constraint|FOREIGN KEY constraint/i.test(String(err.message));
}

// İsteğe bağlı kimlik doğrulama: token varsa çözer, yoksa null döner (hata fırlatmaz).
function optionalUser(req) {
  if (AUTH_DISABLED) return { role: 'CLINIC_ADMIN', email: CLINIC_ADMIN_EMAIL };
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
}

function isClinicUser(user) {
  return Boolean(user) && user.role === 'CLINIC_ADMIN';
}

// ============================================================================
// ŞİFRE SAKLAMA (scrypt + rastgele tuz, düz metin şifre tutulmaz)
// ============================================================================
const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hash] = parts;
  const expected = Buffer.from(hash, 'hex');
  if (!expected.length) return false;
  const candidate = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// ============================================================================
// KİMLİK DOĞRULAMA ARA KATMANI (JWT artık gerçekten doğrulanıyor)
// ============================================================================
function authenticate(req, res, next) {
  if (AUTH_DISABLED) {
    req.user = { role: 'CLINIC_ADMIN', email: CLINIC_ADMIN_EMAIL };
    return next();
  }

  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return sendError(res, 401, 'Yetkilendirme başlığı eksik. "Authorization: Bearer <token>" gönderilmelidir.');
  }

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch {
    return sendError(res, 401, 'Oturum geçersiz veya süresi dolmuş. Lütfen tekrar giriş yapın.');
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return sendError(res, 403, 'Bu işlem için yetkiniz yok.');
    }
    return next();
  };
}

const clinicOnly = [authenticate, requireRole('CLINIC_ADMIN')];

// Bölüm 4: Swagger / OpenAPI Dokümantasyonu
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// ============================================================================
// WEB ARAYÜZÜ (statik dosyalar proje içindeki ./web klasöründen sunulur)
// ============================================================================
function existingWebFile(fileName) {
  const filePath = path.join(WEB_DIR, fileName);
  return fs.existsSync(filePath) ? filePath : null;
}

// Android Emülatör veya Mobil Cihaz Algılama (/mobil rotası)
app.get('/mobil', (req, res) => {
  const mobilPath = existingWebFile('mobil.html');
  if (!mobilPath) {
    return sendError(res, 404, 'Mobil arayüz dosyası bulunamadı (web/mobil.html).');
  }
  return res.sendFile(mobilPath);
});

app.get('/', (req, res, next) => {
  const ua = (req.headers['user-agent'] || '').toLowerCase();
  if ((ua.includes('android') || req.query.mobile === '1') && req.query.desktop !== '1') {
    const mobilPath = existingWebFile('mobil.html');
    if (mobilPath) return res.sendFile(mobilPath);
  }
  return next();
});

// Web Arayüzünü Statik Olarak Sun
app.use(express.static(WEB_DIR));

// Statik arayüz yoksa kök adres için API bilgisi döndür (404 yerine)
app.get('/', (req, res) => {
  res.json({
    name: 'Diş Kliniği Randevu Sistemi API',
    version: '1.0.0',
    docs: '/api-docs',
    message: 'Web arayüzü (web/index.html) bulunamadı. API kullanıma hazır.',
    endpoints: [
      'POST /api/auth/login',
      'GET /api/doctors',
      'GET /api/doctors/:id/hours',
      'GET /api/appointments',
      'POST /api/appointments',
      'PATCH /api/appointments/:id/cancel',
      'GET /api/stats'
    ]
  });
});

// ============================================================================
// 1. KİMLİK DOĞRULAMA (TEKİL KLİNİK / DOKTOR ADMİN GİRİŞİ)
// ============================================================================
app.post('/api/auth/login', loginLimiter, (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return sendError(res, 400, 'E-posta ve şifre alanları zorunludur.');
  }

  const cleanEmail = email.trim().toLowerCase();

  // 1) Kayıtlı hesaplar (users tablosu): şifre hash'i doğrulanır
  const account = db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
  if (account) {
    if (!verifyPassword(password, account.password_hash)) {
      return sendError(res, 401, 'E-posta veya şifre hatalı.');
    }
    const token = jwt.sign(
      { role: account.role, email: account.email, uid: account.id },
      JWT_SECRET,
      { expiresIn: '24h' }
    );
    return res.json({
      token,
      user: { role: account.role, email: account.email, name: account.full_name }
    });
  }

  // 2) Klinik ortak şifresi (kurulum hesabı, .env) -> Klinik Paneli
  if (cleanEmail.endsWith('@dentist.com') || cleanEmail === CLINIC_ADMIN_EMAIL.toLowerCase()) {
    if (password !== CLINIC_ADMIN_PASS) {
      return sendError(res, 401, 'Klinik şifresi hatalı!');
    }
    const token = jwt.sign({ role: 'CLINIC_ADMIN', email: cleanEmail }, JWT_SECRET, { expiresIn: '24h' });
    return res.json({ token, user: { role: 'CLINIC_ADMIN', email: cleanEmail, name: 'Klinik / Doktor' } });
  }

  // 3) Hesabı olmayan hasta e-postası -> Hasta Paneli (eski davranış korunur)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || password.length < 4) {
    return sendError(res, 400, 'Geçerli bir e-posta ve en az 4 karakterli şifre giriniz.');
  }
  const token = jwt.sign({ role: 'PATIENT', email: cleanEmail }, JWT_SECRET, { expiresIn: '24h' });
  return res.json({ token, user: { role: 'PATIENT', email: cleanEmail, name: 'Hasta' } });
});

// Hesap oluşturma (klinik paneli ve hasta paneli aynı uç noktayı kullanır)
app.post('/api/auth/register', loginLimiter, (req, res) => {
  try {
    const { full_name, email, password, phone } = req.body || {};
    const name = asText(full_name);
    const cleanEmail = asText(email).toLowerCase();
    const pass = typeof password === 'string' ? password : '';
    const cleanPhone = asText(phone);

    if (!name || !cleanEmail || !pass) {
      return sendError(res, 400, 'Ad soyad, e-posta ve şifre zorunludur.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return sendError(res, 400, 'Geçerli bir e-posta adresi giriniz.');
    }
    if (pass.length < 8) {
      return sendError(res, 400, 'Şifre en az 8 karakter olmalıdır.');
    }
    if (tooLong(name, LIMITS.name) || tooLong(cleanEmail, LIMITS.email) || tooLong(cleanPhone, LIMITS.phone)) {
      return sendError(res, 400, 'Bilgiler izin verilen uzunluğu aşıyor.');
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail);
    if (existing) {
      return sendError(res, 409, 'Bu e-posta ile kayıtlı bir hesap zaten var.');
    }

    // @dentist.com adresleri klinik personeli sayılır, diğerleri hasta
    const role = cleanEmail.endsWith('@dentist.com') ? 'CLINIC_ADMIN' : 'PATIENT';
    const info = db
      .prepare('INSERT INTO users (email, password_hash, full_name, phone, role) VALUES (?, ?, ?, ?, ?)')
      .run(cleanEmail, hashPassword(pass), name, cleanPhone, role);

    const user = { id: Number(info.lastInsertRowid), role, email: cleanEmail, name };
    const token = jwt.sign({ role, email: cleanEmail, uid: user.id }, JWT_SECRET, { expiresIn: '24h' });
    res.status(201).json({ token, user });
  } catch (err) {
    if (isConstraintError(err)) {
      return sendError(res, 409, 'Bu e-posta ile kayıtlı bir hesap zaten var.');
    }
    sendError(res, 500, 'Hesap oluşturulamadı: ' + err.message);
  }
});

// ============================================================================
// 2. DOKTOR LİSTESİ & RANDEVU SAATLERİNİ AYARLAMA
// ============================================================================

// Tüm doktorları çalışma saatleriyle birlikte getir
app.get('/api/doctors', (req, res) => {
  try {
    const doctors = db.prepare('SELECT * FROM doctors WHERE is_active = 1 ORDER BY id ASC').all();
    const getHours = db.prepare(
      'SELECT id, time_slot, is_available FROM working_hours WHERE doctor_id = ? ORDER BY time_slot ASC'
    );

    const result = doctors.map((doc) => ({
      ...doc,
      working_hours: getHours.all(doc.id).map((h) => ({
        ...h,
        is_available: Boolean(h.is_available)
      }))
    }));
    res.json(result);
  } catch (err) {
    sendError(res, 500, 'Doktor listesi alınırken hata oluştu: ' + err.message);
  }
});

// Yeni doktor ekle ve varsayılan randevu saatlerini tanımla
app.post('/api/doctors', ...clinicOnly, (req, res) => {
  try {
    const { title, full_name, specialty, phone, start_time, end_time, slot_minutes } = req.body || {};
    const name = asText(full_name);
    const branch = asText(specialty);
    const cleanTitle = asText(title) || 'Dt.';
    const cleanPhone = asText(phone);

    if (!name || !branch) {
      return sendError(res, 400, 'Doktor adı soyadı ve uzmanlık alanı zorunludur.');
    }
    if (tooLong(name, LIMITS.name) || tooLong(branch, LIMITS.specialty) || tooLong(cleanTitle, LIMITS.title) || tooLong(cleanPhone, LIMITS.phone)) {
      return sendError(res, 400, 'Doktor bilgileri izin verilen uzunluğu aşıyor.');
    }

    // Doktorun çalışma saatleri: aralık verilmezse eski varsayılan dilimler kullanılır
    const rawStart = asText(start_time);
    const rawEnd = asText(end_time);
    let slots = ['09:00', '10:00', '11:00', '13:30', '14:30', '15:30', '16:30'];

    if (rawStart || rawEnd) {
      if (!TIME_RE.test(rawStart) || !TIME_RE.test(rawEnd)) {
        return sendError(res, 400, 'Çalışma saatleri SS:DD formatında olmalıdır (Örn: 09:00).');
      }
      if (rawEnd <= rawStart) {
        return sendError(res, 400, 'Çalışma bitiş saati başlangıç saatinden sonra olmalıdır.');
      }

      const step = slot_minutes === undefined || slot_minutes === null || slot_minutes === ''
        ? 30
        : Number(slot_minutes);
      if (!Number.isInteger(step) || step < 5 || step > 240) {
        return sendError(res, 400, 'Randevu süresi 5 ile 240 dakika arasında tam sayı olmalıdır.');
      }

      slots = buildSlots(rawStart, rawEnd, step);
      if (!slots.length) {
        return sendError(res, 400, 'Seçilen saat aralığında randevu dilimi oluşmadı; aralığı genişletin veya süreyi küçültün.');
      }
      if (slots.length > 96) {
        return sendError(res, 400, 'Bir gün için en fazla 96 randevu dilimi tanımlanabilir.');
      }
    }

    const insertDoc = db.prepare(
      'INSERT INTO doctors (full_name, title, specialty, phone, is_active) VALUES (?, ?, ?, ?, 1)'
    );
    const insertSlot = db.prepare(
      'INSERT INTO working_hours (doctor_id, time_slot, is_available) VALUES (?, ?, 1)'
    );

    // Doktor ve saatleri tek işlemde yazılır; saat eklenirken hata olursa doktor kaydı yarım kalmaz
    let doctorId;
    db.exec('BEGIN');
    try {
      const info = insertDoc.run(name, cleanTitle, branch, cleanPhone);
      doctorId = Number(info.lastInsertRowid);
      for (const slot of slots) {
        insertSlot.run(doctorId, slot);
      }
      db.exec('COMMIT');
    } catch (txErr) {
      db.exec('ROLLBACK');
      throw txErr;
    }

    const newDoc = db.prepare('SELECT * FROM doctors WHERE id = ?').get(doctorId);
    res.status(201).json({ ...newDoc, working_hours: slots });
  } catch (err) {
    sendError(res, 500, 'Doktor eklenirken hata oluştu: ' + err.message);
  }
});

// Doktoru pasife al (kayıt silinmez; geçmiş randevular korunur)
app.delete('/api/doctors/:id', ...clinicOnly, (req, res) => {
  try {
    const doctorId = parseId(req.params.id);
    if (!doctorId) {
      return sendError(res, 400, 'Geçersiz doktor kimliği.');
    }

    const existing = db.prepare('SELECT id, is_active FROM doctors WHERE id = ?').get(doctorId);
    if (!existing) {
      return sendError(res, 404, 'Doktor bulunamadı.');
    }
    if (!existing.is_active) {
      return sendError(res, 409, 'Doktor zaten pasif durumda.');
    }

    db.prepare('UPDATE doctors SET is_active = 0 WHERE id = ?').run(doctorId);
    res.json({ message: 'Doktor pasife alındı.', doctor_id: doctorId });
  } catch (err) {
    sendError(res, 500, 'Doktor pasife alınamadı: ' + err.message);
  }
});

// Belirli bir doktorun çalışma saatlerini ve seçilen tarihteki randevu doluluğunu getir
app.get('/api/doctors/:id/hours', (req, res) => {
  try {
    const doctorId = parseId(req.params.id);
    if (!doctorId) {
      return sendError(res, 400, 'Geçersiz doktor kimliği.');
    }

    const doctor = db.prepare('SELECT id FROM doctors WHERE id = ? AND is_active = 1').get(doctorId);
    if (!doctor) {
      return sendError(res, 404, 'Doktor bulunamadı.');
    }

    const date = req.query.date === undefined ? localToday() : String(req.query.date).trim();
    if (!isValidDate(date)) {
      return sendError(res, 400, 'Tarih YYYY-AA-GG formatında geçerli bir tarih olmalıdır.');
    }

    const hours = db
      .prepare('SELECT id, time_slot, is_available FROM working_hours WHERE doctor_id = ? ORDER BY time_slot ASC')
      .all(doctorId);

    // O tarihte o doktora ait AKTIF randevuları bul
    const bookedRows = db
      .prepare(
        "SELECT appointment_time FROM appointments WHERE doctor_id = ? AND appointment_date = ? AND status = 'AKTIF'"
      )
      .all(doctorId, date);
    const bookedTimes = new Set(bookedRows.map((r) => r.appointment_time));

    const slots = hours.map((h) => {
      const past = isPastSlot(date, h.time_slot);
      return {
        id: h.id,
        time_slot: h.time_slot,
        is_available: Boolean(h.is_available),
        is_booked: bookedTimes.has(h.time_slot),
        is_past: past,
        can_book: Boolean(h.is_available) && !bookedTimes.has(h.time_slot) && !past
      };
    });

    res.json({ doctor_id: doctorId, date, slots });
  } catch (err) {
    sendError(res, 500, 'Randevu saatleri alınamadı: ' + err.message);
  }
});

// Doktorun randevu saatini aç/kapat veya yeni saat ekle
app.put('/api/doctors/:id/hours', ...clinicOnly, (req, res) => {
  try {
    const doctorId = parseId(req.params.id);
    if (!doctorId) {
      return sendError(res, 400, 'Geçersiz doktor kimliği.');
    }

    const doctor = db.prepare('SELECT id FROM doctors WHERE id = ? AND is_active = 1').get(doctorId);
    if (!doctor) {
      return sendError(res, 404, 'Doktor bulunamadı.');
    }

    const { time_slot, is_available } = req.body || {};
    const cleanSlot = asText(time_slot);
    if (!TIME_RE.test(cleanSlot)) {
      return sendError(res, 400, 'Geçerli bir saat formatı giriniz (Örn: 09:00 veya 14:30).');
    }
    // Alan gönderilmezse saat sessizce açılıyordu; artık açıkça istenmelidir
    if (is_available === undefined || is_available === null) {
      return sendError(res, 400, 'is_available alanı zorunludur (true veya false).');
    }

    const availInt = toBool(is_available, true) ? 1 : 0;

    const existing = db
      .prepare('SELECT id FROM working_hours WHERE doctor_id = ? AND time_slot = ?')
      .get(doctorId, cleanSlot);

    if (existing) {
      db.prepare('UPDATE working_hours SET is_available = ? WHERE id = ?').run(availInt, existing.id);
    } else {
      db.prepare('INSERT INTO working_hours (doctor_id, time_slot, is_available) VALUES (?, ?, ?)').run(
        doctorId,
        cleanSlot,
        availInt
      );
    }

    const updatedHours = db
      .prepare('SELECT id, time_slot, is_available FROM working_hours WHERE doctor_id = ? ORDER BY time_slot ASC')
      .all(doctorId)
      .map((h) => ({ ...h, is_available: Boolean(h.is_available) }));

    res.json({ doctor_id: doctorId, working_hours: updatedHours });
  } catch (err) {
    sendError(res, 500, 'Randevu saati güncellenemedi: ' + err.message);
  }
});

// ============================================================================
// 3. HASTA KAYIT SİSTEMİ
// ============================================================================

// Hasta listesi kişisel veri (TC kimlik no) içerdiği için yalnızca klinik erişebilir
app.get('/api/patients', ...clinicOnly, (req, res) => {
  try {
    const search = asText(req.query.search);
    let patients;
    if (search) {
      const like = `%${search}%`;
      patients = db
        .prepare(
          'SELECT * FROM patients WHERE full_name LIKE ? OR phone LIKE ? OR tc_no LIKE ? ORDER BY id DESC'
        )
        .all(like, like, like);
    } else {
      patients = db.prepare('SELECT * FROM patients ORDER BY id DESC').all();
    }
    res.json(patients);
  } catch (err) {
    sendError(res, 500, 'Hasta listesi alınamadı: ' + err.message);
  }
});

// Hasta kaydı kişisel veri içerdiği için yalnızca klinik personeli oluşturabilir.
// Hasta panelinden randevu alınırken hasta kaydı POST /api/appointments içinde açılır.
app.post('/api/patients', ...clinicOnly, (req, res) => {
  try {
    const { full_name, tc_no, phone, email } = req.body || {};
    const name = asText(full_name);
    const phoneNumber = asText(phone);
    const tc = asText(tc_no);
    const mail = asText(email);

    if (!name || !phoneNumber) {
      return sendError(res, 400, 'Hasta adı soyadı ve telefon numarası zorunludur.');
    }
    if (tooLong(name, LIMITS.name) || tooLong(phoneNumber, LIMITS.phone) || tooLong(mail, LIMITS.email)) {
      return sendError(res, 400, 'Hasta bilgileri izin verilen uzunluğu aşıyor.');
    }
    if (!isValidTc(tc)) {
      return sendError(res, 400, 'TC kimlik no 11 haneli olmalıdır.');
    }

    const phoneNorm = normalizePhone(phoneNumber);
    if (phoneNorm.length < 10) {
      return sendError(res, 400, 'Telefon numarası en az 10 hane olmalıdır.');
    }

    const duplicate = db.prepare('SELECT id FROM patients WHERE phone_norm = ?').get(phoneNorm);
    if (duplicate) {
      return sendError(res, 409, 'Bu telefon numarasıyla kayıtlı bir hasta zaten var.');
    }

    const insert = db.prepare(
      'INSERT INTO patients (full_name, tc_no, phone, phone_norm, email) VALUES (?, ?, ?, ?, ?)'
    );
    const info = insert.run(name, tc, phoneNumber, phoneNorm, mail);
    const patient = db.prepare('SELECT * FROM patients WHERE id = ?').get(Number(info.lastInsertRowid));
    res.status(201).json(patient);
  } catch (err) {
    if (isConstraintError(err)) {
      return sendError(res, 409, 'Bu telefon numarasıyla kayıtlı bir hasta zaten var.');
    }
    sendError(res, 500, 'Hasta kaydı oluşturulamadı: ' + err.message);
  }
});

// ============================================================================
// 4. RANDEVU OLUŞTURMA, TAKİP VE İPTAL SİSTEMİ
// ============================================================================

app.get('/api/appointments', (req, res) => {
  try {
    const { phone, doctor_id, date, status } = req.query;
    const user = optionalUser(req);
    const clinic = isClinicUser(user);

    // Randevu listesi hasta adı, telefonu ve TC kimlik no içerir.
    // Yetkisiz istemci yalnızca kendi telefonuyla sorgulayabilir.
    const phoneQuery = asText(phone);
    if (!clinic && normalizePhone(phoneQuery).length < 7) {
      return sendError(res, 401, 'Randevuları görüntülemek için giriş yapın veya telefon numaranızı giriniz.');
    }

    let query = `
      SELECT 
        a.id,
        a.doctor_id,
        a.patient_id,
        a.appointment_date,
        a.appointment_time,
        a.status,
        a.notes,
        a.created_at,
        d.full_name AS doctor_name,
        d.title AS doctor_title,
        d.specialty AS doctor_specialty,
        p.full_name AS patient_name,
        p.phone AS patient_phone,
        p.tc_no AS patient_tc
      FROM appointments a
      JOIN doctors d ON a.doctor_id = d.id
      JOIN patients p ON a.patient_id = p.id
      WHERE 1=1
    `;
    const params = [];

    if (phoneQuery) {
      const digits = normalizePhone(phoneQuery);
      const like = `%${escapeLike(digits)}%`;
      const textLike = `%${escapeLike(phoneQuery)}%`;
      query += " AND (p.phone_norm LIKE ? ESCAPE '\\' OR p.full_name LIKE ? ESCAPE '\\' OR p.tc_no LIKE ? ESCAPE '\\')";
      params.push(like, textLike, textLike);
    }
    if (doctor_id) {
      const docId = parseId(doctor_id);
      if (!docId) {
        return sendError(res, 400, 'Geçersiz doktor kimliği.');
      }
      query += ' AND a.doctor_id = ?';
      params.push(docId);
    }
    if (date) {
      const cleanDate = asText(date);
      if (!isValidDate(cleanDate)) {
        return sendError(res, 400, 'Tarih YYYY-AA-GG formatında geçerli bir tarih olmalıdır.');
      }
      query += ' AND a.appointment_date = ?';
      params.push(cleanDate);
    }
    if (status) {
      const cleanStatus = asText(status).toUpperCase();
      if (!['AKTIF', 'TAMAMLANDI', 'IPTAL'].includes(cleanStatus)) {
        return sendError(res, 400, 'Geçersiz randevu durumu. (AKTIF, TAMAMLANDI veya IPTAL olmalıdır)');
      }
      query += ' AND a.status = ?';
      params.push(cleanStatus);
    }

    query += ' ORDER BY a.appointment_date DESC, a.appointment_time ASC, a.id DESC';
    const rows = db.prepare(query).all(...params);

    // TC kimlik no yalnızca klinik personeline döner
    const result = clinic ? rows : rows.map(({ patient_tc, ...rest }) => rest);
    res.json(result);
  } catch (err) {
    sendError(res, 500, 'Randevular listelenemedi: ' + err.message);
  }
});

// Yeni Randevu Oluştur (Hem Kayıtlı Hasta ID ile hem de Hızlı Hasta Bilgisi ile çalışır)
app.post('/api/appointments', (req, res) => {
  try {
    const {
      doctor_id,
      patient_id,
      patient_name,
      patient_phone,
      patient_tc,
      patient_email,
      appointment_date,
      appointment_time,
      notes
    } = req.body || {};

    const docId = parseId(doctor_id);
    if (!docId) {
      return sendError(res, 400, 'Geçerli bir doktor seçilmelidir.');
    }

    const date = asText(appointment_date);
    if (!isValidDate(date)) {
      return sendError(res, 400, 'Randevu tarihi YYYY-AA-GG formatında geçerli bir tarih olmalıdır.');
    }
    if (date < localToday()) {
      return sendError(res, 400, 'Geçmiş bir tarihe randevu oluşturulamaz.');
    }

    // Saat başındaki/sonundaki boşluklar temizlenmeden saat dilimi eşleşmiyordu
    const time = asText(appointment_time);
    if (!TIME_RE.test(time)) {
      return sendError(res, 400, 'Randevu saati SS:DD formatında olmalıdır (Örn: 09:00).');
    }
    // Bugün için geçmiş bir saat seçilemez (17:00'de bugün 09:00'e randevu alınabiliyordu)
    if (isPastSlot(date, time)) {
      return sendError(res, 400, 'Geçmiş bir saat dilimine randevu oluşturulamaz.');
    }
    if (tooLong(notes, LIMITS.notes)) {
      return sendError(res, 400, `Not alanı en fazla ${LIMITS.notes} karakter olabilir.`);
    }

    const doctor = db.prepare('SELECT id FROM doctors WHERE id = ? AND is_active = 1').get(docId);
    if (!doctor) {
      return sendError(res, 404, 'Doktor bulunamadı.');
    }

    // 1. Doktorun bu saati açık mı kontrol et
    const slotRow = db
      .prepare('SELECT is_available FROM working_hours WHERE doctor_id = ? AND time_slot = ?')
      .get(docId, time);

    if (!slotRow || !slotRow.is_available) {
      return sendError(res, 400, 'Seçilen saatte doktorun randevu kabulü kapalıdır.');
    }

    // 2. O tarih ve saatte aktif başka bir randevu var mı kontrol et (Çakışma Önleme)
    const conflict = db
      .prepare(
        "SELECT id FROM appointments WHERE doctor_id = ? AND appointment_date = ? AND appointment_time = ? AND status = 'AKTIF'"
      )
      .get(docId, date, time);

    if (conflict) {
      return sendError(res, 400, 'Bu doktorun seçilen tarih ve saatteki randevusu doludur.');
    }

    // 3. Hasta ID varsa kullan, yoksa telefon numarasıyla bul veya yeni hasta kaydı aç
    let finalPatientId = null;

    if (patient_id !== undefined && patient_id !== null && patient_id !== '') {
      finalPatientId = parseId(patient_id);
      if (!finalPatientId) {
        return sendError(res, 400, 'Geçersiz hasta kimliği.');
      }
      const patient = db.prepare('SELECT id FROM patients WHERE id = ?').get(finalPatientId);
      if (!patient) {
        return sendError(res, 404, 'Hasta bulunamadı.');
      }
    } else {
      const name = asText(patient_name);
      const phone = asText(patient_phone);
      const tc = asText(patient_tc);
      const email = asText(patient_email);

      if (!name || !phone) {
        return sendError(res, 400, 'Hasta adı soyadı ve telefon numarası girilmelidir.');
      }
      if (tooLong(name, LIMITS.name) || tooLong(phone, LIMITS.phone) || tooLong(email, LIMITS.email)) {
        return sendError(res, 400, 'Hasta bilgileri izin verilen uzunluğu aşıyor.');
      }
      if (!isValidTc(tc)) {
        return sendError(res, 400, 'TC kimlik no 11 haneli olmalıdır.');
      }

      // Telefon biçimi farklı yazılsa da ("0555-999-88-77" / "05559998877") aynı hasta bulunur
      const phoneNorm = normalizePhone(phone);
      const existingPatient = db
        .prepare('SELECT id FROM patients WHERE phone_norm = ? ORDER BY id ASC')
        .get(phoneNorm);

      if (existingPatient) {
        finalPatientId = existingPatient.id;
      } else {
        const pInfo = db
          .prepare('INSERT INTO patients (full_name, tc_no, phone, phone_norm, email) VALUES (?, ?, ?, ?, ?)')
          .run(name, tc, phone, phoneNorm, email);
        finalPatientId = Number(pInfo.lastInsertRowid);
      }
    }

    // 4. Randevuyu oluştur
    const insertAppt = db.prepare(
      "INSERT INTO appointments (doctor_id, patient_id, appointment_date, appointment_time, status, notes) VALUES (?, ?, ?, ?, 'AKTIF', ?)"
    );
    const apptInfo = insertAppt.run(docId, finalPatientId, date, time, asText(notes));

    const created = db
      .prepare(
        `SELECT a.*, d.full_name AS doctor_name, d.title AS doctor_title, d.specialty AS doctor_specialty,
                p.full_name AS patient_name, p.phone AS patient_phone
         FROM appointments a
         JOIN doctors d ON a.doctor_id = d.id
         JOIN patients p ON a.patient_id = p.id
         WHERE a.id = ?`
      )
      .get(Number(apptInfo.lastInsertRowid));

    res.status(201).json(created);
  } catch (err) {
    // Eşzamanlı iki istek aynı saati alırsa benzersiz indeks devreye girer
    if (isConstraintError(err)) {
      return sendError(res, 409, 'Bu doktorun seçilen tarih ve saatteki randevusu doludur.');
    }
    sendError(res, 500, 'Randevu oluşturulurken hata oluştu: ' + err.message);
  }
});

// Randevu İptali (Hasta Paneli veya Admin Paneli)
// Hasta paneli token kullanmadığı için telefon numarası eşleşmesi zorunludur;
// aksi halde id numarasını artırarak herkesin randevusu iptal edilebiliyordu.
app.patch('/api/appointments/:id/cancel', (req, res) => {
  try {
    const apptId = parseId(req.params.id);
    if (!apptId) {
      return sendError(res, 400, 'Geçersiz randevu kimliği.');
    }

    const existing = db
      .prepare(
        `SELECT a.*, p.phone AS patient_phone
         FROM appointments a
         JOIN patients p ON a.patient_id = p.id
         WHERE a.id = ?`
      )
      .get(apptId);

    if (!existing) {
      return sendError(res, 404, 'Randevu bulunamadı.');
    }

    const user = optionalUser(req);
    if (!isClinicUser(user)) {
      const supplied = normalizePhone((req.body && req.body.phone) || req.query.phone);
      if (supplied.length < 7) {
        return sendError(res, 401, 'Randevuyu iptal etmek için telefon numaranızı giriniz.');
      }
      if (supplied !== normalizePhone(existing.patient_phone)) {
        return sendError(res, 403, 'Bu randevu bu telefon numarasına ait değil.');
      }
    }

    if (existing.status === 'IPTAL') {
      return sendError(res, 409, 'Randevu zaten iptal edilmiş.');
    }
    if (existing.status === 'TAMAMLANDI') {
      return sendError(res, 409, 'Tamamlanmış bir randevu iptal edilemez.');
    }

    db.prepare("UPDATE appointments SET status = 'IPTAL' WHERE id = ?").run(apptId);
    const updated = db.prepare('SELECT * FROM appointments WHERE id = ?').get(apptId);
    res.json({ message: 'Randevu başarıyla iptal edildi.', appointment: updated });
  } catch (err) {
    sendError(res, 500, 'Randevu iptal edilemedi: ' + err.message);
  }
});

// Randevu Durumu Güncelleme (Klinik Admin Paneli: AKTIF | TAMAMLANDI | IPTAL)
app.patch('/api/appointments/:id/status', ...clinicOnly, (req, res) => {
  try {
    const apptId = parseId(req.params.id);
    if (!apptId) {
      return sendError(res, 400, 'Geçersiz randevu kimliği.');
    }

    const { status } = req.body || {};
    const cleanStatus = asText(status).toUpperCase();
    const validStatuses = ['AKTIF', 'TAMAMLANDI', 'IPTAL'];
    if (!validStatuses.includes(cleanStatus)) {
      return sendError(res, 400, 'Geçersiz randevu durumu. (AKTIF, TAMAMLANDI veya IPTAL olmalıdır)');
    }

    const existing = db.prepare('SELECT id FROM appointments WHERE id = ?').get(apptId);
    if (!existing) {
      return sendError(res, 404, 'Randevu bulunamadı.');
    }

    db.prepare('UPDATE appointments SET status = ? WHERE id = ?').run(cleanStatus, apptId);
    const updated = db.prepare('SELECT * FROM appointments WHERE id = ?').get(apptId);
    res.json({ message: 'Randevu durumu güncellendi.', appointment: updated });
  } catch (err) {
    // Aynı doktor/tarih/saat için ikinci bir AKTIF randevu benzersiz indekse takılır
    if (isConstraintError(err)) {
      return sendError(
        res,
        409,
        'Bu doktorun seçilen tarih ve saatinde zaten aktif bir randevu var. Önce onu iptal edin.'
      );
    }
    sendError(res, 500, 'Durum güncellenemedi: ' + err.message);
  }
});

// İstatistik Özeti (Klinik Paneli Üst Kartları için)
app.get('/api/stats', ...clinicOnly, (req, res) => {
  try {
    const doctorCount = db.prepare('SELECT COUNT(*) as c FROM doctors WHERE is_active = 1').get().c;
    const patientCount = db.prepare('SELECT COUNT(*) as c FROM patients').get().c;
    const activeApptCount = db
      .prepare("SELECT COUNT(*) as c FROM appointments WHERE status = 'AKTIF'")
      .get().c;
    const cancelledApptCount = db
      .prepare("SELECT COUNT(*) as c FROM appointments WHERE status = 'IPTAL'")
      .get().c;

    res.json({
      doctors: doctorCount,
      patients: patientCount,
      activeAppointments: activeApptCount,
      cancelledAppointments: cancelledApptCount
    });
  } catch (err) {
    sendError(res, 500, 'İstatistikler alınamadı: ' + err.message);
  }
});

// ============================================================================
// 404 VE MERKEZİ HATA YAKALAYICI (HTML yerine her zaman { error, code } döner)
// ============================================================================
app.use((req, res) => {
  sendError(res, 404, `Rota bulunamadı: ${req.method} ${req.originalUrl}`);
});

app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  if (err && err.type === 'entity.parse.failed') {
    return sendError(res, 400, 'Gönderilen JSON gövdesi geçersiz.');
  }
  if (err && err.type === 'entity.too.large') {
    return sendError(res, 413, 'İstek gövdesi çok büyük.');
  }
  console.error('Beklenmeyen sunucu hatası:', err);
  return sendError(res, 500, 'Sunucu hatası.');
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`========================================================`);
    console.log(`🦷 Diş Kliniği Randevu Sistemi Sunucusu Çalışıyor!`);
    console.log(`🌐 Web Uygulaması (Hasta & Admin): http://localhost:${PORT}`);
    console.log(`📄 Swagger API Dokümantasyonu   : http://localhost:${PORT}/api-docs`);
    console.log(`🔑 Klinik Admin Girişi          : ${CLINIC_ADMIN_EMAIL} (şifre .env dosyasında)`);
    if (USING_DEFAULT_SECRET) {
      console.warn('⚠️  JWT_SECRET tanımlı değil, varsayılan anahtar kullanılıyor. Üretimde .env içine güçlü bir değer girin.');
    }
    if (AUTH_DISABLED) {
      console.warn('⚠️  AUTH_DISABLED=1: yetkilendirme kapalı, tüm uç noktalar herkese açık. Sadece yerel geliştirme için kullanın.');
    }
    console.log(`========================================================`);
  });

  // Port doluysa süreç anlaşılmaz bir yığın iziyle çöküyordu
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`❌ ${PORT} portu zaten kullanımda. Çalışan sunucuyu kapatın veya PORT değiştirin.`);
    } else {
      console.error('❌ Sunucu başlatılamadı:', err);
    }
    process.exit(1);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = app;
