/**
 * Google Apps Script untuk sinkronisasi AI Exness Trading <-> Google Sheets.
 *
 * PASANG (sekali, ~3 menit):
 * 1. Buat Google Sheet baru (nama bebas, mis. "AI Exness Backup").
 * 2. Menu Extensions > Apps Script. Hapus isi default, tempel seluruh file ini.
 * 3. Ganti TOKEN di bawah dengan kata sandi acak panjang (min. 24 karakter). Simpan.
 * 4. Deploy > New deployment > jenis "Web app".
 *      Execute as : Me
 *      Who has access : Anyone
 *    Klik Deploy, izinkan akses, lalu salin "Web app URL" (berakhiran /exec).
 * 5. Di Netlify > Site configuration > Environment variables isi:
 *      GSHEET_URL   = Web app URL tadi
 *      GSHEET_TOKEN = TOKEN yang sama persis
 *    lalu deploy ulang.
 *
 * Sheet yang dibuat otomatis:
 *   snapshot       = salinan pengaturan, plan terkunci, posisi paper, history (untuk pemulihan)
 *   history_paper  = riwayat trade simulasi Control Tower (bisa diunduh sebagai CSV)
 *   lab_history    = riwayat trade SEMUA varian M15 Lab, hanya bertambah (tidak dibatasi 200 trade per varian)
 *
 * MEMPERBARUI script yang sudah terpasang: tempel kode terbaru ini, Simpan, lalu
 *   Deploy > Kelola deployment > ikon pensil > Versi: Versi baru > Deploy. URL tidak berubah.
 *
 * Bila memindahkan aplikasi ke akun Netlify/Google lain: pakai Sheet yang SAMA (atau salin Sheet-nya,
 * lalu buat deployment Apps Script baru dari salinan itu), isi GSHEET_URL/GSHEET_TOKEN di aplikasi baru,
 * dan history otomatis dipulihkan saat aplikasi baru pertama kali berjalan.
 */
const TOKEN = 'GANTI-DENGAN-TOKEN-ACAK-PANJANG';
const CHUNK = 45000; // batas sel Google Sheets 50.000 karakter

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function sheet_(name) { const ss = SpreadsheetApp.getActiveSpreadsheet(); return ss.getSheetByName(name) || ss.insertSheet(name); }
function authed_(t) { return TOKEN !== 'GANTI-DENGAN-TOKEN-ACAK-PANJANG' && t && t === TOKEN; }

function append_(name, t) {
  if (!t || !t.rows) return 0;
  const hs = sheet_(name), head = t.header;
  if (hs.getLastRow() === 0) hs.getRange(1, 1, 1, head.length).setValues([head]);
  const have = {}, last = hs.getLastRow();
  if (last > 1) hs.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { have[String(r[0])] = 1; });
  const add = t.rows.filter(function (r) { return !have[String(r[0])]; }).reverse(); // lama dulu
  if (add.length) hs.getRange(hs.getLastRow() + 1, 1, add.length, head.length).setValues(add);
  return add.length;
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    const b = JSON.parse(e.postData.contents || '{}');
    if (!authed_(b.token)) return out_({ ok: false, error: 'token salah atau TOKEN di Apps Script belum diganti' });
    if (b.action !== 'sync') return out_({ ok: false, error: 'aksi tidak dikenal' });
    // 1) snapshot: tiap key dipecah per 45.000 karakter. Kolom: key | bagian | total | isi | waktu
    const now = new Date().toISOString(), rows = [['key', 'bagian', 'total', 'isi', 'diperbarui']];
    Object.keys(b.items || {}).forEach(function (k) {
      const txt = JSON.stringify(b.items[k]), n = Math.max(1, Math.ceil(txt.length / CHUNK));
      for (let i = 0; i < n; i++) rows.push([k, i + 1, n, txt.substr(i * CHUNK, CHUNK), now]);
    });
    const sn = sheet_('snapshot'); sn.clearContents();
    sn.getRange(1, 1, rows.length, 5).setValues(rows);
    // 2) history paper dan 3) trade Lab: hanya MENAMBAH baris baru (dedupe lewat kolom id); baris lama tidak diubah dan tidak pernah dihapus
    const added = {
      history_paper: b.history ? append_('history_paper', b.history) : 0,
      lab_history: b.lab ? append_('lab_history', b.lab) : 0
    };
    return out_({ ok: true, v: 2, added: added });
  } catch (err) {
    return out_({ ok: false, error: String(err) });
  } finally { try { lock.releaseLock(); } catch (x) { } }
}

function doGet(e) {
  try {
    const p = e.parameter || {};
    if (!authed_(p.token)) return out_({ ok: false, error: 'token salah atau TOKEN di Apps Script belum diganti' });
    if (p.action === 'ping') return out_({ ok: true });
    if (p.action !== 'snapshot') return out_({ ok: false, error: 'aksi tidak dikenal' });
    const sn = sheet_('snapshot'), last = sn.getLastRow();
    if (last < 2) return out_({ ok: true, items: {} });
    const data = sn.getRange(2, 1, last - 1, 4).getValues(), parts = {};
    data.forEach(function (r) { (parts[r[0]] = parts[r[0]] || [])[r[1] - 1] = r[3]; });
    const items = {};
    Object.keys(parts).forEach(function (k) { try { items[k] = JSON.parse(parts[k].join('')); } catch (x) { items[k] = {}; } });
    return out_({ ok: true, items: items });
  } catch (err) { return out_({ ok: false, error: String(err) }); }
}
