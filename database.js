const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const dbPath = path.resolve(__dirname, process.env.DB_PATH || './clinic.db');
const db = new DatabaseSync(dbPath);

// Eşzamanlı yazmalarda SQLITE_BUSY hatası yerine kısa süre bekleyip devam et
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA journal_mode = WAL;');

// Tabloları ve İndeksleri Oluştur (Bölüm 3: Veri Tabanı ve İndeksleme Stratejisi)
function initDatabase() {
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS doctors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      title TEXT DEFAULT 'Dt.',
      specialty TEXT NOT NULL,
      phone TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS working_hours (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doctor_id INTEGER NOT NULL,
      time_slot TEXT NOT NULL,
      is_available INTEGER DEFAULT 1,
      FOREIGN KEY (doctor_id) REFERENCES doctors(id) ON DELETE CASCADE,
      UNIQUE(doctor_id, time_slot)
    );

    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      tc_no TEXT,
      phone TEXT NOT NULL,
      email TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doctor_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      appointment_date TEXT NOT NULL,
      appointment_time TEXT NOT NULL,
      status TEXT DEFAULT 'AKTIF',
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (doctor_id) REFERENCES doctors(id) ON DELETE CASCADE,
      FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      phone TEXT,
      role TEXT NOT NULL DEFAULT 'PATIENT',
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    -- Sık sorgulanan alanlar için indeksler (Normalizasyon & İndeksleme)
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_patient_phone ON patients(phone);
    CREATE INDEX IF NOT EXISTS idx_patient_email ON patients(email);
    CREATE INDEX IF NOT EXISTS idx_appointment_lookup ON appointments(doctor_id, appointment_date, status);
    CREATE INDEX IF NOT EXISTS idx_appointment_created ON appointments(created_at);
    CREATE INDEX IF NOT EXISTS idx_appointment_patient ON appointments(patient_id);

    -- Aynı doktor, tarih ve saatte iki AKTIF randevu oluşmasını veritabanı seviyesinde engeller
    -- (uygulama kontrolüne ek olarak eşzamanlı isteklerdeki yarış durumunu kapatır)
    CREATE UNIQUE INDEX IF NOT EXISTS idx_appointment_unique_active
      ON appointments(doctor_id, appointment_date, appointment_time)
      WHERE status = 'AKTIF';
  `);

  // --- Geçiş (migration): telefon numarası normalizasyonu ---
  // Telefon "0555-999-88-77" ve "05559998877" biçimlerinde ayrı hastalar oluşturuyordu.
  // phone_norm sütunu yalnızca rakamları tutar ve mükerrer kaydı engeller.
  const patientColumns = db.prepare('PRAGMA table_info(patients)').all();
  if (!patientColumns.some((c) => c.name === 'phone_norm')) {
    db.exec('ALTER TABLE patients ADD COLUMN phone_norm TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_patient_phone_norm ON patients(phone_norm)');

  const missingNorm = db
    .prepare("SELECT id, phone FROM patients WHERE phone_norm IS NULL OR phone_norm = ''")
    .all();
  if (missingNorm.length) {
    const updateNorm = db.prepare('UPDATE patients SET phone_norm = ? WHERE id = ?');
    for (const row of missingNorm) {
      updateNorm.run(String(row.phone || '').replace(/\D/g, ''), row.id);
    }
  }

  // Başlangıç (Seed) Verileri - Eğer doktor tablosu boşsa örnek verileri ekle
  const countRow = db.prepare('SELECT COUNT(*) as count FROM doctors').get();
  if (countRow.count === 0) {
    const insertDoc = db.prepare(
      'INSERT INTO doctors (full_name, title, specialty, phone, is_active) VALUES (?, ?, ?, ?, 1)'
    );
    const defaultSlots = ['09:00', '10:00', '11:00', '13:30', '14:30', '15:30', '16:30'];
    const insertSlot = db.prepare(
      'INSERT INTO working_hours (doctor_id, time_slot, is_available) VALUES (?, ?, ?)'
    );

    const initialDoctors = [
      { name: 'Ahmet Yılmaz', title: 'Uzm. Dt.', specialty: 'Ortodonti (Tel Tedavisi)', phone: '0532 111 22 33' },
      { name: 'Zeynep Kaya', title: 'Dt.', specialty: 'Estetik Diş Hekimliği & Beyazlatma', phone: '0533 222 33 44' },
      { name: 'Mehmet Demir', title: 'Prof. Dr.', specialty: 'Ağız, Diş ve Çene Cerrahisi (İmplant)', phone: '0535 444 55 66' },
      { name: 'Elif Şahin', title: 'Uzm. Dt.', specialty: 'Endodonti (Kanal Tedavisi)', phone: '0536 777 88 99' }
    ];

    for (const d of initialDoctors) {
      const res = insertDoc.run(d.name, d.title, d.specialty, d.phone);
      const docId = Number(res.lastInsertRowid);
      for (const slot of defaultSlots) {
        // Örnek olarak 11:00 saatini bazı doktorlarda açık, birinde kapalı başlatabiliriz ama hepsi açık başlasın
        insertSlot.run(docId, slot, 1);
      }
    }

    // Örnek Hastalar
    const insertPatient = db.prepare(
      'INSERT INTO patients (full_name, tc_no, phone, phone_norm, email) VALUES (?, ?, ?, ?, ?)'
    );
    const p1 = insertPatient.run('Ayşe Çelik', '12345678901', '0555 123 45 67', '05551234567', 'ayse@ornek.com');
    const p2 = insertPatient.run('Burak Özkan', '23456789012', '0544 987 65 43', '05449876543', 'burak@ornek.com');

    // Bugünün tarihi için örnek randevular (yerel saat; UTC kullanıldığında gün kayıyordu)
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const insertAppt = db.prepare(
      'INSERT INTO appointments (doctor_id, patient_id, appointment_date, appointment_time, status, notes) VALUES (?, ?, ?, ?, ?, ?)'
    );
    insertAppt.run(1, Number(p1.lastInsertRowid), today, '10:00', 'AKTIF', 'Ortodonti kontrol muayenesi');
    insertAppt.run(2, Number(p2.lastInsertRowid), today, '14:30', 'AKTIF', 'Diş taşı temizliği ve kontrol');
  }
}

module.exports = { db, initDatabase };
