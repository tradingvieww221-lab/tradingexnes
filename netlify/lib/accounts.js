'use strict';
// Multi-akun MT5 dalam satu server. Tiap akun punya penyimpanan sendiri (nama: mt5-a-<login>) dengan susunan kunci yang sama
// seperti akun tunggal lama (account_report, command_current, last_ack, auto_kill, auto_day, antrean liveq, lablive_log, eqhist),
// sehingga seluruh logika order dan pengaman yang sudah ada dipakai per akun tanpa diubah. Pengaturan semua akun ada di satu registri.
const DEF = { name: '', mode: 'off', id: 'npc061', modal: 0, riskPct: 0.5, lotMode: 'pct', maxSlCostPct: 30, maxActive: 2, maxLossPct: 3, strict: false, modeSince: 0 };
// Profil konfigurasi: konservatif untuk akun real kecil/baru, agresif hanya bila Anda siap menanggung drawdown besar.
const PRESETS = {
  konservatif: { riskPct: 0.5, maxActive: 2, maxLossPct: 3, lotMode: 'pct', maxSlCostPct: 30 },
  seimbang: { riskPct: 1, maxActive: 3, maxLossPct: 5, lotMode: 'pct', maxSlCostPct: 30 },
  agresif: { riskPct: 2, maxActive: 4, maxLossPct: 8, lotMode: 'pct', maxSlCostPct: 30 }
};
const MAX_ACCOUNTS = 10;
const isLogin = s => /^\d{3,12}$/.test(String(s || '').trim());
const storeName = login => 'mt5-a-' + String(login).trim();
async function load(reg) { const r = await reg.get('registry', { type: 'json' }).catch(() => null); return r && r.accounts && typeof r.accounts === 'object' ? r : { accounts: {} }; }
async function save(reg, r) { await reg.setJSON('registry', r); }
// Didaftarkan otomatis saat EA pertama kali melapor: mode 'off' (tidak mengirim order apa pun) sampai pemilik mengaktifkannya di dashboard.
async function ensure(reg, login, info) {
  const r = await load(reg); if (r.accounts[login]) return r.accounts[login];
  if (Object.keys(r.accounts).length >= MAX_ACCOUNTS) return null;
  r.accounts[login] = { ...DEF, login, name: 'Akun ' + login, createdAt: Date.now(), server: String((info && info.server) || '').slice(0, 80), currency: String((info && info.currency) || '').slice(0, 12) };
  await save(reg, r); return r.accounts[login];
}
const num = (x, lo, hi, def) => { const n = Number(x); return Number.isFinite(n) && n >= lo && n <= hi ? n : def; };
// Validasi perubahan dari dashboard. liveCapable(id) dari lab.js: varian harus bisa dieksekusi real.
function clean(patch, cur, liveCapable) {
  const o = { ...cur }, p = patch || {};
  if (typeof p.name === 'string') o.name = p.name.trim().slice(0, 40) || cur.name;
  if (p.mode !== undefined) { if (!['off', 'dry', 'live'].includes(p.mode)) throw new Error('Mode harus off, dry, atau live.'); o.mode = p.mode; }
  if (p.id !== undefined) { if (!liveCapable(p.id)) throw new Error('Varian tidak dikenal atau hanya paper (tidak bisa dieksekusi real).'); o.id = p.id; }
  if (p.modal !== undefined) { const n = Number(p.modal); if (!(Number.isFinite(n) && n >= 0 && n <= 1e12)) throw new Error('Modal tidak valid.'); o.modal = n; }
  if (p.riskPct !== undefined) { const n = Number(p.riskPct); if (!(Number.isFinite(n) && n >= 0.05 && n <= 10)) throw new Error('Risiko per trade harus 0,05-10%.'); o.riskPct = n; }
  if (p.lotMode !== undefined) { if (!['pct', 'sl'].includes(p.lotMode)) throw new Error('Mode lot harus pct atau sl.'); o.lotMode = p.lotMode; }
  if (p.maxSlCostPct !== undefined) o.maxSlCostPct = num(p.maxSlCostPct, 1, 50, cur.maxSlCostPct);
  if (p.maxActive !== undefined) { const n = Math.round(Number(p.maxActive)); if (!(n >= 1 && n <= 5)) throw new Error('Maks posisi aktif harus 1-5.'); o.maxActive = n; }
  if (p.maxLossPct !== undefined) { const n = Number(p.maxLossPct); if (!(Number.isFinite(n) && n >= 0.5 && n <= 50)) throw new Error('Batas rugi harian harus 0,5-50%.'); o.maxLossPct = n; }
  if (p.strict !== undefined) o.strict = !!p.strict; // true = tahan order LIVE sampai varian lolos syarat data (opsional). Default false = bisa langsung LIVE.
  if ((o.mode !== cur.mode || o.id !== cur.id) && o.mode !== 'off') o.modeSince = Date.now(); // penilaian kesiapan dihitung dari trade setelah titik ini
  return o;
}
// Bentuk konfigurasi yang dipahami livelab.handle.
const toLive = (a, login) => ({ on: a.mode !== 'off', dryRun: a.mode !== 'live', id: a.id, modal: a.modal || 0, riskPct: a.riskPct, lotMode: a.lotMode || 'pct', maxSlCostPct: a.maxSlCostPct || 30, maxActive: a.maxActive || 2, skipGate: true, strictGate: !!a.strict, tag: tagOf(a, login) });
function tagOf(a, login) { return (a.name || 'Akun') + ' #' + String(login || a.login || '').slice(-4); }


// ---- Penilaian KESIAPAN LIVE (hanya penilaian; tidak pernah mengunci kecuali pemilik mencentang "strict") ----
// trades = trade varian (terbaru dulu), dihitung sejak mode akun aktif karena DRY-RUN/LIVE meniru posisi virtual Lab. statsFn = lab.stats.
function readiness(a, trades, statsFn, rep, liveLog, online, now) {
  const since = a.modeSince || a.createdAt || 0, tr = (trades || []).filter(t => t.tOpen >= since), whole = statsFn(trades || []), st = tr.length ? statsFn(tr) : { n: 0 };
  const base = a.modal > 0 ? a.modal : (rep ? rep.equity : 0), riskAmt = base * a.riskPct / 100, n = st.n || 0;
  const tag = tagOf(a, a.login), mine = (liveLog || []).filter(x => String(x.m || '').startsWith('[' + tag + ']')), opens = mine.filter(x => x.k === 'OPEN').length, holds = mine.filter(x => x.k === 'HOLD' || /DITAHAN|DITOLAK|BLOCKED/.test(x.m || ''));
  const ddPct = n ? +(st.dd * a.riskPct).toFixed(1) : null, dWr = n >= 10 && whole.n >= 10 ? st.wr - whole.wr : null;
  const checks = [
    { k: 'data', label: `Data sejak mode aktif: ${n} dari 30 trade selesai (penilaian awal mulai 10)`, ok: n >= 30 ? true : n >= 10 ? null : false, hard: false },
    { k: 'exp', label: `Rata-rata R positif${n ? ' (' + (st.exp > 0 ? '+' : '') + st.exp + 'R)' : ''}`, ok: n >= 10 ? st.exp > 0 : null, hard: true },
    { k: 'wr', label: `Winrate sejalan dengan Lab${dWr != null ? ' (akun ' + st.wr + '%, Lab ' + whole.wr + '%, selisih ' + (dWr > 0 ? '+' : '') + dWr + ' poin)' : ''}`, ok: dWr != null ? Math.abs(dWr) <= 15 : null, hard: false },
    { k: 'dd', label: `Drawdown <= 10% modal${ddPct != null ? ' (saat ini ' + ddPct + '%)' : ''}`, ok: ddPct != null ? ddPct <= 10 : null, hard: true },
    { k: 'ea', label: 'EA online dan laporan akun segar', ok: !!online, hard: true },
    { k: 'exec', label: `Order tidak sering ditahan/ditolak (${opens} masuk, ${holds.length} ditahan)${holds.length ? ': ' + String(holds[0].m).replace(/^\[[^\]]*\]\s*/, '').slice(0, 70) : ''}`, ok: mine.length ? holds.length <= opens : null, hard: false }
  ];
  const bad = checks.filter(c => c.hard && c.ok === false).length, verdict = n < 10 ? 'DATA KURANG' : bad ? 'TIDAK DISARANKAN' : n < 30 ? 'LAYAK DICOBA' : 'SIAP';
  return { n, target: 30, since, wr: n ? st.wr : null, exp: n ? st.exp : null, tot: n ? st.tot : null, dd: n ? st.dd : null, ddPct, pPos: n ? st.pPos : null, labWr: whole.n ? whole.wr : null, labN: whole.n || 0, labExp: whole.n ? whole.exp : null, riskAmt: Math.round(riskAmt), proj: n ? Math.round(st.tot * riskAmt) : null, checks, verdict, ready: verdict === 'SIAP' || verdict === 'LAYAK DICOBA', opens, holds: holds.length };
}
module.exports = { tagOf, readiness, DEF, PRESETS, MAX_ACCOUNTS, isLogin, storeName, load, save, ensure, clean, toLive };
