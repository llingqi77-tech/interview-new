import http from 'node:http';
import {backendLookup} from './backendLookup.mjs';
import WebSocket,{WebSocketServer} from 'ws';
import {WebSocket as UpstreamSocket,Agent} from 'undici';
const dispatcher=new Agent({connect:{lookup:backendLookup,family:4,timeout:15000}});
const LIMIT=2*1024*1024;
export function createRealtimeBridge({upstreamBase='wss://groupinterview.online:8443'}={}) {
 const server=http.createServer((req,res)=>{res.writeHead(401);res.end('WebSocket credential required')});
 const wss=new WebSocketServer({noServer:true,maxPayload:LIMIT,perMessageDeflate:false});
 server.on('upgrade',(req,socket,head)=>{
  const url=new URL(req.url,'https://www.groupinterview.online');
  const token=url.searchParams.get('token');
  if(url.pathname!='/api/realtime'||!token||token.length>4096){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return}
  wss.handleUpgrade(req,socket,head,client=>{
   const target=new URL('/api/realtime',upstreamBase);target.searchParams.set('token',token);
   const upstream=new UpstreamSocket(target,{dispatcher});
   upstream.binaryType='arraybuffer';
   const pending=[];let bytes=0,ended=false;
   const finish=(reason='transport')=>{
    if(ended)return;ended=true;
    console.warn('[realtime-bridge-close]',{reason,upstreamBytes:upstream.bufferedAmount,clientBytes:client.bufferedAmount});
    upstream.close();
    if(client.readyState===WebSocket.OPEN)client.close(1011,String(reason).slice(0,100));
   };
   const send=(data,binary)=>{
    if(upstream.bufferedAmount>LIMIT){finish('upstream backlog');return}
    // WHATWG sockets infer frame type from the value, unlike ws.send's binary option.
    upstream.send(binary?data:data.toString());
   };
   client.on('message',(data,binary)=>{
    if(upstream.readyState===UpstreamSocket.OPEN)send(data,binary);
    else if(upstream.readyState===UpstreamSocket.CONNECTING){bytes+=data.length;if(bytes>LIMIT){finish('pending backlog');return}pending.push([data,binary])}
   });
   upstream.addEventListener('open',()=>{
    if(ended||client.readyState!==WebSocket.OPEN){upstream.close();return}
    for(const [data,binary] of pending)send(data,binary);pending.length=0;
   });
   upstream.addEventListener('message',({data})=>{
    if(client.readyState!==WebSocket.OPEN)return;
    if(client.bufferedAmount>LIMIT){finish('client backlog');return}
    const binary=typeof data!=='string';
    if((binary?data.byteLength:Buffer.byteLength(data))>LIMIT){finish('upstream payload limit');return}
    client.send(binary?Buffer.from(data):data,{binary});
   });
   client.on('close',()=>{if(!ended){ended=true;upstream.close()}});
   client.on('error',()=>finish('client error'));
   upstream.addEventListener('error',()=>finish('upstream error'));
   upstream.addEventListener('close',({code})=>{
    if(ended)return;ended=true;
    console.warn('[realtime-upstream-close]',{code});
    if(client.readyState===WebSocket.OPEN)client.close(1011,'upstream close '+code);
   });
  });
 });
 return server;
}

