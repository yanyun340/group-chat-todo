import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEvidence, parseAndVerifyAIItems } from '../src/rules/evidence.js';

const chat = [
  '班长 09:15 明天下午5点前交高数作业，别忘',
  '文体委员 09:20 周五之前报名运动会，@全体成员'
].join('\n');

test('verifyEvidence 精准放行逐字证据并拦截改写或捏造内容', () => {
  const hit = verifyEvidence('明天下午5点前交高数作业，别忘', chat);
  assert.ok(hit);
  assert.equal(hit.lineNo, 1);

  assert.equal(verifyEvidence('明天下午6点前交高数作业', chat), null);
  assert.equal(verifyEvidence('a', chat), null);
});

test('parseAndVerifyAIItems 放行合法条目、100% 拦截无原文依据幻觉并去重', () => {
  const aiRaw = JSON.stringify({
    items: [
      {
        text: '明天下午5点前交高数作业',
        deadline: '明天下午5点前',
        source: '班长',
        type: 'task',
        state: 'todo',
        relevant: false,
        evidence: '明天下午5点前交高数作业，别忘',
        reasons: ['时间「明天下午5点前」']
      },
      {
        text: '明天下午5点前交高数作业',
        deadline: '明天下午5点前',
        source: '班长',
        type: 'task',
        state: 'todo',
        relevant: false,
        evidence: '明天下午5点前交高数作业，别忘',
        reasons: ['重复条目']
      },
      {
        text: '周日晚上提交不存在的英语论文',
        deadline: '周日晚上',
        source: '老师',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '周日晚上提交英语论文',
        reasons: ['AI 幻觉']
      }
    ]
  });

  const res = parseAndVerifyAIItems(aiRaw, chat, { origin: 'ai-text' });
  assert.equal(res.items.length, 1);
  assert.equal(res.dupes, 1);
  assert.equal(res.dropped, 1);
  assert.equal(res.droppedSamples.length, 1);
  assert.equal(res.items[0].origin, 'ai-text');
  assert.equal(res.items[0].source, '班长');
});
