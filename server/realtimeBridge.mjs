import http from 'node:http';
import {backendLookup} from './backendLookup.mjs';
import WebSocket,{WebSocketServer} from 'ws';
const MAX_BUFFERED_BYTES=8*1024*1024;
const MAX_PENDING_BYTES=2*1024*1024;
const HIGH_WATER_BYTES=512*1024;
const LOW_WATER_BYTES=128*1024;
const POLL_MS=20;
export function createRealtimeBridge({upstreamBase=process.env.REALTIME_UPSTREAM_BASE||'wss://groupinterview.online'}={}) {
 const server=http.createServer((req,res)=>{res.writeHead(401);res.end('WebSocket credential required')});
 const wss=new WebSocketServer({noServer:true,maxPayload:2*1024*1024,perMessageDeflate:false});
 server.on('upgrade',(req,socket,head)=>{
  const url=new URL(req.url,'https://www.groupinterview.online');
  const token=url.searchParams.get('token');
  if(url.pathname!='/api/realtime'||!token||token.length>4096){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return}
  wss.handleUpgrade(req,socket,head,client=>{
   const target=new URL('/api/realtime',upstreamBase);target.searchParams.set('token',token);
   const upstream=new WebSocket(target,{handshakeTimeout:15000,family:4,lookup:backendLookup,maxPayload:2*1024*1024,perMessageDeflate:false});
    const pending=[];let bytes=0;let closed=false;let pumping=false;
    const close=(reason='transport')=>{if(closed)return;closed=true;if(poll){clearInterval(poll);poll=null}console.warn('[realtime-bridge-close]',{reason,upstreamBytes:upstream.bufferedAmount,clientBytes:client.bufferedAmount,pendingBytes:bytes});if(upstream.readyState===WebSocket.CONNECTING)upstream.terminate();else upstream.close();if(client.readyState===WebSocket.OPEN)client.close(1011,String(reason).slice(0,100))};
    client.on('message',(data,binary)=>{
     if(upstream.readyState===WebSocket.OPEN){if(upstream.bufferedAmount+data.length>MAX_BUFFERED_BYTES){close('upstream backlog');return}upstream.send(data,{binary})}
      else if(upstream.readyState===WebSocket.CONNECTING){bytes+=data.length;if(bytes>2*1024*1024){close();return}pending.push([data,binary])}
    });
    let poll=null;
    const startPump=()=>{if(poll||closed)return;poll=setInterval(()=>{
     if(closed||client.readyState!==WebSocket.OPEN||upstream.readyState!==WebSocket.OPEN){clearInterval(poll);poll=null;return}
     if(bytes>MAX_PENDING_BYTES){close('client pending overflow');clearInterval(poll);poll=null;return}
     if(client.bufferedAmount>HIGH_WATER_BYTES)return;
     while(pending.length&&client.bufferedAmount<LOW_WATER_BYTES){const [data,binary]=pending.shift();bytes-=data.length;client.send(data,{binary})}
    },POLL_MS)};
    upstream.on('open',()=>{if(client.readyState!==WebSocket.OPEN){upstream.close();return}startPump()});
    upstream.on('message',(data,binary)=>{if(client.readyState!==WebSocket.OPEN)return;pending.push([data,binary]);bytes+=data.length;if(bytes>MAX_PENDING_BYTES){close('client pending overflow');return}startPump()});
    client.on('close',()=>{closed=true;if(upstream.readyState===WebSocket.CONNECTING)upstream.terminate();else upstream.close()});
   client.on('error',e=>{console.warn('[realtime-bridge-error]',{side:'client',code:e.code,message:e.message?.slice(0,120)});close('client error')});upstream.on('error',e=>{console.warn('[realtime-bridge-error]',{side:'upstream',code:e.code,message:e.message?.slice(0,120)});close('upstream error '+(e.code??''))});upstream.on('close',(code,closeReason)=>{const reason='upstream close '+code;console.warn('[realtime-upstream-close]',{code,reason:closeReason.toString().slice(0,100)});if(client.readyState===WebSocket.OPEN)client.close(1011,String(reason).slice(0,100))});
  });
 });
 return server;
}
