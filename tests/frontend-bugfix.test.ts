import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPermissionTimeout } from '../src/engine/deviceCheck.ts';

/**
 * 前端 bug 修复回归（2026-11 审计轮）。
 * - withPermissionTimeout 是行为级单测（真 promise 竞速语义）；
 * - 其余为接线级断言，与 tests/ui-wiring.test.ts 同一仓库惯例（无 DOM 测试运行器，
 *   组件行为靠源码模式锁定，防止修复被无意回退）。
 */

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

// ---------- 行为级：权限超时后迟到的 MediaStream 必须被回收 ----------

test('withPermissionTimeout：超时后迟到的流轨道被 stop（不常亮麦克风/摄像头）', async () => {
  let stopped = 0;
  const track = { stop() { stopped += 1; } };
  const stream = { getTracks: () => [track] };
  // 10ms 超时，但 getUserMedia 在 40ms 后才 resolve（权限弹窗停留后点允许）
  const late = new Promise((resolve) => setTimeout(() => resolve(stream), 40));

  await assert.rejects(withPermissionTimeout(late as Promise<unknown>, 10), /timeout/);
  await new Promise((r) => setTimeout(r, 80)); // 等迟到的 resolve 跑完回收
  assert.equal(stopped, 1, '迟到流的轨道必须被回收一次');
});

test('withPermissionTimeout：未超时的正常 resolve 不回收轨道', async () => {
  let stopped = 0;
  const track = { stop() { stopped += 1; } };
  const stream = { getTracks: () => [track] };
  const quick = Promise.resolve(stream);

  const got = await withPermissionTimeout(quick as Promise<unknown>, 1000);
  assert.equal(got, stream, '正常路径语义与 Promise 一致');
  assert.equal(stopped, 0, '未超时不得回收');
});

test('withPermissionTimeout：上游 reject 正常传播', async () => {
  const failing = Promise.reject(new Error('denied'));
  await assert.rejects(withPermissionTimeout(failing, 1000), /denied/);
});

// ---------- 接线级：源码模式断言（ui-wiring 同款惯例） ----------

test('DeviceCheck：摄像头预览在 passed 后补绑 srcObject（首测黑屏修复）', () => {
  const dc = read('src/components/DeviceCheck.tsx');
  assert.ok(
    /useEffect\(\(\) => \{[\s\S]{0,400}cameraStatus !== 'passed'[\s\S]{0,600}video\.srcObject = stream/.test(dc),
    '缺少 passed 后补绑 srcObject 的 effect'
  );
});

test('DeviceCheck：权限超时走 withPermissionTimeout（迟到流回收）', () => {
  const dc = read('src/components/DeviceCheck.tsx');
  assert.ok(/withPermissionTimeout/.test(dc), '未接入 withPermissionTimeout');
  assert.ok(!/Promise\.race\(\[/.test(dc), '不得回退为裸 Promise.race（会泄漏迟到流）');
  const engine = read('src/engine/deviceCheck.ts');
  assert.ok(
    /timedOut[\s\S]{0,600}getTracks\?\.\(\)[\s\S]{0,300}forEach\(\(t\) => t\.stop\(\)\)/.test(engine),
    '引擎层缺少迟到轨道回收逻辑'
  );
});

test('RoomStage：倒计时由 1s ticker 驱动（墙钟派生值不再冻结）', () => {
  const stage = read('src/components/RoomStage.tsx');
  const clock = read('src/components/roomClock.tsx');
  const room = read('src/components/InterviewRoom.tsx');
  assert.ok(/setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/.test(stage), '缺少 1 秒 ticker');
  assert.ok(/clearInterval\(timer\)/.test(stage), 'ticker 未清理');
  // 时钟经 context 下发给倒计时组件：房间主体被 memo 住，只有读时钟的三个组件重渲。
  assert.ok(/<RoomClockProvider value=\{now\}>/.test(stage), 'ticker 的 now 未下发给房间');
  assert.ok(/useRoomNow/.test(clock), '缺少时钟 context');
  assert.ok(/useRoomNow\(\)/.test(room), '倒计时组件未读时钟');
  assert.ok(!/now: Date\.now\(\),/.test(stage), '不得回退为渲染期一次性取值');
});

test('InterviewRoom：IME 组词回车不得触发发送', () => {
  const room = read('src/components/InterviewRoom.tsx');
  assert.ok(
    /e\.key === 'Enter' && !e\.nativeEvent\.isComposing/.test(room),
    'Enter 发送缺少 isComposing 守卫'
  );
});

test('InterviewRoom：转写区自动滚动到底部（保留手动上滚回看）', () => {
  const room = read('src/components/InterviewRoom.tsx');
  assert.ok(/transcriptRef/.test(room), '缺少转写区 ref');
  assert.ok(/scrollHeight - el\.scrollTop - el\.clientHeight < 120/.test(room), '缺少贴底判定');
  assert.ok(/el\.scrollTop = el\.scrollHeight/.test(room), '缺少跟底滚动');
});

test('App：进房防重入（双击不重复建会话）+ 报告重试携带视觉行', () => {
  const app = read('src/App.tsx');
  assert.ok(/enteringRoomRef/.test(app), '缺少进房防重入 ref');
  assert.ok(/if \(enteringRoomRef\.current\) return;/.test(app), '缺少防重入守卫');
  assert.ok(/finishedVisualRows/.test(app), '未暂存视觉行');
  assert.ok(
    /onRetry=\{\(\) => void finishSimulation\(finishedMessages, finishedEvents, sessionStartAt, finishedVisualRows\)\}/.test(app),
    '重试未携带视觉行（视觉维度会静默降级）'
  );
});

test('App：报告生成竞态守卫（旧请求晚归不得覆盖新报告）', () => {
  const app = read('src/App.tsx');
  assert.ok(/finishRunRef/.test(app), '缺少报告竞态守卫 ref');
  assert.ok(/const runId = \(finishRunRef\.current \+= 1\);/.test(app), 'finishSimulation 未登记 runId');
  assert.ok(/if \(finishRunRef\.current === runId\) setReport\(generated\)/.test(app), 'setReport 未比对 runId');
  assert.ok(/restart[\s\S]{0,120}finishRunRef\.current \+= 1/.test(app), 'restart 未使在途请求失效');
  assert.ok(
    /if \(finishRunRef\.current === runId\) setIsLoadingFeedback\(false\)/.test(app),
    '旧报告晚归会提前结束新会话的 loading 态'
  );
});

test('App：设备检测的 consent 必须写回（否则转写/事件/报告全不落库）', () => {
  const app = read('src/App.tsx');
  assert.ok(/setConsent\(result\.consentSaveTranscript\)/.test(app), 'enterRoom 丢失了 consent 写回');
});

test('App：取消进房后迟到的 createSession 不得把导航切进空房间', () => {
  const app = read('src/App.tsx');
  assert.ok(/enterRunRef/.test(app), '缺少进房生命周期 token');
  assert.ok(/enterRunRef\.current !== run/.test(app), '未校验 createSession 返回时的生命周期');
  assert.ok(/deleteSession\(session\.id\)/.test(app), '孤儿会话未清理');
  assert.ok(/restart[\s\S]{0,160}enterRunRef\.current \+= 1/.test(app), 'restart 未作废在途进房请求');
});

test('RoomStage / InterviewRoom：默认关闭麦克风，点按抢话和结束', () => {
  const stage = read('src/components/RoomStage.tsx');
  const room = read('src/components/InterviewRoom.tsx');
  assert.ok(stage.includes('controller.toggleRecording()'));
  assert.ok(!room.includes('onToggleMute'));
  assert.ok(room.includes('抢话并发言') && room.includes('结束发言'));
  assert.ok(/onClick=\{onVoiceInput\}/.test(room));
  assert.ok(/onTyping\?\.\(\)/.test(room), '文字输入未上报用户活动');
});

test('InterviewRoom：审题卡片提供手动关闭按钮并接到 controller.skipReading', () => {
  const room = read('src/components/InterviewRoom.tsx');
  const stage = read('src/components/RoomStage.tsx');
  assert.ok(/data-testid="reading-close"/.test(room), '审题卡片缺少手动关闭按钮');
  assert.ok(/onSkipReading: \(\) => controller\.skipReading\(\)/.test(stage), '关闭按钮未接到 controller');
});
