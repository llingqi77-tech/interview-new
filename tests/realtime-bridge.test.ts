import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import WebSocket,{WebSocketServer} from 'ws';
import {createRealtimeBridge} from '../server/realtimeBridge.mjs';
test('bridge forwards early text frames and closes both sides',async()=>{
 const upstream=http.createServer();const wss=new WebSocketServer({server:upstream});
 wss.on('connection',(ws,req)=>{assert.equal(new URL(req.url,'http://local').searchParams.get('token'),'test-token');ws.on('message',(d,b)=>ws.send(d,{binary:b}))});
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const bridge=createRealtimeBridge({upstreamBase:'ws://127.0.0.1:'+(upstream.address() as AddressInfo).port});
 bridge.listen(0,'127.0.0.1');await once(bridge,'listening');
 const client=new WebSocket('ws://127.0.0.1:'+(bridge.address() as AddressInfo).port+'/api/realtime?token=test-token');
 try{await once(client,'open');const reply=once(client,'message');client.send('session.update');const [data,binary]=await reply;assert.equal(data.toString(),'session.update');assert.equal(binary,false)}
 finally{client.terminate();for(const s of wss.clients)s.terminate();bridge.closeAllConnections();bridge.close();wss.close();upstream.close()}
});
test('bridge rejects a missing credential before connecting upstream',async()=>{
 const bridge=createRealtimeBridge();bridge.listen(0,'127.0.0.1');await once(bridge,'listening');
 try{const r=await fetch('http://127.0.0.1:'+(bridge.address() as AddressInfo).port+'/api/realtime');assert.equal(r.status,401)}finally{bridge.close()}
});


