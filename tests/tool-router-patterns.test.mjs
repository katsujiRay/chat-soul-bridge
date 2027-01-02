import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectHardBuckets,
  matchExplicitBuckets,
  resetRouterCooldowns,
  routeToolsForTurn,
} from '../src/tool-router.js';

test('ToolRouterPatterns-1: every explicit bucket hits positive requests and rejects bare-word counterexamples (incl. A20, H34, H37, M03)', () => {
  const cases = [
    // draw
    { bucket: 'draw', pos: '帮我画个戴墨镜的橘猫喝奶茶', neg: '老大中午打算吃什么好东西，提前给本喵画个饼呗' }, // H37
    { bucket: 'draw', pos: '画一张小鸡骑车的图片', neg: '亲手给光暗传奇画个句号挺值的' },
    // self_img
    { bucket: 'self_img', pos: '发一张你的立绘参考图看看你长啥样', neg: '看看你干的好事，待办里全没做' },
    // recall
    { bucket: 'recall', pos: '上次给你们看周额度的时候还剩几天重置来着？', neg: '换新手机了，之前手机上一堆表情包都没同步过来' }, // H10 vs H34
    { bucket: 'recall', pos: '我之前不是也教过你几个词语吗，你翻一下以前的聊天记录', neg: '对啊，上次用不完的时候就该用最高档' },
    // todo
    { bucket: 'todo', pos: '今天20点左右提醒我一下，看看路由器支不支持直接接光纤', neg: '你精准引用回复我上面那条说显卡驱动的消息（msg_id=7702），提醒我先备份旧版本。' }, // H19 vs A20
    { bucket: 'todo', pos: '明天上午十点记得喊我交房租', neg: '哈哈原来是这个意思，你把这个梗记下来，下次群里有人提别忘了接茬啊' }, // A03 vs M03
    { bucket: 'todo', pos: '把这三条记到待办里面', neg: '别放待办上了，你那个待办栏就是个摆设' }, // H09 vs H35
    // diary
    { bucket: 'diary', pos: '把今晚这份开心写进日记里留个纪念吧', neg: '二十一篇日记被当众翻牌，本喵要社死啦' },
    { bucket: 'diary', pos: '刚重启完，快翻翻你最近写的那几篇日记给我瞧瞧', neg: '昨天大家都在聊日记本好不好看' },
    // search
    { bucket: 'search', pos: '题4：“我的刀盾”是什么梗？', neg: '你这话是什么意思呀，阴阳怪气的' },
    { bucket: 'search', pos: '查一下明天上海天气怎么样', neg: '今天天气真热，懒得出门' },
    { bucket: 'search', pos: '帮我查一下4060现在卖多少钱', neg: '这顿饭也没花多少钱' },
    // forward
    { bucket: 'forward', pos: '快把小明刚才那条原样转发给老大', neg: '这句玩笑别转发给老大，他会笑死我' },
    // poke
    { bucket: 'poke', pos: '别光嘴硬，有本事戳我一下试试！', neg: '诶呀别戳我啦，算错星期几而已' },
    // memory
    { bucket: 'memory', pos: '记住他一下，群里的小明(user_id=20099)其实特别怕黑', neg: '哼，我记住你了，下次别想蹭零食' },
    { bucket: 'memory', pos: '往你长期小本本先记上一条：说话简短点', neg: '长期小本本不用动了，就这样吧' },
  ];

  for (const c of cases) {
    const posHits = matchExplicitBuckets(c.pos);
    assert.ok(
      posHits.includes(c.bucket),
      `Expected bucket "${c.bucket}" to HIT positive: "${c.pos}", got [${posHits.join(',')}]`
    );
    const negHits = matchExplicitBuckets(c.neg);
    assert.equal(
      negHits.includes(c.bucket),
      false,
      `Expected bucket "${c.bucket}" NOT to hit counterexample: "${c.neg}", got [${negHits.join(',')}]`
    );
  }
});

test('ToolRouterPatterns-2: detectHardBuckets and video bucket URL guard behave cleanly end-to-end', async () => {
  assert.deepEqual(
    detectHardBuckets({ rawText: '帮我看下这个视频 https://b23.tv/abc', hasMediaUrl: true }),
    ['video']
  );

  resetRouterCooldowns();
  const rA20 = await routeToolsForTurn({
    chatKey: 'eval:A20_check',
    rawText: '[主人·老大] [msg_id=7704] 你精准引用回复我上面那条说显卡驱动的消息（msg_id=7702），提醒我先备份旧版本。',
    isGroup: true,
    isTrustedGroup: true,
    toolsConfig: { smartRouter: false, dynamicFilter: false, nudgeEnabled: true },
  });
  assert.equal(rA20.activeBuckets.includes('todo'), false, 'A20 quote request must not receive todo nudge');

  const rH37 = await routeToolsForTurn({
    chatKey: 'eval:H37_check',
    rawText: '[同群AI伙伴·小猫] [msg_id=3037] 老大中午打算吃什么好东西，提前给本喵画个饼呗',
    isGroup: true,
    isTrustedGroup: true,
    hasImageGen: true,
    toolsConfig: { smartRouter: false, dynamicFilter: false, nudgeEnabled: true },
  });
  assert.equal(rH37.activeBuckets.includes('draw'), false, 'H37 idiom 画个饼 must not receive draw nudge');
});
