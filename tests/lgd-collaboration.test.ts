import test from 'node:test';
import assert from 'node:assert/strict';
import { TOPIC_BANK } from '../src/data/topicBank.ts';
import { extractDiscussionQuestions } from '../src/engine/keyPoints.ts';
import { detectSummaryIntent } from '../src/engine/summaryIntent.ts';

test('四题的议程来自题面任务，排序题背景的8个需求不算小问', () => {
  const expected = [4, 2, 3, 4];
  Object.values(TOPIC_BANK).forEach((entries, index) => {
    const questions = extractDiscussionQuestions(entries[0].prompt);
    assert.equal(questions.length, expected[index]);
    assert.ok(questions.every((question) => question.length > 5));
  });
});

test('汇报自荐识别实际意图，排除拒绝及普通任务分工', () => {
  for (const text of ['我来汇报', '我负责最后的汇报', '我承担总结']) {
    assert.equal(detectSummaryIntent(text), true, text);
  }
  for (const text of ['我来分析风险', '我不想汇报', '不要让我来总结', '我来汇报不了']) {
    assert.equal(detectSummaryIntent(text), false, text);
  }
});
