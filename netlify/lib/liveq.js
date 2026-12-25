'use strict';
// Antrean perintah M15 Lab -> EA MT5. Tiap perintah = satu blob 'labq_<waktu>_<urut>' (tanpa baca-ubah-tulis bersama, jadi aman dari tabrakan).
// Perintah dipromosikan menjadi command_current oleh mt5-command saat EA menarik (tiap ~3 detik), satu per satu dan berurutan per simbol.
const PREFIX = 'labq_';
let seq = 0;
const kOf = () => PREFIX + String(Date.now()).padStart(13, '0') + '_' + String(seq++ % 1000).padStart(3, '0') + '_' + Math.random().toString(36).slice(2, 6);

async function enqueue(store, item) {
  const k = kOf(); await store.setJSON(k, { ...item, k, createdAt: Date.now() }); return k;
}
async function count(store, side) {
  if (!store || typeof store.list !== 'function') return 0;
  const l = await store.list({ prefix: PREFIX }).catch(() => ({ blobs: [] })); let n = 0;
  for (const b of (l.blobs || [])) { const it = await store.get(b.key, { type: 'json' }).catch(() => null); if (it && Date.now() <= it.expiresAt && (!side || (side === 'OPEN' ? (it.side === 'BUY' || it.side === 'SELL') : it.side === side))) n++; }
  return n;
}
// Ambil perintah berikutnya yang boleh jalan. Aturan: urut waktu; perintah kedaluwarsa dibuang (dilaporkan); OPEN (BUY/SELL) hanya jalan bila simbol itu
// sudah tidak punya posisi terbuka menurut laporan EA; perintah yang menunggu memblokir perintah lain untuk SIMBOL YANG SAMA (urutan dijaga), bukan simbol lain.
async function promote(store, account, now = Date.now()) {
  const l = await store.list({ prefix: PREFIX }).catch(() => ({ blobs: [] })), keys = (l.blobs || []).map(b => b.key).sort(), expired = [];
  const open = new Set(((account && account.positions) || []).map(p => p.s)), blocked = new Set();
  for (const k of keys) {
    const it = await store.get(k, { type: 'json' }).catch(() => null);
    if (!it) { await store.delete(k).catch(() => null); continue; }
    if (now > it.expiresAt) { expired.push(it); await store.delete(k).catch(() => null); continue; }
    if (blocked.has(it.symbol)) continue;
    if ((it.side === 'BUY' || it.side === 'SELL') && open.has(it.symbol)) { blocked.add(it.symbol); continue; }
    await store.delete(k).catch(() => null);
    return { item: it, expired };
  }
  return { item: null, expired };
}
// Buang perintah lama untuk satu simbol (mis. geser SL lama digantikan yang terbaru; CLOSE membuat geser SL tak berguna).
async function dropFor(store, symbol, sides) {
  const l = await store.list({ prefix: PREFIX }).catch(() => ({ blobs: [] }));
  for (const b of (l.blobs || [])) { const it = await store.get(b.key, { type: 'json' }).catch(() => null); if (it && it.symbol === symbol && sides.includes(it.side)) await store.delete(b.key).catch(() => null); }
}
module.exports = { PREFIX, enqueue, count, promote, dropFor };
