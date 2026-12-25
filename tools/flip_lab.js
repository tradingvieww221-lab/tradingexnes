// Uji mundur varian God62 Baru (dan, opsional, plan M15 Lab lain) pada data historis MT5, pada BERBAGAI timeframe, dalam hitungan menit.
// Memakai mesin yang sama persis dengan lab di dashboard (netlify/lib/lab.js), jadi hasilnya sebanding dengan lab live.
//
// Pakai:  node tools/flip_lab.js BTCUSDm.csv ETHUSDm.csv XAUUSDm.csv --tf=15,60,240 [opsi]
// Data  : CSV M15 per simbol (ekspor MT5: Tools > History Center; kolom tanggal,jam,open,high,low,close atau epoch,open,high,low,close). Minimal 3-6 bulan.
// Opsi  : --tf=15,60,240   timeframe grafik dalam menit (kelipatan 15). 15 = persis lab live. Candle TF dibentuk dari data M15.
//         --mult=8         God 62 memakai TF alternatif = mult x TF (live: 15 x 8 = 120 menit). TF 60 -> 480 menit, TF 240 -> 1920 menit.
//         --spreadpct=0.01 spread sebagai % harga (bawaan 0.01); --spread=BTCUSDm:6,XAUUSDm:0.24 menimpa dengan satuan harga per simbol.
//         --cost=0.1       biaya R bila spread tidak bisa dihitung.   --split=0.6  porsi waktu untuk BELAJAR (sisanya UJI).
//         --minn=30        minimal trade (BELAJAR+UJI) agar varian ikut peringkat.   --top=12   --out=flip_hasil.csv   --plans  ikut uji plan M15 lain (hanya TF 15).
//
// Cara membaca: data dibagi dua menurut WAKTU. Varian diurutkan menurut hasil di BELAJAR saja; kolom UJI adalah hasil pada data yang tidak dipakai memilih.
// Varian yang bagus di BELAJAR tetapi jelek di UJI = kebetulan. Lihat juga ringkasan per TF: bila rata-rata UJI semua varian negatif, TF itu tidak punya edge.
const fs = require('fs'), path = require('path');
const core = require('../netlify/lib/core.js'), lab = require('../netlify/lib/lab.js');
const files = process.argv.slice(2).filter(x => !x.startsWith('--')), arg = Object.fromEntries(process.argv.slice(2).filter(x => x.startsWith('--')).map(x => { const [k, ...r] = x.replace(/^--/, '').split('='); return [k, r.length ? r.join('=') : 'true']; }));
if (!files.length) { console.log('Pakai: node tools/flip_lab.js BTCUSDm.csv ETHUSDm.csv --tf=15,60,240 [--split=0.6] [--spreadpct=0.01] [--out=flip_hasil.csv] [--plans]'); process.exit(1); }
const TFS = String(arg.tf || '15').split(',').map(Number).filter(x => x >= 15 && x % 15 === 0), MULT = +(arg.mult || 8), SPLIT = Math.min(0.9, Math.max(0.3, +(arg.split ?? 0.6))), SPCT = +(arg.spreadpct ?? 0.01), COST = +(arg.cost ?? 0.1);
const MINN = +(arg.minn || 30), TOP = +(arg.top || 12), OUT = arg.out || 'flip_hasil.csv', PLANS = arg.plans === 'true';
const SPRD = Object.fromEntries(String(arg.spread || '').split(',').filter(Boolean).map(x => { const [k, v] = x.split(':'); return [k, +v]; }));
if (!TFS.length) { console.log('--tf harus kelipatan 15 menit, mis. --tf=15,60,240'); process.exit(1); }

function load(f) {
  const out = [];
  for (const ln of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const p = ln.trim().split(/[,;\t]+/); if (p.length < 5) continue;
    let t, o;
    if (/^\d{4}[.\-/]\d{2}[.\-/]\d{2}$/.test(p[0]) && /^\d{1,2}:\d{2}/.test(p[1])) { t = p[0].replace(/[./]/g, '-') + ' ' + p[1].slice(0, 5).padStart(5, '0'); o = p.slice(2, 6); }
    else if (/^\d{9,10}$/.test(p[0])) { t = new Date(+p[0] * 1000).toISOString().slice(0, 16).replace('T', ' '); o = p.slice(1, 5); }
    else if (/^\d{4}[.\-/]\d{2}[.\-/]\d{2}/.test(p[0])) { t = p[0].replace(/[./]/g, '-').replace('T', ' ').slice(0, 16); o = p.slice(1, 5); }
    else continue;
    const [a, h, l, c] = o.map(Number); if ([a, h, l, c].some(x => !isFinite(x))) continue;
    out.push({ t, o: a, h, l, c, vol: 0 });
  }
  return out;
}
const mins = x => Date.parse(String(x.t).replace(' ', 'T') + ':00Z') / 60000;
const data = files.map(f => ({ sym: path.basename(f).replace(/\.[^.]+$/, '').replace(/_M15$/i, ''), m15: load(f) })).filter(d => { if (d.m15.length < 800) { console.log(`Lewati ${d.sym}: data terlalu sedikit (${d.m15.length} candle M15)`); return false; } return true; });
if (!data.length) { console.log('Tidak ada data yang bisa dipakai.'); process.exit(1); }
// batas BELAJAR/UJI = SPLIT dari rentang WAKTU gabungan semua simbol (sama untuk semua varian dan TF)
const t0 = Math.min(...data.map(d => mins(d.m15[0]))), t1 = Math.max(...data.map(d => mins(d.m15[d.m15.length - 1]))), cutMs = (t0 + SPLIT * (t1 - t0)) * 60000, cut = new Date(cutMs).toISOString().slice(0, 16).replace('T', ' ');
const isFlip = P => ['flip', 'trend', 'mtf', 'adapt', 'macd'].includes(P.entry); // varian God62 (flip) dan TREN-H1 (trend) memakai pembukuan yang sama
const flipIds = Object.entries(lab.PROFILES).filter(([, P]) => isFlip(P)).map(([id]) => id), planIds = Object.entries(lab.PROFILES).filter(([, P]) => !isFlip(P)).map(([id]) => id);
const f2 = (v, d = 2) => v == null || !isFinite(v) ? '–' : (+v).toFixed(d), pad = (s, n) => String(s).padEnd(n), lp = (s, n) => String(s).padStart(n);
const lines = ['tf,id,varian,keluarga,simbol,arah,masuk,keluar,entry,exit,hasil,R,persen,mfe_R,mae_R,periode,sesi,regime,vx,ukuran'], esc = x => '"' + String(x).replace(/"/g, '""') + '"';
const summary = [];

function runTF(TF) {
  // varian 3 acuan (H4/H1/M15) hanya bermakna pada TF 15; pada TF lain dilewati
  const st = lab.fresh(), ARC = {}, ids = [...flipIds.filter(id => !['mtf', 'adapt'].includes(lab.PROFILES[id].entry) || TF === 15), ...(PLANS && TF === 15 ? planIds : [])], cfg = { costR: COST, tfMin: TF }, skipped = [];
  for (const d of data) {
    const sym = d.sym, m15 = d.m15, bars = TF === 15 ? m15 : core.resampleAlt(m15, TF / 15), mp = m15.map(mins);
    if (bars.length < 160) { skipped.push(sym); continue; }
    let rp = 0;
    for (let k = 120; k <= bars.length; k++) {
      const v = bars.slice(Math.max(0, k - 99), k), end = mins(bars[k - 1]) + TF;
      while (rp < m15.length && mp[rp] < end) rp++;
      const h1 = core.resampleAlt(m15.slice(Math.max(0, rp - 800), rp), 4); if (h1.length < 61) continue; h1.push({ ...h1[h1.length - 1] }); // H1 tertutup + 1 candle berjalan (diabaikan lab)
      let g; try { g = core.god(h1, v, 3, { h: '1h', l: '15min', m15Min: 1, altMin: MULT * TF }); } catch (e) { continue; }
      const price = v[v.length - 1].c, specs = [{ s: sym, spr: SPRD[sym] != null ? SPRD[sym] : price * SPCT / 100 }];
      for (const id of ids) { const P = lab.PROFILES[id]; try { (P.entry === 'flip' ? lab.stepFlip : P.entry === 'trend' ? lab.stepTrend : P.entry === 'mtf' ? lab.stepMtf : P.entry === 'adapt' ? lab.stepAdapt : lab.stepProfile)(st, id, P, cfg, sym, g, v, specs, 'fx', h1); } catch (e) { /* lewati langkah bermasalah */ } }
      st.last[sym] = { t: v[v.length - 1].t }; st.log.length = 0;
      for (const id of ids) if ((st.trades[id] || []).length) { (ARC[id] = ARC[id] || []).push(...st.trades[id].reverse()); st.trades[id] = []; }
    }
  }
  const rows = ids.map(id => {
    const P = lab.PROFILES[id], tr = (ARC[id] || []).slice().sort((x, y) => (x.bar < y.bar ? -1 : x.bar > y.bar ? 1 : 0)), a = tr.filter(t => t.bar < cut), b = tr.filter(t => t.bar >= cut);
    tr.forEach(t => lines.push([TF, id, esc(P.name), P.fam || 'plan', t.s, t.dir, t.bar, t.tb, t.entry, t.exit, t.res, t.R, t.pct, t.mfe ?? '', t.mae ?? '', t.bar < cut ? 'BELAJAR' : 'UJI', t.ses || '', t.reg || '', t.vx ?? '', t.w ?? ''].join(',')));
    return { id, name: P.name, fam: P.fam || 'plan', tr, S: lab.stats(tr, MINN), a: lab.stats(a, 1), b: lab.stats(b, 1), na: a.length, nb: b.length };
  });
  return { rows, skipped };
}

console.log(`\nSimbol: ${data.map(d => d.sym).join(', ')} | periode ${new Date(t0 * 60000).toISOString().slice(0, 10)} s/d ${new Date(t1 * 60000).toISOString().slice(0, 10)} | BELAJAR sebelum ${cut}, UJI sesudahnya (${Math.round(SPLIT * 100)}%/${Math.round((1 - SPLIT) * 100)}%)`);
console.log(`TF grafik: ${TFS.join(', ')} menit | God 62 = ${MULT} x TF | spread ${Object.keys(SPRD).length ? 'per simbol (--spread)' : SPCT + '% harga'}${PLANS ? ' | plan M15 lain ikut (TF 15)' : ''}\n`);
for (const TF of TFS) {
  const t = Date.now(), { rows, skipped } = runTF(TF);
  if (skipped.length) console.log(`(TF ${TF}: dilewati karena data kurang: ${skipped.join(', ')})`);
  const ok = rows.filter(r => r.tr.length >= MINN && r.na >= 5 && r.nb >= 5), ranked = ok.slice().sort((x, y) => (y.a.exp || -99) - (x.a.exp || -99));
  console.log(`=== TF ${TF} menit (God 62 = ${MULT * TF} menit) · ${rows.length} varian · ${ok.length} punya cukup trade (>= ${MINN} total, >= 5 per bagian) · ${Math.round((Date.now() - t) / 1000)} dtk ===`);
  console.log(pad('Peringkat BELAJAR', 34) + lp('Trade', 6) + lp('WR', 6) + lp('BELAJAR', 9) + lp('UJI', 8) + lp('PF', 6) + lp('P(edge)', 8) + lp('BUY R/tr', 10) + lp('SELL R/tr', 11) + '  Catatan');
  ranked.slice(0, TOP).forEach(r => {
    const note = r.a.exp > 0 && r.b.exp > 0 ? 'positif di kedua bagian' : r.a.exp > 0 ? 'bagus di BELAJAR saja (waspada)' : 'negatif';
    console.log(pad(r.name, 34) + lp(r.tr.length, 6) + lp(r.S.wr != null ? r.S.wr + '%' : '–', 6) + lp(f2(r.a.exp), 9) + lp(f2(r.b.exp), 8) + lp(f2(r.S.pf), 6) + lp(r.S.pPos != null ? r.S.pPos + '%' : '–', 8) + lp(r.S.byDir && r.S.byDir.BUY ? f2(r.S.byDir.BUY.exp) + '(' + r.S.byDir.BUY.n + ')' : '–', 10) + lp(r.S.byDir && r.S.byDir.SELL ? f2(r.S.byDir.SELL.exp) + '(' + r.S.byDir.SELL.n + ')' : '–', 11) + '  ' + note);
  });
  if (!ranked.length) console.log('(belum ada varian dengan cukup trade pada TF ini; coba --minn lebih kecil atau data lebih panjang)');
  const pos = ok.filter(r => r.a.exp > 0), both = ok.filter(r => r.a.exp > 0 && r.b.exp > 0), top5 = ranked.slice(0, 5), mean = (arr, f) => arr.length ? arr.reduce((s, r) => s + f(r), 0) / arr.length : null;
  const sm = { TF, n: rows.length, ok: ok.length, posA: pos.length, both: both.length, meanA: mean(ok, r => r.a.exp), meanB: mean(ok, r => r.b.exp), top5B: mean(top5, r => r.b.exp), allTrades: rows.reduce((s, r) => s + r.tr.length, 0) / Math.max(1, rows.length) };
  summary.push(sm);
  const famLine = [...new Set(ok.map(r => r.fam))].map(fm => { const q = ok.filter(r => r.fam === fm); return `${fm}: ${q.length} varian, rata-rata UJI ${f2(mean(q, r => r.b.exp))}R, positif di UJI ${q.filter(r => r.b.exp > 0).length}/${q.length}`; });
  if (famLine.length) console.log('Per keluarga -> ' + famLine.join(' | '));
  const allTr = rows.flatMap(r => r.tr), dirStat = dn => { const q = allTr.filter(t => t.dir === dn), qa = q.filter(t => t.bar < cut), qb = q.filter(t => t.bar >= cut), m = a => a.length ? a.reduce((s, t) => s + t.R, 0) / a.length : null; return `${dn}: ${q.length} trade, rata-rata BELAJAR ${f2(m(qa))}R, UJI ${f2(m(qb))}R`; };
  console.log('Arah (semua varian) -> ' + dirStat('BUY') + ' | ' + dirStat('SELL'));
  // Per sesi (jam data ~UTC) dan per regime pasar, semua varian digabung: untuk melihat kapan metode cenderung rugi
  const sOf = h => (h == null ? '?' : h < 7 ? 'ASIA' : h < 12 ? 'LDN' : h < 16 ? 'OVL' : h < 21 ? 'NY' : 'LATE'), mR = a => a.length ? a.reduce((s, t) => s + t.R, 0) / a.length : null;
  console.log('Per sesi (R/trade BELAJAR | UJI, n) -> ' + ['ASIA', 'LDN', 'OVL', 'NY', 'LATE'].map(sn => { const q = allTr.filter(t => (t.ses || sOf(t.hour)) === sn), qa = q.filter(t => t.bar < cut), qb = q.filter(t => t.bar >= cut); return `${sn}: ${f2(mR(qa))} | ${f2(mR(qb))} (${q.length})`; }).join(' · '));
  const regTr = allTr.filter(t => t.reg); if (regTr.length) console.log('Per regime pasar (keluarga adaptif; R/trade BELAJAR | UJI, n) -> ' + ['LOW', 'NORMAL', 'HOT', 'HIGH'].map(rg => { const q = regTr.filter(t => t.reg === rg), qa = q.filter(t => t.bar < cut), qb = q.filter(t => t.bar >= cut); return `${rg}: ${f2(mR(qa))} | ${f2(mR(qb))} (${q.length})`; }).join(' · '));
  console.log(`Ringkas TF ${TF}: positif di BELAJAR ${pos.length}/${ok.length}; positif di BELAJAR DAN UJI ${both.length}/${ok.length}; rata-rata semua varian BELAJAR ${f2(sm.meanA)}R, UJI ${f2(sm.meanB)}R; 5 teratas BELAJAR -> rata-rata UJI ${f2(sm.top5B)}R\n`);
}
console.log('=== RINGKASAN ANTAR TIMEFRAME (R bersih per trade, setelah spread) ===');
console.log(pad('TF', 8) + lp('Varian', 8) + lp('Cukup', 7) + lp('+BELAJAR', 10) + lp('+KEDUANYA', 11) + lp('Rata BEL', 10) + lp('Rata UJI', 10) + lp('Top5->UJI', 11));
summary.forEach(s => console.log(pad(s.TF, 8) + lp(s.n, 8) + lp(s.ok, 7) + lp(s.posA, 10) + lp(s.both, 11) + lp(f2(s.meanA), 10) + lp(f2(s.meanB), 10) + lp(f2(s.top5B), 11)));
console.log('\nBaca: kolom "Rata UJI" dan "Top5->UJI" yang masih negatif berarti TF itu tidak punya edge pada data ini. Varian dalam satu TF memakai sinyal flip yang sama, jadi hasilnya saling terkait (bukan bukti independen).');
console.log('Menguji banyak varian dan TF pada data yang sama membuat sebagian tampak bagus karena kebetulan. Percayai hanya yang positif di BELAJAR dan UJI, di banyak simbol, dan konsisten antar TF tetangga (mis. 60 dan 240), bukan satu TF yang melompat.');
fs.writeFileSync(OUT, lines.join('\n')); console.log('Tersimpan:', OUT, `(${lines.length - 1} baris trade)`);
