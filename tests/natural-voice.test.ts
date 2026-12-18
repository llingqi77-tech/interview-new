import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionController, type SessionDeps } from '../src/session/sessionController.ts';
import { ROLE_CARDS } from '../src/data/roleCards.ts';
import { RealtimeClient, type RealtimeClientOptions } from '../src/services/realtimeClient.ts';
import type { SimulationState } from '../src/types.ts';

const deps = (extra: Partial<SessionDeps> = {}): SessionDeps => ({
 state: { topic:'设计会员续费方案', jobTitle:'产品经理', company:'测试', status:'DISCUSSING',format:'lgd'} as SimulationState,
 roles:ROLE_CARDS.slice(0,3),sessionId:null,consentSaveTranscript:false,cameraEnabled:false,facingMode:'user',format:'lgd',
 onFinish(){},generateReply:async()=>({content:'我赞同以续费率衡量。',emotion:'neutral',target:null,stepfun_tts_instruction:null}),...extra,
});
function liveController() {
 let options!: RealtimeClientOptions;
 const muted: boolean[]=[];
 let earStops=0;
 const c=new SessionController(deps({createRealtimeClient: async o=>{
  options=o;
  return {state:'open', start(){},dispose(){},setMuted(v:boolean){muted.push(v)},setLocalBargeHandler(){},stopAISpeech(){earStops++},isAIPlaying(){return false}, getPlaybackAnalyser(){return null}} as unknown as RealtimeClient;
 }}));
 c.forcePhaseForTest({format:'lgd',phaseIndex:3,phaseStartedAt:Date.now(),openingIndex:4,openingStartedAt:Date.now(),warned:false,wrapped:false,finished:false});
 return {c,muted,get events(){return options.events},get earStops(){return earStops}};
}
test('continuous microphone allows AI turns between sentences and keeps final text once',async()=>{
 const h=liveController(); try {
  await h.c.initRealtime(); h.c.store.set({micOn:true});
  h.events.onUserTranscript({text:'追剧',isFinal:false});
  assert.equal(h.c.store.getSnapshot().recordingHint,'追剧');
  h.events.onUserTranscript({text:'追剧接力',isFinal:true});
  assert.equal(h.c.store.getSnapshot().micOn,true);
  await h.c.triggerAITurn(ROLE_CARDS[0],{speakerKind:'candidate',force:true});
  assert.equal(h.c.store.getSnapshot().messages.filter(m=>m.senderId===ROLE_CARDS[0].id).length,1);
 } finally {h.c.dispose()}
});
test('VAD stop keeps user floor reserved until final transcript arrives',async()=>{
 const h=liveController(); try {
  await h.c.initRealtime();h.c.store.set({micOn:true}); h.events.onVadStart();h.events.onVadStop();
  await h.c.triggerAITurn(ROLE_CARDS[0],{speakerKind:'candidate',force:true});
  assert.equal(h.c.store.getSnapshot().messages.length,0);
  h.events.onUserTranscript({text:'我愿意汇报',isFinal:true});
  assert.equal(h.c.store.getSnapshot().userSpeaking,false);
 }finally{h.c.dispose()}
});
test('muted or disposed realtime input cannot add a late user utterance',async()=>{
 const h=liveController(); await h.c.initRealtime();h.c.store.set({micOn:false});
 h.events.onUserTranscript({text:'静音中的旧结果',isFinal:true});
 assert.equal(h.c.store.getSnapshot().messages.length,0);h.c.dispose();
 h.events.onUserTranscript({text:'释放后的旧结果',isFinal:true});
 assert.equal(h.c.store.getSnapshot().messages.length,0);
});


test('explicit mute toggles off and unmute uses the same live input session',async()=>{
 const h=liveController();try{
  await h.c.initRealtime();h.c.store.set({micOn:true});
  await h.c.toggleRecording();
  assert.equal(h.c.store.getSnapshot().micOn,false);
  await h.c.toggleRecording();
  assert.equal(h.c.store.getSnapshot().micOn,true);
  assert.equal(h.c.store.getSnapshot().realtimeStatus,'active');
 }finally{h.c.dispose()}
});
test('continuous mic does not freeze the phase deadline',async(t)=>{
 const h=liveController();
 try {
  await h.c.initRealtime();h.c.store.set({micOn:true});
  h.c.forcePhaseForTest({format:'lgd',phaseIndex:3,phaseStartedAt:Date.now()-610000,openingIndex:4,openingStartedAt:Date.now(),warned:false,wrapped:false,finished:false});
  // The tick is the actual room timer consumer. Avoid waiting ten minutes in a unit test.
  (h.c as unknown as {tick():void}).tick();
  assert.equal(h.c.store.getSnapshot().phase.phaseIndex,4);
 }finally{h.c.dispose()}
});


test('interrupted audio cannot become a completed AI message',async(t)=>{
 const {VoiceService}=await import('../src/services/voiceService.ts');
 let endAudio:()=>void=()=>{};
 t.mock.method(VoiceService.prototype,'init',async()=>({inputMode:'text' as const,outputMode:'text-only' as const,hasMediaDevices:false,hasWebSpeech:false,hasSpeechSynthesis:false,isIOS:false}));
 t.mock.method(VoiceService.prototype,'speak',()=>new Promise<void>(resolve=>{endAudio=resolve}));
 t.mock.method(VoiceService.prototype,'bargeIn',()=>endAudio());
 const h=liveController();try{
  h.c.init();
  await h.c.initRealtime();
  h.c.forcePhaseForTest({format:'lgd',phaseIndex:3,phaseStartedAt:Date.now(),openingIndex:4,openingStartedAt:Date.now(),warned:false,wrapped:false,finished:false});
  h.c.store.set({micOn:true});
  const speaking=h.c.triggerAITurn(ROLE_CARDS[0],{speakerKind:'candidate',force:true});
  await new Promise(r=>setTimeout(r,0));
  h.events.onVadStart();
  await speaking;
  assert.equal(h.c.store.getSnapshot().messages.filter(m=>m.senderId===ROLE_CARDS[0].id).length,0);
 }finally{h.c.dispose()}
});


test('complete LGD continuous-input flow reaches a report with eight user utterances',async(t)=>{
 const {VoiceService}=await import('../src/services/voiceService.ts');
 const {buildReport}=await import('../src/engine/reportEngine.ts');
 const spoken:{text:string,voice:string}[]=[];
 t.mock.method(VoiceService.prototype,'init',async()=>({inputMode:'text' as const,outputMode:'text-only' as const,hasMediaDevices:false,hasWebSpeech:false,hasSpeechSynthesis:false,isIOS:false}));
 t.mock.method(VoiceService.prototype,'speak',async(text,opts)=>{spoken.push({text,voice:opts.voiceId})});
 let options!:RealtimeClientOptions;
 let final: {messages:import('../src/types.ts').Message[],events:import('../src/types.ts').GameEvent[],start:number}|null=null;
 const c=new SessionController(deps({
  keyPoints:['目标用户','实验验证'],
  phaseDurationsMs:{READING:300,FREE_DISCUSSION:2000,SUMMARY:600},
  createRealtimeClient:async opts=>{options=opts;return {state:'open',start(){},dispose(){},setMuted(){},setLocalBargeHandler(){},stopAISpeech(){},isAIPlaying(){return false},getPlaybackAnalyser(){return null}} as unknown as RealtimeClient},
  onFinish:(messages,events,start)=>{final={messages,events,start}},
 }));
 const wait=async(check:()=>boolean,ms=5500)=>{const end=Date.now()+ms;while(!check()){assert.ok(Date.now()<end,'phase or playback did not complete');await new Promise(r=>setTimeout(r,10))}};
 const say=(text:string)=>{options.events.onVadStart();options.events.onUserTranscript({text:text.slice(0,3),isFinal:false});options.events.onVadStop();options.events.onUserTranscript({text,isFinal:true})};
 try{
  c.init();c.announceOpening();await wait(()=>c.store.getSnapshot().phase.phaseIndex===1);
  await c.toggleRecording();
  say('大家好我是张三，擅长用户研究。');
  await wait(()=>c.store.getSnapshot().phase.phaseIndex===3);
  say('先对齐目标用户，再讨论功能。');
  await c.triggerAITurn(ROLE_CARDS[0],{speakerKind:'candidate',force:true});
  say('建议同剧随机分组，关注净续费率。');
  await c.triggerAITurn(ROLE_CARDS[1],{speakerKind:'candidate',force:true});
  say('我愿意代表小组汇报。');
  await c.triggerAITurn(ROLE_CARDS[2],{speakerKind:'candidate',force:true});
  await wait(()=>c.store.getSnapshot().phase.phaseIndex===4);
  say('我们选择会员预约功能，先验证再放量。');
  say('补充护栏是退款率和投诉率，谢谢。');
  await wait(()=>c.store.getSnapshot().phase.phaseIndex===5 && c.store.getSnapshot().awaitingUser);
  say('我们会在同一部剧内随机分配，控制热门剧带来的影响。');
  await wait(()=>c.store.getSnapshot().awaitingUser);
  say('如果区间包含零就继续收集样本，不宣布功能有效。');
  await wait(()=>final!==null);
  const result=final!;
  assert.equal(result.messages.filter(m=>m.senderId==='user').length,8);
  const voices=new Set(spoken.map(s=>s.voice));
  assert.deepEqual([...voices].sort(),['elegantgentle-female','wenrounansheng','livelybreezy-female','qingchunshaonv'].sort());
  assert.ok(result.events.some(e=>e.event_type==='stage_change'&&e.target==='SUMMARY'));
  const report=buildReport({format:'lgd',transcripts:result.messages,events:result.events,sessionStartAt:result.start,durationMs:Date.now()-result.start,visualEnabled:false});
  assert.ok(Number.isFinite(report.overall_score));
  console.info('[natural-flow]',JSON.stringify({userUtterances:8,messages:result.messages.length,voices:[...voices],score:report.overall_score,provider:'simulated-boundaries'}));
 }finally{c.dispose()}
});


test('upstream realtime errors leave a usable manual-recording fallback',async()=>{
 const h=liveController();try{
  await h.c.initRealtime();h.c.store.set({micOn:true});
  h.events.onError({code:'request_params_invalid',message:'unsupported session setting'});
  assert.equal(h.c.store.getSnapshot().realtimeStatus,'fallback');
  assert.equal(h.c.store.getSnapshot().micOn,false);
  h.events.onUserTranscript({text:'失效连接的迟到转写',isFinal:true});
  assert.equal(h.c.store.getSnapshot().messages.length,0);
 }finally{h.c.dispose()}
});


test('phase deadline waits a bounded window for the final spoken sentence',async()=>{
 const h=liveController();try{
  await h.c.initRealtime();h.c.store.set({micOn:true});
  h.c.forcePhaseForTest({format:'lgd',phaseIndex:3,phaseStartedAt:Date.now()-601000,openingIndex:4,openingStartedAt:Date.now(),warned:false,wrapped:false,finished:false});
  h.events.onVadStart();h.events.onVadStop();
  (h.c as unknown as {tick():void}).tick();
  assert.equal(h.c.store.getSnapshot().phase.phaseIndex,3);
  h.events.onUserTranscript({text:'最后补充退款率作为护栏',isFinal:true});
  (h.c as unknown as {tick():void}).tick();
  assert.equal(h.c.store.getSnapshot().phase.phaseIndex,4);
  assert.ok(h.c.store.getSnapshot().messages.some(m=>m.content==='最后补充退款率作为护栏'));
 }finally{h.c.dispose()}
});


test('barge-in commits heard prefix before the user answer',async(t)=>{
 const {VoiceService}=await import('../src/services/voiceService.ts');
 let stop=()=>{};
 t.mock.method(VoiceService.prototype,'init',async()=>({inputMode:'text' as const,outputMode:'text-only' as const,hasMediaDevices:false,hasWebSpeech:false,hasSpeechSynthesis:false,isIOS:false}));
 t.mock.method(VoiceService.prototype,'speak',(_text,opts)=>{opts.onProgress?.('我赞同');return new Promise<void>(r=>{stop=r})});
 t.mock.method(VoiceService.prototype,'bargeIn',()=>stop());
 const h=liveController();try{
  h.c.init();await h.c.initRealtime();
  h.c.forcePhaseForTest({format:'lgd',phaseIndex:3,phaseStartedAt:Date.now(),openingIndex:4,openingStartedAt:Date.now(),warned:false,wrapped:false,finished:false});
  h.c.store.set({micOn:true});
  const speaking=h.c.triggerAITurn(ROLE_CARDS[0],{speakerKind:'candidate',force:true});
  await new Promise(r=>setTimeout(r,0));h.events.onVadStart();
  h.events.onUserTranscript({text:'先确认实验设计',isFinal:true});await speaking;
  const messages=h.c.store.getSnapshot().messages;
  const prefix=messages.findIndex(m=>m.content==='我赞同…');
  const user=messages.findIndex(m=>m.content==='先确认实验设计');
  assert.ok(prefix>=0&&user>prefix);assert.ok(!messages.some(m=>m.content==='我赞同以续费率衡量。'));
 }finally{h.c.dispose()}
});



test('reconnecting after unfinished input releases the floor and asks for a repeat',async()=>{
 const h=liveController();try{
  await h.c.initRealtime();h.c.store.set({micOn:true});h.events.onVadStart();
  h.events.onReconnecting?.();
  assert.equal(h.c.store.getSnapshot().userSpeaking,false);
  assert.equal(h.c.store.getSnapshot().realtimeStatus,'connecting');
  h.events.onReady?.();
  assert.equal(h.c.store.getSnapshot().realtimeStatus,'active');
  assert.match(h.c.store.getSnapshot().recordingHint,/重说/);
 }finally{h.c.dispose()}
});



test('user barge-in stops output without cancelling the live ASR ear',async()=>{
 const h=liveController();try{
  await h.c.initRealtime();h.c.store.set({micOn:true});h.events.onVadStart();
  assert.equal(h.earStops,0,'output cancellation must never reach the input-only connection');
 }finally{h.c.dispose()}
});
