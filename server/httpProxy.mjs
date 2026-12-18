import https from 'node:https';
import http from 'node:http';
import {backendLookup} from './backendLookup.mjs';
const skip=new Set(['host','connection','keep-alive','transfer-encoding','upgrade','proxy-authenticate','proxy-authorization','te','trailer']);
const agent=new https.Agent({keepAlive:true,maxSockets:64,family:4,lookup:backendLookup});
export function createHttpProxy({upstreamBase='https://groupinterview.online:8443'}={}){
 return function proxy(req,res){
  const incoming=new URL(req.url,'https://www.groupinterview.online');
  let path=incoming.pathname;
  if(path==='/api/http-proxy'){
   const routed=incoming.searchParams.get('__route')??req.query?.__route;
   if(typeof routed!=='string'||! /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(routed)){
    res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'INVALID_API_ROUTE'}));return;
   }
   path='/api/'+routed;
  }
  incoming.searchParams.delete('__route');
  const target=new URL(path==='/api/healthz'?'/healthz':path,upstreamBase);
  target.search=incoming.search;
  const headers=Object.fromEntries(Object.entries(req.headers).filter(([key])=>!skip.has(key.toLowerCase())));
  headers.host=target.host;
  const parsed=req.body;
  const body=parsed===undefined?undefined:Buffer.isBuffer(parsed)?parsed:Buffer.from(typeof parsed==='string'?parsed:JSON.stringify(parsed));
  if(body)headers['content-length']=String(body.length);
  const transport=target.protocol==='https:'?https:http;
  const upstream=transport.request(target,{method:req.method,headers,agent:target.protocol==='https:'?agent:undefined,family:4},reply=>{
   const responseHeaders=Object.fromEntries(Object.entries(reply.headers).filter(([key])=>!skip.has(key.toLowerCase())));
   res.writeHead(reply.statusCode??502,responseHeaders);res.flushHeaders?.();reply.pipe(res);
   reply.on('error',()=>res.destroy());
  });
  upstream.setTimeout(120000,()=>upstream.destroy(new Error('upstream timeout')));
  upstream.on('error',(error)=>{console.error('[backend-error]',{code:error.code??error.name});if(!res.headersSent){res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'BACKEND_CONNECTION_ERROR',message:'后端连接暂时不可用，请重试'}))}else res.destroy()});
  req.on('aborted',()=>upstream.destroy());res.on('close',()=>{if(!res.writableEnded)upstream.destroy()});
  if(body)upstream.end(body);else req.pipe(upstream);
 };
}


