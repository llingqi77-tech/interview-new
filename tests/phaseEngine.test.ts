import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initPhaseEngine,
  tickPhase,
  advancePhaseByKeyword,
  advanceOpening,
  skipReading,
  currentPhase,
  currentOpeningSpeaker,
  defaultOpeningOrder,
  phaseRemainingMs,
  stageUrgency,
  phaseProgress,
  formatCountdown,
  transitionKey,
  INTRO_TURN_MS,
  WARNING_MS,
  FREE_WRAP_MS,
  PANEL_QA_MIN_MS,
  PANEL_QA_MAX_MS,
  COUNTER_ASK_RANGE,
  LGD_PHASES,
  PANEL_PHASES,
  type PhaseConfig,
} from '../src/engine/phaseEngine.ts';

/** 测试用短时长配置 */
const config: PhaseConfig = {
  durationsMs: { READING: 1000, INTRO: 4000, FREE_DISCUSSION: 10_000, SUMMARY: 2000, GROUP_QA: 1000 },
  openingOrder: ['a1', 'a2', 'user'],
};

test('群面五阶段时长（开场语免倒计时/自我介绍4min/审题2min/自由讨论10min/总结5min）', () => {
  assert.equal(LGD_PHASES.length, 6);
  assert.equal(LGD_PHASES[0].id, 'OPENING');
  assert.equal(LGD_PHASES[0].manualAdvance, true);
  assert.equal(LGD_PHASES[0].durationMs, 0);
  assert.equal(LGD_PHASES[1].id, 'INTRO');
  assert.equal(LGD_PHASES[1].durationMs, 4 * 60 * 1000);
  assert.equal(LGD_PHASES[2].id, 'READING');
  assert.equal(LGD_PHASES[2].durationMs, 2 * 60 * 1000);
  assert.equal(LGD_PHASES[3].id, 'FREE_DISCUSSION');
  assert.equal(LGD_PHASES[3].durationMs, 10 * 60 * 1000);
  assert.equal(LGD_PHASES[4].id, 'SUMMARY');
  assert.equal(LGD_PHASES[4].durationMs, 5 * 60 * 1000);
  assert.equal(INTRO_TURN_MS, 60 * 1000);
  assert.equal(WARNING_MS, 0, '「还有 1 分钟」提醒已按产品决策关闭');
  assert.equal(FREE_WRAP_MS, 3 * 60 * 1000);
});

test('PRD 6.: 单面三阶段时长（自我介绍1min/问答8-10min/反问2min）', () => {
  assert.equal(PANEL_PHASES[0].durationMs, 60 * 1000);
  assert.ok(PANEL_PHASES[1].durationMs >= PANEL_QA_MIN_MS);
  assert.ok(PANEL_PHASES[1].durationMs <= PANEL_QA_MAX_MS);
  assert.equal(PANEL_PHASES[2].durationMs, 2 * 60 * 1000);
  assert.deepEqual([...COUNTER_ASK_RANGE], [2, 3]);
});

test('TC-01: 开场语说完即进，倒计时驱动其余阶段（开场→自我介绍→审题→自由讨论→总结→结束）', () => {
  let t = 0;
  let state = initPhaseEngine(t, 'lgd', config);
  assert.equal(currentPhase(state, 'lgd', config).id, 'OPENING');
  // 开场语阶段倒计时不推进
  assert.equal(tickPhase(state, t + 999_999, 'lgd', config, 0).changed, false);

  // 开场语播报结束 → 自我介绍
  let res = advanceOpening(state, t, 'lgd', config, 0);
  assert.equal(res.changed, true);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'INTRO');
  assert.equal(res.events[0].metadata?.reason, 'opening_done');
  state = res.state;

  // 自我介绍按人推进（每人 1 分钟）
  assert.equal(currentOpeningSpeaker(state, config, 'lgd'), 'a1');
  t += INTRO_TURN_MS;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(currentOpeningSpeaker(res.state, config, 'lgd'), 'a2');
  assert.equal(res.events[0].event_type, 'speak_grant');
  state = res.state;

  t += INTRO_TURN_MS;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(currentOpeningSpeaker(res.state, config, 'lgd'), 'user');
  state = res.state;

  t += INTRO_TURN_MS;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'READING');
  state = res.state;

  t += 1000;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'FREE_DISCUSSION');
  state = res.state;

  t += 10_000;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'SUMMARY');
  state = res.state;

  t += 2000;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'GROUP_QA');
  state = res.state;
  t += 1000;
  res = tickPhase(state, t, 'lgd', config, 0);
  assert.equal(res.state.finished, true);
  assert.equal(res.events[0].target, 'FINISHED');
});

test('TC-01: 与关键词检测冲突时以倒计时为准', () => {
  const state = { ...initPhaseEngine(0, 'lgd', config), phaseIndex: 2, phaseStartedAt: 0 }; // READING
  const res = tickPhase(state, 100, 'lgd', config, 0);
  assert.equal(res.events.some((e) => e.event_type === 'stage_change'), false);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'READING');
  const keyword = advancePhaseByKeyword(state, 100, 'lgd', config, 0);
  assert.equal(keyword.changed, false);
});

test('关键词兜底：自由讨论中可提前进入总结', () => {
  const state = { ...initPhaseEngine(0, 'lgd', config), phaseIndex: 3, phaseStartedAt: 0 };
  const res = advancePhaseByKeyword(state, 1000, 'lgd', config, 0);
  assert.equal(res.changed, true);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'SUMMARY');
  assert.equal(res.events[0].metadata?.reason, 'keyword');
});

test('自我介绍全部讲完即进入审题（不等满整段时长）', () => {
  const state = { ...initPhaseEngine(0, 'lgd', config), phaseIndex: 1, phaseStartedAt: 0, openingIndex: 0 };
  let s = state;
  for (let i = 0; i < 3; i++) {
    s = tickPhase(s, (i + 1) * INTRO_TURN_MS, 'lgd', config, 0).state;
  }
  assert.equal(currentPhase(s, 'lgd', config).id, 'READING');
});

test('默认真人先做自我介绍', () => {
  assert.deepEqual(defaultOpeningOrder(['c1', 'c2', 'c3']), ['user', 'c1', 'c2', 'c3']);
});

test('手动关闭审题：READING → FREE_DISCUSSION，产生 skip_reading 事件', () => {
  const state = { ...initPhaseEngine(0, 'lgd', config), phaseIndex: 2, phaseStartedAt: 0 };
  const res = skipReading(state, 500, 'lgd', config, 0);
  assert.equal(res.changed, true);
  assert.equal(currentPhase(res.state, 'lgd', config).id, 'FREE_DISCUSSION');
  assert.equal(res.events[0].event_type, 'stage_change');
  assert.equal(res.events[0].metadata?.reason, 'skip_reading');
});

test('「还有 1 分钟」提醒已关闭：任何阶段都不再产生 time_warning', () => {
  const cfg: PhaseConfig = { durationsMs: { READING: 180_000, FREE_DISCUSSION: 900_000 } };
  const reading = { ...initPhaseEngine(0, 'lgd', cfg), phaseIndex: 2, phaseStartedAt: 0 };
  for (const now of [0, 60_000, 125_000, 179_000]) {
    const res = tickPhase(reading, now, 'lgd', cfg, 0);
    assert.equal(
      res.events.some((e) => e.event_type === 'time_warning'),
      false,
      `READING 在 ${now}ms 不应再提醒还有 1 分钟`
    );
  }
});

test('自由讨论最后 3 分钟收尾提示仍然保留', () => {
  const cfg: PhaseConfig = { durationsMs: { FREE_DISCUSSION: 900_000 } };
  const free = { ...initPhaseEngine(0, 'lgd', cfg), phaseIndex: 3, phaseStartedAt: 0 };
  const wrap = tickPhase(free, 900_000 - FREE_WRAP_MS, 'lgd', cfg, 0);
  assert.ok(wrap.events.some((e) => e.event_type === 'wrap_up'));
});

test('阶段紧急度与进度', () => {
  const state = { ...initPhaseEngine(0, 'lgd'), phaseIndex: 3, phaseStartedAt: 0 };
  assert.equal(stageUrgency(state, 0, 'lgd'), 0);
  assert.ok(stageUrgency(state, 10 * 60 * 1000 - 10_000, 'lgd') > 0.9);
  const cfg: PhaseConfig = { durationsMs: { FREE_DISCUSSION: 10_000 } };
  const s2 = { ...initPhaseEngine(0, 'lgd', cfg), phaseIndex: 3, phaseStartedAt: 0 };
  assert.equal(phaseProgress(s2, 5000, 'lgd', cfg), 0.5);
  assert.equal(phaseRemainingMs(s2, 5000, 'lgd', cfg), 5000);
});

test('倒计时格式化', () => {
  assert.equal(formatCountdown(0), '00:00');
  assert.equal(formatCountdown(65_000), '01:05');
  assert.equal(formatCountdown(2 * 60 * 1000), '02:00');
});

test('结束后不再推进', () => {
  const state = { ...initPhaseEngine(0, 'lgd', config), finished: true };
  const res = tickPhase(state, 999_999, 'lgd', config, 0);
  assert.equal(res.changed, false);
  assert.equal(res.state.finished, true);
});

test('阶段切换引导语 key 映射', () => {
  assert.equal(transitionKey('lgd', 'OPEN', 'OPENING'), 'open->opening');
  assert.equal(transitionKey('lgd', 'OPENING', 'INTRO'), 'opening->intro');
  assert.equal(transitionKey('lgd', 'INTRO', 'READING'), 'intro->reading');
  assert.equal(transitionKey('lgd', 'READING', 'FREE_DISCUSSION'), 'reading->free');
  assert.equal(transitionKey('lgd', 'FREE_DISCUSSION', 'SUMMARY'), 'free->summary');
  assert.equal(transitionKey('lgd', 'SUMMARY', 'FINISHED'), 'summary->end');
  assert.equal(transitionKey('panel', 'OPEN', 'SELF_INTRO'), 'open->intro');
  assert.equal(transitionKey('panel', 'SELF_INTRO', 'QA'), 'intro->qa');
  assert.equal(transitionKey('panel', 'QA', 'COUNTER_ASK'), 'qa->counter');
  assert.equal(transitionKey('panel', 'COUNTER_ASK', 'FINISHED'), 'counter->end');
});


test('默认时长完整走完4人介绍、2分钟审题、10分钟讨论、5分钟总结', () => {
  const cfg = { openingOrder: ['user', 'c1', 'c2', 'c3'] };
  let state = advanceOpening(initPhaseEngine(0), 0, 'lgd', cfg, 0).state;
  for (let i = 0; i < 4; i++) {
    assert.equal(currentOpeningSpeaker(state, cfg), cfg.openingOrder[i]);
    assert.equal(tickPhase(state, i * 60000 + 59999, 'lgd', cfg, 0).changed, false);
    state = tickPhase(state, (i + 1) * 60000, 'lgd', cfg, 0).state;
  }
  assert.equal(currentPhase(state).id, 'READING');
  assert.equal(tickPhase(state, 359999, 'lgd', cfg, 0).changed, false);
  state = tickPhase(state, 360000, 'lgd', cfg, 0).state;
  assert.equal(currentPhase(state).id, 'FREE_DISCUSSION');
  state = tickPhase(state, 960000, 'lgd', cfg, 0).state;
  assert.equal(currentPhase(state).id, 'SUMMARY');
  assert.equal(tickPhase(state, 1259999, 'lgd', cfg, 0).state.finished, false);
  const qa = tickPhase(state, 1260000, 'lgd', cfg, 0).state;
  assert.equal(currentPhase(qa).id, 'GROUP_QA');
  assert.equal(tickPhase(qa, 1380000, 'lgd', cfg, 0).state.finished, true);
});
