import assert from 'node:assert/strict';
import {setDefaultResultOrder} from 'node:dns';setDefaultResultOrder('ipv4first');
const base=process.env.LIVE_BASE_URL||'https://www.groupinterview.online';
const samples=[];
for(let i=0;i<10;i++){
 const start=performance.now();
 const h=await fetch(base+'/healthz',{signal:AbortSignal.timeout(15000)});assert.equal(h.status,200);
 assert.equal((await h.json()).ok,true);
 const r=await fetch(base+'/api/realtime-token',{method:'POST',signal:AbortSignal.timeout(15000)});
 assert.equal(r.status,200);assert.ok((await r.json()).token);samples.push(Math.round(performance.now()-start));
}
console.log('[ROUTING-PASS]',JSON.stringify({healthRequests:10,credentialRequests:10,minMs:Math.min(...samples),maxMs:Math.max(...samples),meanMs:Math.round(samples.reduce((a,b)=>a+b,0)/samples.length)}));

