import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SpokenPrefix} from '../src/services/spokenPrefix.ts';

test('playback prefix follows actual audio progress and never rewinds',()=>{
 const tracker=new SpokenPrefix('甲乙丙丁戊己庚辛壬癸');
 assert.equal(tracker.sample(5,1,11),'甲乙丙丁');
 assert.equal(tracker.sample(3,1,11),'甲乙丙丁');
 assert.equal(tracker.sample(0,1,11),'甲乙丙丁');
 assert.equal(tracker.sample(11,1,11),'甲乙丙丁戊己庚辛壬癸');
});
test('unknown audio duration cannot invent a spoken prefix',()=>{
 const tracker=new SpokenPrefix('还没有播放的草稿');
 assert.equal(tracker.sample(10,0,0),'');
 assert.equal(tracker.sample(10,0,Number.NaN),'');
});

