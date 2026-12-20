import assert from 'node:assert/strict';
import {setDefaultResultOrder} from 'node:dns';
import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import WebSocket from 'ws';
import {wav,sseAudio} from './live-audio.mjs';
import {SessionController} from '../src/session/sessionController.ts';
import {RealtimeClient} from '../src/services/realtimeClient.ts';
import {VoiceService} from '../src/services/voiceService.ts';
import {withCandidateIntroductionPresets,CANDIDATE_INTRODUCTIONS} from '../src/data/candidateIntroductions.ts';
import {generateCandidates} from '../src/data/roleCards.ts';
import {createSession,saveReport,updateSessionStatus} from '../src/api.ts';
import {generateAIReply,generateInterviewReport} from '../src/services/geminiService.ts';
setDefaultResultOrder('ipv4first');
const base=process.env.LIVE_BASE_URL||'https://www.groupinterview.online';
const realFetch=globalThis.fetch;
globalThis.fetch=async(url,opts={})=>{
 const target=new URL(url,base);
 const response=await realFetch(target.href,{...opts,signal:opts.signal??AbortSignal.timeout(90000)});
 if(target.pathname!=='/api/tts'||!response.ok||!response.body)return response;
 const reader=response.body.getReader(),decoder=new TextDecoder();let body='',saved=false,cancelled=false;
 let request={};try{request=JSON.parse(opts.body??'{}')}catch{}
 const save=()=>{if(saved)return;saved=true;const {pcm,transcript}=sseAudio(body,{partial:true});if(pcm.length){const id=++audioIndex;writeFileSync(out+'/'+id+'-'+(request.voice_id??'voice')+'.wav',wav(pcm));writeFileSync(out+'/'+id+'.json',JSON.stringify({voice:request.voice_id,text:request.text,transcript,bytes:pcm.length,cancelled}))}};
 const stream=new ReadableStream({
  async pull(controller){try{const r=await reader.read();if(r.done){save();if(!cancelled)controller.close()}else{body+=decoder.decode(r.value,{stream:true});if(!cancelled)controller.enqueue(r.value)}}catch(e){save();if(!cancelled)controller.error(e)}},
  async cancel(){cancelled=true;save();await reader.cancel()}
 });
 return new Response(stream,{status:response.status,headers:response.headers});
};
globalThis.window={location:new URL(base),isSecureContext:true};
const out='artifacts/live-natural-voice';mkdirSync(out,{recursive:true});
const routes=new Set();
let liveEarSocket=null;
function liveSocket(url){const target=new URL(url,base);const route=target.origin+target.pathname;routes.add(route);console.log("[LIVE-ROUTE]",route);liveEarSocket=new WebSocket(target);return liveEarSocket}
let activeSpeech=0;
let audioIndex=0,playing=0,frameReceiver=null,frames=[],finals=[],realtimeErrors=[],ttsVoices=new Set(),replyCount=0,reconnectCount=0,audioAttempts=0,replyStreamChunks=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(check,label,ms=120000)=>{const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw new Error('Timed out: '+label);await sleep(50)}};
function decode(bytes){
 const r=spawnSync('ffmpeg',['-v','error','-i','pipe:0','-f','s16le','-ac','1','-ar','24000','pipe:1'],{input:Buffer.from(bytes),maxBuffer:20*1024*1024});
 if(r.status!==0)throw new Error('Audio decode failed: '+r.stderr.toString().slice(0,150));return r.stdout;
}
class ClockAudioContext {
 start=performance.now();state='running';destination={};
 get currentTime(){return(performance.now()-this.start)/1000}
 async resume(){}
 async close(){this.state='closed'}
 createBuffer(channels,length,sampleRate){return{duration:length/sampleRate,getChannelData:()=>new Float32Array(length)}}
 async decodeAudioData(bytes){writeFileSync(out+'/'+(++audioIndex)+'.mp3',Buffer.from(bytes));const pcm=decode(bytes);return this.createBuffer(1,pcm.length/2,24000)}
 createBufferSource(){
  const ctx=this;let timer=null,active=false;
  const src={buffer:null,onended:null,connect(){},disconnect(){},start(at){active=true;playing++;timer=setTimeout(()=>{if(active){active=false;playing--;src.onended?.()}},Math.max(0,(at-ctx.currentTime+src.buffer.duration)*1000))},stop(){clearTimeout(timer);if(active){active=false;playing--;src.onended?.()}}};return src;
 }
}
globalThis.AudioContext=ClockAudioContext;
// Hardware boundary only: production VoiceService still fetches, decodes, queues and interrupts real provider audio.
VoiceService.prototype.init=async function(){this.inputMode='stepfun-asr';this.outputMode='qwen-tts';this.caps={inputMode:'stepfun-asr',outputMode:'qwen-tts',hasMediaDevices:true,hasWebSpeech:false,hasSpeechSynthesis:false,isIOS:false};return this.caps};
const originalSpeak=VoiceService.prototype.speak;
VoiceService.prototype.speak=async function(text,opts){activeSpeech++;ttsVoices.add(opts.voiceId);try{await originalSpeak.call(this,text,opts);assert.equal(this.outputMode,'qwen-tts','real provider audio must not silently fall back')}finally{activeSpeech--}};
const tick=setInterval(()=>{frameReceiver?.((frames.shift()??Buffer.alloc(4800)).toString('base64'))},100);
async function synthesize(text){
 const res=await fetch('/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,voice_id:'wenrounansheng',rate:1})});
 assert.equal(res.status,200,'user speech synthesis');
 const chunks=[];
 for(const block of (await res.text()).split('\n\n')){
  const event=block.match(/^event: (.+)$/m)?.[1];
  const line=block.split('\n').find(x=>x.startsWith('data: '));if(!line)continue;
  const data=JSON.parse(line.slice(6));
  if(event==='error')throw new Error('TTS error '+data.message);
  if(event==='delta'&&data.audio)chunks.push(data.encoding==='encoded'?decode(Buffer.from(data.audio,'base64')):Buffer.from(data.audio,'base64'));
 }
 assert.ok(chunks.length,'provider must produce user audio');const pcm=Buffer.concat(chunks);
 return pcm;
}
const clipCache=new Map();
let inputIndex=0;
async function userClip(text){
 const pcm=await(clipCache.get(text)??synthesize(text));
 const header=Buffer.alloc(44);header.write('RIFF');header.writeUInt32LE(pcm.length+36,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(24000,24);header.writeUInt32LE(48000,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(pcm.length,40);
 writeFileSync(out+'/input-'+(++inputIndex)+'.wav',Buffer.concat([header,pcm]));
 for(let i=0;i<pcm.length;i+=4800){const frame=Buffer.alloc(4800);pcm.copy(frame,0,i,i+4800);frames.push(frame)}
 return pcm.length/48000;
}
function transcriptCoverage(expected,actual){
 const clean=s=>[...s.replace(/[^\p{L}\p{N}]/gu,'').toLowerCase()];
 const a=clean(expected),b=clean(actual),row=Array(b.length+1).fill(0);
 for(const x of a){let prev=0;for(let j=1;j<=b.length;j++){const old=row[j];row[j]=x===b[j-1]?prev+1:Math.max(row[j],row[j-1]);prev=old}}
 return row[b.length]/Math.max(1,a.length);
}
async function say(text){
 const before=finals.length;
 for(let attempt=0;attempt<3;attempt++){
  await wait(()=>frameReceiver,'microphone resumed',25000);
  const recovery=reconnectCount;
  const seconds=await userClip(text);audioAttempts++;
  console.log('[human-audio]',JSON.stringify({text,seconds:Number(seconds.toFixed(2)),attempt:attempt+1}));
  await wait(()=>finals.length>before||reconnectCount!==recovery,'ASR final: '+text,Math.max(30000,seconds*1000+22000));
  if(finals.length>before){assert.ok(finals.at(-1).length>3,'nonempty recognized speech');const coverage=transcriptCoverage(text,finals.at(-1));console.log('[ASR-COVERAGE]',coverage.toFixed(3));assert.ok(coverage>=0.65,'recognized speech must cover the supplied utterance');await sleep(400);return}
  frames=[];console.log('[human-repeat-after-reconnect]',text);
 }
 throw new Error('ASR recovery exhausted: '+text);
}
if(process.env.LIVE_ASR_ONLY==='1'){
 const client=await RealtimeClient.create({channel:'ear',silenceDurationMs:3000,
  wsFactory:liveSocket,
  micFactory:async receiver=>{frameReceiver=receiver;return{echoCancellation:true,stop(){frameReceiver=null}}},
  events:{onReconnecting(){reconnectCount++;frames=[];console.log('[asr-reconnecting]')},onVadStart(){console.log('[vad] start')},onVadStop(){console.log('[vad] stop')},
   onUserTranscript:p=>{console.log('[asr]',JSON.stringify(p));if(p.isFinal)finals.push(p.text)},
   onError:e=>{realtimeErrors.push(e);console.log('[asr-error]',JSON.stringify(e))},onClose(){},onReady(){console.log('[asr] ready')}}});
 try{
  client.start();await wait(()=>frameReceiver,'microphone',20000);
  const speech=['我们建议在同一部剧内随机分组，观察净续费率。','先控制热门剧的影响，再比较实验组和对照组。','我愿意代表小组汇报，同时关注退款率和投诉率。'];
  const turns=Number(process.env.LIVE_ASR_TURNS??1);
  for(let i=0;i<turns;i++){
   if(i){client.setMuted(true);await sleep(250);client.setMuted(false);await wait(()=>frameReceiver,'resumed microphone')}
   await say(speech[i%speech.length]);
  }
  assert.equal(realtimeErrors.length,0);assert.equal(finals.length,turns);
  console.log('[ASR-PASS]',JSON.stringify({finals,reconnectCount,audioAttempts}));
 }
 finally{client.dispose();clearInterval(tick)}
 process.exit(0);
}
const longIntroduction='我在第一段实习中负责用户访谈、整理反馈和实验设计，协助团队提出改版方案并跟进上线。在第二个项目中，我通过对照实验验证效果，复盘留存率与投诉数据。我擅长梳理问题和推动执行，希望今天能认真倾听不同观点，帮助小组形成可落地的结论。谢谢大家。';
const userTexts=[longIntroduction,"大家好，我叫张三，主要负责用户研究和实验设计。", "建议先对齐续费目标，聚焦经常追剧的会员用户，选择剧集更新预约提醒。", "我补充一下，我们应该在同一部剧内随机分组，避免热门剧影响结果。", "我愿意代表小组汇报，关注净续费率，同时观察退款和投诉。", "我们选择剧集更新预约提醒，面向经常追剧的会员，在同一部剧内随机分组，对比净续费率，退款率和投诉率作为护栏。谢谢。", "为了控制热门剧的偏差，我们会按同一部剧分层随机，观察四周，预先约定最小样本量。", "如果置信区间包含零，我们就继续收集样本，不宣布功能有效，也不立即全量发布。"];
for(const text of userTexts){clipCache.set(text,await synthesize(text));console.log('[prepared-human-audio]',clipCache.size)}
const roles=withCandidateIntroductionPresets(generateCandidates({company:'真实语音自动验收',jobTitle:'产品经理',seed:20261105}));
const topic='某视频平台希望提高会员续费率。请设计一个会员功能和验证方案，并明确目标用户、核心指标和风险护栏。';
const session=await createSession({company:'真实语音自动验收',jobTitle:'产品经理',topic,roles:roles.map(r=>r.id),format:'lgd',voiceEnabled:true,cameraEnabled:false});
assert.ok(session?.id,'persistent backend session');
console.log('[LIVE-SESSION]',session.id);writeFileSync(out+'/session.json',JSON.stringify({sessionId:session.id,backend:base}));
let finished=null;
const controller=new SessionController({
 state:{topic,company:'真实语音自动验收',jobTitle:'产品经理',status:'DISCUSSING',format:'lgd'},
 roles,sessionId:session.id,consentSaveTranscript:true,cameraEnabled:false,facingMode:'user',format:'lgd',
 keyPoints:['目标用户','实验验证'],phaseDurationsMs:{READING:3000,FREE_DISCUSSION:100000,SUMMARY:50000,GROUP_QA:180000},
 generateReply:async(p,onChunk)=>{replyCount++;return generateAIReply(p,chunk=>{replyStreamChunks++;onChunk(chunk)})},
 createRealtimeClient:async opts=>{
  const events={...opts.events,onReconnecting:()=>{reconnectCount++;frames=[];console.log('[asr-reconnecting]');opts.events.onReconnecting?.()},onError:e=>{realtimeErrors.push(e);console.log('[asr-error]',JSON.stringify(e));opts.events.onError(e)},
   onUserTranscript:p=>{if(p.isFinal){finals.push(p.text);console.log('[asr-final]',p.text)}opts.events.onUserTranscript(p)}};
  return RealtimeClient.create({...opts,events,wsFactory:liveSocket,micFactory:async receiver=>{frameReceiver=receiver;return{echoCancellation:true,stop(){frameReceiver=null}}}});
 },
 onFinish:(messages,events,start)=>{finished={messages,events,start}}
});
let lastPhase=-1;
const unsub=controller.store.subscribe(()=>{const s=controller.store.getSnapshot();if(s.phase.phaseIndex!==lastPhase){lastPhase=s.phase.phaseIndex;console.log('[phase]',lastPhase)}});
try{
 controller.init();controller.announceOpening();
 await wait(()=>controller.store.getSnapshot().phase.phaseIndex===1,'self introduction');
 await wait(()=>activeSpeech===0&&playing===0,'host invitation finished',45000);await sleep(350);
 await controller.toggleRecording();await wait(()=>controller.store.getSnapshot().realtimeStatus==='active','realtime ready',40000);
 await say('大家好，我叫张三，主要负责用户研究和实验设计。');
 assert.equal(controller.store.getSnapshot().phase.openingIndex,0,'a pause must not finish the personal introduction');
 const introBefore=finals.length;
 const longIntroSeconds=await userClip(longIntroduction);audioAttempts++;
  assert.ok(longIntroSeconds>=20,'long self introduction needs at least twenty seconds of actual speech');
  await wait(()=>frames.length===0,'complete long microphone audio',70000);
  // Drain the configured 1s server VAD silence window before ending the mic.
  // Otherwise stop() can race the provider's final transcription event and make
  // a complete long utterance look like a one word ASR failure.
  frames.push(Buffer.alloc(4800*15));
  await wait(()=>frames.length===0,'send VAD silence tail',5000);
  await sleep(1200);
  await sleep(150);
 await controller.toggleRecording();
 assert.ok(finals.length>introBefore,'finish button waits for the last real ASR segment');
 assert.ok(transcriptCoverage(longIntroduction,finals.at(-1))>=0.85,'long introduction must be recognized in full');
 assert.equal(controller.store.getSnapshot().phase.openingIndex,1,'only explicit completion hands the turn to AI');
 await wait(()=>playing>0,'first candidate introduction audio',45000);
 const reconnectBefore=reconnectCount;
 liveEarSocket.terminate();
 await wait(()=>reconnectCount>reconnectBefore,'forced transport interruption noticed',5000);
 await wait(()=>controller.store.getSnapshot().realtimeStatus==='active','muted connection recovery',40000);
 assert.equal(frameReceiver,null,'AI introduction must not capture the user microphone');
 console.log('[RELIABILITY-PASS]',JSON.stringify({longIntroSeconds,coverage:transcriptCoverage(longIntroduction,finals.at(-1)),mutedReconnect:true}));
 await wait(()=>controller.store.getSnapshot().phase.phaseIndex===3,'free discussion',180000);
 for(const preset of CANDIDATE_INTRODUCTIONS){
  assert.ok(controller.store.getSnapshot().messages.some(m=>m.senderName===preset.name&&m.content===preset.text),'approved candidate introduction: '+preset.name);
 }
 await wait(()=>activeSpeech===0&&playing===0,'discussion announcement finished',45000);await sleep(350);
 await say('建议先对齐续费目标，聚焦经常追剧的会员用户，选择剧集更新预约提醒。');
 const candidate=controller.triggerAITurn(roles[0],{speakerKind:'candidate',force:true});
 await wait(()=>playing>0,'candidate audio started',50000);await sleep(1600);
 await say('我补充一下，我们应该在同一部剧内随机分组，避免热门剧影响结果。');
 await candidate;
 await say('我愿意代表小组汇报，关注净续费率，同时观察退款和投诉。');
 await wait(()=>controller.store.getSnapshot().phase.phaseIndex===4,'group summary',150000);
 await wait(()=>activeSpeech===0&&playing===0,'summary announcement finished',45000);await sleep(350);
 await wait(()=>frameReceiver,'summary microphone',20000);
 await say('我们选择剧集更新预约提醒，面向经常追剧的会员，在同一部剧内随机分组，对比净续费率，退款率和投诉率作为护栏。谢谢。');
 await wait(()=>controller.store.getSnapshot().phase.phaseIndex===5&&controller.store.getSnapshot().awaitingUser,'first group followup',100000);
 await say('为了控制热门剧的偏差，我们会按同一部剧分层随机，观察四周，预先约定最小样本量。');
 await wait(()=>controller.store.getSnapshot().awaitingUser,'second group followup',70000);
 await say('如果置信区间包含零，我们就继续收集样本，不宣布功能有效，也不立即全量发布。');
 await wait(()=>finished,'interview completed',30000);
 assert.equal(realtimeErrors.length,0,'no provider/session errors');
 assert.equal(controller.store.getSnapshot().degraded,false,'no scripted LLM fallback');
 assert.ok(replyCount>=5,'real LLM dialogue');
 assert.ok(replyStreamChunks>0,'production streaming LLM callback must receive chunks');
 assert.equal(finals.length,8,'all eight real audio segments transcribed');
 assert.equal(finished.messages.filter(m=>m.senderId==='user').length,8);
 const thirdUser=finished.messages.filter(m=>m.senderId==='user')[3];
 const prefix=finished.messages[finished.messages.indexOf(thirdUser)-1];
 assert.ok(prefix&&prefix.senderId!=='user'&&prefix.content.length>1&&prefix.content.endsWith('…'),'interrupted candidate prefix must precede the user');
 assert.equal(ttsVoices.size,4,'four role voices requested');
 const report=await generateInterviewReport({format:'lgd',topic,jobTitle:'产品经理',company:'真实语音自动验收',messages:finished.messages,events:finished.events,sessionStartAt:finished.start,durationMs:Date.now()-finished.start,sessionId:session.id});
 assert.ok(Number.isFinite(report.overall_score),'real backend report');
 assert.equal(await saveReport({sessionId:session.id,report}),true,'report persisted');
 assert.ok(await updateSessionStatus(session.id,'FINISHED'),'session marked finished');
 const saved=await fetch('/api/sessions/'+session.id+'/report');
 assert.equal(saved.status,200,'persisted report can be reloaded: '+(saved.status===200?'':await saved.text()));
 const savedReport=await saved.json();
 assert.equal(Number(savedReport.session_id),Number(session.id),'reloaded report belongs to this interview');
 assert.equal(Number(savedReport.overall_score),report.overall_score,'saved report score matches');
 assert.ok(Object.keys(savedReport.dimension_scores??{}).length>=4,'persisted dimensions');
 const persisted=await fetch('/api/message?session_id='+session.id);
 assert.equal(persisted.status,200,'transcript reload');
 const savedMessages=await persisted.json();
 assert.equal(savedMessages.filter(m=>m.speaker_type==='user').length,8,'eight user audio segments persisted');
 assert.ok(savedMessages.some(m=>m.message===prefix.content),'spoken prefix persisted');

 const result={backend:base,routes:[...routes],sessionId:session.id,finals,voices:[...ttsVoices],llmReplies:replyCount,replyStreamChunks,audioFiles:audioIndex,reconnectCount,audioAttempts,durationMs:Date.now()-finished.start,score:report.overall_score,reportReloaded:true,transcriptReloaded:true,spokenPrefix:prefix.content,messages:finished.messages,events:finished.events,report,hardware:'synthetic microphone and playback clock; real ASR/LLM/TTS/backend'};
 writeFileSync(out+'/result.json',JSON.stringify(result,null,2));console.log('[LIVE-PASS]',JSON.stringify({...result,messages:undefined,events:undefined,report:undefined}));
}finally{writeFileSync(out+'/trace.json',JSON.stringify({finals,realtimeErrors,voices:[...ttsVoices],replyCount,messages:controller.store.getSnapshot().messages,phase:controller.store.getSnapshot().phase},null,2));unsub();controller.dispose();clearInterval(tick)}



