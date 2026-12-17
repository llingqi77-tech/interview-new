import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LGD_PHASES,initPhaseEngine,tickPhase,currentPhase,transitionKey} from '../src/engine/phaseEngine.ts';
test('group summary enters targeted followup before finishing',()=>{
 const qa=LGD_PHASES.find(p=>p.id==='GROUP_QA');
 assert.ok(qa,'group interview must include followup');
 const state={...initPhaseEngine(0,'lgd'),phaseIndex:4,phaseStartedAt:0};
 const result=tickPhase(state,300001,'lgd',undefined,0);
 assert.equal(result.state.finished,false);
 assert.equal(currentPhase(result.state).id,'GROUP_QA');
 assert.equal(transitionKey('lgd','SUMMARY','GROUP_QA'),'summary->qa');
});

