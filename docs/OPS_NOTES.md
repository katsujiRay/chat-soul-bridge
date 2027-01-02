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

## 2. 工具边界 40 条留出集评测备忘（`2e7de85` / `a7fe50e`）
- **噪声地板**：`deepseek-flash` `temp=0` 两轮对照中存在 `2` 场自然翻转（`H03 r2`、`H35 r2`）；后续判定“有真实差异”至少需要 **`>= 3` 场翻转** 才算信号。
- **表注口径**：
  - `多余伴随调用数` 按“调用次数 + 涉及场次”写清（改前 `34` = 正 9 次 / 负 25 次共 18 场；改后 `14` = 正 8 次 / 负 6 次共 4 场）。
  - 剩余 8 场负样本严格误报中有 5 场来自 `get_recent_messages`，下一轮压误报优先收紧其描述触发门槛。
- **`H25_real_impression_update` 审计备忘**：模型两轮均先调 `chat_impression_read`（生产多轮循环中第 2 轮会再调 `chat_impression_update`），属单轮评测设定与生产多轮的差异，而非边界写错；下一版评测集考虑是否允许 `read → update` 两轮序列。

## 3. 全 Key 探活记录（2027-01-02，远端生产机）
- `DASHSCOPE_API_KEY`（根 `.env`，供 `qwen3.8-omni-flash` / `qwen-audio-3.1-tts-plus`）：**HTTP 200 正常**，`qwen3.8-omni-flash` 已确认在线。
- `DEEPSEEK_API_KEY`（大肥鱼 `.env`）：**HTTP 200 正常**。
- `ZHIPU_API_KEY`（双 Bot `.env`，共用 `helperLlm: glm-4-flash`）：**HTTP 200 正常**。
- `imageGen.active`（双 Bot `config.json`）：均为 `antigravity`（未依赖硅基流动）。
- ⚠️ **`SILICONFLOW_API_KEY`（双 Bot `.env` 共用，供 `FunAudioLLM/SenseVoiceSmall` 语音听写与 `BAAI/bge-m3` 语义向量召回）**：**HTTP 401 `Token is invalid`**（待老大更换有效 Key；换完后同时验证 `voice-asr`、语义向量召回 `bge-m3` 恢复，旧 `vectors.db` 同模型无需重建）。
- 远端运行身份确认：两只 Bot 同属 Windows 用户 `lee`，`os.tmpdir()` 共享缓存目录互通。

