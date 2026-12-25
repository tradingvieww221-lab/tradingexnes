import { getStore } from '@netlify/blobs';
import accounts from '../lib/accounts.js';
import lab from '../lib/lab.js';
import liveq from '../lib/liveq.js';
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
// Pemantauan dan pengaturan banyak akun MT5 dalam satu server. Hanya pemilik (APP_PASSWORD): memuat saldo/ekuitas dan bisa mengubah eksekusi real.
export default async req => {
  const pw = process.env.APP_PASSWORD;
  if (!pw || req.headers.get('x-app-key') !== pw) return J({ error: 'Password aplikasi salah atau belum dikonfigurasi' }, 401);
  const reg = getStore('mt5-accounts');
  try {
    if (req.method === 'POST') {
      const b = await req.json().catch(() => ({})), r = await accounts.load(reg), L = String(b.login || '').trim();
      if (b.action === 'save') {
        if (!r.accounts[L]) return J({ error: 'Akun belum terdaftar. Jalankan EA di akun itu agar muncul di sini.' }, 404);
        try { r.accounts[L] = accounts.clean(b.patch, r.accounts[L], lab.liveCapable); } catch (e) { return J({ error: e.message }, 400); }
        await accounts.save(reg, r);
      } else if (b.action === 'preset') { // terapkan profil risiko ke satu/beberapa akun (tanpa mengubah mode/varian)
        const pr = accounts.PRESETS[b.preset]; if (!pr) return J({ error: 'Profil tidak dikenal' }, 400);
        for (const lg of (Array.isArray(b.logins) ? b.logins : [L])) if (r.accounts[lg]) r.accounts[lg] = accounts.clean(pr, r.accounts[lg], lab.liveCapable);
        await accounts.save(reg, r);
      } else if (b.action === 'bulk') { // pengaturan sekaligus untuk banyak akun: [{login, patch}]
        for (const it of (Array.isArray(b.items) ? b.items : [])) { const lg = String(it.login || '').trim(); if (!r.accounts[lg]) continue; try { r.accounts[lg] = accounts.clean(it.patch, r.accounts[lg], lab.liveCapable); } catch (e) { return J({ error: `Akun ${lg}: ${e.message}` }, 400); } }
        await accounts.save(reg, r);
      } else if (b.action === 'kill') { // kill switch per akun: hentikan order baru; pembatalan/penutupan tetap diproses
        if (!r.accounts[L]) return J({ error: 'Akun tidak ditemukan' }, 404);
        await getStore(accounts.storeName(L)).setJSON('auto_kill', { on: !!b.on, at: Date.now() });
      } else if (b.action === 'remove') { delete r.accounts[L]; await accounts.save(reg, r); }
      else if (b.action !== 'list') return J({ error: 'Aksi tidak dikenal' }, 400);
    }
    const r = await accounts.load(reg), now = Date.now(), list = [];
    const labSt = await getStore('lab').get('state', { type: 'json' }).catch(() => null) || {};
    for (const [login, a] of Object.entries(r.accounts)) {
      const st = getStore(accounts.storeName(login));
      const [rep, cmd, ack, , kill, day, eh] = await Promise.all(['account_report', 'command_current', 'last_ack', 'lablive_log', 'auto_kill', 'auto_day', 'eqhist'].map(k => st.get(k, { type: 'json' }).catch(() => null)));
      const qn = await liveq.count(st).catch(() => 0), age = rep ? now - rep.receivedAt : null, online = !!(rep && rep.connected === true && age < 60000);
      const d0 = day && day.d === new Date().toISOString().slice(0, 10) ? day.equity : null, eq = rep ? rep.equity : null;
      const hist = Array.isArray(eh) ? eh.filter((_, i, ar) => ar.length <= 200 || i % Math.ceil(ar.length / 200) === 0) : [];
      list.push({ ...a, login, report: rep ? { equity: rep.equity, balance: rep.balance, margin: rep.margin, currency: rep.currency, server: rep.server, tradeMode: rep.tradeMode, active: rep.active, connected: rep.connected, receivedAt: rep.receivedAt, positions: (rep.positions || []).slice(0, 20), orders: (rep.orders || []).length } : null,
        online, ageSec: age != null ? Math.round(age / 1000) : null, queue: qn, command: cmd ? { side: cmd.side, symbol: cmd.symbol, status: cmd.status, message: cmd.message || '' } : null, lastAck: ack ? { status: ack.status, symbol: ack.symbol, side: ack.side, message: ack.message || '', at: ack.ackAt || null } : null,
        log: (labSt.liveLog || []).filter(x => String(x.m || '').startsWith('[' + accounts.tagOf(a, login) + ']')).slice(0, 8),
        readiness: a.mode === 'off' ? null : accounts.readiness({ ...a, login }, (labSt.trades || {})[a.id], lab.stats, rep, labSt.liveLog, online, now), kill: !!(kill && kill.on), dayStart: d0, pnlDay: d0 != null && eq != null ? Math.round((eq - d0) * 100) / 100 : null, pnlDayPct: d0 > 0 && eq != null ? Math.round((eq - d0) / d0 * 10000) / 100 : null, hist });
    }
    list.sort((x, y) => x.login.localeCompare(y.login));
    return J({ accounts: list, presets: accounts.PRESETS, max: accounts.MAX_ACCOUNTS, ordersEnabled: process.env.MT5_ORDERS_ENABLED === 'true', liveEnabled: process.env.MT5_ALLOW_LIVE === 'true', autoEnabled: process.env.AUTO_TRADE_ENABLED === 'true', now });
  } catch (e) { return J({ error: e.message }, 500); }
};
