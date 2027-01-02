import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTimelineLines } from '../src/timeline.js';

test('TimelineParse-1: parses full-width brackets/colons and peels nested duplicate timestamp prefixes', () => {
  const raw = [
    '- 【17：02】【亲密群】：老大启动视听升级任务',
    '2. [17:00] 17:05 [亲密群] 老大决定晚餐随便吃点',
    '3) （18:30）(私聊) 老大：明天中午吃回锅肉',
  ].join('\n');

  const items = parseTimelineLines(raw, 10, 40, '老大');
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], { time: '17:02', source: '亲密群', text: '老大启动视听升级任务' });
  assert.deepEqual(items[1], { time: '17:05', source: '亲密群', text: '老大决定晚餐随便吃点' });
  assert.deepEqual(items[2], { time: '18:30', source: '私聊', text: '明天中午吃回锅肉' });
});
