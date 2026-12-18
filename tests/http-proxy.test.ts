import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {createHttpProxy} from '../server/httpProxy.mjs';
test('HTTP proxy preserves API path, query, JSON body, status and SSE',async()=>{
 const upstream=http.createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;
  assert.equal(req.url,'/api/llm?session=7');assert.deepEqual(JSON.parse(body),{action:'reply'});
  res.writeHead(201,{'Content-Type':'text/event-stream'});res.end('event: done\ndata: {"ok":true}\n\n')});
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const proxy=http.createServer(createHttpProxy({upstreamBase:'http://127.0.0.1:'+(upstream.address() as AddressInfo).port}));
 proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 try{const r=await fetch('http://127.0.0.1:'+(proxy.address() as AddressInfo).port+'/api/llm?session=7',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'reply'})});
 assert.equal(r.status,201);assert.match(r.headers.get('content-type')! ,/event-stream/);assert.match(await r.text(),/event: done/)}
 finally{proxy.close();upstream.close()}
});
test('health proxy maps to the backend health endpoint',async()=>{
 const upstream=http.createServer((req,res)=>{assert.equal(req.url,'/healthz');res.end('ok')});
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const proxy=http.createServer(createHttpProxy({upstreamBase:'http://127.0.0.1:'+(upstream.address() as AddressInfo).port}));
 proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 try{const r=await fetch('http://127.0.0.1:'+(proxy.address() as AddressInfo).port+'/api/healthz');assert.equal(await r.text(),'ok')}
 finally{proxy.close();upstream.close()}
});


test('nested report and analyze rewrites retain method, path, query and backend errors',async()=>{
 const seen:string[]=[];
 const upstream=http.createServer((req,res)=>{
  seen.push(req.method+' '+req.url);
  res.writeHead(404,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'报告不存在'}));
 });
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const proxy=http.createServer(createHttpProxy({upstreamBase:'http://127.0.0.1:'+(upstream.address() as AddressInfo).port}));
 proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 const base='http://127.0.0.1:'+(proxy.address() as AddressInfo).port;
 try{
  const report=await fetch(base+'/api/http-proxy?__route=sessions/123/report&format=json');
  assert.equal(report.status,404);assert.deepEqual(await report.json(),{error:'报告不存在'});
  await fetch(base+'/api/http-proxy?__route=sessions/123/analyze',{method:'POST'});
  await fetch(base+'/api/sessions/123/visual?__route=sessions/123/visual',{method:'POST'});
  assert.deepEqual(seen,['GET /api/sessions/123/report?format=json','POST /api/sessions/123/analyze','POST /api/sessions/123/visual']);
 }finally{proxy.close();upstream.close()}
});
test('rewritten proxy rejects absolute URLs and traversal before touching upstream',async()=>{
 const proxy=http.createServer(createHttpProxy({upstreamBase:'http://127.0.0.1:1'}));
 proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 const base='http://127.0.0.1:'+(proxy.address() as AddressInfo).port;
 try{
  for(const route of ['https://bad.example/api','sessions/../settings','/settings','']){
   const r=await fetch(base+'/api/http-proxy?__route='+encodeURIComponent(route));assert.equal(r.status,400);
  }
 }finally{proxy.close()}
});
