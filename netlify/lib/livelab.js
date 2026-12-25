'use strict';
// Eksekusi real yang MENGIKUTI satu varian God62 Baru dari M15 Lab. Lab tetap sumber keputusan (masuk, geser SL, keluar);
// modul ini hanya menerjemahkan keputusan itu menjadi perintah EA (OPEN market, MODIFY SL, CLOSE) dengan semua pengaman real.
const liveq = require('./liveq');
const LIVE_DEF = { on: false, dryRun: true, id: '', modal: 0, riskPct: 1, lotMode: 'pct', maxSlCostPct: 30, maxActive: 2, skipGate: true, strictGate: false };
const MIN_RR_EA = 1.2;          // sama dengan MinRiskReward di EA: TP lebih dekat dari ini ditolak EA
const rp = n => (n < 0 ? '-' : '') + 'Rp' + String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const snap = (st, id, sym) => { const p = (st.open[id] || []).find(o => o.s === sym); return p ? { dir: p.dir, sl: p.sl, tOpen: p.tOpen } : null; };
const lg = (st, k, m) => { st.liveLog = st.liveLog || []; st.liveLog.unshift({ t: Date.now(), k, m }); if (st.liveLog.length > 60) st.liveLog.length = 60; };
const cid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

// Syarat data sebelum boleh LIVE (tidak berlaku di dry-run, atau bila pemilik mencentang "lewati syarat data").
function gate(trades, stats) {
  const n = (trades || []).length, S = n ? stats(trades, 30) : {}, ok = n >= 30 && S.exp > 0 && (S.pPos || 0) >= 90;
  return { ok, n, exp: S.exp != null ? S.exp : null, pPos: S.pPos != null ? S.pPos : null, why: ok ? '' : `butuh >= 30 trade, rata-rata R > 0, dan P(edge) >= 90% (sekarang ${n} trade, exp ${S.exp != null ? S.exp : '-'}R, P(edge) ${S.pPos != null ? S.pPos + '%' : '-'})` };
}
// Ukuran risiko. base = modal yang dialokasikan (0 = seluruh ekuitas), tidak pernah melebihi ekuitas.
function sizing(L, acc, sp, dist) {
  const eq = +acc.equity || 0; if (!(eq > 0)) return { ok: false, msg: 'ekuitas akun belum terbaca dari EA' };
  const base = L.modal > 0 ? Math.min(L.modal, eq) : eq;
  if (L.lotMode === 'sl') {
    if (!sp || !(sp.pu > 0) || !(sp.vmin > 0)) return { ok: false, msg: 'spesifikasi lot simbol ini belum dilaporkan EA' };
    const cost = dist * sp.pu * sp.vmin, pct = cost / base * 100, plaf = Math.min(50, Math.max(1, +L.maxSlCostPct || 30));
    if (pct > plaf) return { ok: false, msg: `biaya SL lot minimum ${rp(cost)} (${pct.toFixed(0)}% dari modal ${rp(base)}) melebihi plafon ${plaf}%; butuh modal >= ${rp(cost / (plaf / 100))}` };
    return { ok: true, slMode: true, riskPct: Math.max(0.05, +(cost / eq * 100).toFixed(2)), money: cost, note: `lot minimum, biaya SL ${rp(cost)} (${pct.toFixed(1)}% modal)` };
  }
  const money = base * L.riskPct / 100, pctEq = Math.min(10, Math.max(0.05, +(money / eq * 100).toFixed(3)));
  if (sp && sp.pu > 0 && sp.vmin > 0) {
    const minCost = dist * sp.pu * sp.vmin;
    if (minCost > money * 1.0001) {
      const capOk = sp.cap > 0 && minCost / eq * 100 <= sp.cap;
      if (!capOk) return { ok: false, msg: `lot minimum berisiko ${rp(minCost)} (${(minCost / base * 100).toFixed(1)}% modal), melebihi anggaran ${rp(money)} (${L.riskPct}%); butuh modal >= ${rp(minCost / (L.riskPct / 100))} atau pakai mode lot minimum` };
      return { ok: true, slMode: false, riskPct: pctEq, money: minCost, note: `anggaran ${rp(money)} lebih kecil dari lot minimum; EA akan memakai lot minimum (risiko aktual ${rp(minCost)})` };
    }
  }
  return { ok: true, slMode: false, riskPct: pctEq, money, note: `risiko ${L.riskPct}% x ${rp(base)} = ${rp(money)}` };
}

// Dipanggil sesudah stepFlip untuk varian live. before/after = potret posisi virtual lab; tradeNew = trade yang baru tertutup (bila ada).
async function handle(c) {
  const { st, L, id, P, sym, before, after, tradeNew, price, specs, acc, mt5, tcfg, ctx, exName } = c, symbol = exName(sym).replace(/[^A-Za-z0-9._#-]/g, '').slice(0, 24);
  const lgx = (k, m) => lg(st, k, (L.tag ? '[' + L.tag + '] ' : '') + m);
  const real = ((acc && acc.positions) || []).filter(p => p.s === symbol), dry = !!L.dryRun, tag = dry ? '[DRY] ' : '';
  // Perlindungan kirim ganda: tiap keputusan (varian, simbol, candle, jenis) hanya boleh masuk antrean sekali, walau putaran lab diulang setelah gagal menyimpan state.
  const once = async k => { if (dry) return true; const key = 'lsent_' + String(k).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 120); if (await mt5.get(key, { type: 'json' }).catch(() => null)) return false; await mt5.setJSON(key, { t: Date.now() }).catch(() => null); return true; };
  const send = async it => { if (dry) return true; if (it.side === 'MODIFY') await liveq.dropFor(mt5, symbol, ['MODIFY']); else if (it.side === 'CLOSE') await liveq.dropFor(mt5, symbol, ['MODIFY']); await liveq.enqueue(mt5, { id: cid('L'), symbol, variant: P.name, ...it }); return true; };
  // 1) posisi virtual tertutup -> samakan: tutup posisi real simbol ini bila masih ada (aman bila sudah tertutup oleh SL/TP broker)
  if (before && tradeNew) {
    if (real.length) { if (!(await once(`c_${id}_${symbol}_${c.lastT}`))) return; await send({ side: 'CLOSE', ticket: 0, sl: 0, tp: 0, expiresAt: Date.now() + 20 * 60000, note: tradeNew.res }); lgx('CLOSE', `${tag}${sym}: tutup posisi real (${tradeNew.res}, R ${tradeNew.R}) [${P.name}]`); }
    else lgx('INFO', `${tag}${sym}: posisi virtual selesai (${tradeNew.res}, R ${tradeNew.R}); tidak ada posisi real untuk ditutup`);
  }
  // 2) posisi virtual baru -> OPEN market
  if (after && (!before || before.tOpen !== after.tOpen)) {
    const pos = (c.openPos || {}), entry = Number((+price).toPrecision(9)), sl = +pos.sl0, dist = Math.abs(entry - sl), buy = after.dir === 'BUY', hold = [];
    const tp = pos.tp != null ? +pos.tp : +(buy ? entry + ctx.far * dist : entry - ctx.far * dist).toFixed(8);
    if (pos.tp != null && Math.abs(tp - entry) / (dist || 1e-9) < MIN_RR_EA) hold.push(`TP ${P.tpR}R lebih dekat dari batas EA (MinRiskReward ${MIN_RR_EA}); EA akan menolak`);
    if (!dry) {
      if (process.env.AUTO_TRADE_ENABLED !== 'true' || process.env.MT5_ORDERS_ENABLED !== 'true') hold.push('gerbang server tertutup (AUTO_TRADE_ENABLED dan MT5_ORDERS_ENABLED harus true)');
      if (ctx.kill) hold.push('kill switch aktif');
      if (ctx.conflict) hold.push('Eksekusi otomatis lama (Plan M15) masih LIVE; pilih metode varian Lab di Control Tower atau matikan agar tidak ada order ganda');
      if (!acc || acc.connected !== true || Date.now() - acc.receivedAt > 60000) hold.push('MT5 tidak terhubung atau laporan akun basi');
      else {
        if (acc.tradeMode !== 'DEMO' && process.env.MT5_ALLOW_LIVE !== 'true') hold.push('akun real belum diizinkan server (MT5_ALLOW_LIVE)');
        if (ctx.lossPct >= ctx.maxLoss) hold.push(`batas rugi harian tercapai (${ctx.lossPct.toFixed(1)}% dari ${ctx.maxLoss}%)`);
        if ((acc.active || 0) + ctx.opens >= L.maxActive) hold.push(`sudah ada ${(acc.active || 0) + ctx.opens} posisi/order aktif (maks ${L.maxActive})`);
        if (real.length) hold.push('simbol ini sudah punya posisi real');
      }
      if (L.strictGate === true) { const g = gate(st.trades[id], c.stats); if (!g.ok) hold.push('syarat data belum terpenuhi: ' + g.why); }
    }
    const sp = (specs || []).find(x => x.s === symbol);
    let sz = null;
    if (acc && acc.equity) { sz = sizing(L, acc, sp, dist); if (!sz.ok) hold.push(sz.msg); } else if (!dry) hold.push('data akun belum ada');
    const desc = `${after.dir} ${symbol} @${entry} SL ${sl} TP ${pos.tp != null ? tp : 'jauh ' + tp}`;
    if (hold.length) lgx('HOLD', `${tag}${sym}: ${desc} DITAHAN: ${hold.join('; ')} [${P.name}]`);
    else if (!(await once(`o_${id}_${symbol}_${pos.t0}`))) lgx('INFO', `${sym}: OPEN untuk candle ${pos.t0} sudah pernah dikirim; dilewati agar tidak ganda`);
    else {
      const wgt = pos.w && pos.w !== 1 ? pos.w : 1; if (sz && wgt !== 1) sz.riskPct = Math.max(0.05, +(sz.riskPct * wgt).toFixed(3));
      await send({ side: after.dir, entry, sl, tp, riskPct: sz ? sz.riskPct : 0, slMode: !!(sz && sz.slMode), mode: 'market', expiresAt: Date.now() + 4 * 60000, note: `lab ${P.name}` });
      ctx.opens++; lgx('OPEN', `${tag}${sym}: ${dry ? 'akan OPEN ' : 'OPEN dikirim ke antrean EA: '}${desc} · ${sz ? sz.note : 'tanpa data akun'} [${P.name}]`);
    }
  } else if (before && after && before.tOpen === after.tOpen && after.sl != null && before.sl !== after.sl) {
    // 3) SL virtual bergeser (impas atau trailing) -> geser SL real (hanya mengetatkan)
    if (real.length && P.hardSl) { if (!(await once(`m_${id}_${symbol}_${c.lastT}_${after.sl}`))) return; await send({ side: 'MODIFY', ticket: 0, entry: 0, sl: Number((+after.sl).toPrecision(9)), tp: 0, riskPct: 0, expiresAt: Date.now() + 20 * 60000, note: after.sl === snapEntry(c) ? 'impas' : 'trailing' }); lgx('MODIFY', `${tag}${sym}: geser SL real ke ${Number((+after.sl).toPrecision(9))} [${P.name}]`); }
  }
}
const snapEntry = c => { const p = (c.openPos || {}); return p.entry; };
module.exports = { LIVE_DEF, snap, gate, sizing, handle, lg, rp, MIN_RR_EA };
