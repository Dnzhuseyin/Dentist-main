// Bölüm 4 & 6: Birim, Entegrasyon ve Uçtan Uca (E2E) Kritik Akış Testleri
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Testler gerçek clinic.db dosyasını kirletmesin diye geçici bir veritabanı kullanılır.
// (server.js içindeki dotenv.config() mevcut ortam değişkenlerini ezmez.)
if (!process.env.DB_PATH) {
  const testDbPath = path.join(os.tmpdir(), `clinic-test-${process.pid}.db`);
  fs.rmSync(testDbPath, { force: true });
  process.env.DB_PATH = testDbPath;
}
process.env.AUTH_DISABLED = '0';

const app = require('./server');

// Yerel saate göre gelecekte bir tarih üretir (geçmiş tarih artık reddediliyor)
function futureDate(daysAhead) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function runTests() {
  const server = app.listen(0);
  const port = server.address().port;
  const BASE = `http://localhost:${port}/api`;

  console.log('🧪 Diş Kliniği Randevu Sistemi — Entegrasyon & E2E Testleri Başlatılıyor...\n');

  let token = null;
  const authHeaders = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`
  });

  try {
    // 0. Yetkisiz erişim engeli testi
    const unauthRes = await fetch(`${BASE}/doctors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Yetkisiz', specialty: 'X' })
    });
    assert.strictEqual(unauthRes.status, 401, 'Token olmadan doktor eklenememeli');
    console.log('✅ 0. Token olmadan korumalı uç noktaya erişim engellendi (401).');

    // 1. Tekil Klinik (Admin/Doktor) Giriş Testi
    const loginRes = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'klinik@dis.com', password: '123456' })
    });
    const loginData = await loginRes.json();
    assert.strictEqual(loginRes.status, 200);
    assert.ok(loginData.token, 'JWT Token üretilmeli');
    token = loginData.token;
    console.log('✅ 1. Tekil Klinik (Admin/Doktor) Girişi ve JWT üretimi başarılı.');

    // 2. Doktor Listesi ve Yeni Doktor Ekleme Testi
    const addDocRes = await fetch(`${BASE}/doctors`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        title: 'Uzm. Dt.',
        full_name: 'Test Hekim',
        specialty: 'Cerrahi',
        phone: '0500 000 00 00'
      })
    });
    const newDoc = await addDocRes.json();
    assert.strictEqual(addDocRes.status, 201);
    console.log(`✅ 2. Doktor Listesi & Yeni Doktor Ekleme başarılı (ID: ${newDoc.id}).`);

    // 3. Randevu Saatlerini Ayarlama Testi (Saat Kapatma ve Açma)
    const closeSlotRes = await fetch(`${BASE}/doctors/${newDoc.id}/hours`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ time_slot: '09:00', is_available: false })
    });
    assert.strictEqual(closeSlotRes.status, 200);
    console.log('✅ 3. Doktor Randevu Saati Ayarlama (09:00 kapatıldı) başarılı.');

    // 4. Hasta Kayıt Sistemi Testi
    const patRes = await fetch(`${BASE}/patients`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        full_name: 'Test Hasta',
        tc_no: '99988877766',
        phone: '0555 000 99 88',
        email: 'testhasta@ornek.com'
      })
    });
    const newPat = await patRes.json();
    assert.strictEqual(patRes.status, 201);
    console.log(`✅ 4. Hasta Kayıt Sistemi başarılı (Hasta ID: ${newPat.id}).`);

    // 5. Kapalı Saate Randevu Alma Engeli Testi
    const closedBookRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: futureDate(7),
        appointment_time: '09:00'
      })
    });
    assert.strictEqual(closedBookRes.status, 400, 'Kapalı saate randevu verilememeli');
    console.log('✅ 5. Kapalı saate (09:00) randevu engelleme doğrulaması başarılı.');

    // 5b. Geçersiz tarih ve geçmiş tarih engeli
    const badDateRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: '2026-02-30',
        appointment_time: '10:00'
      })
    });
    assert.strictEqual(badDateRes.status, 400, 'Geçersiz tarih reddedilmeli');

    const pastDateRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: '2020-01-01',
        appointment_time: '10:00'
      })
    });
    assert.strictEqual(pastDateRes.status, 400, 'Geçmiş tarih reddedilmeli');
    console.log('✅ 5b. Geçersiz (2026-02-30) ve geçmiş (2020-01-01) tarih engeli başarılı.');

    // 6. Açık Saate Randevu Oluşturma Testi
    const bookDate = futureDate(7);
    const openBookRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: bookDate,
        appointment_time: '10:00',
        notes: 'Kontrol muayenesi'
      })
    });
    const createdAppt = await openBookRes.json();
    assert.strictEqual(openBookRes.status, 201);
    console.log(`✅ 6. Randevu Oluşturma başarılı (Randevu ID: ${createdAppt.id}, Saat: 10:00).`);

    // 6b. Aynı saate ikinci randevu çakışma engeli
    const conflictRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: bookDate,
        appointment_time: '10:00'
      })
    });
    assert.strictEqual(conflictRes.status, 400, 'Dolu saate ikinci randevu verilememeli');
    console.log('✅ 6b. Aynı saat için çakışma engeli doğrulaması başarılı.');

    // 7. Randevu İptali ve Saatin Tekrar Müsait Olması Testi
    const cancelRes = await fetch(`${BASE}/appointments/${createdAppt.id}/cancel`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0555 000 99 88' })
    });
    const cancelData = await cancelRes.json();
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual(cancelData.appointment.status, 'IPTAL');

    // İptalden sonra saat gerçekten yeniden açıldı mı?
    const hoursRes = await fetch(`${BASE}/doctors/${newDoc.id}/hours?date=${bookDate}`);
    const hoursData = await hoursRes.json();
    const slot = hoursData.slots.find((s) => s.time_slot === '10:00');
    assert.ok(slot, '10:00 saat dilimi bulunmalı');
    assert.strictEqual(slot.is_booked, false, 'İptal sonrası saat boşa çıkmalı');
    assert.strictEqual(slot.can_book, true, 'İptal sonrası saat tekrar rezerve edilebilmeli');
    console.log('✅ 7. Randevu İptali ve saatin tekrar boşa çıkması başarılı.');

    // 8. Olmayan kayıtlar için 404 testleri
    const missingStatus = await fetch(`${BASE}/appointments/999999/status`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ status: 'IPTAL' })
    });
    assert.strictEqual(missingStatus.status, 404, 'Olmayan randevu 404 dönmeli');

    const missingDoctor = await fetch(`${BASE}/doctors/999999/hours`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ time_slot: '10:00', is_available: true })
    });
    assert.strictEqual(missingDoctor.status, 404, 'Olmayan doktor 404 dönmeli');
    console.log('✅ 8. Olmayan randevu/doktor için 404 yanıtları doğrulandı.');

    // 9. Bilinmeyen rota ve bozuk JSON için standart hata formatı
    const notFound = await fetch(`${BASE}/boyle-bir-rota-yok`);
    const notFoundBody = await notFound.json();
    assert.strictEqual(notFound.status, 404);
    assert.strictEqual(notFoundBody.code, 404);

    const badJson = await fetch(`${BASE}/patients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bozuk'
    });
    const badJsonBody = await badJson.json();
    assert.strictEqual(badJson.status, 400);
    assert.strictEqual(badJsonBody.code, 400);
    console.log('✅ 9. 404 ve bozuk JSON yanıtları { error, code } formatında.');

    // 10. Yetkisiz randevu listesi: telefon zorunlu, TC kimlik no dönmemeli
    const anonList = await fetch(`${BASE}/appointments`);
    assert.strictEqual(anonList.status, 401, 'Telefonsuz randevu listesi 401 dönmeli');

    const phoneList = await fetch(`${BASE}/appointments?phone=0555%20000%2099%2088`);
    const phoneRows = await phoneList.json();
    assert.strictEqual(phoneList.status, 200);
    assert.ok(phoneRows.length >= 1, 'Telefonla kendi randevusu bulunmalı');
    assert.ok(
      phoneRows.every((r) => r.patient_tc === undefined),
      'Yetkisiz yanıtta TC kimlik no bulunmamalı'
    );
    console.log('✅ 10. Yetkisiz randevu listesi telefon istiyor ve TC kimlik no dönmüyor.');

    // 11. Yetkisiz iptal: telefon eşleşmezse engellenir (IDOR)
    const bookForIdor = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: futureDate(9),
        appointment_time: '13:30'
      })
    });
    const idorAppt = await bookForIdor.json();
    assert.strictEqual(bookForIdor.status, 201);

    const noPhoneCancel = await fetch(`${BASE}/appointments/${idorAppt.id}/cancel`, { method: 'PATCH' });
    assert.strictEqual(noPhoneCancel.status, 401, 'Telefonsuz iptal 401 dönmeli');

    const wrongPhoneCancel = await fetch(`${BASE}/appointments/${idorAppt.id}/cancel`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0500 000 00 00' })
    });
    assert.strictEqual(wrongPhoneCancel.status, 403, 'Başka telefonla iptal 403 dönmeli');
    console.log('✅ 11. Yetkisiz randevu iptali (IDOR) engellendi.');

    // 12. Bugünün geçmiş saatine randevu engeli
    await fetch(`${BASE}/doctors/${newDoc.id}/hours`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ time_slot: '00:00', is_available: true })
    });
    const pastSlotRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: new Date().toISOString().slice(0, 10),
        appointment_time: '00:00'
      })
    });
    assert.strictEqual(pastSlotRes.status, 400, 'Bugünün geçmiş saatine randevu verilememeli');
    console.log('✅ 12. Bugünün geçmiş saatine randevu engellendi.');

    // 13. İptal edilen randevu tekrar AKTIF yapılırken çakışma 409 dönmeli (500 değil)
    const slotDate = futureDate(11);
    const firstBook = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: slotDate,
        appointment_time: '14:30'
      })
    });
    const firstAppt = await firstBook.json();
    await fetch(`${BASE}/appointments/${firstAppt.id}/cancel`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0555 000 99 88' })
    });
    const secondBook = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doctor_id: newDoc.id,
        patient_id: newPat.id,
        appointment_date: slotDate,
        appointment_time: '14:30'
      })
    });
    assert.strictEqual(secondBook.status, 201);
    const revertRes = await fetch(`${BASE}/appointments/${firstAppt.id}/status`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ status: 'AKTIF' })
    });
    assert.strictEqual(revertRes.status, 409, 'Çakışan AKTIF geri alma 409 dönmeli');
    console.log('✅ 13. Çakışan durum güncellemesi 500 yerine 409 döndü.');

    // 14. Tamamlanmış randevu iptal edilemez
    const doneRes = await fetch(`${BASE}/appointments/${firstAppt.id}/status`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ status: 'TAMAMLANDI' })
    });
    assert.strictEqual(doneRes.status, 200);
    const cancelDone = await fetch(`${BASE}/appointments/${firstAppt.id}/cancel`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0555 000 99 88' })
    });
    assert.strictEqual(cancelDone.status, 409, 'Tamamlanmış randevu iptal edilememeli');
    console.log('✅ 14. Tamamlanmış randevunun iptali engellendi.');

    // 15. LIKE joker karakteri tüm kayıtları döndürmemeli
    const wildcardRes = await fetch(`${BASE}/appointments?phone=%25`);
    const wildcardBody = await wildcardRes.json();
    assert.strictEqual(wildcardRes.status, 401, 'Joker karakter geçerli telefon sayılmamalı');
    assert.ok(!Array.isArray(wildcardBody), 'Joker karakter kayıt listesi döndürmemeli');
    console.log('✅ 15. "%" joker karakteriyle toplu kayıt dökümü engellendi.');

    // 16. Aynı hasta farklı telefon biçimiyle mükerrer kaydedilmemeli
    const dupRes = await fetch(`${BASE}/patients`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ full_name: 'Test Hasta', phone: '05550009988' })
    });
    assert.strictEqual(dupRes.status, 409, 'Aynı numara farklı biçimde 409 dönmeli');
    console.log('✅ 16. Telefon normalizasyonu mükerrer hasta kaydını engelledi.');

    // 17. Aşırı uzun alanlar reddedilmeli
    const longRes = await fetch(`${BASE}/patients`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ full_name: 'A'.repeat(5000), phone: '0555 777 66 55' })
    });
    assert.strictEqual(longRes.status, 400, '5000 karakterlik isim reddedilmeli');
    console.log('✅ 17. Aşırı uzun alanlar reddedildi.');

    // 18. is_available gönderilmezse saat sessizce açılmamalı
    const noFlagRes = await fetch(`${BASE}/doctors/${newDoc.id}/hours`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ time_slot: '08:00' })
    });
    assert.strictEqual(noFlagRes.status, 400, 'is_available zorunlu olmalı');
    console.log('✅ 18. is_available alanı zorunlu hale getirildi.');

    // 19. Hesap oluşturma: hasta hesabı, otomatik giriş ve mükerrer engeli
    const regRes = await fetch(`${BASE}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Kayıt Testi',
        email: 'kayit.testi@ornek.com',
        phone: '0555 321 00 11',
        password: 'guclu-sifre-123'
      })
    });
    const regData = await regRes.json();
    assert.strictEqual(regRes.status, 201, 'Hesap oluşturma 201 dönmeli');
    assert.strictEqual(regData.user.role, 'PATIENT', 'Normal e-posta hasta hesabı olmalı');
    assert.ok(regData.token, 'Kayıt sonrası token dönmeli');

    const dupReg = await fetch(`${BASE}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Kayıt Testi',
        email: 'kayit.testi@ornek.com',
        password: 'guclu-sifre-123'
      })
    });
    assert.strictEqual(dupReg.status, 409, 'Aynı e-posta ile ikinci hesap 409 dönmeli');

    const shortPass = await fetch(`${BASE}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Kısa', email: 'kisa@ornek.com', password: '123' })
    });
    assert.strictEqual(shortPass.status, 400, 'Kısa şifre reddedilmeli');
    console.log('✅ 19. Hesap oluşturma, mükerrer e-posta ve kısa şifre kontrolü başarılı.');

    // 20. Kayıtlı hesapla giriş: doğru şifre 200, yanlış şifre 401
    const loginOk = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'kayit.testi@ornek.com', password: 'guclu-sifre-123' })
    });
    const loginOkData = await loginOk.json();
    assert.strictEqual(loginOk.status, 200);
    assert.strictEqual(loginOkData.user.name, 'Kayıt Testi');

    const loginBad = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'kayit.testi@ornek.com', password: 'yanlis-sifre' })
    });
    assert.strictEqual(loginBad.status, 401, 'Yanlış şifre 401 dönmeli');
    console.log('✅ 20. Kayıtlı hesapla giriş doğrulandı, yanlış şifre reddedildi.');

    // 21. @dentist.com adresi klinik hesabı açar
    const clinicReg = await fetch(`${BASE}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Dr. Klinik',
        email: 'dr.klinik@dentist.com',
        password: 'klinik-sifre-123'
      })
    });
    const clinicRegData = await clinicReg.json();
    assert.strictEqual(clinicReg.status, 201);
    assert.strictEqual(clinicRegData.user.role, 'CLINIC_ADMIN', '@dentist.com klinik hesabı olmalı');

    const clinicTokenUse = await fetch(`${BASE}/stats`, {
      headers: { Authorization: `Bearer ${clinicRegData.token}` }
    });
    assert.strictEqual(clinicTokenUse.status, 200, 'Klinik hesabı korumalı uca erişebilmeli');
    console.log('✅ 21. @dentist.com adresi klinik hesabı açtı ve korumalı uca erişti.');

    // 22. Doktorun kendi çalışma saatleri: dilimler aralıktan üretilir, aralık dışına randevu verilemez
    const customDocRes = await fetch(`${BASE}/doctors`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        title: 'Dt.',
        full_name: 'Aralık Hekim',
        specialty: 'Protez',
        phone: '0500 111 22 33',
        start_time: '10:00',
        end_time: '12:00',
        slot_minutes: 30
      })
    });
    const customDoc = await customDocRes.json();
    assert.strictEqual(customDocRes.status, 201);
    assert.deepStrictEqual(customDoc.working_hours, ['10:00', '10:30', '11:00', '11:30']);

    const customHoursRes = await fetch(`${BASE}/doctors/${customDoc.id}/hours?date=${bookDate}`);
    const customHours = await customHoursRes.json();
    assert.deepStrictEqual(
      customHours.slots.map((s) => s.time_slot),
      ['10:00', '10:30', '11:00', '11:30'],
      'Randevu dilimleri doktorun çalışma aralığından gelmeli'
    );

    const outsideRes = await fetch(`${BASE}/appointments`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        doctor_id: customDoc.id,
        appointment_date: bookDate,
        appointment_time: '09:00',
        patient_name: 'Aralık Hasta',
        patient_phone: '0555 000 11 22'
      })
    });
    assert.strictEqual(outsideRes.status, 400, 'Çalışma aralığı dışındaki saate randevu reddedilmeli');

    const badRangeRes = await fetch(`${BASE}/doctors`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        title: 'Dt.',
        full_name: 'Hatalı Aralık',
        specialty: 'Protez',
        start_time: '17:00',
        end_time: '09:00'
      })
    });
    assert.strictEqual(badRangeRes.status, 400, 'Bitiş saati başlangıçtan önceyse doktor eklenmemeli');

    await fetch(`${BASE}/doctors/${customDoc.id}`, { method: 'DELETE', headers: authHeaders() });
    console.log('✅ 22. Doktor çalışma saatleri aralıktan üretildi, aralık dışı saat reddedildi.');

    // Test doktorunu pasife al
    const delRes = await fetch(`${BASE}/doctors/${newDoc.id}`, {
      method: 'DELETE',
      headers: authHeaders()
    });
    assert.strictEqual(delRes.status, 200);

    console.log('\n🎉 TÜM ENTEGRASYON VE UÇTAN UCA (E2E) TESTLER BAŞARIYLA GEÇTİ!');
  } finally {
    server.close();
    if (process.env.DB_PATH && process.env.DB_PATH.includes(os.tmpdir())) {
      fs.rmSync(process.env.DB_PATH, { force: true });
    }
  }
}

runTests().catch((err) => {
  console.error('❌ Test Hatası:', err);
  process.exit(1);
});
