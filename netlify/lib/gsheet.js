// Sinkronisasi OPSIONAL ke Google Sheets lewat Google Apps Script (Web App).
// Tujuan: history, plan terkunci, dan pengaturan tidak hilang bila aplikasi dibuat ulang di Netlify/akun Google lain.
// Aturan: tidak pernah melempar error ke pemanggil; trading tidak boleh macet karena Google lambat atau mati.
const crypto = require('crypto');
const LOG_KEEP = 60, HIST_KEEP = 2000;
const url = () => (process.env.GSHEET_URL || '').trim(), tok = () => (process.env.GSHEET_TOKEN || '').trim();
const enabled = () => !!(url() && tok());
const sha = o => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex');

async function call(method, payload, ms = 25000) {
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ms);
  try {
    const r = method === 'GET'
      ? await fetch(url() + '?' + new URLSearchParams({ ...payload, token: tok() }).toString(), { signal: ctl.signal, redirect: 'follow' })
      : await fetch(url(), { method: 'POST', signal: ctl.signal, redirect: 'follow', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...payload, token: tok() }) });
    const t = await r.text(); let j;
    try { j = JSON.parse(t); } catch (e) { throw new Error('balasan bukan JSON: cek URL Web App dan akses "Anyone"'); }
    if (!j.ok) throw new Error(j.error || 'ditolak Apps Script');
    return j;
  } catch (e) { throw new Error(e.name === 'AbortError' ? 'Google Sheets terlalu lama membalas' : e.message); }
  finally { clearTimeout(tm); }
}

const trimState = st => ({ ...st, log: (st.log || []).slice(0, LOG_KEEP), real: {}, realWhy: {}, retrig: {} });
const histRow = h => [h.id, new Date(h.tOpen || 0).toISOString(), h.tClose ? new Date(h.tClose).toISOString() : '', h.s, h.kind || 'H1', h.dir, h.entry, h.sl, h.tp1, h.exit, h.res, h.R, h.pnl, h.riskRp, h.grade || '', h.hOk ?? '', h.mOk ?? '', h.why || ''];
// Kolom mengikuti tombol "Unduh CSV" di dashboard (masuk, keluar, simbol, arah, entry, exit, hasil, R_bersih, persen, mfe, mae, uji, sesi, regime, vx, ukuran) + id dan identitas varian.
const LAB_HEAD = ['id', 'varian_id', 'varian', 'famili', 'simbol', 'arah', 'entry', 'sl', 'tp', 'hasil', 'exit', 'R_bersih', 'persen', 'biaya_R', 'buka', 'tutup', 'masuk_bar', 'keluar_bar', 'uji', 'jam', 'sesi', 'regime', 'vx', 'ukuran', 'h1_ok', 'm15_ok', 'be', 'trailing', 'mfe_R', 'mae_R'];
// Trade Lab tidak punya id bawaan: kunci unik = varian + simbol + waktu buka + waktu tutup. Sheet hanya MENAMBAH baris (tidak terbatas 200 per varian seperti state).
// since: hanya trade yang ditutup setelah waktu ini (penanda sinkron terakhir) supaya kiriman kecil; Apps Script tetap membuang duplikat.
const labRows = (lst, since) => {
  let P = {}; try { P = require('./lab.js').PROFILES || {}; } catch (e) { /* nama opsional */ }
  const out = [], iso = t => t ? new Date(t).toISOString() : '', fwd = (lst && lst.fwd) || Infinity;
  for (const [vid, arr] of Object.entries((lst && lst.trades) || {})) for (const t of arr || []) {
    if (since && !(t.tClose > since)) continue;
    const pf = P[vid] || {};
    out.push([[vid, t.s, t.tOpen, t.tClose].join('|'), vid, pf.name || vid, pf.fam || '', t.s, t.dir, t.entry, t.sl, t.tp, t.res, t.exit, t.R, t.pct, t.cost, iso(t.tOpen), iso(t.tClose), t.bar ?? '', t.tb ?? '', t.tOpen >= fwd ? 'maju' : 'lama', t.hour ?? '', t.ses || '', t.reg || '', t.vx ?? '', t.w ?? '', t.hOk ?? '', t.mOk ?? '', t.be ? 1 : 0, t.trl ? 1 : 0, t.mfe ?? '', t.mae ?? '']);
  }
  return out.sort((x, y) => String(x[15]).localeCompare(String(y[15]))).reverse(); // terbaru dulu, sama seperti history_paper
};
const HIST_HEAD = ['id', 'buka', 'tutup', 'simbol', 'jenis', 'arah', 'entry', 'sl', 'tp1', 'exit', 'hasil', 'R', 'pnl', 'risiko', 'grade', 'h1_ok', 'm15_ok', 'alasan'];

// Kirim snapshot + baris history baru. Hanya bila ada perubahan sejak sinkron terakhir.
async function push(tower, lab, force) {
  if (!enabled()) return { skipped: 'belum dikonfigurasi' };
  try {
    const cfg = await tower.get('config', { type: 'json' }).catch(() => null), st = await tower.get('state', { type: 'json' }).catch(() => null);
    const lcfg = lab ? await lab.get('config', { type: 'json' }).catch(() => null) : null, lst = lab ? await lab.get('state', { type: 'json' }).catch(() => null) : null;
    if (!cfg && !st && !lcfg && !lst) return { skipped: 'belum ada data' };
    const lstOk = lst && JSON.stringify(lst).length < 15e6; // batas aman Apps Script / Sheets
    const items = { tower_config: cfg || {}, tower_state: st ? trimState(st) : {}, lab_config: lcfg || {}, lab_state: lstOk ? lst : {} };
    const meta = (await tower.get('gsheet_meta', { type: 'json' }).catch(() => null)) || {};
    // tanda perubahan tidak ikut log/jam supaya tidak menulis tiap putaran tanpa isi baru
    const sig = sha({ v: 2, c: items.tower_config, h: (st && st.history || []).map(x => x.id + x.tClose), p: (st && st.positions || []).map(x => x.id), pe: (st && st.pending || []).map(x => x.id), l: st && st.locks, u: st && st.used, b: st && st.balance, lc: items.lab_config, ls: lst ? sha(lst) : 0 });
    if (!force && meta.sig === sig) return { skipped: 'tidak ada perubahan', last: meta.t };
    const rows = (st && st.history || []).slice(0, HIST_KEEP).map(histRow), lrows = labRows(lst, force ? 0 : (meta.labMax ? meta.labMax - 2 * 3600e3 : 0)), allLab = labRows(lst, 0).length, newMax = Object.values((lst && lst.trades) || {}).reduce((m, a) => (a || []).reduce((n, t) => Math.max(n, t.tClose || 0), m), meta.labMax || 0);
    const j = await call('POST', { action: 'sync', items, history: { header: HIST_HEAD, rows }, lab: { header: LAB_HEAD, rows: lrows } });
    // Apps Script versi lama mengabaikan data Lab tanpa error: kenali lewat versi balasan.
    const old = lrows.length && !(j.v >= 2), warn = old ? 'Apps Script masih versi lama: tempel GoogleSheetSync.gs terbaru, lalu Deploy > Kelola deployment > Versi baru' : null;
    await tower.setJSON('gsheet_meta', { sig: old ? null : sig, t: Date.now(), err: warn, rows: rows.length, labRows: allLab, labSent: lrows.length, labMax: old ? meta.labMax || 0 : newMax });
    return old ? { error: warn } : { ok: true, rows: rows.length, labRows: allLab, sent: lrows.length };
  } catch (e) {
    await tower.setJSON('gsheet_meta', { ...(await tower.get('gsheet_meta', { type: 'json' }).catch(() => null) || {}), err: e.message, tErr: Date.now() }).catch(() => {});
    return { error: e.message };
  }
}

// Pulihkan dari Sheet ke store. Keamanan: order real TIDAK diaktifkan otomatis di aplikasi baru.
async function restore(tower, lab, force) {
  if (!enabled()) return { error: 'GSHEET_URL / GSHEET_TOKEN belum diisi di Netlify' };
  try {
    const hasCfg = await tower.get('config', { type: 'json' }).catch(() => null), hasSt = await tower.get('state', { type: 'json' }).catch(() => null);
    if (!force && (hasCfg || hasSt)) return { skipped: 'data lokal sudah ada' };
    const j = await call('GET', { action: 'snapshot' }), it = j.items || {};
    if (!it.tower_config && !it.tower_state) return { error: 'Sheet masih kosong (belum ada snapshot)' };
    const cfg = it.tower_config && Object.keys(it.tower_config).length ? it.tower_config : null;
    if (cfg) { cfg.auto = { ...(cfg.auto || {}), enabled: false, dryRun: true, kill: false }; await tower.setJSON('config', cfg); }
    if (it.tower_state && Object.keys(it.tower_state).length) { const s = { ...it.tower_state, real: {}, realWhy: {}, retrig: {} }; await tower.setJSON('state', s); }
    if (lab) {
      if (it.lab_config && Object.keys(it.lab_config).length) { const lc = { ...it.lab_config }; if (lc.live) lc.live = { ...lc.live, on: false, dryRun: true }; await lab.setJSON('config', lc); }
      if (it.lab_state && Object.keys(it.lab_state).length) await lab.setJSON('state', it.lab_state);
    }
    await tower.setJSON('gsheet_meta', { sig: null, t: Date.now(), restoredAt: Date.now(), err: null });
    return { ok: true, history: ((it.tower_state || {}).history || []).length };
  } catch (e) { return { error: e.message }; }
}

// Dipanggil di awal tiap putaran: bila aplikasi baru dan kosong, pulihkan otomatis sekali.
async function ensure(tower, lab) {
  if (!enabled()) return;
  const m = await tower.get('gsheet_meta', { type: 'json' }).catch(() => null);
  if (m && m.restoredAt) return;
  const r = await restore(tower, lab, false);
  if (r.skipped || r.error) { if (r.error && !(m && m.tErr)) await tower.setJSON('gsheet_meta', { ...(m || {}), err: r.error, tErr: Date.now() }).catch(() => {}); }
}

const status = async tower => {
  const m = (await tower.get('gsheet_meta', { type: 'json' }).catch(() => null)) || {};
  return { on: enabled(), last: m.t || null, err: m.err || null, rows: m.rows || 0, labRows: m.labRows || 0, restoredAt: m.restoredAt || null };
};

module.exports = { enabled, push, restore, ensure, status, HIST_HEAD };
