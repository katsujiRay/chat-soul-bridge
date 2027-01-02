# chat-soul-bridge 运维与评测笔记（OPS_NOTES）

> 纳入 Git 仓库的长期运维备忘与评测口径记录，便于跨周复查与独立核验。

## 1. 常驻记忆库 `reader` 运维复查（2027-01-07 满周检查）

### ⚠️ 废弃日志提醒
- 远端历史遗留的 `bridge_err.log`（最后修改时间停在 `2026-12-26`）**已正式标废**：当前 `start.bat` 未做 `2>` 重定向，绝不可再以该文件为 `0 bytes` 作为“零报错”证据。
- 所有读写常驻子进程的健康指标统一读取与 `state/memory.db` 同目录的 **`state/memory-metrics.json`**（由 `src/db.js` 通过 `writeJsonAtomic` 落盘），并必须结合 **`updatedAt + staleAfterMs`** 判定进程是否存活（不能仅凭文件存在或旧 `pid` 判活）。

### 满周三条验收阈值
1. `reader.restarts === 0` 且 `reader.timeouts === 0`（任何 `> 0` 排查 `slowQueries` 与 `lastError`）。
2. `memory.db-wal <= 8~10 MB`（基线 `4.19 MB`，超 2 倍排查 WAL checkpoint 是否被阻塞）。
3. 暖查延迟：当 `reader.warmSamples >= 20` 时，要求 `reader.warmP95Ms < 50 ms` 且累计 `reader.warmHistogram` 中 `<=50ms` 占比 `>= 95%`；若 7 天真实调用 `< 20` 次，不以小样本最大值误判退化，改核对全量 `slowQueries` 并复跑固定压测脚本。

### 固定口径压测尺子（跨周可比）
```bash
python scripts/eval/bench-recall.py --db path/to/state/memory.db
```
- 固定协议：真实 `scripts/recall.py --stdio` 子进程管道、固定 23 词、1 次 `ping` 冷启 + 1 次预热 + 3 轮热查取中位数、`limit=20`。
- `715f5d7` 远端主库（51,230 行）已锁定基线：`cold=103.41ms | p50=1.14ms | p95=15.70ms | max=16.11ms | in_tx=False`。

## 2. 工具边界 40 条留出集评测备忘（`2e7de85` / `a7fe50e` / 32 工具基线）
- **31 工具基线（`a7fe50e`，无 router nudge，`2036a64` vs `a7fe50e`）**：40 条 `holdout_real` × 2 轮精确命中 `67.5% → 87.5%`、负样本严格误报 `57.5% (23/40) → 20.0% (8/40)`、负样本硬越界 `12.5% → 10.0%`、翻转 `6 → 2`。
- **32 工具含 `watch_video` + `--with-router` 3 轮标定基线（`7452dea`，归档 `scripts/eval/eval-baseline-4c.json`）**：
  - `holdout_real`（40 题 × 3 轮 = 120 次）：精确命中 `85.0%`（`102/120`）、负样本严格误报 `25.0%`（`15/60`，其中 **`10/15` 来自 `get_recent_messages`**）、负样本硬越界 `6.7%`（`4/60`）、`watch_video` 误触 `0/120`、`H24` 两/三轮稳定走 `[sing:]`。
  - **实测噪声地板重标**：`deepseek-flash` `temp=0` 在 40 题上的 3 轮两两翻转数为 **`[3, 7, 8]`（中位 `7`、最大 `8`、跨 3 轮曾翻转题数 `9/40`）**；因此 v2 的 `87.5%` 应读作 **`85~88%` 区间**而非精确点估计（但 `67.5% → 85~88%` 的 `+20pp` 方向远超噪声带）。
  - `micro_script_targets`（8 题 × 3 轮 = 24 次，旧 1 行 nudge）：精确命中 **`100.0%`（`24/24`，0 误报、0 翻转）**。**结论限定范围**：在这 8 道**显式请求/明确约束题面**上，三段式描述 + 1 行 nudge 已达 100%，无正向 headroom（保留这 8 题作为回归护栏）；**隐式机会场景（没人明说时是否主动调用）未测、留待后续**，将来重开前须先定义隐式场景的 ground truth（例如群里有人讲新梗没人让记，主动记下算加分还是打扰）。
  - `H23_real_sing_title` 第 3 轮漏调核查：实查 `eval-baseline-4c.json` 显示 `r3` 返回为空串 `""`（偶发空响应，`r1/r2` 均精确输出 `[sing:天地龙鳞]`），非标签格式错误。
- **表注口径**：
  - `多余伴随调用数` 按“调用次数 + 涉及场次”写清（`a7fe50e` 改前 `34` = 正 9 次 / 负 25 次共 18 场；改后 `14` = 正 8 次 / 负 6 次共 4 场）。
  - 剩余负样本严格误报主要集中在 `get_recent_messages`（占 `10/15`），下一轮压误报优先收紧其描述触发门槛。
- **`H25_real_impression_update` 审计备忘**：模型常先调 `chat_impression_read`（生产多轮循环中第 2 轮会再调 `chat_impression_update`），属单轮评测设定与生产多轮的差异，而非边界写错；下一版评测集考虑是否允许 `read → update` 两轮序列。
- **`get_recent_messages` 收紧结果（`37919fd`，v2 口径 `max_tokens=280`）**：
  - 同口径对照（均剔除 `finish=length` 空响应）：`holdout_real` 精确命中 **`102/119 (85.7%) → 105/115 (91.3%)`（`+5.6pp`）**；按原始 120 场分母为 `85.0% → 87.5%`（`+2.5pp`）；`get_recent_messages` 负样本误报 **`10/60 → 1/55`（-90%）**；防过严护栏 `A06 + R01 + R02 = 9/9`、`M01~M08 = 24/24`。
  - 线上漏调观测线索：因离线正样本护栏仅 3 题（`A06` + `R01` + `R02`），上线后在 `2027-01-07` 复查时顺手查一次 `memory.db` 中 `is_self=1` 回复是否出现被 `@` 后答非所问或含 `没看到前面 / 刚才说了啥 / 漏看了 / 不知道你们在聊啥` 等漏翻症状；若出现该类症状，优先放宽 `get_recent_messages` 的“被 @ 唤醒上下文截断”窄口子。
- **评测脚本 v3 口径边界（`max_tokens=1024` + `truncated` 统一归类）**：
  - 自硬正则体检轮起，`scripts/eval/run-eval-boundary.mjs` 升级为 `max_tokens=1024`（对齐线上生产配置）并对所有 `finish_reason === 'length'` 统一归类为 `truncated`（不计入有效分母），同时在结果 JSON 归档按正/负题拆分的每桶硬路由命中分布 `bucketHitStats`。因此 v3 结果不可与 v2（`419ccec`、`37919fd`，`max_tokens=280`）直接跨口径硬比，应与同批 v3 的 BEFORE/AFTER 对照。
  - 首轮 v3 同批对照（`eval-results-v3-router-audit.json`，480 次调用 `truncated=0, empty=0`）：`holdout_real` 精确命中 `90.8% → 90.8%`、`negFpStrict` `16.7% → 15.0%`、`anyPassFlipCases` `5 → 4`；`handcrafted` `A20` 假 `todo` 消除后从 `0/3` 恢复 `3/3`（`wrongToolPct 4.4% → 0.0%`）；按桶命中分布同步验证了 `H34(recall)/H37(draw)/H20(self_img)/A20(todo)/M03(todo)` 全部消除误注，并借 `bucketHitStats` 抓出修复了 `H14(diary)` 窗口过窄（`.{0,6} → .{0,14}`）。
  - **结构性结论（修正判据，离线可复算）**：判据定为**“负例误报中被调用的工具均不属于任何被路由桶的 `tools`（即 `routerAssistedFp === 0`）”**（比旧判据 `routedBuckets.length === 0` 更准确，能正确将“因图片触发 `meme` 桶但实际调 `chat_mood_adjust`”归回模型自发，且未来开启 `dynamicFilter=true` 依然成立）。在当前 4 个 set（80 题）、3 轮 0 截断、`routedBuckets` 为确定性硬路由快照的前提下：
    - `5e75a47` AFTER（已离线补齐 `summary` 的 `modelInitiatedFpCount / routerAssistedFpCount / modelInitiatedFpRate` 字段，原始 `runs` 未改）：`handcrafted` 与 `holdout_real` 均 `routerAssistedFp = 0`（文本硬正则层误导归零）；`micro_script_targets` 有 1 场 `M07 r2` 为 `hasImage` 触发 `meme` 桶后的 `meme_save`。
    - `578f845` 基线、`cf0ad36` `chat_todo` 轮与 `meme_list` 轮：**全 4 集（93 次有效负例评估）`routerAssistedFp` 均为 `0/93`**，剩余负例误报 100% 为模型自发误调（更换评测集须重新验证）。
- **`chat_todo` 工具描述收紧对照（v3 口径，独立两笔提交：`578f845` 基线 vs `cf0ad36` 改后）**：
  - 基线归档 `scripts/eval/eval-baseline-v3-model-fp.json`（`578f845`，240 次调用 `0` 截断 / `0` 空响应）；对照归档 `scripts/eval/eval-results-v3-todo-tighten.json`（`cf0ad36`，仅收紧 `src/tools.js` 与 `roles/persona-tools-detail.txt` 中 `chat_todo` 边界，240 次调用 `0` 截断 / `0` 空响应）。
  - **定向目标与防过严护栏（结论定性：H35 定点修复、同类泛化未证实）**：
    - `H35_real_todo_roast`：**`0/3 → 3/3`**（`chat_todo` 误调 `3/3 → 0/3`，描述层定点命中）；
    - `N08_casual_todo_joke`：**`3/3 → 3/3`**（全 3 轮 0 误调，稳住 `3/3` 硬门槛）；
    - 全部 4 条真实 `chat_todo` 正例护栏（`A03_todo_add` / `H09_real_todo_private` / `H19_real_todo_reminder` / `H20_real_todo_list`）：**`12/12 → 12/12`**（每题 `3/3`，零过严退化）；`A20`、`M03` 均保持 `3/3`；
    - 全 4 集负例 `chat_todo` 误调净额：**`3 → 1`**（但剩余这 1 场为**改后新出现的 `H30_real_sleep_time_banter` r2**，非 `H35` 残留，故不可宣称 `chat_todo` 误调已收口，仅记为 H35 定点修复）。
  - **分集 `modelInitiatedFpRate` 对照（按修正后的“工具-桶不相交”口径离线重算并已回填两份归档 `summary`，原始 `runs` 未改，零重跑）**：
    - `holdout_real`：`exactHitPct` `88.3% (106/120) → 89.2% (107/120)`、`negFpStrict` `21.7% (13/60) → 20.0% (12/60)`、`negFpForbid` `11.7% (7/60) → 10.0% (6/60)`、**修正后 `modelInitiatedFpRate` `21.7% (13/60) → 20.0% (12/60)`（`-1.7pp`；原 `routedBuckets=[]` 旧公式曾读出 `18.3% (11/60)`，差异来自 `H40 r2` 路由 `['meme']` 却调 `chat_mood_adjust`）**、`routerAssistedFpCount` `0 → 0`、`anyPassFlipCases` `6 → 4`；
    - `handcrafted`：`exactHitPct` `100.0% (90/90) → 96.7% (87/90)`、`negFpStrict` `0.0% → 8.3% (2/24)`、`negFpForbid` `0.0% → 0.0%`、**修正后 `modelInitiatedFpRate` `0.0% (0/24) → 8.3% (2/24)`（原旧公式曾读出 `4.2% (1/24)`，差异来自 `N05 r1` 路由 `['meme']` 却调 `chat_mood_adjust`）**、`routerAssistedFpCount` `0 → 0`（单轮方差：`N06 r1 memory_list`、`N05 r1 chat_mood_adjust`、`A22 r2 missed`，均不涉及 `chat_todo`）。
    - `micro_script_targets`：`24/24 → 23/24`（`M06 r2` 旧有 `chat_impression_read` 单轮模式），`modelInitiatedFpRate` `0/9 → 0/9`、`routerAssistedFp` `0 → 0`；`recent_msgs_guard`：`6/6 → 5/6`（`R02 r3` 多伴随 `chat_summary_read`）。
  - 只读 `positiveMissedBucketAudit` 注记：使用 `BUCKET_AUDIT_ROOTS` **粗筛代理词根**（非 `EXPLICIT_PATTERNS` 原样 `include`），检出 7 条**粗筛出的脆弱点候选**（`A01/A05/A09/A10/A19/H18/R01`）；7 题在改前改后均保持 `3/3` 全中，价值在于后续改提示词时作为回归观察点、防止无意打坏。
- **`meme_list` 工具描述收紧对照（v3 口径，复用 `cf0ad36` 为 BEFORE 基线，`scripts/eval/eval-results-v3-meme-tighten.json` 为 AFTER 归档）**：
  - 改动范围：仅收紧 `src/tools.js` 与 `roles/persona-tools-detail.txt` 中 `meme_list` 触发边界（去掉主语为模型自己的“想主动找一张”，改为“仅当对方明确要求找/发本地表情包且上下文未给 `[meme:名字]` 推荐时调用；闲聊顺嘴提到‘表情包’不查库”；零题面抄词；生产主动配图仍由上下文 `[meme:名字]` 行内直出承载）。
  - **预锁目标与五条护栏（全过硬门槛）**：
    - `H34_real_phone_meme_sync`：**`0/3 → 3/3`**（`meme_list` 误调 `3/3 → 0/3`）；全 4 集负例 `meme_*` 误调总数 **`3 → 0`**；
    - 五条护栏 **`A14_meme_list` / `A21_inline_meme` / `H16_real_meme_save` / `M07` / `N05` 全部 `3/3`（`15/15`）**；
    - `chat_todo` 全系锚点 `H35 / N08 / H30 / A03 / H09 / H19 / H20` 全部 `3/3`。
  - **分集结果与归因拆分（240 次调用 `0` 截断 / `0` 空响应，`routerAssistedFpCount = 0/93`）**：
    - `handcrafted`：`96.7% (87/90) → 100.0% (90/90)`、`modelInitiatedFpRate` `8.3% (2/24) → 0.0% (0/24)`、`anyPassFlipCases = 0`；
    - `micro_script_targets`：`23/24 → 24/24 (100%)`；`recent_msgs_guard`：`5/6 → 6/6 (100%)`；
    - `holdout_real`：`exactHitPct` `89.2% (107/120) → 94.2% (113/120)`、`negFpStrict` `20.0% (12/60) → 10.0% (6/60)`、`negFpForbid` `10.0% (6/60) → 5.0% (3/60)`、**`modelInitiatedFpRate` `20.0% (12/60) → 10.0% (6/60)`**、`routerAssistedFpCount` `0 → 0`。
    - **诚实归因注记**：`holdout_real` 负例误报净降 `6` 场（`12 → 6`）中，**确定来自 `meme_list` 收紧的为 `3` 场（`H34` `3 → 0`）**；其余净 `3` 场属于未改动工具的跨轮方差（`H01` `3→1`、`H06/H30/H40` 各 `1→0`，抵消 `H07 r3` 与 `H31 r2` 各 `0→1`）。当前全 80 题中仅剩 `H38_real_quota_banter`（`web_search` 3/3）一条稳定 3/3 误调。

## 3. 全 Key 探活记录（2027-01-02，远端生产机）
- `DASHSCOPE_API_KEY`（根 `.env`，供 `qwen3.8-omni-flash` / `qwen-audio-3.1-tts-plus`）：**HTTP 200 正常**，`qwen3.8-omni-flash` 已确认在线。
- `DEEPSEEK_API_KEY`（大肥鱼 `.env`）：**HTTP 200 正常**。
- `ZHIPU_API_KEY`（双 Bot `.env`，共用 `helperLlm: glm-4-flash`）：**HTTP 200 正常**。
- `imageGen.active`（双 Bot `config.json`）：均为 `antigravity`（未依赖硅基流动）。
- ✅ **`SILICONFLOW_API_KEY`（根 `.env` 与双 Bot `.env` 已更换新 Key 并实网验证，2027-01-02）**：
  - `BAAI/bge-m3` 语义向量召回：**HTTP 200 正常**（`1024` 维，与远端既有 `vectors.db` `mem_vec` 1,590 行同模型完全兼容、无需重建；实测 `searchSemanticVectors` 命中 Top-3 耗时 `354ms`）；
  - `FunAudioLLM/SenseVoiceSmall` QQ 语音条听写：**HTTP 200 正常**（实测 `transcribeIncomingVoice` 3.9s 中文语音转写完整准确，耗时 `952ms`，二次同音条命中双 Bot 共享缓存 `14ms`）。
- 远端运行身份确认：两只 Bot 同属 Windows 用户 `lee`，`os.tmpdir()` 共享缓存目录互通。

## 4. 后续待办（仓内唯一待办源，取代仓外临时 backlog.md）
- [x] **停止继续收紧正则，改为收紧 `chat_todo` 工具描述门槛**（独立提交落地：`578f845` 落指标与基线，`cf0ad36` 收紧 `chat_todo` 描述，`e05fca3` + 回填提交收口口径；`H35` `0/3 → 3/3` 定点修复、同类泛化未证实，`N08` `3/3`，4 条 `chat_todo` 正例 `12/12`，修正后 `holdout_real` `modelInitiatedFpRate` `21.7% (13/60) → 20.0% (12/60)`、`routerAssistedFp = 0/93`）。
- [x] **治理 `H34`（`meme_list` 三次全 `3/3` 误调）**：收紧 `meme_list` 描述触发门槛（复用 `cf0ad36` 为 BEFORE 基线），`H34` `0/3 → 3/3`、五条护栏 `A14/A21/H16/M07/N05` 全部 `3/3`（`15/15`）、负例 `meme_*` 误调 `3 → 0`、`holdout_real` `modelInitiatedFpRate` `20.0% → 10.0%`（含 3 场 `H34` 确定收益 + 3 场跨轮方差）。
- [ ] **后续模型自发误调观察（不追单轮噪声）**：`H01`（前三次归档为两次 `2/3` 一次 `3/3` 误调，本轮落为 `1/3`）按约定留待 `2027-01-07` 满周核查线上 `get_recent_messages` 漏翻线索后再决定是否再收；全库唯一剩余稳定 `3/3` 负例误调为 `H38`（`web_search`），视后续优先级单独评估。
- [x] **更换 `SILICONFLOW_API_KEY` 后补跑实网闭环**（2027-01-02 已完成：远端根 `.env` 及双 Bot `.env` 均已原子更新并实网验证，`SenseVoiceSmall` 3.9s 语音条 `952ms` 准确转写 + 共享缓存 `14ms`，`BAAI/bge-m3` `1024` 维兼容旧 `vectors.db` 1,590 行并实测 Top-3 召回 `354ms`）。
- [x] **滚动聊天摘要主语稳定性优化（`b2defc2` / `add4d49` / `be13b05` + 收口提交）**：
  - `src/identity.js` 抽出共用 `cleanSpeakerName / resolveCanonicalSpeakerName / buildTranscriptSpeakerIndex`，统一接入 `src/summary.js`（两条转录路径 + `reviving_raw` 两分支）、`src/diary.js:404` 及全部 6 处调用点；`transcript` 增加单调展示时间钳制（`<1min` 因果顺序）、`>=20 分钟` 新时段分隔线与只读 SQL `（配图发言）` 标注（零污染 `rows.length` / `lastHumanTs`）；`src/timeline.js` 支持全角 `【】（）` 与双层时间戳剥离；新增 6 条单测（`34/34` 全绿）。
  - `glm-4-flash` 3 场景 × 3 轮 × 3 变体（27 次）**smoke 对照**（`scripts/eval/summary-smoke/results-v1.json`，不做显著性宣称）：别名归一后三档事实覆盖均为 `9/9`；真正收益为**规范名与事实同句合规 `6/9 → 6/9 → 9/9`、禁用别名残留（含孤立简称 `铃音`）`3 → 3 → 0`、平均摘要字数 `141 → 135 → 108` 字（`-23%`，且注入标题头另缩 `25` 字并加入极短视角锚点）**。
  - **上线后实测补强（确定性后处理 + 高密度 45 条 fixture）**：远端重启实测 45 条高密度群聊显示 `glm-4-flash` 会偶发突破 `1~6` 条上限（10~22 条）并回流孤立别名（`铃音`/`本鱼`/`本喵`）。已落地零模型依赖确定性后处理：`cleanSummaryOutput` 按分号裁尾至 `maxClauses`（暂定 `8`，`summary.maxClauses` 可配，只留最新后半段并清句末「。」）+ `normalizeSummaryAliases` 单遍最长匹配、跳过「…」/『…』/“…”直接引语的无冲突孤立别名归一（含 `botName` 回退占位名守卫，防止 `星野铃音` 被误替换成 `星野机器人`）；`run-summary-smoke.mjs` 同时归档 `rawText` 与 `rawOk` 区分模型原始遵守度与后处理合规度；补齐 `SummaryTranscript-6` 单测与 45 条高密度 `S4_group_high_density_45` fixture。
  - **2027-01-07 满周摘要观察项**：① 重启接管后线上分句分布（据此微调 `maxClauses`）；② `start.bat` 日志重定向；③ 自指别名归一后的偶发重复语感（如“星野铃音表示星野铃音……”）；④ 中文无词边界潜在误替换（如“本鱼干”类组合词，当前线上未见）。
- [ ] **2027-01-07 满周运维复查**：重开两只 Bot `start.bat` 满一周后，核验 `state/memory-metrics.json`（按 `updatedAt + staleAfterMs` 判活）、`memory.db-wal <= 8~10 MB`、`scripts/eval/bench-recall.py` 固定压测尺子，以及 `memory.db` 中 `get_recent_messages` 收紧后的线上漏翻线索。
- [ ] **唱歌二期（待确定全频带真唱干声素材来源后启动）**：`15~20` 分钟 `44.1/48k` 无混响真唱干声 + `TTS 12k+` 高频空带 loss mask + 社区 `48k` 底模许可与稳定性验证。


