import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {setDefaultResultOrder} from 'node:dns';
import WebSocket from 'ws';
import {RealtimeClient} from '../src/services/realtimeClient.ts';
setDefaultResultOrder('ipv4first');
const base='https://www.groupinterview.online';
globalThis.window={location:new URL(base)};
const out='artifacts/long-input';mkdirSync(out,{recursive:true});
const fixture='artifacts/input-fixture';
const longWav=readFileSync(fixture+'/input-2.wav'),shortWav=readFileSync(fixture+'/input-1.wav');
const expected='我在第一段实习中负责用户访谈、整理反馈和实验设计，协助团队提出改版方案并跟进上线。在第二个项目中，我通过对照实验验证效果，复盘留存率与投诉数据。我擅长梳理问题和推动执行，希望今天能认真倾听不同观点，帮助小组形成可落地的结论。谢谢大家。';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(f,ms){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw new Error('diagnostic wait timeout');await sleep(30)}}
const clean=s=>[...s.replace(/[^\p{L}\p{N}]/gu,'').toLowerCase()];
function coverage(s){const a=clean(expected),b=clean(s),row=Array(b.length+1).fill(0);for(const x of a){let prev=0;for(let j=1;j<=b.length;j++){const old=row[j];row[j]=x===b[j-1]?prev+1:Math.max(row[j],row[j-1]);prev=old}}return row[b.length]/a.length}
async function probe(name,threshold){
 const start=Date.now(),events=[],finals=[];let frame=null,queue=[],sentAudioBytes=0,hardwareBytes=0,ready=0;
 const note=(type,data={})=>events.push({ms:Date.now()-start,type,...data});
 const client=await RealtimeClient.create({channel:'ear',silenceDurationMs:3000,vadThreshold:threshold,confirmWindowMs:160,cooldownMs:250,
  fetchFn:(u,o)=>fetch(new URL(u,base),o),
  wsFactory:url=>{
   const ws=new WebSocket(url);const send=ws.send.bind(ws);
   ws.send=function(raw,...args){try{const m=JSON.parse(raw);if(m.type==='input_audio_buffer.append')sentAudioBytes+=Buffer.from(m.audio,'base64').length}catch{}return send(raw,...args)};
   ws.on('message',raw=>{try{const m=JSON.parse(raw);if(/input_audio|session|error/.test(m.type))note('provider',{packet:m})}catch{}});
   return ws;
  },
  micFactory:async receiver=>{frame=receiver;note('mic_start');return{echoCancellation:true,stop(){frame=null;note('mic_stop')}}},
  events:{onVadStart(){note('vad_start')},onVadStop(){note('vad_stop')},onReady(){ready++;note('ready')},onReconnecting(){note('reconnecting')},
   onUserTranscript:p=>{note('client_transcript',p);if(p.isFinal)finals.push(p.text)},onError:e=>note('error',e),onClose(){note('closed')}}
 });
 const timer=setInterval(()=>{if(frame){const b=queue.shift()??Buffer.alloc(4800);hardwareBytes+=b.length;frame(b.toString('base64'),new Int16Array(b.buffer,b.byteOffset,b.length/2))}},100);
 async function feed(bytes,manual){
  const before=finals.length;
  const pcm=bytes.subarray(44);
  note('feed',{seconds:pcm.length/48000,bytes:pcm.length,manual});
  for(let i=0;i<pcm.length;i+=4800){const b=Buffer.alloc(4800);pcm.copy(b,0,i,i+4800);queue.push(b)}
  await wait(()=>queue.length===0,pcm.length/48+10000);
  let finished=null;
  if(manual)finished=await client.finishInput();
  else await wait(()=>finals.length>before,15000);
  await sleep(1200);
  return{text:finals.slice(before).join(''),finished};
 }
 let result;
 try{
  client.start();await wait(()=>ready>0,40000);
  await feed(shortWav,false);await sleep(500);
  const long=await feed(longWav,true);
  result={name,threshold,...long,coverage:coverage(long.text),sentAudioBytes,hardwareBytes,echo:client.echoStats,events};
 }catch(e){result={name,threshold,error:String(e),finals,sentAudioBytes,hardwareBytes,echo:client.echoStats,events}}
 finally{clearInterval(timer);client.dispose();writeFileSync(out+'/'+name+'.json',JSON.stringify(result,null,2))}
 console.log('[LONG-ASR]',JSON.stringify({...result,events:undefined}));
 return result;
}
const results=[];
for(const [name,threshold] of [['current-repeat-1',1200],['current-repeat-2',1200],['lower-vad-control',300]])results.push(await probe(name,threshold));
const r=await fetch(base+'/api/asr',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({audio:longWav.toString('base64'),format:{type:'wav'}}),signal:AbortSignal.timeout(45000)});
const body=await r.text();let transcript='',acc='';
for(const block of body.split('\n\n')){const event=block.match(/^event:\s*(.+)$/m)?.[1];const data=block.split('\n').find(l=>l.startsWith('data:'));if(!data)continue;try{const d=JSON.parse(data.slice(5));if(event==='delta')acc+=d.delta??'';if(event==='done')transcript=d.text??''}catch{}}
const dedicated={status:r.status,text:transcript||acc,coverage:coverage(transcript||acc),error:r.ok?undefined:body.slice(0,300).replace(/sk-[\w-]+/g,'***')};
writeFileSync(out+'/dedicated-asr.json',JSON.stringify(dedicated,null,2));
console.log('[DEDICATED-ASR]',JSON.stringify(dedicated));
writeFileSync(out+'/summary.json',JSON.stringify({results:results.map(r=>({...r,events:undefined})),dedicated},null,2));
