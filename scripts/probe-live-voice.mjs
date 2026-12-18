import { setDefaultResultOrder } from 'node:dns';
setDefaultResultOrder('ipv4first');
import WebSocket from 'ws';
const base=process.env.LIVE_BASE_URL || 'https://www.groupinterview.online';
const health=await fetch(base+'/healthz',{signal:AbortSignal.timeout(20000)}).then(r=>r.json());
if(!health.ok) throw new Error('backend is unhealthy');
const tokenResponse=await fetch(base+'/api/realtime-token',{method:'POST',signal:AbortSignal.timeout(20000)});
if(!tokenResponse.ok) throw new Error('realtime credential status '+tokenResponse.status);
const credential=await tokenResponse.json();
const url=new URL(credential.ws_url||'/api/realtime',base);url.protocol='wss:';url.searchParams.set('token',credential.token);
await new Promise((resolve,reject)=>{
 const socket=new WebSocket(url);
 const timeout=setTimeout(()=>{socket.terminate();reject(new Error('WebSocket session timeout'))},16000);
 socket.on('message',raw=>{
  const message=JSON.parse(raw);
  if(message.type==='session.created'){
   clearTimeout(timeout);socket.close();console.log(JSON.stringify({backend:true,websocket:true,model:credential.model,origin:url.origin+url.pathname}));resolve();
  }
  if(message.type==='error'){clearTimeout(timeout);socket.close();reject(new Error('upstream '+message.error?.type))}
 });
 socket.on('error',e=>{clearTimeout(timeout);reject(new Error(e.message.replace(/token=[^& ]+/g,'token=***')))});
});


