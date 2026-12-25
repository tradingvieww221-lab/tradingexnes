const { candles, scan, god, mtfSummary, view, res, setStore, blobs, pickSource, sourceWhy } = require('../lib/core');
const lab = require('../lib/lab');
const ttlOf = iv => ({ '1h': 600000, '2h': 900000, '4h': 1800000, '1day': 3600000 })[iv] || 600000;
exports.handler = async e => {
  if (!view(e)) return res(401, { error: 'Password salah. Klik tombol Password.' });
  if ((process.env.DATA_SOURCE || 'twelve') !== 'twelve') setStore(await blobs(e));
  const q = e.queryStringParameters || {};
  const ltf = ['5min', '15min', '30min'].includes(q.interval) ? q.interval : '15min';
  const htf = ['1h', '2h', '4h', '1day'].includes(q.htf) ? q.htf : '1h', rr = parseFloat(q.rr) || 3;
  const mvId = lab.PROFILES[q.mv] && lab.PROFILES[q.mv].entry === 'macd' ? q.mv : 'npc061'; // varian MACD yang syaratnya ditampilkan di kartu
  const sy = [...new Set((q.symbols || '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 6);
  const items = await Promise.all(sy.map(async s => {
    try {
      const src = await pickSource(s, [ltf, htf]), v = await candles(s, ltf, 100, 50000, src), it = scan(s, ltf, v); it.src = src; if (src !== 'exness') it.srcWhy = await sourceWhy(s, [ltf, htf]).catch(() => null);
      // candle M15 yang masih berjalan dibuang: hitungan identik dengan Control Tower
      const vhd = await candles(s, htf, 200, ttlOf(htf), src).catch(e => { it.godError = e.message; return null; });
      try { if (vhd) it.god = god(vhd, v.slice(0, -1), rr, { h: htf, l: ltf, m15Min: parseInt(q.m15) || 6 }); } catch (x) { it.godError = x.message; }
      // TIGA ACUAN: H4 = tren, H1 = sinyal siap, M15 = pemicu entry (God 62 di masing-masing timeframe)
      try { const v1 = htf === '1h' ? vhd : await candles(s, '1h', 200, ttlOf('1h'), src); if (v1) { it.mtf = mtfSummary(v1, v.slice(0, -1)); try { const mvP = lab.PROFILES[mvId], needM5 = mvP && (mvP.triggerTf === 'm5' || mvP.unit === 'm5' || mvP.crossGate === 'm5' || (mvP.filterTf || []).includes('m5')), v5 = needM5 ? await candles(s, '5min', 100, 50000, src).catch(() => null) : null; it.mp = lab.evalMacd(mvP, s, v.slice(0, -1), v1, null, { costR: 0.1 }, v5); it.mp.id = mvId; } catch (x) { it.mpError = x.message; } } } catch (x) { /* tanpa 3 acuan */ }
      return it;
    } catch (err) { const why = await sourceWhy(s, [ltf, htf]).catch(() => null); return { symbol: s, error: err.message + (why ? ' · Exness tidak dipakai karena: ' + why : '') }; }
  }));
  return res(200, { items });
};
