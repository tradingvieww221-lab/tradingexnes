import { getStore } from '@netlify/blobs';
import liveq from '../lib/liveq.js';
import accounts from '../lib/accounts.js';
const text = (s,status=200) => new Response(s,{status,headers:{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'}});
const json = (o,status=200) => new Response(JSON.stringify(o),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
export default async req => {
  const key=process.env.EA_KEY;
  if(!key || req.headers.get('x-ea-key')!==key) return text('UNAUTHORIZED',401);
  // Multi-akun: EA mengirim nomor akunnya di header x-ea-account; tiap akun punya penyimpanan sendiri. Tanpa header = akun tunggal lama (mt5-trading).
  const login=(req.headers.get('x-ea-account')||'').trim(), acct=accounts.isLogin(login)?login:'';
  const store=getStore(acct?accounts.storeName(acct):'mt5-trading');
  const liveLog=async e=>{ try{ const a=(await store.get('lablive_log',{type:'json'}).catch(()=>null))||[]; a.unshift({t:Date.now(),...e}); a.length=Math.min(a.length,60); await store.setJSON('lablive_log',a); }catch(x){} };
  if(req.method==='GET') {
    let c=await store.get('command_current',{type:'json'}).catch(()=>null);
    if(!c || c.status!=='PENDING' || Date.now()>c.expiresAt) {
      // Tidak ada perintah menunggu: ambil perintah berikutnya dari antrean M15 Lab (satu per satu, berurutan per simbol)
      const acc0=await store.get('account_report',{type:'json'}).catch(()=>null), pr=await liveq.promote(store,acc0);
      for(const e of pr.expired) await liveLog({symbol:e.symbol,side:e.side,status:'KEDALUWARSA',message:'tidak sempat diproses EA sebelum batas waktu ('+(e.variant||'')+')'});
      if(!pr.item) return text('NONE');
      c={...pr.item,status:'PENDING',createdAt:Date.now(),expiresAt:Date.now()+120000,src:'lab'};
      await store.setJSON('command_current',c);
    }
    const kl=await store.get('auto_kill',{type:'json'}).catch(()=>null);
    const isCancel=c.side==='CANCEL'||c.side==='CLOSE'||c.side==='MODIFY'; // pembatalan, penutupan, dan pengetatan SL selalu boleh walau kill switch aktif (hanya mengurangi risiko)
    if(kl && kl.on && !isCancel){ c.status='BLOCKED'; c.message='Kill switch aktif'; await store.setJSON('command_current',c); if(c.src==='lab') await liveLog({symbol:c.symbol,side:c.side,status:'BLOCKED',message:c.message}); return text('NONE'); }
    const account=await store.get('account_report',{type:'json'}).catch(()=>null);
    if(!account || Date.now()-account.receivedAt>60000 || account.connected!==true) { c.status='BLOCKED'; c.message='MT5 tidak terhubung atau laporan akun tidak segar'; await store.setJSON('command_current',c); if(c.src==='lab') await liveLog({symbol:c.symbol,side:c.side,status:'BLOCKED',message:c.message}); return text('NONE'); }
    if(!isCancel && account.tradeMode!=='DEMO' && process.env.MT5_ALLOW_LIVE!=='true') { c.status='BLOCKED'; c.message='Akun bukan DEMO; server live gate tertutup'; await store.setJSON('command_current',c); if(c.src==='lab') await liveLog({symbol:c.symbol,side:c.side,status:'BLOCKED',message:c.message}); return text('NONE'); }
    // Pipe-delimited protocol keeps the MQL5 bridge dependency-free.
    if(c.side==='MODIFY') return text([c.id,c.symbol,'MODIFY',0,c.sl,0,0,'T'].join('|'));
    if(isCancel) return text([c.id,c.symbol,c.side,c.ticket||0,0,0,0,c.side==='CLOSE'?'X':'C'].join('|'));
    return text([c.id,c.symbol,c.side,c.entry,c.sl,c.tp,c.riskPct,(c.mode==='market'?'M':c.mode==='plan'?'P':'N')+(c.slMode?'S':'')].join('|'));
  }
  if(req.method==='POST') {
    try {
      const b=await req.json();
      if(b.action==='ack') {
        const c=await store.get('command_current',{type:'json'}).catch(()=>null);
        if(!c || c.id!==b.id) return json({error:'ID perintah tidak cocok'},409);
        c.status=String(b.status||'UNKNOWN').slice(0,24); c.ackAt=Date.now(); c.ticket=String(b.ticket||'').slice(0,40); c.message=String(b.message||'').slice(0,240);
        await store.setJSON('command_current',c);
        await store.setJSON('last_ack',c);
        if(c.src==='lab') await liveLog({symbol:c.symbol,side:c.side,status:c.status,message:c.message,ticket:c.ticket,variant:c.variant});
        return json({ok:true});
      }
      if(b.action==='report') {
        const report={receivedAt:Date.now(),account:String(b.account||'').slice(0,80),server:String(b.server||'').slice(0,80),currency:String(b.currency||'').slice(0,12),balance:Number(b.balance)||0,equity:Number(b.equity)||0,margin:Number(b.margin)||0,tradeMode:String(b.tradeMode||'UNKNOWN'),connected:!!b.connected,active:Math.max(0,Math.round(Number(b.active)||0)),positions:Array.isArray(b.positions)?b.positions.slice(0,30):[],orders:Array.isArray(b.orders)?b.orders.slice(0,30):[],specs:Array.isArray(b.specs)?b.specs.slice(0,40).map(x=>({s:String((x&&x.s)||'').slice(0,24),vmin:+x.vmin||0,vstep:+x.vstep||0,pu:+x.pu||0,spr:+x.spr||0,cap:+x.cap||0})).filter(x=>x.s&&x.vmin>0&&x.pu>0):[]};
        if(acct && report.account && report.account!==acct) return json({error:'Nomor akun di laporan tidak sama dengan header x-ea-account'},400);
        await store.setJSON('account_report',report);
        if(acct){ // daftarkan otomatis (mode off) bila belum ada, dan catat riwayat ekuitas tiap >=10 menit untuk grafik pemantauan
          try{ const reg=getStore('mt5-accounts'); const r0=await accounts.load(reg); if(!r0.accounts[acct]) await accounts.ensure(reg,acct,{server:report.server,currency:report.currency}); }catch(x){}
          try{ const eh=(await store.get('eqhist',{type:'json'}).catch(()=>null))||[], last=eh[eh.length-1]; if(!last||Date.now()-last.t>=600000){ eh.push({t:Date.now(),e:Math.round(report.equity*100)/100,b:Math.round(report.balance*100)/100}); if(eh.length>1000) eh.splice(0,eh.length-1000); await store.setJSON('eqhist',eh); } }catch(x){}
        }
        const dd=new Date().toISOString().slice(0,10), ds=await store.get('auto_day',{type:'json'}).catch(()=>null);
        if(!ds || ds.d!==dd) await store.setJSON('auto_day',{d:dd,equity:report.equity});
        return json({ok:true});
      }
      return json({error:'Aksi tidak dikenal'},400);
    } catch(e) { return json({error:e.message},400); }
  }
  return text('METHOD_NOT_ALLOWED',405);
};
