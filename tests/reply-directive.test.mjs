import test from 'node:test';
import assert from 'node:assert/strict';
import { extractInlineReplyDirective } from '../src/expression.js';

test('extractInlineReplyDirective handles all 7 first-line boundary cases', () => {
  const cases = [
    ['开头标准', '[reply:12345] 你说得对', '12345', '你说得对'],
    ['带空白与全角冒号', '   [quote ： 98765 ]  哈哈确实', '98765', '哈哈确实'],
    ['负数ID', '[reply:-2147483648] 收到', '-2147483648', '收到'],
    ['前面有标点或短语', '嗯，你说得对 [reply:123]', '123', '嗯，你说得对'],
    ['多气泡第二条不触发', '第一条气泡\n[reply:456] 第二条气泡', '', '第一条气泡\n[reply:456] 第二条气泡'],
    ['正文内其余字面标签不剥离', '[reply:111] 教你个用法：在开头写 [reply:222] 就能引用', '111', '教你个用法：在开头写 [reply:222] 就能引用'],
    ['超30字字面标签不误吃', '这是一段超过三十个字的普通科普正文说明怎么使用引用功能，比如写 [reply:999] 这样', '', '这是一段超过三十个字的普通科普正文说明怎么使用引用功能，比如写 [reply:999] 这样'],
  ];
  for (const [name, input, expectedId, expectedText] of cases) {
    const got = extractInlineReplyDirective(input);
    assert.equal(got.replyToMessageId, expectedId, `${name}: replyToMessageId`);
    assert.equal(got.text, expectedText, `${name}: text`);
  }
});
