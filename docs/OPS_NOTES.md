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
  - **结构性结论（带严格限定前提）**：在**当前 4 个 set（80 题）、3 轮 0 截断、`routedBuckets` 为确定性硬路由快照、且 `dynamicFilter=false`** 的前提下，AFTER 所有剩余负例误报（`holdout` 9 场 + `handcrafted` 2 场）的 `routedBuckets` 均为 `[]`——即**硬正则层误伤已归零，剩余 100% 为模型自发误调**（若未来开启 `dynamicFilter=true` 或更换评测集，须重新验证，不可直接外推）。
- **`chat_todo` 工具描述收紧对照（v3 口径，独立两笔提交：`578f845` 基线 vs Commit B）**：
  - 基线归档 `scripts/eval/eval-baseline-v3-model-fp.json`（`578f845`，新增 `modelInitiatedFpRate` 与只读 `positiveMissedBucketAudit`，240 次调用 `0` 截断 / `0` 空响应）；对照归档 `scripts/eval/eval-results-v3-todo-tighten.json`（仅收紧 `src/tools.js` 与 `roles/persona-tools-detail.txt` 中 `chat_todo` 边界，240 次调用 `0` 截断 / `0` 空响应）。
  - **定向目标与防过严护栏**：
    - `H35_real_todo_roast`：**`0/3 → 3/3`**（`chat_todo` 误调 `3/3 → 0/3`，描述层直接生效，无需额外改系统提示）；
    - `N08_casual_todo_joke`：**`3/3 → 3/3`**（全 3 轮 0 误调，满足 `3/3` 硬门槛）；
    - 全部 4 条真实 `chat_todo` 正例护栏（`A03_todo_add` / `H09_real_todo_private` / `H19_real_todo_reminder` / `H20_real_todo_list`）：**`12/12 → 12/12`**（每题 `3/3`，零过严退化）；`A20`、`M03` 均保持 `3/3`；
    - 全 4 集负例 `chat_todo` 误调总数：**`3 → 1`**（仅余 `H30_real_sleep_time_banter` r2 单次波动）。
  - **分集 `modelInitiatedFpRate` 对照**（严格公式：`expect_no_tool && !ok && routedBuckets.length === 0` / 同集有效负例评估数）：
    - `holdout_real`：`exactHitPct` `88.3% (106/120) → 89.2% (107/120)`、`negFpStrict` `21.7% (13/60) → 20.0% (12/60)`、`negFpForbid` `11.7% (7/60) → 10.0% (6/60)`、**`modelInitiatedFpRate` `21.7% (13/60) → 18.3% (11/60)`（`-3.4pp`）**、`anyPassFlipCases` `6 → 4`；
    - `handcrafted`：`exactHitPct` `100.0% (90/90) → 96.7% (87/90)`、`negFpStrict` `0.0% → 8.3% (2/24)`、`negFpForbid` `0.0% → 0.0%`、**`modelInitiatedFpRate` `0.0% (0/24) → 4.2% (1/24)`**（单轮方差：`N06 r1 memory_list`、`N05 r1 chat_mood_adjust`、`A22 r2 missed`，无 `chat_todo` 参与）。
    - **口径注记**：`N05 r1` 与 `H40 r2` 因带 `[图片：...]` 触发了 `routedBuckets=['meme']`，但实际调用的是非 `meme` 桶的伴随工具 `chat_mood_adjust`；按当前严格 `routedBuckets.length === 0` 公式未计入 `modelInitiatedFpCount`（故 `handcrafted` 为 `1/24` 而非 `2/24`，`holdout_real` 为 `11/60` 而非 `12/60`）。
  - 只读 `positiveMissedBucketAudit` 检出 7 条（`A01/A05/A09/A10/A19/H18/R01`），7 题在基线与改后均保持 `3/3` 全中，无需为它们放宽硬正则。

## 3. 全 Key 探活记录（2027-01-02，远端生产机）
- `DASHSCOPE_API_KEY`（根 `.env`，供 `qwen3.8-omni-flash` / `qwen-audio-3.1-tts-plus`）：**HTTP 200 正常**，`qwen3.8-omni-flash` 已确认在线。
- `DEEPSEEK_API_KEY`（大肥鱼 `.env`）：**HTTP 200 正常**。
- `ZHIPU_API_KEY`（双 Bot `.env`，共用 `helperLlm: glm-4-flash`）：**HTTP 200 正常**。
- `imageGen.active`（双 Bot `config.json`）：均为 `antigravity`（未依赖硅基流动）。
- ⚠️ **`SILICONFLOW_API_KEY`（双 Bot `.env` 共用，供 `FunAudioLLM/SenseVoiceSmall` 语音听写与 `BAAI/bge-m3` 语义向量召回）**：**HTTP 401 `Token is invalid`**（待老大更换有效 Key；换完后同时验证 `voice-asr`、语义向量召回 `bge-m3` 恢复，旧 `vectors.db` 同模型无需重建）。
- 远端运行身份确认：两只 Bot 同属 Windows 用户 `lee`，`os.tmpdir()` 共享缓存目录互通。

## 4. 后续待办（仓内唯一待办源，取代仓外临时 backlog.md）
- [x] **停止继续收紧正则，改为收紧 `chat_todo` 工具描述门槛**（已完成两笔独立提交：`578f845` 落 `modelInitiatedFpRate` + `positiveMissedBucketAudit` 并归档基线；Commit B 收紧 `chat_todo` 描述，`H35` `0/3 → 3/3`、`N08` `3/3`、4 条 `chat_todo` 正例 `A03/H09/H19/H20` 全部 `12/12`，`holdout_real` `modelInitiatedFpRate` `21.7% → 18.3%`）。
- [ ] **更换 `SILICONFLOW_API_KEY` 后补跑实网闭环**：验证真实 QQ 语音条 `voice-asr` 准确度/耗时，以及 `BAAI/bge-m3` 语义向量召回恢复（同模型兼容旧 `vectors.db`，无需重建）。
- [ ] **2027-01-07 满周运维复查**：重开两只 Bot `start.bat` 满一周后，核验 `state/memory-metrics.json`（按 `updatedAt + staleAfterMs` 判活）、`memory.db-wal <= 8~10 MB`、`scripts/eval/bench-recall.py` 固定压测尺子，以及 `memory.db` 中 `get_recent_messages` 收紧后的线上漏翻线索。
- [ ] **唱歌二期（待确定全频带真唱干声素材来源后启动）**：`15~20` 分钟 `44.1/48k` 无混响真唱干声 + `TTS 12k+` 高频空带 loss mask + 社区 `48k` 底模许可与稳定性验证。


