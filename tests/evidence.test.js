import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEvidence, verifyAIItem, parseAndVerifyAIItems } from '../src/rules/evidence.js';
import { parseLine } from '../src/rules/extractor.js';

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

test('parseLine 过滤带 Emoji 的通知字段标签，verifyAIItem 向上回溯多行发言人并保留完整时间段', () => {
  // 1. 带 Emoji 前缀的字段标签绝不能误认成发言人
  assert.equal(parseLine('⏰时间：12月16号（周三）15:00-18:00').speaker, '');
  assert.equal(parseLine('📍地点：示例校园广场').speaker, '');
  assert.equal(parseLine('📌主题：心理游园会').speaker, '');

  // 2. 多行长通知中 evidence 落在「⏰时间：」行时，应向上回溯真实发言人并保留 21 字完整时间段
  const longNotice = [
    '活动干事 12:10 【心理游园会预告】',
    '📌主题：校园减压闯关',
    '⏰时间：12月16号（周三）15:00-18:00',
    '📍地点：示例校园广场（西区礼堂旁）'
  ].join('\n');

  const item = verifyAIItem({
    text: '12月16日15:00-18:00到示例校园广场参加心理游园会',
    deadline: '12月16号（周三）15:00-18:00',
    source: '⏰时间',
    type: 'note',
    state: 'todo',
    relevant: false,
    evidence: '⏰时间：12月16号（周三）15:00-18:00'
  }, longNotice, { origin: 'ai-vision' });

  assert.ok(item);
  assert.equal(item.source, '活动干事', '误填的字段标签应被过滤并回溯为真实发言人');
  assert.equal(item.deadline, '12月16号（周三）15:00-18:00', '完整时间段不应在 16 字符处被截断');
});
