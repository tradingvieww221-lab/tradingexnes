// M15 LAB: simulasi paper TERPISAH untuk membandingkan beberapa "plan M15" dengan H1.
// - Memakai penyimpanan sendiri (store 'lab'); TIDAK menulis ke state Control Tower, TIDAK menyentuh logika H1, TIDAK ada order real.
// - Satu pemindaian god() per simbol dipakai bersama oleh semua profil, jadi tidak menambah kuota data.
// - Semua hasil dalam satuan R (1R = jarak entry ke SL), sudah dikurangi biaya spread, supaya adil dibandingkan antar plan.
const core = require('./core');
const tower = require('./tower');
const livelab = require('./livelab'), liveq = require('./liveq'), accounts = require('./accounts');
const { SIGS, EXTRA, guardSl, htfDir, h1Trend, volRatio, effRatio } = require('./labsig');

const BAD = ['TERLEWAT', 'BATAL', 'PASAR SEPI'];
const BAR_MIN = 15;
// Profil bawaan. Tiap profil = satu hipotesis cara memperbaiki winrate M15. Semuanya bisa diubah dari dashboard.
const PROFILES = {
  asis: { name: 'M15-ASIS', desc: 'Aturan M15 sekarang (market, 6/7, keluar saat God 62 berbalik). Pembanding untuk membuktikan masalahnya.', on: true, entry: 'market', hMin: 5, mMin: 6, exit: 'g62', tpR: 2, beR: 0, room: false, sess: null, cool: 0, reject: false, maxOpen: 3 },
  tp2: { name: 'M15-TP2', desc: 'Entry sama dengan ASIS, tetapi keluar di TP 2R + SL geser ke BE setelah +1R. Menguji apakah masalahnya ada di cara keluar.', on: true, entry: 'market', hMin: 5, mMin: 6, exit: 'tp', tpR: 2, beR: 1, room: false, sess: null, cool: 0, reject: false, maxOpen: 3 },
  zona: { name: 'M15-ZONA', desc: 'LIMIT di tepi zona H1, hanya terisi jika candle M15 menolak zona (tutup kembali searah), sesi aktif, TP 2R + BE.', on: true, entry: 'limit', hMin: 6, mMin: 0, exit: 'tp', tpR: 2, beR: 1, room: true, sess: [7, 20], cool: 8, reject: true, maxOpen: 3 },
  selektif: { name: 'M15-SELEKTIF', desc: 'Market hanya jika M15 7/7, H1 7/8, ada ruang ke target H1, sesi aktif, jeda setelah rugi. Sedikit trade, kualitas tinggi.', on: true, entry: 'market', hMin: 7, mMin: 7, exit: 'tp', tpR: 2, beR: 1, room: true, sess: [7, 20], cool: 8, reject: false, maxOpen: 3 }
};
Object.assign(PROFILES, EXTRA);
const DEF = { enabled: true, costR: 0.1, onlyExness: true, profiles: {} };
const fresh = () => ({ open: {}, pend: {}, trades: {}, elig: {}, until: {}, used: {}, skip: {}, last: {}, log: [], since: Date.now(), lastRun: null });

const getCfg = async store => {
  const c = (await store.get('config', { type: 'json' }).catch(() => null)) || {};
  const profiles = {}; for (const id of Object.keys(PROFILES)) profiles[id] = { ...PROFILES[id], ...((c.profiles || {})[id] || {}) };
  return { enabled: c.enabled !== false, costR: isFinite(c.costR) ? +c.costR : DEF.costR, onlyExness: c.onlyExness !== false, profiles, live: { ...livelab.LIVE_DEF, ...(c.live || {}) } };
};
const getState = async store => ({ ...fresh(), ...((await store.get('state', { type: 'json' }).catch(() => null)) || {}) });
const hourOf = t => { const h = parseInt(String(t).slice(11, 13), 10); return isFinite(h) ? h : null; };
const inSess = (p, t) => { if (!p.sess) return true; const h = hourOf(t); if (h == null) return true; const [a, b] = p.sess; return a <= b ? h >= a && h < b : h >= a || h < b; };
const ev = (st, s, m) => { st.log.unshift({ t: Date.now(), s, m }); if (st.log.length > 60) st.log.length = 60; };
const sgn = d => (d === 'BUY' ? 1 : -1);

// Biaya spread dalam R: dari spesifikasi EA bila ada (spread dalam satuan harga), selain itu biaya tetap costR.
function costOf(specs, sym, risk, costR) {
  try {
    const nm = core.exName(sym).replace(/[^A-Za-z0-9._#-]/g, '').slice(0, 24), sp = (specs || []).find(x => x.s === nm);
    if (sp && sp.spr > 0 && risk > 0) return +Math.min(1, sp.spr / risk).toFixed(3);
  } catch (e) { /* abaikan */ }
  return costR;
}

function close(st, id, p, res, px, lastT, costR) {
  const risk = Math.abs(p.entry - p.sl0) || 1e-9, gross0 = sgn(p.dir) * (px - p.entry) / risk, gross = p.part ? p.part * p.partAt + (1 - p.part) * gross0 : gross0, R = +((gross - p.cost) * (p.w || 1)).toFixed(2), pct = +(sgn(p.dir) * (px - p.entry) / p.entry * 100).toFixed(3);
  (st.trades[id] = st.trades[id] || []).unshift({ s: p.s, dir: p.dir, entry: p.entry, sl: p.sl0, tp: p.tp, res, exit: px, R, cost: p.cost, tOpen: p.tOpen, tClose: Date.now(), bar: p.t0, hour: hourOf(p.t0), reg: p.reg, ses: p.ses, vx: p.vx, w: p.w, hOk: p.hOk, mOk: p.mOk, be: !!p.be, trl: !!p.trl, sig: p.sig || null, pct, tb: lastT, mfe: p.mfe != null ? +(p.mfe / risk).toFixed(2) : undefined, mae: p.mae != null ? +(p.mae / risk).toFixed(2) : undefined });
  if (st.trades[id].length > 200) st.trades[id].length = 200;
  st.open[id] = (st.open[id] || []).filter(x => x !== p);
  return R;
}

// Satu langkah untuk satu profil dan satu simbol. g = hasil core.god (dihitung sekali dengan m15Min=1), v = candle M15 tertutup.
function stepProfile(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const lastT = v[v.length - 1].t, price = v[v.length - 1].c, key = id + '|' + sym, A = core.atr(v);
  st.open[id] = st.open[id] || []; st.pend[id] = st.pend[id] || []; st.used = st.used || {}; st.elig = st.elig || {}; st.until = st.until || {};
  // 1) posisi terbuka: SL dulu bila SL dan TP tersentuh di candle yang sama (konservatif)
  for (const p of st.open[id].filter(x => x.s === sym)) {
    let res = null, px = null; const risk = Math.abs(p.entry - p.sl0), b = sgn(p.dir);
    for (const x of v.filter(c => c.t > p.lastT)) {
      p.bars++;
      if (b > 0 ? x.l <= p.sl : x.h >= p.sl) { res = p.trl ? 'TRAIL' : p.be && Math.abs(p.sl - p.entry) < 1e-9 ? 'BE' : 'SL'; px = p.sl; break; }
      if (P.exit === 'tp' && p.tp != null && (b > 0 ? x.h >= p.tp : x.l <= p.tp)) { res = 'TP'; px = p.tp; break; }
      if (P.beR > 0 && !p.be && (b > 0 ? x.h - p.entry : p.entry - x.l) >= P.beR * risk) { p.be = true; p.sl = p.entry; } // berlaku mulai candle berikutnya
      if (P.trail > 0 && p.atr) { // SL mengekor: mulai setelah untung >= trailAt R, mengikuti ekstrem candle, berlaku mulai candle berikutnya
        const fav = b > 0 ? x.h - p.entry : p.entry - x.l;
        if (fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? x.h - P.trail * p.atr : x.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      }
    }
    p.lastT = lastT;
    if (!res && P.exit === 'g62' && g.g62 && g.g62.state && (p.dir === 'BUY') !== (g.g62.state === 'BUY')) { res = 'G62'; px = price; }
    if (!res && p.bars >= (P.exit === 'g62' ? 1000 : 96)) { res = 'TIMEOUT'; px = price; }
    if (res) {
      const R = close(st, id, p, res, px, lastT, cfg.costR);
      if (R <= 0 && P.cool > 0) st.until[key] = { bars: P.cool, from: lastT, n: 0 };
      ev(st, id, `${sym} ${p.dir} ditutup ${res} ${R > 0 ? '+' : ''}${R}R`);
    }
  }
  // 2) pending LIMIT
  for (const q of st.pend[id].filter(x => x.s === sym)) {
    let fill = null, why = null; const b = sgn(q.dir);
    for (const x of v.filter(c => c.t > q.lastT)) {
      q.bars++;
      if (b > 0 ? x.l <= q.sl : x.h >= q.sl) { why = 'zona jebol sebelum terisi'; break; }
      if (q.tp != null && (b > 0 ? x.h >= q.tp : x.l <= q.tp)) { why = 'target tercapai sebelum terisi'; break; }
      const touch = b > 0 ? x.l <= q.entry : x.h >= q.entry;
      if (touch && inSess(P, x.t)) {
        const rej = b > 0 ? x.c > q.entry : x.c < q.entry; // candle menolak zona: tutup kembali searah
        if (!P.reject || rej) { fill = x; break; }
      }
    }
    if (!fill && !why && q.bars >= (q.exp || 64)) why = 'kedaluwarsa (' + (q.exp || 64) + ' candle)';
    if (fill) {
      const cost = costOf(specs, sym, Math.abs(q.entry - q.sl), cfg.costR);
      const p = { s: sym, a: asset, dir: q.dir, entry: q.entry, sl: q.sl, sl0: q.sl, tp: q.tp, rr: q.rr, tOpen: Date.now(), t0: fill.t, lastT: fill.t, bars: 0, cost, hOk: q.hOk, mOk: q.mOk, be: false, atr: A, sig: q.sig || null };
      st.pend[id] = st.pend[id].filter(x => x !== q); st.open[id].push(p);
      // candle pengisi: bila SL ikut tersentuh di candle yang sama, hitung rugi (konservatif)
      if (b > 0 ? fill.l <= p.sl : fill.h >= p.sl) { close(st, id, p, 'SL', p.sl, lastT, cfg.costR); if (P.cool > 0) st.until[key] = { bars: P.cool, from: lastT, n: 0 }; ev(st, id, `${sym} ${p.dir} terisi lalu SL di candle yang sama -1R`); }
      else { p.lastT = fill.t; ev(st, id, `${sym} ${p.dir} LIMIT terisi @${p.entry} SL ${p.sl} TP ${p.tp}`); }
    } else if (why) { st.pend[id] = st.pend[id].filter(x => x !== q); ev(st, id, `${sym} ${q.dir} @${q.entry} dibatalkan: ${why}`); }
    else q.lastT = lastT;
  }
  // jeda setelah rugi (dihitung per candle yang sudah berlalu)
  const u = st.until[key]; let coolOn = false;
  if (u && typeof u === 'object') { u.n += v.filter(c => c.t > (u.seen || u.from)).length; u.seen = lastT; if (u.n >= u.bars) delete st.until[key]; else coolOn = true; }
  // 3) sinyal baru
  const planKey = [g.dir, g.entry, g.sl, g.tp1].join('|'), has = st.open[id].some(x => x.s === sym) || st.pend[id].some(x => x.s === sym), total = st.open[id].length + st.pend[id].length;
  const hOk = g.h.ok >= P.hMin && !BAD.includes(g.status) && g.sl != null && g.tp1 != null;
  if (P.entry === 'limit') {
    const pl = g.m && g.m.plan, buy = g.dir === 'BUY';
    const cur = st.pend[id].find(x => x.s === sym);
    const valid = hOk && pl && pl.entry != null && (buy ? pl.entry <= price : pl.entry >= price) && (pl.rr || 0) >= Math.max(P.tpR, 2) && (!P.room || (g.rr || 0) >= g.minRR);
    if (cur && (!valid || cur.planKey !== planKey)) { st.pend[id] = st.pend[id].filter(x => x !== cur); ev(st, id, `${sym} plan LIMIT diganti/dibatalkan (plan H1 berubah)`); }
    if (valid && !has && !coolOn && total < P.maxOpen && !st.pend[id].some(x => x.s === sym) && (st.used[key] !== planKey || false)) {
      const risk = Math.abs(pl.entry - pl.sl), tp = buy ? pl.entry + P.tpR * risk : pl.entry - P.tpR * risk;
      st.pend[id].push({ s: sym, dir: g.dir, entry: pl.entry, sl: pl.sl, tp: +tp.toFixed(price > 100 ? 2 : 5), rr: pl.rr, planKey, lastT, bars: 0, hOk: g.h.ok, mOk: g.m.ok });
      ev(st, id, `${sym} ${g.dir} LIMIT dipasang @${pl.entry} SL ${pl.sl} TP ${P.tpR}R`);
    }
  } else if (P.entry === 'sig') {
    const S = SIGS[P.sig];
    if (S && g.h.ok >= P.hMin && inSess(P, lastT) && !has && !coolOn && total < P.maxOpen) {
      let sg = null; try { sg = S({ v, vh, g, P, A, price, lastT }); } catch (e) { sg = null; st.sigErr = st.sigErr || {}; if (st.sigErr[id] !== e.message) { st.sigErr[id] = e.message; ev(st, 'ERR', `sinyal ${P.sig}: ${String(e.message).slice(0, 80)}`); } }
      if (sg && sg.tag !== st.used[key]) {
        const buy = sg.dir === 'BUY', en = sg.entry, sl = guardSl(sg.dir, en, sg.sl, A, sg._atrPad || 0);
        if (sl != null) {
          const risk = Math.abs(en - sl), d = price > 1000 ? 2 : price > 100 ? 3 : 5, tp = P.exit === 'tp' ? +(buy ? en + P.tpR * risk : en - P.tpR * risk).toFixed(d) : null;
          st.used[key] = sg.tag;
          if (sg.mode === 'limit') { st.pend[id].push({ s: sym, dir: sg.dir, entry: +en.toFixed(d), sl: +sl.toFixed(d), tp, rr: P.tpR, planKey: sg.tag, sig: P.sig, lastT, bars: 0, exp: sg.expire || 8, hOk: g.h.ok, mOk: g.m.ok }); ev(st, id, `${sym} ${sg.dir} LIMIT sinyal ${P.sig} @${en.toFixed(d)} SL ${sl.toFixed(d)}`); }
          else { st.open[id].push({ s: sym, a: asset, dir: sg.dir, entry: +en.toFixed(d), sl: +sl.toFixed(d), sl0: +sl.toFixed(d), tp, rr: P.tpR, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, risk, cfg.costR), hOk: g.h.ok, mOk: g.m.ok, be: false, atr: A, sig: P.sig }); ev(st, id, `${sym} ${sg.dir} masuk sinyal ${P.sig} @${en.toFixed(d)} SL ${sl.toFixed(d)}${tp ? ' TP ' + tp : ' (SL mengekor)'}`); }
        }
      }
    }
  } else {
    const ok = hOk && g.m.ok >= P.mMin && g.m.entry != null && inSess(P, lastT) && (!P.room || g.m.tpBasis === 'struktur H1');
    const edge = ok && !st.elig[key];
    st.elig[key] = ok;
    if (edge && !has && !coolOn && total < P.maxOpen) {
      const buy = g.dir === 'BUY', en = g.m.entry, sl = g.m.sl, risk = Math.abs(en - sl);
      if (risk > 0) {
        const tp = P.exit === 'tp' ? +(buy ? en + P.tpR * risk : en - P.tpR * risk).toFixed(price > 100 ? 2 : 5) : null;
        const p = { s: sym, a: asset, dir: g.dir, entry: en, sl, sl0: sl, tp, rr: g.m.rr, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, risk, cfg.costR), hOk: g.h.ok, mOk: g.m.ok, be: false, atr: A };
        st.open[id].push(p); st.used[key] = planKey;
        ev(st, id, `${sym} ${g.dir} market @${en} SL ${sl}${tp ? ' TP ' + tp : ' keluar saat God 62 berbalik'} (H1 ${g.h.ok}/8, M15 ${g.m.ok}/7)`);
      }
    }
  }
}

// ---------- Uji Trading God62 Baru: stop-and-reverse ----------
function stepFlip(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym, A = core.atr(v), state = g.g62 && g.g62.state;
  st.open[id] = st.open[id] || []; st.flip = st.flip || {};
  if (!state || !(A > 0)) return;
  const prev = st.flip[key], seen = (st.last[sym] || {}).t; st.flip[key] = state;
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  // 1) posisi terbuka: SL keras (bila ada), lalu keluar saat God 62 berbalik
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT);
    if (p.hard) {
      const risk = Math.abs(p.entry - p.sl0);
      for (const c of news) {
        p.bars++;
        p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry); // penurunan terbesar terhadap harga masuk (harga)
        if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; } // SL dulu bila SL dan TP di candle yang sama (konservatif)
        if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
        const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
        p.mfe = Math.max(p.mfe || 0, fav);
        if (P.beR > 0 && !p.be && fav >= P.beR * risk) { p.be = true; p.sl = p.entry; } // berlaku mulai candle berikutnya
        if (P.trail > 0 && p.atr && fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? c.h - P.trail * p.atr : c.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      }
    } else { p.bars += news.length; for (const c of news) { p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry); p.mfe = Math.max(p.mfe || 0, b > 0 ? c.h - p.entry : p.entry - c.l); } }
    p.lastT = lastT;
    if (!res && p.dir !== state) { res = 'FLIP'; px = price; }
    if (res) { const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`); }
  }
  // 2) masuk hanya pada pembalikan nyata yang terlihat oleh lab (bukan menebak posisi sebelum lab jalan)
  // Varian dengan konfirmasi (confirmN > 0) masuk setelah arah bertahan N candle; varian lain masuk tepat saat flip (perilaku lama).
  let entryNow;
  if (P.confirmN > 0) {
    st.flipRun = st.flipRun || {}; const r = st.flipRun[key], newN = seen ? Math.max(1, v.filter(c => c.t > seen).length) : 1;
    if (!r) st.flipRun[key] = { s: state, n: 1, done: true }; // pertama kali melihat simbol ini: waktu flip tidak diketahui, jangan masuk
    else if (r.s !== state) st.flipRun[key] = { s: state, n: 1, done: false };
    else r.n += newN;
    const q = st.flipRun[key]; entryNow = !q.done && q.n >= P.confirmN + 1; if (entryNow) q.done = true;
  } else entryNow = !!prev && prev !== state;
  if (!entryNow || st.open[id].some(o => o.s === sym)) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} flip ${state} terlewat (data terakhir ${Math.round(gap)} menit lalu), menunggu flip berikutnya`); return; }
  if (P.trendFilter && htfDir(vh) !== state) { ev(st, id, `${sym} flip ${state} dilewati: tidak searah tren EMA H1`); return; }
  if (P.sess && !inSess(P, lastT)) { ev(st, id, `${sym} flip ${state} dilewati: di luar sesi ${P.sess[0]}-${P.sess[1]}`); return; }
  if (P.erMin > 0) { const er = effRatio(v, 20); if (er < P.erMin) { ev(st, id, `${sym} flip ${state} dilewati: pasar sideways (efisiensi ${er.toFixed(2)} < ${P.erMin})`); return; } }
  if (P.volX > 0) { const k = (P.confirmN || 0) + 1; let mx = 0; for (let i = v.length - k; i < v.length; i++) if (i >= 0) mx = Math.max(mx, volRatio(v, i).r); if (mx < P.volX) { ev(st, id, `${sym} flip ${state} dilewati: volume ${mx.toFixed(2)}x < ${P.volX}x`); return; } }
  // Perbaikan God62 (diminta pengguna 26 Des): gerbang pola candlestick, dipakai juga di stepAdapt/stepMacd. Opsional -- P.patternGate tidak diset di 7 varian g62 lama, jadi perilakunya sama persis.
  if (P.patternGate && !patternOk(v, state, P.patternWin || 3)) { ev(st, id, `${sym} flip ${state} dilewati: belum ada pola candlestick ${state === 'BUY' ? 'bullish' : 'bearish'} pendukung (filter God62 diperkuat)`); return; }
  const unit = P.riskAtr * A, buy = state === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = P.hardSl && P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(d) : null;
  st.open[id].push({ s: sym, a: asset, dir: state, entry: price, sl: P.hardSl ? sl0 : null, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h.ok, mOk: g.m.ok, be: false, atr: A, hard: !!P.hardSl, sig: 'flip' });
  ev(st, id, `${sym} FLIP → ${state} @${price}${P.hardSl ? ' SL ' + sl0 : ' (tanpa SL)'}${tp0 != null ? ' TP ' + tp0 : ''} (candle ${lastT})`);
}

// ---------- TREN-H1: ikut tren H1, ikut berbalik saat tren H1 berbalik ----------
function stepTrend(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym, state = g.g62 && g.g62.state, T = h1Trend(vh), A15 = core.atr(v);
  st.open[id] = st.open[id] || []; st.tr = st.tr || {};
  if (!T || !(A15 > 0)) return;
  const prevT = st.tr[key], seen = (st.last[sym] || {}).t, prevS = prevT ? prevT.s : null; st.tr[key] = { dir: T.dir, s: state, str: +T.str.toFixed(3) };
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  // 1) kelola posisi: SL/TP/impas/trailing (satuan ATR H1), lalu keluar bila tren H1 berbalik, tren melemah, atau setup tampak gagal
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT), risk = Math.abs(p.entry - p.sl0);
    for (const c of news) {
      p.bars++;
      p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry);
      if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; }
      if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
      const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
      p.mfe = Math.max(p.mfe || 0, fav);
      if (P.beR > 0 && !p.be && fav >= P.beR * risk) { p.be = true; p.sl = p.entry; }
      if (P.trail > 0 && p.atr && fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? c.h - P.trail * p.atr : c.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
    }
    p.lastT = lastT;
    if (!res && p.dir !== T.dir) { res = 'H1FLIP'; px = price; }                                                        // tren H1 berbalik: keluar (lalu ikut arah baru di langkah masuk)
    else if (!res && P.weak > 0 && T.str < P.weak && (p.str0 || 0) >= P.weak * 1.5) { res = 'LEMAH'; px = price; }          // tren melemah sebelum benar-benar berbalik
    else if (!res && P.early && p.bars >= P.early.bars && (p.mfe || 0) / (risk || 1e-9) < P.early.mfe && b * (price - p.entry) / (risk || 1e-9) <= -P.early.adv) { res = 'EARLY'; px = price; } // setup gagal
    if (res) { const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`); }
  }
  // 2) masuk: pullback selesai searah tren H1, atau tren H1 baru berbalik (ikut arah baru). Tidak masuk di langkah pertama (tidak ada riwayat).
  if (!prevT || st.open[id].some(o => o.s === sym)) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} tren ${T.dir} terlewat (data terakhir ${Math.round(gap)} menit lalu)`); return; }
  const rev = prevT.dir !== T.dir, pb = !!prevS && prevS !== T.dir && state === T.dir;
  const go = P.sig === 'pb' ? pb : P.sig === 'rev' ? rev : (pb || rev);
  if (!go) return;
  if (!rev && (T.str < P.strMin || (P.slope && !T.slopeOk))) { ev(st, id, `${sym} pullback ${T.dir} dilewati: tren H1 belum cukup kuat (${T.str.toFixed(2)} ATR < ${P.strMin}${P.slope && !T.slopeOk ? ' atau EMA50 tidak searah' : ''})`); return; }
  if (P.erMin > 0) { const er = effRatio(v, 20); if (er < P.erMin) { ev(st, id, `${sym} ${T.dir} dilewati: pasar sideways (efisiensi ${er.toFixed(2)} < ${P.erMin})`); return; } }
  if (P.sess && !inSess(P, lastT)) { ev(st, id, `${sym} ${T.dir} dilewati: di luar sesi`); return; }
  const unit = P.riskAtr * T.atr, buy = T.dir === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(d) : null;
  st.open[id].push({ s: sym, a: asset, dir: T.dir, entry: price, sl: sl0, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h ? g.h.ok : null, mOk: g.m ? g.m.ok : null, be: false, atr: T.atr, str0: T.str, hard: true, sig: rev ? 'h1flip' : 'pullback' });
  ev(st, id, `${sym} ${rev ? 'TREN H1 BERBALIK → ikut ' : 'PULLBACK searah tren '}${T.dir} @${price} SL ${sl0}${tp0 != null ? ' TP ' + tp0 : ''} (kuat ${T.str.toFixed(2)} ATR)`);
}

// ---------- 3 ACUAN: H4 tren, H1 sinyal siap, M15 pemicu entry (God 62 pada tiap timeframe) ----------
// NEO (grup A-J): field tambahan di bawah dibaca hanya bila diset; nilai bawaan selalu "mati" (null/0), jadi varian 3A lama (m3a*) TIDAK berubah perilakunya sama sekali.
const lastOf = a => a[a.length - 1];
const isFx = sym => /EUR|GBP|JPY|AUD|NZD|CAD|CHF/.test(sym);
// ADX(14) Wilder standar dari candle OHLC apa pun (dipakai untuk H1).
function adxOf(bars, period = 14) {
  if (!bars || bars.length < period * 2 + 1) return null;
  const plusDM = [], minusDM = [], tr = [];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].h - bars[i - 1].h, down = bars[i - 1].l - bars[i].l;
    plusDM.push(up > down && up > 0 ? up : 0); minusDM.push(down > up && down > 0 ? down : 0);
    tr.push(Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c)));
  }
  const smooth = a => { let s = a.slice(0, period).reduce((x, y) => x + y, 0); const out = [s]; for (let i = period; i < a.length; i++) { s = s - s / period + a[i]; out.push(s); } return out; };
  const trS = smooth(tr), pdS = smooth(plusDM), mdS = smooth(minusDM), dx = [];
  for (let i = 0; i < trS.length; i++) { if (!(trS[i] > 0)) continue; const pdi = 100 * pdS[i] / trS[i], mdi = 100 * mdS[i] / trS[i], s = pdi + mdi; dx.push(s > 0 ? 100 * Math.abs(pdi - mdi) / s : 0); }
  if (dx.length < period) return null;
  let adx = dx.slice(0, period).reduce((x, y) => x + y, 0) / period;
  for (let i = period; i < dx.length; i++) adx = (adx * (period - 1) + dx[i]) / period;
  return adx;
}
// Perkiraan jumlah pembalikan status God62 H1 dalam `win` bucket H1 terakhir (memanggil ulang g62 pada jendela yang menyusut -- bukan rekonstruksi presisi).
function flipCountH1(vh, altMin, win) {
  const h1 = vh.slice(0, -1); if (h1.length < 80) return null;
  let cnt = 0, prev = null;
  for (let k = win; k >= 0; k--) { const sub = k === 0 ? h1 : h1.slice(0, -k); if (sub.length < 70) continue; const r = core.g62(sub, altMin); if (!r.state) continue; if (prev && r.state !== prev) cnt++; prev = r.state; }
  return cnt;
}
function vxRegimeOf(P, v) {
  if (!P.vxAdapt) return null;
  const vx = volX(v); if (vx == null) return { reg: 'NORMAL', vx: null, ov: P.vxAdapt.NORMAL || {} };
  const { vxLow = 1.1, vxHigh = 1.8 } = P.vxAdapt;
  const reg = vx <= vxLow ? 'LOW' : vx >= vxHigh ? 'HIGH' : 'NORMAL';
  return { reg, vx, ov: P.vxAdapt[reg] || {} };
}
function stepMtf(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  if (P.symbols && !P.symbols.includes(sym)) return; // NEO grup B: batasi simbol per varian
  if (P.excludeSymbols && P.excludeSymbols.includes(sym)) return; // mis. buang GBP/USD yang terbukti lemah berulang kali di log
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym, dateKey = String(lastT).slice(0, 10);
  st.open[id] = st.open[id] || []; st.mt = st.mt || {}; st.until = st.until || {}; st.dayN = st.dayN || {}; st.streak = st.streak || {}; st.wait = st.wait || {};
  const M = core.mtf(vh, v, { alt4: P.alt4, alt1: P.alt1, alt15: P.alt15 }); if (!M) return;
  const D = M.g4.state, s1 = M.g1.state, s15 = M.g15.state, prev = st.mt[key], seen = (st.last[sym] || {}).t; st.mt[key] = { D, s1, s15 };
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  let closedBy = null;
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT), risk = Math.abs(p.entry - p.sl0);
    for (const c of news) {
      p.bars++;
      p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry);
      if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; }
      if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
      const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
      p.mfe = Math.max(p.mfe || 0, fav);
      const beRx = p.beRx != null ? p.beRx : P.beR, trailX = p.trailX != null ? p.trailX : P.trail, trailAtX = p.trailAtX != null ? p.trailAtX : (P.trailAt || 1);
      if (beRx > 0 && !p.be && (!P.beFxOnly || isFx(sym)) && (!P.beVxBand || (() => { const vn = volX(v); return vn != null && vn > P.beVxBand[0] && vn < P.beVxBand[1]; })()) && fav >= beRx * risk) { const lockR = P.beLockR || 0; p.sl = b > 0 ? p.entry + lockR * risk : p.entry - lockR * risk; p.be = true; }
      if (trailX > 0 && p.atr && fav >= trailAtX * risk) { const tu = P.trailTf === 'm15' ? core.atr(v) : p.atr; const ns = b > 0 ? c.h - trailX * tu : c.l + trailX * tu; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      if (P.trailStep > 0 && fav >= (P.trailAt || 1) * risk) { const steps = Math.floor((fav / risk - (P.trailAt || 1)) / P.trailStep), lockR = (P.trailAt || 1) + steps * P.trailStep, ns = b > 0 ? p.entry + lockR * risk : p.entry - lockR * risk; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      if (P.partial && !p.partialDone && fav >= P.partial.at * risk) { const lockPx = b > 0 ? p.entry + P.partial.lockR * risk : p.entry - P.partial.lockR * risk; if (b > 0 ? lockPx > p.sl : lockPx < p.sl) { p.sl = lockPx; p.trl = true; } p.partialDone = true; }
      if (P.partialSteps && !(p.partialStep >= P.partialSteps.length)) { const nxt = P.partialSteps[p.partialStep || 0]; if (fav >= nxt.at * risk) { const lockPx = b > 0 ? p.entry + nxt.lockR * risk : p.entry - nxt.lockR * risk; if (b > 0 ? lockPx > p.sl : lockPx < p.sl) { p.sl = lockPx; p.trl = true; } p.partialStep = (p.partialStep || 0) + 1; } }
      if (P.timeStop && p.bars >= P.timeStop.bars && fav < P.timeStop.minR * risk) { res = 'TIMESTOP'; px = c.c; break; }
    }
    p.lastT = lastT;
    if (!res && P.exit === 'h4' && D !== p.dir) { res = 'H4FLIP'; px = price; }
    else if (!res && P.exit === 'h1' && s1 !== p.dir && M.g1.age >= (P.exitConfirmBars || 0)) { res = 'H1FLIP'; px = price; }
    else if (!res && P.exit === 'm15' && s15 !== p.dir) { res = 'M15FLIP'; px = price; }
    else if (!res && P.exit === 'ema21h1') { const e21 = lastOf(core.ema(vh.slice(0, -1).map(c => c.c), 21)); if (e21 != null) { if (b > 0 ? price < e21 : price > e21) { res = 'EMA21FLIP'; px = price; } } }
    else if (!res && P.exit === 'm15weak') { const favNow = b > 0 ? price - p.entry : p.entry - price, weak = favNow < 0.3 * risk; if (weak && s15 !== p.dir) { res = 'M15FLIP'; px = price; } else if (!weak && s1 !== p.dir) { res = 'H1FLIP'; px = price; } }
    if (!res && P.early && p.bars >= P.early.bars && (p.mfe || 0) / (risk || 1e-9) < P.early.mfe && b * (price - p.entry) / (risk || 1e-9) <= -P.early.adv) { res = 'EARLY'; px = price; }
    if (res) {
      closedBy = res; const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0];
      ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`);
      if (R <= 0 && P.cool > 0) st.until[key] = { bars: P.cool, from: lastT, n: 0 };
      if (P.streakLossN > 0) { const s = st.streak[key] = st.streak[key] || { n: 0 }; s.n = R <= 0 ? s.n + 1 : 0; }
      if (P.reentry && res === 'BE') st.wait[key] = { ...(st.wait[key] || {}), reentry: true };
    }
  }
  const u = st.until[key]; let coolOn = false;
  if (u && typeof u === 'object') { u.n += v.filter(c => c.t > (u.seen || u.from)).length; u.seen = lastT; if (u.n >= u.bars) delete st.until[key]; else coolOn = true; }
  if (!prev || st.open[id].some(o => o.s === sym) || coolOn) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} 3-acuan terlewat (data terakhir ${Math.round(gap)} menit lalu)`); return; }
  const ready = P.ready === 'fresh' ? (s1 === D && M.g1.age <= P.freshBars) : s1 === D;
  let go = false, rev = false;
  if (closedBy && P.reverse && (closedBy === 'H4FLIP' || closedBy === 'H1FLIP') && ready) { go = true; rev = true; }
  else if (ready) {
    const justFlip = P.trigger === 'h1' ? (prev.s1 !== D && s1 === D && s15 === D) : (prev.s15 !== D && s15 === D);
    if (P.triggerMode === 'breakout-confirm') {
      if (justFlip) st.wait[key] = { ...(st.wait[key] || {}), bc: { dir: D, extH: x.h, extL: x.l, n: 0 } };
      const wbc = (st.wait[key] || {}).bc;
      if (wbc && wbc.dir === D) { wbc.n++; go = D === 'BUY' ? price > wbc.extH : price < wbc.extL; if (go || wbc.n > (P.pullbackMaxWait || 4)) delete st.wait[key].bc; }
    } else if (P.triggerMode === 'pullback-ema21') {
      if (justFlip) st.wait[key] = { ...(st.wait[key] || {}), pb: { dir: D, n: 0 } };
      const wpb = (st.wait[key] || {}).pb;
      if (wpb && wpb.dir === D) { wpb.n++; const e21 = v.length >= 21 ? lastOf(core.ema(v.map(c => c.c), 21)) : null; if (e21 != null) go = D === 'BUY' ? price <= e21 : price >= e21; if (go || wpb.n > (P.pullbackMaxWait || 4)) delete st.wait[key].pb; }
    } else go = justFlip;
    if (!go && P.reentry && (st.wait[key] || {}).reentry && s15 === D) { go = true; delete st.wait[key].reentry; }
  }
  if (!go) return;
  const why = m => ev(st, id, `${sym} ${D} dilewati: ${m}`);
  if (P.erMin > 0) { const erv = P.erTf === 'h1' ? vh.slice(0, -1) : v; const er = effRatio(erv, P.erWin || 20); if (er < P.erMin) { why(`pasar sideways (efisiensi ${er.toFixed(2)} < ${P.erMin})`); return; } }
  if (P.sess && !inSess(P, lastT)) { why('di luar sesi'); return; }
  if (P.hoursAllow && !P.hoursAllow.includes(hourOf(lastT))) { why('bukan jam yang diizinkan'); return; }
  if (P.blackout) { const mm = minOfDay(lastT); if (P.blackout.some(([a, b]) => mm >= a && mm < b)) { why('jeda jam berita'); return; } }
  if (P.noEntryFxHours && isFx(sym)) { const h = hourOf(lastT), [a, b] = P.noEntryFxHours, inWin = a <= b ? h >= a && h < b : h >= a || h < b; if (inWin) { why('jam rollover FX'); return; } }
  if (P.noSunday) { const dow = new Date(String(lastT).replace(' ', 'T') + 'Z').getUTCDay(); if (dow === 0) { why('hari Minggu'); return; } }
  if (P.vxLow != null || P.vxHigh != null || P.vxSlope) {
    const vx = volX(v); if (vx == null) { why('vx belum bisa dihitung'); return; }
    if (P.vxLow != null && vx <= P.vxLow) { why(`vx ${vx.toFixed(2)} terlalu rendah`); return; }
    if (P.vxHigh != null && vx >= P.vxHigh) { why(`vx ${vx.toFixed(2)} terlalu tinggi`); return; }
    if (P.vxSlope === 'up') { const vx2 = volX(v.slice(0, -2)); if (vx2 != null && !(vx > vx2)) { why('vx tidak sedang naik'); return; } }
    if (P.vxSlope === 'down3') { const v1 = volX(v.slice(0, -1)), v2 = volX(v.slice(0, -2)), v3 = volX(v.slice(0, -3)); if (v1 != null && v2 != null && v3 != null && vx < v1 && v1 < v2 && v2 < v3) { why('vx turun 3 bar berturut-turut'); return; } }
  }
  if (P.adxMin > 0) { const adxv = adxOf(vh.slice(0, -1), 14); if (adxv == null || adxv < P.adxMin) { why(`ADX ${adxv != null ? adxv.toFixed(1) : '–'} < ${P.adxMin}`); return; } }
  if (P.flipMax > 0) { const fc = flipCountH1(vh, P.alt1 || 60, P.flipWin || 12); if (fc != null && fc >= P.flipMax) { why(`H1 sudah berbalik ${fc}x dalam ${P.flipWin || 12} bar`); return; } }
  if (P.rangeH4Min > 0) { const h4 = core.resampleAlt(vh.slice(0, -1), Math.max(1, Math.round((P.alt4 || 240) / 60))); if (h4.length >= 20) { const w = h4.slice(-20), rng = Math.max(...w.map(c => c.h)) - Math.min(...w.map(c => c.l)); if (rng < P.rangeH4Min * M.atr4) { why('range H4 terlalu sempit'); return; } } }
  if (P.distFilter) { const h4 = core.resampleAlt(vh.slice(0, -1), Math.max(1, Math.round((P.alt4 || 240) / 60))); if (h4.length >= 50) { const e50 = lastOf(core.ema(h4.map(c => c.c), 50)); if (e50 != null && M.atr4 > 0 && Math.abs(price - e50) > P.distFilter.atrMul * M.atr4) { why('harga terlalu jauh dari EMA50 H4'); return; } } }
  if (P.exhaustFilter) { const h1w = vh.slice(0, -1).slice(-(P.exhaustFilter.bars || 3)); if (h1w.length === (P.exhaustFilter.bars || 3)) { const sum = h1w.reduce((s, c) => s + (c.h - c.l), 0); if (M.atr1 > 0 && sum > P.exhaustFilter.atrMul * M.atr1) { why('3 bar H1 terakhir sudah terlalu jauh bergerak'); return; } } }
  if (P.h1OkRange) { const v2 = g.h ? g.h.ok : null; if (v2 == null || v2 < P.h1OkRange[0] || v2 > P.h1OkRange[1]) { why('h1_ok di luar rentang'); return; } }
  if (P.m15OkRange) { const v2 = g.m ? g.m.ok : null; if (v2 == null || v2 < P.m15OkRange[0] || v2 > P.m15OkRange[1]) { why('m15_ok di luar rentang'); return; } }
  if (P.dailyMax > 0) { const dk = key + '|' + dateKey; if ((st.dayN[dk] || 0) >= P.dailyMax) { why(`sudah ${P.dailyMax}x masuk hari ini`); return; } }
  if (P.maxOpenOwn > 0 && st.open[id].length >= P.maxOpenOwn) { why(`sudah ${P.maxOpenOwn} posisi terbuka (batas profil ini)`); return; }
  if (P.cluster && P.clusterMax > 0) { const cl = P.cluster[sym]; if (cl) { const n = st.open[id].filter(o => P.cluster[o.s] === cl && (!P.clusterDirAware || o.dir === D)).length; if (n >= P.clusterMax) { why(`klaster ${cl} sudah penuh`); return; } } }
  if (P.riskCapR > 0) { const used = st.open[id].reduce((s, o) => s + (o.w || 1), 0); if (used >= P.riskCapR) { why('risiko terbuka sudah mencapai batas'); return; } }
  if (P.dailyStopR < 0) { const td = (st.trades[id] || []).filter(t => String(t.bar).slice(0, 10) === dateKey), sum = td.reduce((s, t) => s + t.R, 0); if (sum <= P.dailyStopR) { why('stop harian tercapai'); return; } }
  if (P.weeklyStopR < 0) { const t0 = ms(lastT) - 7 * 86400000, wk = (st.trades[id] || []).filter(t => ms(String(t.bar).replace(' ', 'T')) >= t0), sum = wk.reduce((s, t) => s + t.R, 0); if (sum <= P.weeklyStopR) { why('stop mingguan tercapai'); return; } }
  const A = P.unit === 'h4' ? M.atr4 : M.atr1;
  const rg = vxRegimeOf(P, v), ov = rg ? rg.ov : {}; // NEO adaptif-regime: beku di saat masuk, dipakai sepanjang posisi ini (lihat vxRegimeOf)
  let unit;
  if (P.slMode === 'swingH1') { const h1w = vh.slice(0, -1).slice(-10); const lo = Math.min(...h1w.map(c => c.l)), hi = Math.max(...h1w.map(c => c.h)); unit = D === 'BUY' ? price - (lo - 0.1 * M.atr1) : (hi + 0.1 * M.atr1) - price; if (!(unit > 0)) unit = P.riskAtr * A; }
  else unit = P.riskAtr * (ov.slMul || 1) * A;
  const spr = sprOf(specs, sym);
  if (spr) {
    if (P.sprMaxR > 0 && spr / unit > P.sprMaxR) { why(`spread ${(spr / unit * 100).toFixed(0)}% dari SL melebihi ${Math.round(P.sprMaxR * 100)}%`); return; }
    if (P.slMinSprX > 0 && unit < P.slMinSprX * spr) { why('SL terlalu sempit dibanding spread'); return; }
  }
  let w = P.sizeFx > 0 && isFx(sym) ? P.sizeFx : (P.sizeDefault || 1);
  if (P.sizeVxBand) { const vx2 = volX(v); if (vx2 != null) { const inBand = vx2 > P.sizeVxBand[0] && vx2 < P.sizeVxBand[1]; w *= inBand ? (P.sizeVxIn || 1) : (P.sizeVxOut || 1); } }
  if (P.streakLossN > 0 && (st.streak[key] || {}).n >= P.streakLossN) w *= (P.streakMul || 1);
  if (P.hotMul && P.hotMul !== 1 && P.hotVxMin != null) { const vx3 = volX(v); if (vx3 != null && vx3 >= P.hotVxMin) w *= P.hotMul; }
  w *= (ov.sizeMul || 1);
  w = +w.toFixed(2);
  if (P.patternGate && !patternOk(v, D, P.patternWin || 3)) { why(`belum ada pola candlestick ${D === 'BUY' ? 'bullish' : 'bearish'} (filter tambahan)`); return; }
  const tpR = P.tpR > 0 ? P.tpR * (ov.tpRMul || 1) : 0;
  const buy = D === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = tpR > 0 ? +(buy ? price + tpR * unit : price - tpR * unit).toFixed(d) : null;
  const posExtra = P.vxAdapt ? { trailX: (P.trail || 0) * (ov.trailMul || 1), trailAtX: (P.trailAt || 1) * (ov.trailAtMul || 1), beRx: P.beR > 0 ? P.beR * (ov.beRMul != null ? ov.beRMul : 1) : 0, reg: rg.reg, vxAt: rg.vx != null ? +rg.vx.toFixed(2) : null } : {};
  st.open[id].push({ s: sym, a: asset, dir: D, entry: price, sl: sl0, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h ? g.h.ok : null, mOk: g.m ? g.m.ok : null, be: false, atr: A, hard: true, sig: rev ? 'ikut-berbalik' : '3-acuan', w, ...posExtra });
  if (P.dailyMax > 0) { const dk = key + '|' + dateKey; st.dayN[dk] = (st.dayN[dk] || 0) + 1; }
  ev(st, id, `${sym} 3 ACUAN → ${D} @${price} SL ${sl0}${tp0 != null ? ' TP ' + tp0 : ''}${w !== 1 ? ' ukuran ' + w + 'x' : ''} (H4 ${D} · H1 ${s1} · M15 ${s15})`);
}

// ---------- ADAPTIF: metode berubah menurut volatilitas, sesi, dan spread ----------
const sessOf = h => (h == null ? 'ASIA' : h < 7 ? 'ASIA' : h < 12 ? 'LDN' : h < 16 ? 'OVL' : h < 21 ? 'NY' : 'LATE');
const minOfDay = t => { const s = String(t); return (+s.slice(11, 13)) * 60 + (+s.slice(14, 16)); };
// vx = rata-rata true range 4 candle M15 terakhir / rata-rata true range 40 candle sebelumnya (1 = normal, >1.5 = lonjakan)
function volX(v) {
  const n = v.length; if (n < 50) return null;
  const tr = i => Math.max(v[i].h - v[i].l, Math.abs(v[i].h - v[i - 1].c), Math.abs(v[i].l - v[i - 1].c));
  let a = 0, b = 0; for (let i = n - 4; i < n; i++) a += tr(i); for (let i = n - 44; i < n - 4; i++) b += tr(i);
  return b > 0 ? (a / 4) / (b / 40) : null;
}
function sprOf(specs, sym) {
  try { const nm = core.exName(sym).replace(/[^A-Za-z0-9._#-]/g, '').slice(0, 24), sp = (specs || []).find(x => x.s === nm); return sp && sp.spr > 0 ? sp.spr : null; } catch (e) { return null; }
}
function stepAdapt(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  if (P.symbols && !P.symbols.includes(sym)) return;
  if (P.excludeSymbols && P.excludeSymbols.includes(sym)) return;
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym;
  st.open[id] = st.open[id] || []; st.mt = st.mt || {};
  const M = core.mtf(vh, v, { alt4: P.alt4, alt1: P.alt1, alt15: P.alt15 }); if (!M) return;
  const D = M.g4.state, s1 = M.g1.state, s15 = M.g15.state, prev = st.mt[key], seen = (st.last[sym] || {}).t; st.mt[key] = { D, s1, s15 };
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  // 1) kelola posisi dengan parameter yang dipilih saat masuk (p.prm)
  for (const p of st.open[id].filter(o => o.s === sym)) {
    const q = p.prm || {}; let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT), risk = Math.abs(p.entry - p.sl0);
    for (const c of news) {
      p.bars++;
      p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry);
      if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; }
      if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
      const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
      p.mfe = Math.max(p.mfe || 0, fav);
      if (q.beR > 0 && !p.be && fav >= q.beR * risk) { p.be = true; p.sl = p.entry; }
      if (q.trail > 0 && p.atr && fav >= (q.trailAt || 1) * risk) { const ns = b > 0 ? c.h - q.trail * p.atr : c.l + q.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
    }
    p.lastT = lastT;
    if (!res && q.exit === 'h4' && D !== p.dir) { res = 'H4FLIP'; px = price; }
    else if (!res && (q.exit || 'h1') === 'h1' && s1 !== p.dir) { res = 'H1FLIP'; px = price; }
    else if (!res && q.exit === 'm15' && s15 !== p.dir) { res = 'M15FLIP'; px = price; }
    else if (!res && q.early && p.bars >= q.early.bars && (p.mfe || 0) / (risk || 1e-9) < q.early.mfe && b * (price - p.entry) / (risk || 1e-9) <= -q.early.adv) { res = 'EARLY'; px = price; }
    if (res) { const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R) [${p.reg}/${p.ses}]`); }
  }
  if (!prev || st.open[id].some(o => o.s === sym)) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} adaptif terlewat (data terakhir ${Math.round(gap)} menit lalu)`); return; }
  // 2) kondisi pasar sekarang -> pilih metode
  const vx = volX(v), ses = sessOf(hourOf(lastT)), hot = (P.hot || []).includes(ses);
  const reg = vx != null && vx >= P.vxHigh ? 'HIGH' : hot && vx != null && vx >= P.vxHot ? 'HOT' : vx != null && vx <= P.vxLow ? 'LOW' : 'NORMAL';
  const mode = { ...P.base, ...(P.modes[reg] || {}), ...((P.sesModes || {})[ses] || {}) };
  const ready = P.ready === 'fresh' ? (s1 === D && M.g1.age <= P.freshBars) : s1 === D;
  let go = false;
  if (ready) {
    if (mode.trigger === 'break') { const N = mode.breakN || 8, w = v.slice(-1 - N, -1); if (w.length === N) go = D === 'BUY' ? price > Math.max(...w.map(c => c.h)) : price < Math.min(...w.map(c => c.l)); }
    else if (mode.trigger === 'h1') go = prev.s1 !== D && s1 === D && s15 === D;
    else go = prev.s15 !== D && s15 === D;
  }
  if (!go) return;
  const why = m => ev(st, id, `${sym} ${D} dilewati: ${m} [${reg}/${ses}, vx ${vx != null ? vx.toFixed(2) : '–'}]`);
  if (mode.skip) { why('jeda menurut kondisi pasar'); return; }
  if (P.blackout) { const mm = minOfDay(lastT); if (P.blackout.some(([a, b]) => mm >= a && mm < b)) { why('jeda buka sesi'); return; } }
  if (P.erMin > 0) { const er = effRatio(v, 20); if (er < P.erMin) { why(`pasar sideways (efisiensi ${er.toFixed(2)})`); return; } }
  const A = P.slSrc === 'max' ? Math.max(M.atr1, 2.2 * core.atr(v)) : M.atr1, spr = sprOf(specs, sym);
  let unit = P.riskAtr * (mode.slMul || 1) * A;
  if (spr) { if (P.sprWiden > 0) unit = Math.max(unit, spr / P.sprWiden); if (P.sprMaxR > 0 && spr / unit > P.sprMaxR) { why(`spread ${(spr / unit * 100).toFixed(0)}% dari SL melebihi ${Math.round(P.sprMaxR * 100)}%`); return; } }
  if (P.patternGate && !patternOk(v, D, P.patternWin || 3)) { why(`belum ada pola candlestick ${D === 'BUY' ? 'bullish' : 'bearish'} (filter tambahan)`); return; }
  if (P.h1OkRange) { const v2 = g.h ? g.h.ok : null; if (v2 == null || v2 < P.h1OkRange[0] || v2 > P.h1OkRange[1]) { why('h1_ok di luar rentang (filter perbaikan WR)'); return; } }
  if (P.m15OkRange) { const v2 = g.m ? g.m.ok : null; if (v2 == null || v2 < P.m15OkRange[0] || v2 > P.m15OkRange[1]) { why('m15_ok di luar rentang (filter perbaikan WR)'); return; } }
  const buy = D === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = mode.tpR > 0 ? +(buy ? price + mode.tpR * unit : price - mode.tpR * unit).toFixed(d) : null, w = +((mode.sizeMul || 1) * ((P.sesSize || {})[ses] || 1)).toFixed(2);
  st.open[id].push({ s: sym, a: asset, dir: D, entry: price, sl: sl0, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h ? g.h.ok : null, mOk: g.m ? g.m.ok : null, be: false, atr: A, hard: true, sig: 'adaptif', prm: { exit: mode.exit, trail: mode.trail, trailAt: mode.trailAt, beR: mode.beR, early: mode.early }, reg, ses, vx: vx != null ? +vx.toFixed(2) : null, w });
  ev(st, id, `${sym} ADAPTIF → ${D} @${price} SL ${sl0}${tp0 != null ? ' TP ' + tp0 : ''}${w !== 1 ? ' ukuran ' + w + 'x' : ''} [${reg}/${ses}, vx ${vx != null ? vx.toFixed(2) : '–'}]`);
}

// ---------- MACD & Golden/Death Cross: gabungan MACD (EMA cepat - EMA lambat, vs sinyal) dan silang MA (golden = MA cepat > MA lambat -> BUY, death -> SELL), bisa dipadukan lintas M15/H1/H4 ----------
function macdReg(bars, fast, slow, sig) {
  if (!bars || bars.length < slow + sig + 2) return null;
  const c = bars.map(b => b.c), ef = core.ema(c, fast), es = core.ema(c, slow), ml = ef.map((v, i) => v - es[i]), sl = core.ema(ml, sig), n = ml.length;
  return { macd: ml[n - 1], signal: sl[n - 1], hist: ml[n - 1] - sl[n - 1], bull: ml[n - 1] > sl[n - 1] };
}
function crossReg(bars, pFast, pSlow) {
  if (!bars || bars.length < pSlow + 2) return null;
  const c = bars.map(b => b.c), mf = core.ema(c, pFast), ms = core.ema(c, pSlow), n = mf.length;
  return { fast: mf[n - 1], slow: ms[n - 1], golden: mf[n - 1] > ms[n - 1] };
}
function tfBarsOf(tf, v, vh, h4, m30, m5) { return tf === 'h4' ? h4 : tf === 'h1' ? vh : tf === 'm30' ? m30 : tf === 'm5' ? m5 : v; } // m30 diturunkan dari M15 (2 candle digabung); m5 asli diambil terpisah (lihat defaultLoader)

// ---------- Pola Candlestick (acuan: Majed Alamri "Candlestick Patterns from A-Z" & Candlestick Trade Indonesia "Analisa Forex dengan Candlestick Pattern") ----------
// Aturan numerik mengikuti syarat yang dijelaskan di kedua referensi itu (rasio shadow/body, posisi open-close, perlu konteks tren sebelumnya).
function ctx(bars, i) { const b = bars[i]; return { o: b.o, h: b.h, l: b.l, c: b.c, body: Math.abs(b.c - b.o), range: Math.max(1e-9, b.h - b.l), up: b.c >= b.o, uw: b.h - Math.max(b.o, b.c), lw: Math.min(b.o, b.c) - b.l }; }
function trendBefore(bars, i, n = 5) { if (i < n) return null; const a = bars[i - n].c, b = bars[i - 1].c; return b > a ? 'up' : b < a ? 'down' : null; } // tren N candle sebelum candle ke-i (sederhana, berbasis closing)
// Mengenali pola yang BERAKHIR pada candle terakhir `bars` (candle konfirmasi/pola itu sendiri). Mengembalikan daftar {name, dir} yang cocok (bisa lebih dari satu).
function candlePatterns(bars) {
  const n = bars.length; if (n < 8) return [];
  const i = n - 1, c0 = ctx(bars, i), tr = trendBefore(bars, i, 5), out = [];
  const smallBody = c0.body <= 0.3 * c0.range, tinyBody = c0.body <= 0.1 * c0.range;
  // -- Single candle --
  if (c0.lw >= 2 * c0.body && c0.uw <= 0.3 * c0.body) { if (tr === 'down') out.push({ name: 'Hammer', dir: 'BUY' }); if (tr === 'up') out.push({ name: 'Hanging Man', dir: 'SELL' }); }
  if (c0.uw >= 2 * c0.body && c0.lw <= 0.3 * c0.body) { if (tr === 'down') out.push({ name: 'Inverted Hammer', dir: 'BUY' }); if (tr === 'up') out.push({ name: 'Shooting Star', dir: 'SELL' }); }
  if (tinyBody && c0.uw > 0.25 * c0.range && c0.lw > 0.25 * c0.range) out.push({ name: 'Doji', dir: null });
  if (smallBody && !tinyBody && c0.uw > 0.25 * c0.range && c0.lw > 0.25 * c0.range) out.push({ name: 'Spinning Top', dir: null });
  if (c0.body >= 0.9 * c0.range) { if (c0.up) out.push({ name: 'Marubozu (Bullish)', dir: 'BUY' }); else out.push({ name: 'Marubozu (Bearish)', dir: 'SELL' }); }
  if (n >= 2) {
    const c1 = ctx(bars, i - 1);
    // -- Dua candle --
    if (c1.body > 0 && !c1.up && c0.up && c0.o <= c1.c && c0.c >= c1.o && c0.body > c1.body) out.push({ name: 'Bullish Engulfing', dir: 'BUY' });
    if (c1.body > 0 && c1.up && !c0.up && c0.o >= c1.c && c0.c <= c1.o && c0.body > c1.body) out.push({ name: 'Bearish Engulfing', dir: 'SELL' });
    if (!c1.up && c0.up && c0.body < c1.body && Math.max(c0.o, c0.c) <= Math.max(c1.o, c1.c) && Math.min(c0.o, c0.c) >= Math.min(c1.o, c1.c) && tr === 'down') out.push({ name: 'Bullish Harami', dir: 'BUY' });
    if (c1.up && !c0.up && c0.body < c1.body && Math.max(c0.o, c0.c) <= Math.max(c1.o, c1.c) && Math.min(c0.o, c0.c) >= Math.min(c1.o, c1.c) && tr === 'up') out.push({ name: 'Bearish Harami', dir: 'SELL' });
    if (!c1.up && c0.up && c0.o <= c1.l && c0.c > (c1.o + c1.c) / 2 && c0.c < c1.o && tr === 'down') out.push({ name: 'Piercing Line', dir: 'BUY' });
    if (c1.up && !c0.up && c0.o >= c1.h && c0.c < (c1.o + c1.c) / 2 && c0.c > c1.o && tr === 'up') out.push({ name: 'Dark Cloud Cover', dir: 'SELL' });
    if (tr === 'up' && Math.abs(c1.h - c0.h) <= 0.1 * c0.range) out.push({ name: 'Tweezer Top', dir: 'SELL' });
    if (tr === 'down' && Math.abs(c1.l - c0.l) <= 0.1 * c0.range) out.push({ name: 'Tweezer Bottom', dir: 'BUY' });
  }
  if (n >= 3) {
    const c1 = ctx(bars, i - 1), c2 = ctx(bars, i - 2), tr3 = trendBefore(bars, i - 1, 5);
    const midSmall = c1.body <= 0.4 * Math.max(c2.body, c0.body, 1e-9);
    if (!c2.up && midSmall && c0.up && c0.body > 0.5 * c2.body && c0.c > (c2.o + c2.c) / 2 && tr3 === 'down') out.push({ name: c1.body <= 0.1 * c1.range ? 'Morning Doji Star' : 'Morning Star', dir: 'BUY' });
    if (c2.up && midSmall && !c0.up && c0.body > 0.5 * c2.body && c0.c < (c2.o + c2.c) / 2 && tr3 === 'up') out.push({ name: c1.body <= 0.1 * c1.range ? 'Evening Doji Star' : 'Evening Star', dir: 'SELL' });
  }
  // ============================================================
  // Pola tambahan dari Nison "Japanese Candlestick Charting Techniques" 2nd Ed. (dipelajari 27 Des, acuan Glosarium A).
  // ============================================================
  // -- Belt-hold lines (candle tunggal, "shaven" di satu sisi) --
  if (c0.body >= 0.6 * c0.range) {
    if (c0.up && c0.lw <= 0.05 * c0.range && tr === 'down') out.push({ name: 'Bullish Belt-Hold', dir: 'BUY' });
    if (!c0.up && c0.uw <= 0.05 * c0.range && tr === 'up') out.push({ name: 'Bearish Belt-Hold', dir: 'SELL' });
  }
  // -- Dragonfly / Gravestone doji (varian arah dari doji umum) --
  if (tinyBody && c0.uw <= 0.1 * c0.range && c0.lw >= 0.6 * c0.range && tr === 'down') out.push({ name: 'Dragonfly Doji', dir: 'BUY' });
  if (tinyBody && c0.lw <= 0.1 * c0.range && c0.uw >= 0.6 * c0.range && tr === 'up') out.push({ name: 'Gravestone Doji', dir: 'SELL' });
  if (n >= 2) {
    const c1 = ctx(bars, i - 1);
    // -- Harami Cross (harami dengan doji di candle kedua -- "petrifying pattern") --
    if (!c1.up && tinyBody && Math.max(c0.o, c0.c) <= Math.max(c1.o, c1.c) && Math.min(c0.o, c0.c) >= Math.min(c1.o, c1.c) && c1.body > 0.5 * c1.range && tr === 'down') out.push({ name: 'Bullish Harami Cross', dir: 'BUY' });
    if (c1.up && tinyBody && Math.max(c0.o, c0.c) <= Math.max(c1.o, c1.c) && Math.min(c0.o, c0.c) >= Math.min(c1.o, c1.c) && c1.body > 0.5 * c1.range && tr === 'up') out.push({ name: 'Bearish Harami Cross', dir: 'SELL' });
    // -- Counterattack lines (meeting lines): gap kuat lalu tutup ~sama dengan close candle sebelumnya --
    if (!c1.up && c0.up && c0.o < c1.l && Math.abs(c0.c - c1.c) <= 0.1 * c1.range && tr === 'down') out.push({ name: 'Bullish Counterattack Line', dir: 'BUY' });
    if (c1.up && !c0.up && c0.o > c1.h && Math.abs(c0.c - c1.c) <= 0.1 * c1.range && tr === 'up') out.push({ name: 'Bearish Counterattack Line', dir: 'SELL' });
    // -- Separating lines (kelanjutan tren): open sama dengan candle sebelumnya (warna lawan), lanjut arah tren --
    if (tr === 'up' && !c1.up && c0.up && Math.abs(c0.o - c1.o) <= 0.08 * c1.range && c0.body > 0.4 * c0.range) out.push({ name: 'Bullish Separating Line', dir: 'BUY' });
    if (tr === 'down' && c1.up && !c0.up && Math.abs(c0.o - c1.o) <= 0.08 * c1.range && c0.body > 0.4 * c0.range) out.push({ name: 'Bearish Separating Line', dir: 'SELL' });
    // -- Windows (gap Barat): celah naik/turun sebagai sinyal kelanjutan --
    if (c0.l > c1.h) out.push({ name: 'Rising Window', dir: 'BUY' });
    if (c0.h < c1.l) out.push({ name: 'Falling Window', dir: 'SELL' });
    // -- Thrusting / On-Neck / In-Neck line: candle putih yang KELIHATAN bullish tapi sebenarnya kelanjutan bearish di downtren --
    if (tr === 'down' && !c1.up && c0.up && c0.o < c1.l && c0.c > c1.l && c0.c < c1.o && c0.c < (c1.o + c1.c) / 2 + 0.15 * c1.range) out.push({ name: 'Thrusting/On-Neck/In-Neck Line', dir: 'SELL' });
  }
  if (n >= 3) {
    const c1 = ctx(bars, i - 1), c2 = ctx(bars, i - 2), tr3b = trendBefore(bars, i - 2, 5);
    // -- Three Black Crows (3 candle hitam panjang, close makin rendah, dekat low sesi) --
    if (!c2.up && !c1.up && !c0.up && c2.body >= 0.55 * c2.range && c1.body >= 0.55 * c1.range && c0.body >= 0.55 * c0.range && c1.c < c2.c && c0.c < c1.c && c2.lw <= 0.2 * c2.range && c1.lw <= 0.2 * c1.range && c0.lw <= 0.2 * c0.range && tr3b !== 'down') out.push({ name: 'Three Black Crows', dir: 'SELL' });
    // -- Three (Advancing) White Soldiers / Advance Block --
    if (c2.up && c1.up && c0.up && c2.body >= 0.5 * c2.range && c1.body >= 0.35 * c1.range && c0.body >= 0.25 * c0.range && c1.c > c2.c && c0.c > c1.c && c2.uw <= 0.25 * c2.range && tr3b !== 'up') {
      const weakening = c0.body < 0.7 * c1.body || c0.uw > 0.3 * c0.range || c1.uw > 0.3 * c1.range;
      if (weakening) out.push({ name: 'Advance Block (peringatan lemah)', dir: 'SELL' });
      else if (c1.body >= 0.55 * c1.range && c0.body >= 0.55 * c0.range && c1.uw <= 0.2 * c1.range && c0.uw <= 0.2 * c0.range) out.push({ name: 'Three Advancing White Soldiers', dir: 'BUY' });
    }
    // -- Upside Gap Two Crows (kelanjutan bearish setelah uptren) --
    if (c2.up && !c1.up && c1.l > c2.c && !c0.up && c0.o > c1.o && c0.c < c1.c && c0.c > c2.c && tr3b === 'up') out.push({ name: 'Upside Gap Two Crows', dir: 'SELL' });
    // -- Tasuki gap (naik/turun): celah lalu candle lawan arah yang tak menutup penuh celahnya --
    if (c1.up && c1.l > c2.h && !c0.up && c0.o > c1.o && c0.c < c1.o && c0.c > c2.h) out.push({ name: 'Upside Gapping Tasuki', dir: 'BUY' });
    if (!c1.up && c1.h < c2.l && c0.up && c0.o < c1.o && c0.c > c1.o && c0.c < c2.l) out.push({ name: 'Downside Gapping Tasuki', dir: 'SELL' });
    // -- Tri-Star (3 doji berturut membentuk formasi morning/evening star, amat langka) --
    if (c2.body <= 0.12 * c2.range && c1.body <= 0.12 * c1.range && c0.body <= 0.12 * c0.range) {
      if (Math.max(c1.o, c1.c) < Math.min(c2.o, c2.c) && Math.min(c1.o, c1.c) < Math.min(c0.o, c0.c) && tr3b === 'down') out.push({ name: 'Tri-Star (Bottom)', dir: 'BUY' });
      if (Math.min(c1.o, c1.c) > Math.max(c2.o, c2.c) && Math.max(c1.o, c1.c) > Math.max(c0.o, c0.c) && tr3b === 'up') out.push({ name: 'Tri-Star (Top)', dir: 'SELL' });
    }
  }
  if (n >= 5) {
    const c4 = ctx(bars, i - 4), c3 = ctx(bars, i - 3), c2 = ctx(bars, i - 2), c1 = ctx(bars, i - 1);
    const within = (x, lo, hi) => Math.max(x.o, x.c) <= hi && Math.min(x.o, x.c) >= lo;
    // -- Rising Three Methods (kelanjutan bullish, 5 candle) --
    if (c4.up && c4.body >= 0.55 * c4.range) {
      const lo = Math.min(c4.o, c4.c), hi = Math.max(c4.o, c4.c);
      const smallsOk = [c3, c2, c1].every(x => x.body <= 0.5 * c4.body && within(x, lo, hi));
      if (smallsOk && c0.up && c0.c > hi && c0.body >= 0.4 * c4.range) out.push({ name: 'Rising Three Methods', dir: 'BUY' });
    }
    // -- Falling Three Methods (kelanjutan bearish, 5 candle) --
    if (!c4.up && c4.body >= 0.55 * c4.range) {
      const lo = Math.min(c4.o, c4.c), hi = Math.max(c4.o, c4.c);
      const smallsOk = [c3, c2, c1].every(x => x.body <= 0.5 * c4.body && within(x, lo, hi));
      if (smallsOk && !c0.up && c0.c < lo && c0.body >= 0.4 * c4.range) out.push({ name: 'Falling Three Methods', dir: 'SELL' });
    }
  }
  return out;
}
// Cek gerbang pola: true bila ada pola candlestick yang cocok arah `dir` dalam `win` candle terakhir (termasuk candle sekarang) pada `bars`.
function patternOk(bars, dir, win) {
  const n = bars.length;
  for (let k = 0; k < win && n - k >= 8; k++) {
    const slice = bars.slice(0, n - k), pats = candlePatterns(slice);
    if (pats.some(p => p.dir === dir)) return true;
  }
  return false;
}
// ---------- Evaluasi STATELESS syarat varian MACD (+pola adaptif) untuk dashboard ----------
// Urutan dan angka identik dengan stepMacd, supaya kartu dashboard menampilkan syarat yang sama persis dengan yang dipakai Lab/eksekusi.
// v = candle M15 tertutup, vh = candle H1. Mengembalikan daftar syarat H1 (tren & rezim) dan M15 (pemicu), rencana, dan putusan.
function evalMacd(P, sym, v, vh, specs, cfg, v5) {
  cfg = cfg || {}; const f = x => (x == null ? null : x);
  const out = { name: P.name, macd: `${P.macdFast}/${P.macdSlow}/${P.macdSig}`, trigger: (P.triggerTf || 'm15').toUpperCase(), filter: (P.filterTf || []).map(x => x.toUpperCase()), win: P.patternWin || 3, adxMin: P.patternAdaptive ? (P.patternAdaptive.adxMin || 20) : null, riskAtr: P.riskAtr, exit: P.exit, h1: [], m15: [], dir: null, verdict: 'DATA KURANG', ready: false };
  const excluded = (P.excludeSymbols && P.excludeSymbols.includes(sym)) || (P.symbols && !P.symbols.includes(sym));
  const needM5 = P.triggerTf === 'm5' || P.unit === 'm5' || P.crossGate === 'm5' || (P.filterTf || []).includes('m5');
  const h4 = vh && vh.length >= 8 ? core.resampleAlt(vh, 4) : [], m30 = v && v.length >= 4 ? core.resampleAlt(v, 2) : [], m5 = v5 && v5.length >= 60 ? v5 : null;
  const dataOk = !!(vh && vh.length >= 60 && v && v.length >= 60 && h4.length >= 35 && (!needM5 || m5));
  out.h1.push([`Simbol diizinkan${excluded ? ' (' + sym + ' dibuang dari varian ini)' : ''}`, !excluded, 1]);
  out.h1.push([`Data cukup (M15 ${v ? v.length : 0}, H1 ${vh ? vh.length : 0}, H4 ${h4.length}${needM5 ? ', M5 ' + (m5 ? m5.length : 0) : ''} candle)`, dataOk, 1]);
  if (!dataOk || excluded) { out.verdict = excluded ? 'SIMBOL DIBUANG' : 'DATA KURANG'; return out; }
  const tb = tf => tfBarsOf(tf, v, vh, h4, m30, m5), trigBars = tb(P.triggerTf || 'm15');
  const mNow = macdReg(trigBars, P.macdFast, P.macdSlow, P.macdSig), mPrev = macdReg(trigBars.slice(0, -1), P.macdFast, P.macdSlow, P.macdSig);
  if (!mNow) { out.verdict = 'DATA KURANG'; return out; }
  const dir = mNow.bull ? 'BUY' : 'SELL'; out.dir = dir;
  // umur cross terakhir (candle yang lalu), maksimal ditelusuri 80 candle
  let ago = null; for (let k = 0; k < 80 && trigBars.length - k > P.macdSlow + P.macdSig + 3; k++) { const a = macdReg(trigBars.slice(0, trigBars.length - k), P.macdFast, P.macdSlow, P.macdSig), b = macdReg(trigBars.slice(0, trigBars.length - k - 1), P.macdFast, P.macdSlow, P.macdSig); if (a && b && a.bull !== b.bull) { ago = k; break; } }
  out.crossAgo = ago; const fresh = !!(mPrev && mPrev.bull !== mNow.bull);
  // --- H1: tren dan rezim ---
  let aligned = true; const fd = [];
  for (const ftf of (P.filterTf || [])) { const mf = macdReg(tb(ftf), P.macdFast, P.macdSlow, P.macdSig); const ok = !!(mf && ((dir === 'BUY' && mf.bull) || (dir === 'SELL' && !mf.bull))); if (!ok) aligned = false; fd.push([`MACD ${ftf.toUpperCase()} ${P.macdFast}/${P.macdSlow}/${P.macdSig} searah ${dir} (${mf ? (mf.bull ? 'bullish' : 'bearish') + ', histogram ' + (mf.hist >= 0 ? '+' : '') + (+mf.hist.toPrecision(3)) : 'belum cukup data'})`, ok, 1]); }
  out.h1.push(...fd);
  let trending = null, adxv = null;
  if (P.patternAdaptive) { const pa = P.patternAdaptive; adxv = adxOf(tb(pa.tf || 'h1').slice(0, -1), 14); trending = adxv != null && adxv >= (pa.adxMin || 20); out.adx = adxv != null ? +adxv.toFixed(1) : null;
    out.h1.push([`ADX H1 ${adxv != null ? adxv.toFixed(1) : '–'} ${trending ? '>=' : '<'} ${pa.adxMin || 20} (${trending ? 'tren kuat: MACD saja cukup' : 'ranging/lemah: WAJIB ada pola candlestick'})`, !!trending, 0]); }
  const Aref = P.unit === 'h4' ? core.atr(h4) : P.unit === 'm30' ? core.atr(m30) : P.unit === 'm5' ? core.atr(m5) : P.unit === 'm15' ? core.atr(v) : core.atr(vh), price = v[v.length - 1].c;
  const unit = (P.riskAtr || 1) * Aref, spr = specs ? sprOf(specs, sym) : null, cost = costOf(specs || [], sym, unit, cfg.costR != null ? cfg.costR : 0.1);
  const sprOk = !(spr && P.sprMaxR > 0 && spr / unit > P.sprMaxR), costOk = !(P.costMaxR > 0 && cost > P.costMaxR);
  out.h1.push([`Biaya spread ${cost}R${P.sprMaxR > 0 || P.costMaxR > 0 ? ' (batas ' + (P.costMaxR || P.sprMaxR) + 'R)' : ' (info, tanpa batas di varian ini)'}`, sprOk && costOk, (P.sprMaxR > 0 || P.costMaxR > 0) ? 1 : 0]);
  // --- M15: pemicu ---
  out.m15.push([`MACD ${out.trigger} ${P.macdFast}/${P.macdSlow}/${P.macdSig} baru cross ke ${dir} pada candle terakhir (${fresh ? 'ya' : ago != null ? 'cross terakhir ' + ago + ' candle lalu, tidak dihitung' : 'belum ada cross baru'})`, fresh, 1]);
  const names = []; for (let k = 0; k < out.win && trigBars.length - k >= 8; k++) for (const p of candlePatterns(trigBars.slice(0, trigBars.length - k))) if (p.dir === dir) names.push(p.name + (k ? ` (${k} candle lalu)` : ''));
  const patOk = names.length > 0; out.patterns = names;
  if (P.patternGate) out.m15.push([`Pola candlestick ${dir === 'BUY' ? 'bullish' : 'bearish'} dalam ${out.win} candle (${patOk ? names.join(', ') : 'belum ada'})`, patOk, 1]);
  else if (P.patternAdaptive) out.m15.push([trending ? `Pola candlestick tidak wajib, tren kuat (${patOk ? 'ada: ' + names.join(', ') : 'tidak ada'})` : `Pola candlestick ${dir === 'BUY' ? 'bullish' : 'bearish'} dalam ${out.win} candle (${patOk ? names.join(', ') : 'belum ada'})`, trending ? true : patOk, trending ? 0 : 1]);
  if (P.volMin > 0) { const vr = trigBars.length > 20 ? volRatio(trigBars, trigBars.length - 1) : null; const volOk = !!(vr && vr.r >= P.volMin); out.vol = vr ? +vr.r.toFixed(2) : null; out.m15.push([`Volume ${out.trigger} ${vr ? vr.r.toFixed(2) : '–'}x >= ${P.volMin}x${vr && !vr.real ? ' (estimasi, broker tak kirim tick volume)' : ''}`, volOk, 1]); }
  out.m15.push([`ATR ${out.trigger === 'M15' ? 'M15' : P.unit.toUpperCase()} valid; SL = ${P.riskAtr}x ATR (${Aref > 0 ? +unit.toPrecision(4) : '–'})`, Aref > 0, 1]);
  out.m15.push([`Keluar: ${P.exit === 'macdx' ? 'MACD ' + out.trigger + ' berbalik arah' : P.exit}${P.beR > 0 ? ' · SL geser BE di +' + P.beR + 'R' : ''}${P.tpR > 0 ? ' · TP ' + P.tpR + 'R' : ' · tanpa TP tetap'}`, true, 0]);
  const buy = dir === 'BUY', dd = price > 1000 ? 2 : price > 100 ? 3 : 5;
  out.plan = { entry: +price.toFixed(dd), sl: Aref > 0 ? +(buy ? price - unit : price + unit).toFixed(dd) : null, tp: P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(dd) : null, slDist: Aref > 0 ? +unit.toPrecision(4) : null, cost };
  const need = [...out.h1, ...out.m15].filter(x => x[2]), okAll = need.every(x => x[1]) && Aref > 0;
  out.ready = okAll; out.h1Ok = out.h1.filter(x => x[2] && x[1]).length; out.h1Need = out.h1.filter(x => x[2]).length; out.m15Ok = out.m15.filter(x => x[2] && x[1]).length; out.m15Need = out.m15.filter(x => x[2]).length;
  out.verdict = okAll ? 'SIAP ENTRY' : !aligned ? `H1 BELUM SEARAH ${dir}` : !fresh ? 'MENUNGGU CROSS BARU' : P.patternAdaptive && !trending && !patOk ? 'RANGING: BUTUH POLA' : 'BELUM LENGKAP';
  return out;
}
const liveCapable = id => !!(PROFILES[id] && STRAT[PROFILES[id].entry] && !PROFILES[id].noLive);
function stepMacd(st, id, P, cfg, sym, g, v, specs, asset, vh = [], v5 = null) {
  if (P.symbols && !P.symbols.includes(sym)) return;
  if (P.excludeSymbols && P.excludeSymbols.includes(sym)) return;
  if (!vh || vh.length < 60 || v.length < 60) return;
  if ((P.triggerTf === 'm5' || P.unit === 'm5' || P.crossGate === 'm5' || (P.filterTf || []).includes('m5')) && (!v5 || v5.length < 60)) return;
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  st.open[id] = st.open[id] || []; st.macdReg = st.macdReg || {};
  const h4 = core.resampleAlt(vh, 4); if (h4.length < 35) return;
  const m30 = core.resampleAlt(v, 2), m5 = v5;
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT), risk = Math.abs(p.entry - p.sl0);
    for (const c of news) {
      p.bars++;
      p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry);
      if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; if (p.part && (res === 'BE' || res === 'SL')) res = 'PARSIAL-' + res; px = p.sl; break; }
      if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
      const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
      p.mfe = Math.max(p.mfe || 0, fav);
      if (P.beR > 0 && !p.be && fav >= P.beR * risk) { p.sl = p.entry; p.be = true; }
      // ambil untung sebagian (varian AI, paper saja): tutup P.partial.frac posisi di +at R; SL dicek lebih dulu pada candle yang sama (konservatif); be=true -> sisa dilindungi BE mulai candle berikutnya
      if (P.partial && !p.part && fav >= P.partial.at * risk) { p.part = P.partial.frac; p.partAt = P.partial.at; if (P.partial.be && !p.be) { p.sl = p.entry; p.be = true; } }
      if (P.trail > 0 && p.atr && fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? c.h - P.trail * p.atr : c.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      if (P.timeStop && p.bars >= P.timeStop.bars && fav < P.timeStop.minR * risk) { res = 'TIMESTOP'; px = c.c; break; }
    }
    p.lastT = lastT;
    if (!res && P.exit === 'macdx') { const m = macdReg(tfBarsOf(P.triggerTf, v, vh, h4, m30, m5), P.macdFast, P.macdSlow, P.macdSig); if (m && ((b > 0 && !m.bull) || (b < 0 && m.bull))) { res = 'MACDX'; px = price; } }
    else if (!res && P.exit === 'crossx') { const cx = crossReg(tfBarsOf(P.crossGate || P.triggerTf, v, vh, h4, m30, m5), P.crossFast, P.crossSlow); if (cx && ((b > 0 && !cx.golden) || (b < 0 && cx.golden))) { res = 'CROSSX'; px = price; } }
    if (res) { const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`); }
  }
  if (st.open[id].some(o => o.s === sym)) return;
  const mTrig = P.mode === 'golden' ? null : macdReg(tfBarsOf(P.triggerTf, v, vh, h4, m30, m5), P.macdFast, P.macdSlow, P.macdSig);
  const cxTrig = P.mode === 'golden' ? crossReg(tfBarsOf(P.triggerTf, v, vh, h4, m30, m5), P.crossFast, P.crossSlow) : null;
  const curBull = P.mode === 'golden' ? (cxTrig && cxTrig.golden) : (mTrig && mTrig.bull);
  if (curBull == null) return;
  const stateKey = key + '|' + P.triggerTf + '|' + P.mode;
  const prevBull = st.macdReg[stateKey];
  st.macdReg[stateKey] = curBull;
  if (prevBull === undefined || prevBull === curBull) return; // baru pertama kali dihitung, atau belum ada perubahan arah -> bukan sinyal baru
  const dir = curBull ? 'BUY' : 'SELL', why = m => ev(st, id, `${sym} ${dir} dilewati: ${m}`);
  for (const ftf of (P.filterTf || [])) {
    const mf = macdReg(tfBarsOf(ftf, v, vh, h4, m30, m5), P.macdFast, P.macdSlow, P.macdSig);
    if (!mf) { why(`data MACD ${ftf.toUpperCase()} belum cukup`); return; }
    if ((dir === 'BUY' && !mf.bull) || (dir === 'SELL' && mf.bull)) { why(`MACD ${ftf.toUpperCase()} belum searah (filter tren)`); return; }
  }
  if (P.crossGate) {
    const cx = crossReg(tfBarsOf(P.crossGate, v, vh, h4, m30, m5), P.crossFast, P.crossSlow);
    if (!cx) { why('data golden/death cross belum cukup'); return; }
    if ((dir === 'BUY' && !cx.golden) || (dir === 'SELL' && cx.golden)) { why(`belum ${dir === 'BUY' ? 'golden' : 'death'} cross di ${P.crossGate.toUpperCase()}`); return; }
  }
  const Aref = P.unit === 'h4' ? core.atr(h4) : P.unit === 'm30' ? core.atr(m30) : P.unit === 'm5' ? core.atr(m5) : P.unit === 'm15' ? core.atr(v) : core.atr(vh);
  if (!(Aref > 0)) return;
  const unit = P.riskAtr * Aref, spr = sprOf(specs, sym);
  if (spr && P.sprMaxR > 0 && spr / unit > P.sprMaxR) { why('spread melebihi batas'); return; }
  // filter hasil studi riwayat (varian AI): syarat M15/H1 saat sinyal dan batas biaya (spread/SL)
  const mNow = g.m ? g.m.ok : null, hNow = g.h ? g.h.ok : null;
  if (P.minM && !(mNow != null && mNow >= P.minM)) { why(`syarat M15 ${mNow}/7 di bawah ${P.minM}`); return; }
  if (P.hRange && !(hNow != null && hNow >= P.hRange[0] && hNow <= P.hRange[1])) { why(`syarat H1 ${hNow}/8 di luar ${P.hRange[0]}-${P.hRange[1]}`); return; }
  const cNow = costOf(specs, sym, unit, cfg.costR); if (P.costMaxR > 0 && cNow > P.costMaxR) { why(`biaya ${cNow}R melebihi batas ${P.costMaxR}R`); return; }
  if (P.patternGate && !patternOk(tfBarsOf(P.triggerTf, v, vh, h4, m30, m5), dir, P.patternWin || 3)) { why(`belum ada pola candlestick ${dir === 'BUY' ? 'bullish' : 'bearish'} di ${P.triggerTf.toUpperCase()} (filter tambahan)`); return; }
  if (P.patternAdaptive) { // "profesional trader menyesuaikan kondisi": tren kuat (ADX tinggi) -> percaya MACD saja; ranging -> wajib pola candlestick
    const padx = P.patternAdaptive, adxBars = tfBarsOf(padx.tf || 'h1', v, vh, h4, m30, m5), adxv = adxOf(adxBars.slice(0, -1), 14), trending = adxv != null && adxv >= (padx.adxMin || 20);
    if (!trending && !patternOk(tfBarsOf(P.triggerTf, v, vh, h4, m30, m5), dir, P.patternWin || 3)) { why(`pasar ranging (ADX ${adxv != null ? adxv.toFixed(1) : '–'} < ${padx.adxMin || 20}) dan belum ada pola candlestick pendukung`); return; }
  }
  // Varian AI Adaptif (MACD+Candle+Volume): konfirmasi partisipasi pasar pakai rasio volume tick nyata (atau estimasi bila broker tak kirim tick volume -- lihat volRatio).
  // Opsional (P.volMin tidak diset = 0 = tidak aktif, tidak mengubah 1350+ varian lama).
  if (P.volMin > 0) {
    const volBars = tfBarsOf(P.triggerTf, v, vh, h4, m30, m5), vr = (volBars && volBars.length > 20) ? volRatio(volBars, volBars.length - 1) : null;
    if (!vr || !(vr.r >= P.volMin)) { why(`volume ${vr ? vr.r.toFixed(2) : '–'}x < ${P.volMin}x di ${P.triggerTf.toUpperCase()} (partisipasi pasar lemah${vr && !vr.real ? ', estimasi' : ''})`); return; }
  }
  if (P.h1OkRange && !(hNow != null && hNow >= P.h1OkRange[0] && hNow <= P.h1OkRange[1])) { why(`h1_ok ${hNow} di luar rentang ${P.h1OkRange[0]}-${P.h1OkRange[1]} (filter perbaikan WR)`); return; }
  if (P.m15OkRange && !(mNow != null && mNow >= P.m15OkRange[0] && mNow <= P.m15OkRange[1])) { why(`m15_ok ${mNow} di luar rentang ${P.m15OkRange[0]}-${P.m15OkRange[1]} (filter perbaikan WR)`); return; }
  // "Kondisi bagus" untuk golden/death cross (dan MACD cross): pasar harus benar2 trending (ADX tinggi) DAN jarak MA cepat/lambat cukup lebar saat cross (bukan cross tipis di tengah choppy) --
  // dua hal ini yang biasanya absen saat cross murni kena SL lalu harga "loncat" ke arah yang benar setelahnya (whipsaw klasik indikator lagging di pasar ranging).
  if (P.adxMin > 0) { const adxBars = tfBarsOf(P.adxTf || P.triggerTf, v, vh, h4, m30, m5), adxv = adxOf((adxBars || []).slice(0, -1), 14); if (adxv == null || adxv < P.adxMin) { why(`ADX ${adxv != null ? adxv.toFixed(1) : '–'} < ${P.adxMin} di ${(P.adxTf || P.triggerTf).toUpperCase()} (kondisi belum trending, rawan whipsaw)`); return; } }
  if (P.crossSepMin > 0 && cxTrig) { const Atmp = core.atr(tfBarsOf(P.triggerTf, v, vh, h4, m30, m5)); if (!(Atmp > 0) || Math.abs(cxTrig.fast - cxTrig.slow) < P.crossSepMin * Atmp) { why(`jarak MA cepat/lambat cuma ${Atmp > 0 ? (Math.abs(cxTrig.fast - cxTrig.slow) / Atmp).toFixed(2) : '–'}x ATR (< ${P.crossSepMin}x) -- cross tipis, rawan whipsaw`); return; } }
  const buy = dir === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(d) : null;
  st.open[id].push({ s: sym, a: asset, dir, entry: price, sl: sl0, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h ? g.h.ok : null, mOk: g.m ? g.m.ok : null, be: false, atr: Aref, hard: true, sig: P.mode === 'golden' ? (buy ? 'golden-cross' : 'death-cross') : 'macd-cross' });
  ev(st, id, `${sym} ${dir} masuk (${P.mode === 'golden' ? (buy ? 'GOLDEN CROSS' : 'DEATH CROSS') : 'MACD cross'} ${P.triggerTf.toUpperCase()}) @${price} SL ${sl0}${tp0 != null ? ' TP ' + tp0 : ''}`);
}
const STRAT = { flip: stepFlip, trend: stepTrend, mtf: stepMtf, adapt: stepAdapt, macd: stepMacd }; // jenis entry yang dipakai varian eksperimen (pembukuan sama)
// ---------- statistik ----------
function wilsonLow(w, n) { if (!n) return 0; const z = 1.96, p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), a = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return Math.max(0, (c - a) / d); }
function stats(tr, minN = 30) {
  const n = tr.length; if (!n) return { n: 0, verdict: 'belum ada trade' };
  const w = tr.filter(x => x.R > 0).length, l = tr.filter(x => x.R <= 0).length, sw = tr.filter(x => x.R > 0).reduce((a, b) => a + b.R, 0), sl = -tr.filter(x => x.R <= 0).reduce((a, b) => a + b.R, 0);
  let eq = 0, pk = 0, dd = 0; [...tr].reverse().forEach(x => { eq += x.R; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); });
  const tot = tr.reduce((a, b) => a + b.R, 0), exp = tot / n, pf = sl > 0 ? sw / sl : (sw > 0 ? 99 : 0), lo = wilsonLow(w, n);
  const res = {}; tr.forEach(x => { res[x.res] = (res[x.res] || 0) + 1; });
  const SES = { asia: [0, 7], london: [7, 13], ny: [13, 20], malam: [20, 24] }, ses = {};
  for (const [k, [a, b]] of Object.entries(SES)) { const q = tr.filter(x => x.hour != null && x.hour >= a && x.hour < b); if (q.length) ses[k] = { n: q.length, wr: Math.round(q.filter(x => x.R > 0).length / q.length * 100), R: +q.reduce((s, x) => s + x.R, 0).toFixed(1) }; }
  const r20 = tr.slice(0, 20), wr20 = r20.length ? Math.round(r20.filter(x => x.R > 0).length / r20.length * 100) : null;
  const pr = tr.filter(x => x.pct != null), avg = a => (a.length ? +(a.reduce((s, x) => s + x.pct, 0) / a.length).toFixed(3) : null);
  const avgPct = avg(pr), avgWinPct = avg(pr.filter(x => x.pct > 0)), avgLossPct = avg(pr.filter(x => x.pct <= 0)), totPct = pr.length ? +pr.reduce((s, x) => s + x.pct, 0).toFixed(2) : null;
  const bySym = {}; tr.forEach(x => { const o = bySym[x.s] = bySym[x.s] || { n: 0, w: 0, R: 0 }; o.n++; if (x.R > 0) o.w++; o.R += x.R; }); Object.values(bySym).forEach(o => { o.wr = Math.round(o.w / o.n * 100); o.R = +o.R.toFixed(1); });
  const byDir = {}; for (const dname of ['BUY', 'SELL']) { const q = tr.filter(x => x.dir === dname); if (q.length) byDir[dname] = { n: q.length, wr: Math.round(q.filter(x => x.R > 0).length / q.length * 100), exp: +(q.reduce((s, x) => s + x.R, 0) / q.length).toFixed(2), R: +q.reduce((s, x) => s + x.R, 0).toFixed(1) }; }
  const sy = new Set(tr.map(x => x.s)).size, mean = a => (a.length ? a.reduce((s, x) => s + x.R, 0) / a.length : 0), hf = Math.floor(n / 2), expNew = mean(tr.slice(0, hf)), expOld = mean(tr.slice(hf));
  let verdict;
  if (n < minN) verdict = `data kurang (${n}/${minN})`;
  else if (exp > 0) {
    // Dengan banyak plan diuji bersamaan, ada yang tampak bagus hanya karena kebetulan. Karena itu 'layak' wajib: PF, batas bawah WR, minimal 3 simbol, dan positif di kedua paruh periode.
    const why = []; if (pf < 1.2) why.push('PF rendah'); if (lo < 0.35) why.push('WR belum meyakinkan'); if (sy < 3) why.push(`baru ${sy} simbol`); if (!(expNew > 0 && expOld > 0)) why.push('tidak konsisten antar-paruh');
    verdict = why.length ? 'positif, belum teruji: ' + why.join(', ') : 'layak dilanjutkan';
  } else verdict = 'belum layak';
  // Peluang edge nyata: bootstrap deterministik atas R tiap trade. pPos = % resampling dengan rata-rata R > 0; ci = rentang 95% rata-rata R.
  let pPos = null, ciLo = null, ciHi = null;
  if (n >= 5) {
    const rs = tr.map(x => x.R); let sd = ((n * 2654435761) ^ Math.round(tot * 1000)) >>> 0; const rnd = () => (sd = (sd * 1664525 + 1013904223) >>> 0) / 4294967296, B = 400, ms = []; let ps = 0;
    for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < n; i++) s += rs[Math.floor(rnd() * n)]; ms.push(s / n); if (s > 0) ps++; }
    ms.sort((a, c) => a - c); pPos = Math.round(ps / B * 100); ciLo = +ms[Math.floor(0.025 * B)].toFixed(2); ciHi = +ms[Math.floor(0.975 * B)].toFixed(2);
  }
  const mfeA = tr.filter(x => x.mfe != null), avgMfe = mfeA.length ? +(mfeA.reduce((s, x) => s + x.mfe, 0) / mfeA.length).toFixed(2) : null;
  return { byDir, pPos, ciLo, ciHi, avgMfe, n, w, l, wr: Math.round(w / n * 100), wrLow: Math.round(lo * 100), exp: +exp.toFixed(2), pf: +pf.toFixed(2), dd: +dd.toFixed(1), tot: +tot.toFixed(1), res, ses, wr20, sy, avgPct, avgWinPct, avgLossPct, totPct, bySym, verdict };
}

// Baseline dari Control Tower (hanya dibaca): H1 plan dan M15 yang sedang berjalan, R dikurangi biaya yang sama.
function baseline(tst, costR) {
  const h = (tst.history || []).map(x => ({ ...x, R: +((+x.R || 0) - costR).toFixed(2), hour: hourOf(x.bar) }));
  const by = f => h.filter(f);
  return { h1: by(x => (x.kind || 'H1') === 'H1'), m15: by(x => x.kind === 'M15' || x.kind === 'KONF') };
}

async function summary(store, tstore, mt5, owner) {
  const cfg = await getCfg(store), st = await getState(store), tst = await tower.getState(tstore, await tower.getCfg(tstore)), b = baseline(tst, cfg.costR);
  const rows = [
    { id: 'base_h1', name: 'H1 plan (Control Tower, real-paper)', base: true, ...stats(b.h1) },
    { id: 'base_m15', name: 'M15 di Control Tower sekarang', base: true, ...stats(b.m15) }
  ];
  for (const [id, P] of Object.entries(cfg.profiles)) rows.push({ id, name: P.name, desc: P.desc, on: P.on, params: { fam: P.fam, weak: P.weak, early: P.early, strMin: P.strMin, erMin: P.erMin, trail: P.trail, trailAt: P.trailAt, riskAtr: P.riskAtr, hardSl: P.hardSl, trendFilter: P.trendFilter, entry: P.entry, sig: P.sig, hMin: P.hMin, mMin: P.mMin, exit: P.exit, tpR: P.tpR, beR: P.beR, room: P.room, sess: P.sess, cool: P.cool, reject: P.reject, aiBase: P.aiBase, aiT: P.aiT, aiLabel: P.aiLabel, aiGrp: P.aiGrp, noLive: P.noLive, minM: P.minM, hRange: P.hRange, costMaxR: P.costMaxR, partial: P.partial }, open: (st.open[id] || []).length, pend: (st.pend[id] || []).length, ...stats(st.trades[id] || []) });
  // kurva R kumulatif (lama -> baru, maks 200 trade terakhir) untuk proyeksi modal di dashboard
  for (const r of rows) if (r.params && STRAT[r.params.entry]) { const f = (st.trades[r.id] || []).filter(t => t.tOpen >= (st.fwd || Infinity)); r.fwd = { n: f.length, tot: +f.reduce((a, b) => a + b.R, 0).toFixed(2), wr: f.length ? Math.round(f.filter(x => x.R > 0).length / f.length * 100) : null }; }
  for (const r of rows) if (r.params && STRAT[r.params.entry]) { let c = 0; r.curve = [...(st.trades[r.id] || [])].reverse().map(t => +(c += t.R).toFixed(2)); }
  const rep = mt5 ? ((await mt5.get('account_report', { type: 'json' }).catch(() => null)) || {}) : {}, specsOut = (rep.specs || []).map(x => ({ s: x.s, vmin: x.vmin, pu: x.pu, spr: x.spr }));
  const openPos = {}; for (const [id, P] of Object.entries(cfg.profiles)) if (STRAT[P.entry]) openPos[id] = (st.open[id] || []).map(p => { const px = (st.last[p.s] || {}).price; return { s: p.s, dir: p.dir, entry: p.entry, since: p.t0, price: px != null ? px : null, pct: px ? +(sgn(p.dir) * (px - p.entry) / p.entry * 100).toFixed(2) : null }; });
  const pending = []; for (const [id, P] of Object.entries(cfg.profiles)) for (const q of (st.pend[id] || [])) { const px = (st.last[q.s] || {}).price; pending.push({ plan: P.name, s: q.s, dir: q.dir, entry: q.entry, sl: q.sl, tp: q.tp, bars: q.bars, price: px != null ? px : null, distPct: px ? +(Math.abs(px - q.entry) / px * 100).toFixed(2) : null }); }
  let liveX = {};
  if (owner) {
    const ack = mt5 ? await mt5.get('lablive_log', { type: 'json' }).catch(() => null) : null, qn = mt5 ? await liveq.count(mt5).catch(() => 0) : 0, L = cfg.live;
    liveX = { live: L, liveLog: (st.liveLog || []).slice(0, 25), liveAck: (Array.isArray(ack) ? ack : []).slice(0, 25), liveQueue: qn, liveGate: L.id && st.trades ? livelab.gate(st.trades[L.id], stats) : null,
      liveAcc: rep.receivedAt ? { equity: rep.equity, currency: rep.currency, active: rep.active || 0, positions: (rep.positions || []).map(p => ({ s: p.s, side: p.side, px: p.px, sl: p.sl })), tradeMode: rep.tradeMode, age: Math.round((Date.now() - rep.receivedAt) / 1000) } : null,
      liveEnv: { auto: process.env.AUTO_TRADE_ENABLED === 'true', orders: process.env.MT5_ORDERS_ENABLED === 'true', allowLive: process.env.MT5_ALLOW_LIVE === 'true' } };
  }
  return { ...liveX, fwd: st.fwd || null, specs: specsOut, cfg, since: st.since, lastRun: st.lastRun, symbols: st.last, skip: st.skip || {}, pending, rows, log: st.log.slice(0, 30), openPos, recent: Object.fromEntries(Object.keys(cfg.profiles).map(id => [id, (st.trades[id] || []).slice(0, 12)])) };
}

// ---------- pemindaian ----------
const defaultLoader = async (store, sym, tcfg, labCfg = {}) => {
  const ivs = [tcfg.ltf, tcfg.htf], src = await core.pickSource(sym, ivs);
  // Lab hanya memakai data Exness (bila EA dipakai) agar zona dan plan tidak berganti-ganti antara dua feed harga, dan agar kuota Twelve Data tidak terpakai.
  if (labCfg.onlyExness !== false && (process.env.DATA_SOURCE || 'twelve') !== 'twelve' && src !== 'exness') {
    const e = new Error('dilewati: data Exness belum siap (' + ((await core.sourceWhy(sym, ivs)) || 'tidak diketahui') + ')'); e.skip = true; throw e;
  }
  const v = (await core.candles(sym, tcfg.ltf, 100, 50000, src)).slice(0, -1), vh = await tower.htfData(store, sym, tcfg.htf, src);
  // M5 asli hanya diambil kalau ada varian aktif yang memang memakai M5 (hindari panggilan API tambahan untuk yang tidak perlu)
  const needM5 = Object.values(labCfg.profiles || {}).some(p => p && p.on && (['triggerTf', 'unit', 'crossGate'].some(k => p[k] === 'm5') || (Array.isArray(p.filterTf) && p.filterTf.includes('m5'))));
  let v5 = null;
  if (needM5) { try { v5 = (await core.candles(sym, '5min', 100, 50000, src)).slice(0, -1); } catch (e) { v5 = null; } }
  return { v, vh, v5, src };
};
async function runLab(store, tstore, mt5, manual, loader = defaultLoader, accCtx) {
  const lk = await store.get('run_lock', { type: 'json' }).catch(() => null);
  if (lk && Date.now() - lk.t < 100000) return { skipped: true };
  await store.setJSON('run_lock', { t: Date.now() }).catch(() => null);
  try {
    const cfg = await getCfg(store), tcfg = await tower.getCfg(tstore);
    if (!cfg.enabled || (!tcfg.enabled && !manual)) return { skipped: 'nonaktif' };
    core.setStore(tstore); // arahkan core ke penyimpanan data EA (px_*); tanpa ini pickSource selalu memilih Twelve Data
    const st = await getState(store); if (!st.fwd) st.fwd = Date.now(); // penanda awal uji maju bersih (varian baru dipilih setelah melihat data sebelum ini)
    const acc = mt5 ? await mt5.get('account_report', { type: 'json' }).catch(() => null) : null;
    let specs = acc ? acc.specs : null;
    // konteks eksekusi real untuk varian live (satu kali per putaran)
    const L = cfg.live, liveOn = !!(L.on && L.id && cfg.profiles[L.id] && !!STRAT[cfg.profiles[L.id].entry]);
    const ta = tcfg.auto || {}, lctx = { far: +process.env.G62_TP_FAR_R || 10, opens: 0, kill: false, lossPct: 0, maxLoss: ta.maxDailyLossPct || 25, conflict: !!(ta.enabled && ta.dryRun === false && (ta.method || 'plan') !== 'lab') }; // conflict: order otomatis lama masih LIVE
    if (liveOn && mt5 && !L.dryRun) {
      const kl = await mt5.get('auto_kill', { type: 'json' }).catch(() => null), day = await mt5.get('auto_day', { type: 'json' }).catch(() => null), today = new Date().toISOString().slice(0, 10);
      lctx.kill = !!((tcfg.auto || {}).kill || (kl && kl.on));
      const d0 = day && day.d === today ? day.equity : (acc && acc.equity); lctx.lossPct = d0 > 0 && acc ? (d0 - acc.equity) / d0 * 100 : 0;
    }
    // Daftar tujuan eksekusi: akun tunggal lama (cfg.live) + semua akun terdaftar yang modenya dry/live. Keputusan masuk/keluar varian dihitung SEKALI lalu diteruskan ke tiap akun
    // dengan konfigurasi, ukuran lot, batas rugi harian, kill switch, dan antreannya sendiri.
    const targets = [];
    if (liveOn && mt5) targets.push({ name: 'utama', L, mt5, acc, ctx: lctx, specs });
    if (accCtx && accCtx.regStore && accCtx.mk) {
      const reg = await accounts.load(accCtx.regStore);
      for (const [login, a] of Object.entries(reg.accounts)) {
        if (a.mode === 'off' || !liveCapable(a.id)) continue;
        try {
          const m = accCtx.mk(accounts.storeName(login)), ar = await m.get('account_report', { type: 'json' }).catch(() => null), La = accounts.toLive(a, login);
          const c = { far: lctx.far, opens: 0, kill: !!(tcfg.auto || {}).kill, lossPct: 0, maxLoss: a.maxLossPct || 3, conflict: false };
          if (!La.dryRun) { const kl = await m.get('auto_kill', { type: 'json' }).catch(() => null), day = await m.get('auto_day', { type: 'json' }).catch(() => null), today = new Date().toISOString().slice(0, 10); c.kill = c.kill || !!(kl && kl.on); const d0 = day && day.d === today ? day.equity : (ar && ar.equity); c.lossPct = d0 > 0 && ar ? (d0 - ar.equity) / d0 * 100 : 0; }
          targets.push({ name: login, L: La, mt5: m, acc: ar, ctx: c, specs: ar ? ar.specs : null });
        } catch (e) { livelab.lg(st, 'ERR', `akun ${login}: ${String(e.message).slice(0, 100)}`); }
      }
    }
    if (!specs) { const t = targets.find(x => x.specs); if (t) specs = t.specs; }
    const liveIds = new Set(targets.map(t => t.L.id));
    const syms = (Array.isArray(tcfg.symbols) ? tcfg.symbols : []).filter((it, i, a) => it && it.s && a.findIndex(x => x && String(x.s).toUpperCase().replace(/[^A-Z0-9]/g, '') === String(it.s).toUpperCase().replace(/[^A-Z0-9]/g, '')) === i).slice(0, 6);
    for (const it of syms) {
      const sym = it.s, asset = tower.assetOf(sym, it.a);
      if (!tower.marketOpen(asset)) continue;
      try {
        const { v, vh, v5, src } = await loader(tstore, sym, tcfg, cfg), lastT = v[v.length - 1].t;
        if ((st.last[sym] || {}).t === lastT) continue; // belum ada candle M15 baru
        const g = core.god(vh, v, tcfg.rr, { h: tcfg.htf, l: tcfg.ltf, m15Min: 1 });
        for (const [id, P] of Object.entries(cfg.profiles)) {
          const isLive = liveIds.has(id); // varian yang diikuti akun live/dry selalu dijalankan walau tombol 'on' lab-nya mati
          if (!(P.on || isLive)) continue;
          if (!STRAT[P.entry]) { stepProfile(st, id, P, cfg, sym, g, v, specs, asset, vh); continue; }
          const stepFn = STRAT[P.entry];
          const before = isLive ? livelab.snap(st, id, sym) : null, t0 = isLive ? (st.trades[id] || [])[0] : null;
          stepFn(st, id, P, cfg, sym, g, v, specs, asset, vh, v5);
          if (isLive) {
            const after = livelab.snap(st, id, sym), openPos = (st.open[id] || []).find(o => o.s === sym), tradeNew = (st.trades[id] || [])[0] !== t0 ? (st.trades[id] || [])[0] : null;
            for (const t of targets.filter(x => x.L.id === id)) {
              try { await livelab.handle({ st, L: t.L, id, P, sym, before, after, openPos, tradeNew, price: v[v.length - 1].c, lastT, specs: t.specs || specs, acc: t.acc, mt5: t.mt5, tcfg, ctx: t.ctx, exName: core.exName, stats }); }
              catch (e) { livelab.lg(st, 'ERR', `${t.L.tag ? '[' + t.L.tag + '] ' : ''}${sym}: ${String(e.message).slice(0, 100)}`); }
            }
          }
        }
        st.last[sym] = { t: lastT, status: g.status, hOk: g.h.ok, mOk: g.m.ok, price: v[v.length - 1].c, dir: g.dir, atr: +core.atr(v).toFixed(8), atrH1: vh && vh.length > 20 ? +core.atr(vh.slice(0, -1)).toFixed(8) : null, atrH4: vh && vh.length > 70 ? +core.atr(core.resampleAlt(vh.slice(0, -1), 4)).toFixed(8) : null, src: src || null, vol: v.slice(-21).every(x => x.vol > 0) ? 'tick' : 'proxy', at: Date.now() };
        if (st.skip) delete st.skip[sym];
      } catch (e) {
        if (e.skip) { st.skip = st.skip || {}; if (st.skip[sym] !== e.message) { st.skip[sym] = e.message; ev(st, 'SKIP', `${sym} ${e.message}`.slice(0, 140)); } }
        else ev(st, 'ERR', `${sym}: ${String(e.message).slice(0, 80)}`);
      }
    }
    st.lastRun = Date.now(); await store.setJSON('state', st);
    return { ok: true };
  } finally { await store.setJSON('run_lock', { t: 0 }).catch(() => null); }
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, +x));
// Simpan konfigurasi (daftar putih; hanya parameter yang aman).
async function setConfig(store, body, mt5) {
  const cur = (await store.get('config', { type: 'json' }).catch(() => null)) || {}, nx = { ...cur, profiles: { ...(cur.profiles || {}) } };
  if (typeof body.enabled === 'boolean') nx.enabled = body.enabled;
  if (isFinite(body.costR)) nx.costR = clamp(body.costR, 0, 1);
  if (typeof body.onlyExness === 'boolean') nx.onlyExness = body.onlyExness;
  if (body.live && typeof body.live === 'object') {
    const x = body.live, Lc = { ...livelab.LIVE_DEF, ...(cur.live || {}) };
    if (typeof x.on === 'boolean') Lc.on = x.on;
    if (typeof x.dryRun === 'boolean') Lc.dryRun = x.dryRun;
    if (typeof x.skipGate === 'boolean') Lc.skipGate = x.skipGate;
    if (typeof x.strictGate === 'boolean') Lc.strictGate = x.strictGate; // true = tahan order LIVE bila varian belum lolos syarat data (opsional)
    if (isFinite(x.modal)) Lc.modal = Math.max(0, Math.round(x.modal));
    if (isFinite(x.riskPct)) Lc.riskPct = clamp(x.riskPct, 0.1, 10);
    if (['pct', 'sl'].includes(x.lotMode)) Lc.lotMode = x.lotMode;
    if (isFinite(x.maxSlCostPct)) Lc.maxSlCostPct = clamp(x.maxSlCostPct, 1, 50);
    if (isFinite(x.maxActive)) Lc.maxActive = Math.round(clamp(x.maxActive, 1, 6));
    if (typeof x.id === 'string' && x.id !== Lc.id) {
      if (x.id !== '' && !(PROFILES[x.id] && STRAT[PROFILES[x.id].entry])) throw new Error('Varian tidak dikenal untuk eksekusi.');
      if (x.id !== '' && PROFILES[x.id].noLive) throw new Error('Varian ini hanya untuk paper: ambil untung sebagian belum bisa dikirim ke MT5.');
      const rep = mt5 ? await mt5.get('account_report', { type: 'json' }).catch(() => null) : null;
      if (Lc.id && rep && (rep.positions || []).length) throw new Error('Masih ada posisi real terbuka (' + rep.positions.map(p => p.s).join(', ') + '). Tutup posisi itu (atau tunggu kena SL/TP) sebelum mengganti varian: posisi dari varian lama tidak akan dikelola varian baru.');
      Lc.id = x.id;
    }
    if (Lc.on && !Lc.id) Lc.on = false;
    nx.live = Lc;
  }
  for (const [id, x] of Object.entries(body.profiles || {})) {
    if (!PROFILES[id] || !x || typeof x !== 'object') continue; const p = nx.profiles[id] = { ...(nx.profiles[id] || {}) };
    if (typeof x.on === 'boolean') p.on = x.on;
    if (['market', 'limit'].includes(x.entry) && !['sig', 'flip', 'trend', 'mtf', 'adapt'].includes(PROFILES[id].entry)) p.entry = x.entry;
    if (isFinite(x.riskAtr)) p.riskAtr = clamp(x.riskAtr, 1, 6);
    if (typeof x.hardSl === 'boolean') p.hardSl = x.hardSl;
    if (typeof x.trendFilter === 'boolean') p.trendFilter = x.trendFilter;
    if (isFinite(x.volX)) p.volX = clamp(x.volX, 1.1, 5);
    if (isFinite(x.trail)) p.trail = clamp(x.trail, 0, 5);
    if (isFinite(x.trailAt)) p.trailAt = clamp(x.trailAt, 0, 3);
    if (['g62', 'tp'].includes(x.exit)) p.exit = x.exit;
    if (isFinite(x.hMin)) p.hMin = Math.round(clamp(x.hMin, 3, 8));
    if (isFinite(x.mMin)) p.mMin = Math.round(clamp(x.mMin, 0, 7));
    if (isFinite(x.tpR)) p.tpR = clamp(x.tpR, 1, 5);
    if (isFinite(x.beR)) p.beR = clamp(x.beR, 0, 3);
    if (isFinite(x.cool)) p.cool = Math.round(clamp(x.cool, 0, 96));
    if (typeof x.room === 'boolean') p.room = x.room;
    if (typeof x.reject === 'boolean') p.reject = x.reject;
    if (x.sess === null) p.sess = null; else if (Array.isArray(x.sess) && x.sess.length === 2 && x.sess.every(isFinite)) p.sess = [Math.round(clamp(x.sess[0], 0, 24)), Math.round(clamp(x.sess[1], 0, 24))];
  }
  await store.setJSON('config', nx);
}
const reset = store => store.setJSON('state', fresh());

// History trade satu varian (maks 200 terbaru) untuk tampilan rinci dan unduh CSV.
async function history(store, id) {
  const cfg = await getCfg(store), st = await getState(store), P = cfg.profiles[id]; if (!P) return { id, error: 'varian tidak dikenal' };
  return { id, name: P.name, desc: P.desc, fwd: st.fwd || null, open: (st.open[id] || []).map(p => ({ s: p.s, dir: p.dir, entry: p.entry, sl: p.sl, tp: p.tp, since: p.t0, price: (st.last[p.s] || {}).price != null ? (st.last[p.s] || {}).price : null })), trades: (st.trades[id] || []).slice(0, 200) };
}
module.exports = { history, PROFILES, getCfg, getState, runLab, summary, setConfig, reset, stepProfile, stepFlip, stepTrend, stepMtf, stepAdapt, stepMacd, evalMacd, stats, fresh, costOf, liveCapable, candlePatterns, patternOk };
