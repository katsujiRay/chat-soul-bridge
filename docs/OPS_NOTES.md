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
- **`get_recent_messages` 收紧后的线上漏调观测线索**：因离线正样本护栏仅 3 题（`A06` + `R01` + `R02`），上线后在 `2027-01-07` 复查时顺手查一次 `memory.db` 中 `is_self=1` 回复是否出现被 `@` 后答非所问或含 `没看到前面 / 刚才说了啥 / 漏看了 / 不知道你们在聊啥` 等漏翻症状；若出现该类症状，优先放宽 `get_recent_messages` 的“被 @ 唤醒上下文截断”窄口子。

## 3. 全 Key 探活记录（2027-01-02，远端生产机）
- `DASHSCOPE_API_KEY`（根 `.env`，供 `qwen3.8-omni-flash` / `qwen-audio-3.1-tts-plus`）：**HTTP 200 正常**，`qwen3.8-omni-flash` 已确认在线。
- `DEEPSEEK_API_KEY`（大肥鱼 `.env`）：**HTTP 200 正常**。
- `ZHIPU_API_KEY`（双 Bot `.env`，共用 `helperLlm: glm-4-flash`）：**HTTP 200 正常**。
- `imageGen.active`（双 Bot `config.json`）：均为 `antigravity`（未依赖硅基流动）。
- ⚠️ **`SILICONFLOW_API_KEY`（双 Bot `.env` 共用，供 `FunAudioLLM/SenseVoiceSmall` 语音听写与 `BAAI/bge-m3` 语义向量召回）**：**HTTP 401 `Token is invalid`**（待老大更换有效 Key；换完后同时验证 `voice-asr`、语义向量召回 `bge-m3` 恢复，旧 `vectors.db` 同模型无需重建）。
- 远端运行身份确认：两只 Bot 同属 Windows 用户 `lee`，`os.tmpdir()` 共享缓存目录互通。

