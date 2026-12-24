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
    const clientPending=[];let clientPendingBytes=0;
    const serverPending=[];let serverPendingBytes=0;
    let closed=false;let poll=null;
    const close=(reason='transport')=>{if(closed)return;closed=true;if(poll){clearInterval(poll);poll=null}console.warn('[realtime-bridge-close]',{reason,upstreamBytes:upstream.bufferedAmount,clientBytes:client.bufferedAmount,clientPendingBytes,serverPendingBytes});if(upstream.readyState===WebSocket.CONNECTING)upstream.terminate();else upstream.close();if(client.readyState===WebSocket.OPEN)client.close(1011,String(reason).slice(0,100))};
    const flushClientPending=()=>{
      if(closed||upstream.readyState!==WebSocket.OPEN)return;
      while(clientPending.length&&upstream.bufferedAmount<HIGH_WATER_BYTES){
        const [data,binary]=clientPending.shift();clientPendingBytes-=data.length;
        upstream.send(data,{binary});
      }
    };
    const flushServerPending=()=>{
      if(closed||client.readyState!==WebSocket.OPEN)return;
      while(serverPending.length&&client.bufferedAmount<LOW_WATER_BYTES){
        const [data,binary]=serverPending.shift();serverPendingBytes-=data.length;
        client.send(data,{binary});
      }
    };
    client.on('message',(data,binary)=>{
     if(upstream.readyState===WebSocket.OPEN){if(upstream.bufferedAmount+data.length>MAX_BUFFERED_BYTES){close('upstream backlog');return}upstream.send(data,{binary})}
     else if(upstream.readyState===WebSocket.CONNECTING){clientPendingBytes+=data.length;if(clientPendingBytes>MAX_PENDING_BYTES){close('client pending overflow');return}clientPending.push([data,binary])}
     else close('upstream unavailable');
    });
    const startPump=()=>{if(poll||closed)return;poll=setInterval(()=>{
     if(closed||client.readyState!==WebSocket.OPEN||upstream.readyState!==WebSocket.OPEN){clearInterval(poll);poll=null;return}
     if(serverPendingBytes>MAX_PENDING_BYTES){close('server pending overflow');return}
     flushClientPending();
     flushServerPending();
    },POLL_MS)};
    upstream.on('open',()=>{if(client.readyState!==WebSocket.OPEN){upstream.close();return}flushClientPending();startPump()});
    upstream.on('message',(data,binary)=>{if(client.readyState!==WebSocket.OPEN)return;serverPending.push([data,binary]);serverPendingBytes+=data.length;if(serverPendingBytes>MAX_PENDING_BYTES){close('server pending overflow');return}startPump()});
   client.on('close',()=>{closed=true;if(poll){clearInterval(poll);poll=null}if(upstream.readyState===WebSocket.CONNECTING)upstream.terminate();else upstream.close()});
   client.on('error',e=>{console.warn('[realtime-bridge-error]',{side:'client',code:e.code,message:e.message?.slice(0,120)});close('client error')});upstream.on('error',e=>{console.warn('[realtime-bridge-error]',{side:'upstream',code:e.code,message:e.message?.slice(0,120)});close('upstream error '+(e.code??''))});upstream.on('close',(code,closeReason)=>{const reason='upstream close '+code;console.warn('[realtime-upstream-close]',{code,reason:closeReason.toString().slice(0,100)});if(client.readyState===WebSocket.OPEN)client.close(1011,String(reason).slice(0,100))});
  });
 });
 return server;
}


