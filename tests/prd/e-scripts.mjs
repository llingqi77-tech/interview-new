import assert from 'node:assert/strict';
import { load, need } from './_helpers.mjs';

const area = 'scripts';

const LGD = {
  'open->opening': '大家好，我是本场的主持面试官，欢迎各位参加今天的无领导小组讨论。我先说明本场流程：自我介绍每人 1 分钟、共 4 分钟，随后 2 分钟审题，接着 10 分钟自由讨论，随后 5 分钟总结陈词，再由面试官追问两轮。',
  'opening->intro': '下面进入自我介绍环节，每人 1 分钟，请先由你开始。',
  'intro->reading': '自我介绍结束。接下来进入审题环节，计时 2 分钟，题目已呈现在屏幕上，请先阅读题目，暂时不要发言。',
  'reading->free': '审题时间到。下面进入自由讨论，共 10 分钟。先请一位同学把控节奏，提出时间分配和讨论顺序，再围绕题目核心要点充分讨论。',
  'free->wrap': '讨论还剩 3 分钟，请大家围绕结论达成一致，为后面的总结做准备。',
  'free->summary': '讨论时间到，下面开始你们小组的总结陈词，共 5 分钟。',
  'summary->end': '时间到，本场面试到此结束。面试报告稍后生成',
};

const PANEL = {
  'open->intro': '你好，我是本场的主面试官。面试分为自我介绍、面试官提问、候选人反问三个阶段，大约 15分钟。先请你做 1 分钟自我介绍。',
  'intro->qa': '接下来进入提问环节，我和另外一位面试官会轮流提问，大约 8 到 10 分钟',
  'qa->rotate': '专业和经历的部分先聊到这里，接下来交由另一位面试官继续提问',
  'qa->counter': '提问环节结束。接下来是反问环节，时间 2 分钟，你可以向我们提 2 到 3 个问题。',
  'counter->end': '时间到，本场面试结束，感谢你的参与。正在为你生成评估报告，请稍候。',
};

const scriptChecks = (format, table, prefix, offset = 0) =>
  Object.entries(table).map(([transition, text], i) => ({
    id: `${prefix}${i + 1 + offset}`, area,
    title: `${format === 'lgd' ? '群面' : '单面'}引导语 ${transition}`,
    async run() {
      const m = await load('src/engine/phaseScripts.ts');
      need(m, 'scriptFor');
      const actual = m.scriptFor(format, transition);
      assert.equal(actual, text);
    },
  }));

export const checks = [
  ...scriptChecks('lgd', LGD, 'E'),
  ...scriptChecks('panel', PANEL, 'E', 7),
  {
    id: 'E13', area, title: '引导语由 TTS 播报并以字幕气泡展示',
    async run() {
      const m = await load('src/engine/phaseScripts.ts');
      need(m, 'scriptToMessage');
      const msg = m.scriptToMessage({ format: 'lgd', transition: 'intro->reading', atMs: 1234, speakerName: '陈锋' });
      assert.equal(msg.type, 'system');
      assert.equal(msg.senderName, '陈锋');
      assert.equal(msg.startMs, 1234);
      assert.ok(msg.content.includes('进入审题'));
      assert.equal(msg.source, 'llm');
    },
  },
  {
    id: 'E14', area, title: '「还有 1 分钟」提醒已关闭（产品决策）',
    async run() {
      const p = await load('src/engine/phaseEngine.ts');
      need(p, 'WARNING_MS', 'tickPhase');
      assert.equal(p.WARNING_MS, 0, 'WARNING_MS 应为 0（不提醒）');
      const cfg = { durationsMs: { READING: 180000 } };
      const s0 = { ...p.initPhaseEngine(0, 'lgd', cfg), phaseIndex: 2, phaseStartedAt: 0 };
      const r = p.tickPhase(s0, 125000, 'lgd', cfg, 0);
      assert.equal(r.events.some((e) => e.event_type === 'time_warning'), false, '不应再产生 time_warning 事件');
    },
  },
  {
    id: 'E15', area, title: '打断或提前完成环节时，一句话确认后直接切入下一阶段',
    async run() {
      const m = await load('src/engine/phaseScripts.ts');
      need(m, 'shortConfirm');
      const line = m.shortConfirm('lgd', 'reading->free');
      assert.ok(line.length <= 24, `确认语过长: ${line}`);
      assert.ok(line.includes('自由讨论'), '确认语未点明下一阶段');
    },
  },
  {
    id: 'E16', area, title: '引导语结构：宣布上一阶段结束 → 说明下一阶段目标时长要求 → 指定发言人/交出发言权',
    async run() {
      const m = await load('src/engine/phaseScripts.ts');
      need(m, 'scriptStructure');
      const s = m.scriptStructure('lgd', 'intro->reading');
      assert.ok(s.closing && s.closing.length > 0, '缺少上一阶段结束语');
      assert.ok(s.next && s.next.length > 0, '缺少下一阶段说明');
      assert.ok(s.handoff && s.handoff.length > 0, '缺少交出发言权');
    },
  },
];

