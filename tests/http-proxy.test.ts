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

