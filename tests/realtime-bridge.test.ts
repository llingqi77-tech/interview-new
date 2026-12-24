import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import WebSocket,{WebSocketServer} from 'ws';
import {createRealtimeBridge} from '../server/realtimeBridge.mjs';
test('bridge forwards early client frames upstream without echoing them',async()=>{
  const upstream=http.createServer();const wss=new WebSocketServer({noServer:true});
  const received:string[]=[];
  upstream.on('upgrade',(req,socket,head)=>setTimeout(()=>wss.handleUpgrade(req,socket,head,ws=>{
    assert.equal(new URL(req.url,'http://local').searchParams.get('token'),'test-token');
    ws.on('message',(data,binary)=>{received.push(data.toString());ws.send(JSON.stringify({type:'session.created'}),{binary})});
  }),100));
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const bridge=createRealtimeBridge({upstreamBase:'ws://127.0.0.1:'+(upstream.address() as AddressInfo).port});
  bridge.listen(0,'127.0.0.1');await once(bridge,'listening');
  const client=new WebSocket('ws://127.0.0.1:'+(bridge.address() as AddressInfo).port+'/api/realtime?token=test-token');
  try{
    await once(client,'open');
    const clientFrames:string[]=[];
    client.on('message',data=>clientFrames.push(data.toString()));
    client.send('session.update');
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.deepEqual(received,['session.update']);
    assert.ok(!clientFrames.includes('session.update'),'client frame must not be echoed back');
    assert.ok(clientFrames.some(frame=>frame.includes('session.created')));
  }
  finally{client.terminate();for(const s of wss.clients)s.terminate();bridge.closeAllConnections();bridge.close();wss.close();upstream.close()}
});
test('bridge rejects a missing credential before connecting upstream',async()=>{
 const bridge=createRealtimeBridge();bridge.listen(0,'127.0.0.1');await once(bridge,'listening');
 try{const r=await fetch('http://127.0.0.1:'+(bridge.address() as AddressInfo).port+'/api/realtime');assert.equal(r.status,401)}finally{bridge.close()}
});

test('bridge preserves ordered speech frames across a temporarily slow client',async()=>{
  const upstream=http.createServer();const wss=new WebSocketServer({server:upstream});
  wss.on('connection',ws=>{
    let chain=Promise.resolve();
    ws.on('message',(data,binary)=>{
      chain=chain.then(async()=>{
        if(data.toString()==='pause'){await new Promise(r=>setTimeout(r,350));return}
        ws.send(data,{binary});
      });
    });
  });
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const bridge=createRealtimeBridge({upstreamBase:'ws://127.0.0.1:'+(upstream.address() as AddressInfo).port});
 bridge.listen(0,'127.0.0.1');await once(bridge,'listening');
 const client=new WebSocket('ws://127.0.0.1:'+(bridge.address() as AddressInfo).port+'/api/realtime?token=test-token');
  try{
    await once(client,'open');
    const received:string[]=[];
    const allFrames=new Promise<void>((resolve,reject)=>{
    client.on('message',data=>{received.push(data.toString());if(received.length===80)resolve()});
    client.once('close',(code,reason)=>reject(new Error(`bridge closed ${code} ${reason.toString()}`)));
  });
  client.send('pause');
  for(let i=0;i<80;i++)client.send('frame-'+i);
  await Promise.race([allFrames,new Promise((_,reject)=>setTimeout(()=>reject(new Error('timed out forwarding queued frames')),3000))]);
    assert.deepEqual(received,Array.from({length:80},(_,i)=>'frame-'+i));
 }finally{client.terminate();for(const s of wss.clients)s.terminate();bridge.closeAllConnections();bridge.close();wss.close();upstream.close()}
});
