# chat-soul-bridge

> 仓库地址：[https://github.com/katsujiRay/chat-soul-bridge](https://github.com/katsujiRay/chat-soul-bridge)
>
> 致谢：感谢 qq-bridge 作者开源，本项目基于 qq-bridge 更改。

一个轻量、清爽、全本地记忆驱动的 **Chat（OneBot v11）↔ 多大模型通用桥接框架**（原生支持 **Gemini、DeepSeek、OpenAI GPT、Claude、Antigravity CLI** 以及任意 OpenAI 兼容接口如智谱 GLM / 硅基流动 / Qwen / Kimi / OpenRouter / Ollama）。

无需复杂中间件，基于 **Node.js 22+（原生 SQLite + `@google/genai` + 零依赖 OpenAI / Anthropic 协议适配）** 与 **Python 3（SQLite FTS5 全文检索 + 可选向量融合）** 构建，支持多 Bot 同框架物理隔离多开、共用免费小模型滚动聊天摘要、三层本地热梗库、动态表情包/小黄脸引擎、四级隐私隔离、好感度与心情双向联动、多协议 AI 画图、拟人化分条回复与群聊乐子单向搬运。

---

## 核心特性

- **多模型自由接入 + 共用免费小模型（`helperLlm`）**：
  - **Google Gemini**：原生 `@google/genai` Interactions API（`protocol: "gemini"`，支持自定义 `baseUrl`）。
  - **OpenAI 兼容生态（DeepSeek / GPT / 智谱 GLM / 硅基流动 / Qwen / Kimi / OpenRouter / Ollama 等）**：原生 `/chat/completions`（`protocol: "openai"` + 自定义 `baseUrl`）。
  - **Anthropic Claude**：原生 `/v1/messages` 协议（`protocol: "anthropic"`，支持 Claude 全系及兼容中转）。
  - **Google Antigravity CLI（`protocol: "agy-cli"`）**：通过 `agy --input-format stream-json --output-format stream-json` 无头长连接复用本机登录凭证（免 API Key），并原生桥接全部聊天工具。
  - **共用免费小模型（`helperLlm`）**：多 Bot 可共用根目录 `.env` 的同一份免费小模型 Key（默认推荐智谱免费 `glm-4-flash` / `glm-4-flash-250414`，国内直连 ~0.4 秒），一鱼三吃同时驱动 **滚动聊天摘要 + 群聊语义裁判 + 后台异步偷学新梗**，主模型只专心演角色、省大量额度。
  - **零写死 & 自动降级链**：所有模型与接口地址统一配置在 `config.json`，支持主模型 + 备用模型顺延降级，并共享同一套本地 `state/context.db`，**切模型不丢上下文**。
- **全本地五层记忆 + 详尽滚动摘要瘦身（`src/summary.js`）**：
  1. **小模型滚动脉络摘要（`state/summaries.json`）**：直接用 Node 原生 `node:sqlite` 只读查询 `state/memory.db`，后台异步增量滚动生成详尽摘要（默认上限 **480 字**，0ms 不阻塞回复），按 `memoryPrivacy` 三级隔离自动拼装（**主人私聊 ↔ 亲密小群天然互通近况**，外群严格隔离）；有新鲜摘要时自动将每轮原始对话窗瘦身至 **2 轮 + 群聊 3 条原话尾巴**，立省 **80%+ 主模型 token**；未配小模型或暂无摘要时无缝回退完整条数。
  2. **短期滑窗上下文（`state/context.db`）**：无状态 `store: false` 全本地维护，跨重启与切模型不丢上下文，内置 **12h / 48h 时间阶梯自然淡出**。
  3. **群聊实时背景缓存**：静默缓存每个群最近 30 条发言（含未触发的路人水聊），支持跨聊 0ms 关键词联想。
  4. **长期小本本（`state/memory.json`）与人物印象库（`state/impressions.db`）**：记住喜好/约定与按账号分群隔离的人物档案（大群 O(1) 精准注入防漂移），`/reset` 也不忘。
  5. **全量历史归档与日记（`state/memory.db`）**：每一条收发消息、图片图注与每日 Markdown 日记实时建立 **FTS5 全文索引**，`chat_recall` 毫秒级翻查往事。
- **三层本地梗库与入戏玩梗引擎（`src/slang.js` / `state/slang.db`）**：
  - **第 1 层**：启动幂等预装 70+ 精选网络热梗与空耳种子库（不覆盖自定义）。
  - **第 2 层**：0 成本旁听群聊跨发言者重复词捕捉 + 跳戏短语限时搜梗（萌娘百科官方 MediaWiki API 完整梗段提取 + 网页搜索回退）。
  - **第 3 层**：可选后台轻量模型异步偷学新梗与群内自造黑话（`slang.asyncLlmLearn`），支持 `chat_slang_learn` 主动学梗（公开梗全局共享、群黑话按群严格隔离），配合「入戏接茬」规范杜绝戏外百科科普腔。
- **动态表情包（meme）与原生小黄脸 / Emoji 触发引擎（`src/expression.js`）**：
  - 0ms 按对话气氛、表情包标签匹配度与轮次/时间双冷却动态决定是否提示配图或点缀表情，严肃求助或极低落场景自动 0 字节静音。
  - **零轮次内联发图 `[meme:名字]`**：模型在回复末尾顺手写 `[meme:文件名]`，桥接自动剥离标签发出 `tools/meme/` 真图，不额外消耗工具轮次也不污染上下文。
  - **OneBot 原生小黄脸双向解析**：收消息把系统表情转成 `[doge]` `[吃瓜]` 让模型看懂，发消息自动转回真实小黄脸；关闭 `faceEnabled` 时发送与落盘双层硬剥离已知短码，绝不把字面 `[doge]` 露出到聊天里。
  - **支持主动冒泡配图**：冷场主动找你聊时同样可顺手配图或单丢贴景表情包破冰。
- **好感度与心情双向联动（`state/emotion.json`）**：
  - **3 种性格表达风格预设**（`emotion.style`：`balanced` 中性自然 / `direct` 直球黏人 / `tsundere` 傲娇拉扯），注入 Prompt 彻底隐藏阿拉伯分数防出戏。
  - **好感度（`0~100`）**：仅对管理员（`ownerId`）私聊生效，「双轨增长 + 惰性衰减」——每条私聊被动 `+0.05`（日封顶 `+0.5`），日总上限 `+2`，主动调整 60 分钟冷却，里程碑（`+3~+5`）7 天周额度，80+/90+ 边际递减；超 24h 无互动按天 `-1`（保底 `25`）。
  - **心情（`-100~+100`）**：前 30 分钟不淡、之后每小时回归 8 点、5 分钟冷却；支持外群脱敏同步情绪底色（`syncMoodToExternalGroups`，强制抹除私聊原因绝不泄密）；由负转正自动奖励好感 `+0.5` 并带回低落原因自然翻篇。
- **代码级四层隐私隔离（`memoryPrivacy`）**：
  - **管理员私聊（`ownerId`）**：全库互通（私聊 + 群聊摘要 + 小本本 + 日记 + 待办 + 情感状态）。
  - **信任亲密小群（`trustedGroups`）**：与管理员私聊互通记忆、摘要、小本本、日记与待办，不跨查无关外群。
  - **熟人互通群（`privateMemoryGroups`）**：打通管理员私聊日常聊天记忆与人物印象供心里有数，但**代码层硬禁日记、待办、情感、私聊原图与小本本读写工具**，并强制附加防泄密护栏。
  - **普通外部群**：代码层全量隔离，仅限当前群聊记录与本群摘要，杜绝群聊泄密。
- **多模态看图（含动态 GIF）& 多协议 AI 画图（`src/image-gen.js`）**：
  - 自动下载图片与商城大表情（`mface`），内置零依赖 GIF 解码与关键帧分镜拼图渲染器（`src/gif.js`），原图归档至 `state/media/` 并异步补写图注进 FTS5。
  - **`chat_draw_image` 支持多后端自由切换**：
    - `antigravity`（`protocol: "agy-cli"`，调用本机 `agy` 内置 `image-generator` 子代理，免 Key 且支持带 `assets/` 参考图）；
    - `zhipu`（智谱免费 `cogview-3-flash`，直接复用 `ZHIPU_API_KEY`，国内直连）；
    - `siliconflow`（Kolors / FLUX）、`gemini` 原生生图、`openai` 兼容 `/images/generations`。
- **拟人化聊天节奏、防八股重 Roll & 内置风控护栏（`src/safety.js`）**：
  - 按换行拆成 1~4 条短气泡（首句随机 `1.5~3.5s`、后续按字数停顿），内置轻量防八股重 Roll（`reply.clicheFilter`）拦截客服分点腔与百科科普腔。
  - 统一发信出口风控护栏：双层滑窗限流（持久化 `state/rate-limit.json`）、全局防撞发包间距、敏感路径/密钥外发审计、OneBot `retcode` 连续异常自动熔断。
- **智能群聊唤醒 + 主动冒泡 + 群聊乐子单向搬运**：
  - 群聊支持 `@`、引用、关键词、话题热度、回声直判、免配小模型语义裁判与多 Bot 防互怼（`maxConsecutiveWithoutOwner`）。
  - 主动冒泡（`proactive`）：重启自动从数据库恢复真实冷场时间，冷场超 2 倍/4 倍阈值自动递增概率（`35% → 65% → 85%`），12 小时未回自动解锁，内置夜间免打扰。
  - **群聊乐子单向搬运（`forward.funShare`）**：任意非黑名单群均可单向用 `chat_forward_messages` 把搞笑名场面转给主人私聊（严禁转给其他群或陌生人）；主人静默超 10 分钟 + 群里出现搞笑/玩梗气氛 + 满足 45 分钟全局冷却时轻推 1 行可选提示，防刷屏不打扰。

---

## 系统架构

```text
Chat 客户端 <--> OneBot v11 网关 (SnowLuma / NapCat 等)
                      │  WebSocket (收消息/拍一拍) + HTTP API (发消息/拉历史)
                      ▼
              chat-soul-bridge (src/index.js)
               ├── src/llm.js         ──> 统一多模型路由（Gemini / OpenAI 兼容 / Anthropic / Antigravity CLI）
               ├── src/summary.js     ──> state/summaries.json (共用免费小模型滚动摘要 + 隐私分级拼装 + 自动瘦身)
               ├── src/slang.js       ──> state/slang.db (三层本地梗库 + 萌娘百科搜梗 + 群黑话隔离)
               ├── src/expression.js  ──> 动态表情包/小黄脸触发 + [meme:名字] 零轮次发图 + 群聊乐子搬运提示
               ├── src/image-gen.js   ──> 多协议 AI 画图（agy-cli / 智谱 cogview-3-flash / Gemini / OpenAI 兼容）
               ├── src/context-db.js  ──> state/context.db (Node 原生 SQLite 短期滑窗 + 12h/48h 淡出)
               ├── src/impressions.js ──> state/impressions.db (人物印象库 + 大群 O(1) 防漂移注入)
               ├── src/emotion.js     ──> state/emotion.json (好感度与心情双向联动 + 三套性格预设)
               ├── src/todos.js       ──> state/todos.json (动态待办清单 + 零轮询单定时器准点提醒)
               ├── src/identity.js    ──> 代码层身份防冒充与场景认知
               ├── src/safety.js      ──> 统一风控护栏（双层限流 / 发包节流 / 敏感审计 / retcode 熔断）
               ├── src/sync.js        ──> 确定性离线同步门控（收敛落盘返回 status: success）
               ├── src/memory.js      ──> state/memory.json & tools/Diary/YYYY-MM-DD.md
               ├── src/meme.js        ──> tools/meme/ (本地表情包百宝箱)
               └── src/db.js          ──> scripts/memory-db.py & scripts/recall.py
                                                └── state/memory.db (SQLite + FTS5 全量记忆库)
```

---

## 目录结构

```text
chat-soul-bridge/
├── src/
│   ├── index.js             # 主入口：OneBot WS 连接、唤醒策略、分条发送、主动冒泡、共用小模型调度
│   ├── bootstrap.js         # 入口最前置引导（切换子 Bot 数据目录 + 加载分层 .env）
│   ├── runtime.js           # 多 Bot 运行时解析、分层 .env（子目录优先覆盖根目录）与共用资源回退
│   ├── snowluma-discover.js # 动态扫描协议端目录，自动发现 OneBot 注入配置与端口就绪检测
│   ├── bot-scaffold.js      # 自动生成 bots/<名称>/ 独立目录 + 无损补齐老配置新增字段
│   ├── config.js            # 统一配置加载、默认值合并与旧顶层字段向下兼容
│   ├── llm.js               # 多模型统一协议适配层（Gemini / OpenAI 兼容 / Anthropic / Antigravity CLI）
│   ├── summary.js           # 免费小模型滚动聊天摘要引擎（直读 memory.db + 三级隔离拼装 + 上下文瘦身）
│   ├── slang.js             # 三层本地梗库与嗅梗引擎（萌娘百科 API + 跨人重复捕捉 + 后台异步学梗）
│   ├── slang-seeds.js       # 预装 70+ 精选网络热梗与空耳种子库
│   ├── expression.js        # 动态表情包/小黄脸/Emoji 引擎、[meme:名字] 零轮次发图与群聊乐子搬运判定
│   ├── gif.js               # 零依赖纯 JS GIF87a/89a 解码与关键帧分镜拼图 PNG 渲染器
│   ├── image-gen.js         # 多协议 AI 画图引擎（agy-cli / 智谱 / 硅基流动 / Gemini / OpenAI 兼容）
│   ├── context-db.js        # 本地短期对话滑窗数据库（state/context.db）
│   ├── db.js                # Python SQLite + FTS5 写入与 recall.py 检索封装
│   ├── tools.js             # 内置工具声明、执行分发与代码级隐私/安全守卫
│   ├── memory.js            # 长期小本本、日记、跨聊联想与内存最近消息缓存
│   ├── media-archive.js     # 图片记忆归档库（state/media/，LRU 清理 + 原图回看与追回）
│   ├── emotion.js           # 好感度与即时心情双向联动引擎（state/emotion.json）
│   ├── todos.js             # 动态待办清单（state/todos.json，零轮询单定时器准点提醒）
│   ├── impressions.js       # 人物印象数据库（state/impressions.db，按账号建档与按群隔离）
│   ├── identity.js          # 代码层身份校验、防冒充标签与场景认知
│   ├── safety.js            # 统一风控护栏（双层限流、全局发包节流、敏感审计、retcode 熔断）
│   ├── forward.js           # 合并转发自动展开（含嵌套与内嵌图）与消息单条/打包转发
│   ├── sync.js              # 确定性离线同步门控（等待客户端真上线 -> 收敛检测 -> 返回 status: success）
│   ├── persona.js           # 人设文件解析（自动热加载角色名、唤醒词与兴趣话题）
│   └── meme.js              # 本地表情包文件夹管理（偷图、去重、检索、发送）
├── scripts/
│   ├── start-bot.mjs        # 统一启动器（支持根目录单 Bot 及 --bot=<名称> / --data-dir=<路径> 多开）
│   ├── init-env.mjs         # 环境初始化 + SnowLuma/NapCat 交互发现 + 老配置无损补键向导（npm run init）
│   ├── sync-offline.mjs     # 离线记忆库同步脚本（npm run sync-memory）
│   ├── recover-media.mjs    # 历史图片原图追回脚本（npm run recover-media）
│   ├── memory-db.py         # 初始化与常驻写入 state/memory.db（含 FTS5 索引）
│   ├── recall.py            # 本地记忆库检索（FTS5 + LIKE + 可选向量 RRF 融合）
│   └── import-history.mjs   # 从 OneBot 网关迁移历史私聊/群聊记录到 memory.db
├── roles/
│   └── persona-tools-detail.txt # 全部 Bot 自动共用的通用工具、入戏接梗与安全规范（与具体角色解耦）
├── bots/                        # 自动生成的多 Bot 独立运行目录（已加入 .gitignore，按账号隔离）
│   └── bot_<ID>/
│       ├── start.bat            # 双击单开该 Bot（共享根目录 src/ 代码）
│       ├── config.json          # 该 Bot 独立配置（自动预填端口/Token/botId，重跑 init 无损补齐新项）
│       ├── .env                 # 该 Bot 独立模型 API Key（优先覆盖根目录 .env）
│       ├── roles/persona.txt    # 该 Bot 独立人设卡（保存即热更新）
│       ├── tools/Diary/         # 该 Bot 独立每日 Markdown 日记目录
│       ├── tools/meme/          # 该 Bot 独立本地表情包目录
│       ├── assets/              # 该 Bot 独立三视图/参考图目录
│       └── state/               # 该 Bot 独立数据库与状态文件（100% 物理隔离）
├── config.example.json          # 脱敏全量注释配置母板（供 init 自动生成与无损补键）
├── .env.example                 # 环境变量母板
├── init.bat                     # Windows 一键初始化与协议端自动发现向导
└── package.json
```

---

## 快速开始

### 1. 环境准备

- **Node.js** `>= 22.12.0`（需内置 `node:sqlite` 与原生 `WebSocket`）
- **Python** `>= 3.9`（标准库内置 `sqlite3` 且支持 `FTS5`，无需额外 pip 依赖）
- 一个运行中的 **OneBot v11** 协议端（如 SnowLuma、NapCat、Lagrange 等，**首次使用请先登录一次机器人账号并在管理页开启并保存 HTTP + 正向 WebSocket 端口**）
- 任意一家支持的模型 API Key（Google Gemini / DeepSeek / OpenAI / Anthropic / 智谱 / 硅基流动 / 本地 Ollama 或本机 `agy` CLI）

### 2. 安装依赖

```bash
npm install
```

### 3. 一键生成或升级 Bot 运行目录（支持单 Bot 与多 Bot 同框架多开）

Windows 直接双击根目录 **`init.bat`**，或任意系统在终端运行：

```bash
npm run init
# 也可直接通过参数传入协议端目录：
# npm run init -- --snowluma-dir="你的SnowLuma或NapCat目录"
```

- **首次建 Bot**：按提示输入 SnowLuma / NapCat 目录，脚本自动识别其中 `onebot_<ID>.json` / `onebot11_<ID>.json`，勾选 1 个或多个账号后按账号生成完全隔离的 `bots/bot_<ID>/` 文件夹（自动填好端口、Token、`botId`、`ownerId` 与多 Bot 互认）。若协议端尚未登录或未开启端口，向导会给出清晰指引并支持先手动建空白模板目录。
- **拉新代码升级配置（无损补键）**：更新仓库后直接重跑一次 `npm run init`（或双击 `init.bat`），脚本会自动把新版 `config.example.json` 中新增的配置块与字段**无损补齐**到已有 `config.json` 中，**绝不覆盖你原来填好的任何值**。

### 4. 核对必配项并启动

#### ① 配置 API Key 与大模型（`.env` + `config.json`）

在根目录 `.env`（全 Bot 共享兜底）或 `bots/bot_<ID>/.env`（单 Bot 覆盖）填入所选服务商的 Key：

```env
GEMINI_API_KEY=你的真实APIKey
# DEEPSEEK_API_KEY=你的真实APIKey
# OPENAI_API_KEY=你的真实APIKey
# ANTHROPIC_API_KEY=你的真实APIKey
# SILICONFLOW_API_KEY=你的真实APIKey
# 免费共用小模型（智谱 BigModel，免费 glm-4-flash + 免费 cogview-3-flash 生图，全 Bot 共用）：
# ZHIPU_API_KEY=你的智谱APIKey
```

在 `config.json` 中选定 `llm.active` 并填上对应模型 ID（切换模型只需改一行 `llm.active`）：

```json
"llm": {
  "active": "gemini",
  "temperature": 1.0,
  "maxTokens": 1024,
  "maxContextTurns": 20,
  "providers": {
    "gemini": {
      "protocol": "gemini",
      "apiKey": "${GEMINI_API_KEY}",
      "baseUrl": "",
      "model": "填写你的 Gemini 模型 ID",
      "fallbackModels": []
    }
  }
}
```

> **推荐加配 `ZHIPU_API_KEY`**：在智谱开放平台免费领取 Key 填到根目录 `.env`，即可自动启用全 Bot 共用的免费 `glm-4-flash` 滚动聊天摘要（每轮省 80%+ 主模型上下文）、免费群聊语义裁判、异步偷学新梗，甚至顺手开启 `imageGen.active = "zhipu"` 免费画图！

#### ② 配置 OneBot 网关、管理员账号与白名单

```json
"snowluma": {
  "wsUrl": "ws://127.0.0.1:3001/?access_token=你的WS令牌",
  "httpUrl": "http://127.0.0.1:3000",
  "accessToken": "你的HTTP令牌",
  "botId": 1000000000
},
"ownerId": 1234567890,
"allowAllGroups": false,
"allowAllPrivate": false,
"allow": {
  "private": [1234567890],
  "groups": [987654321]
},
"deny": { "private": [], "groups": [] },
"memoryPrivacy": {
  "trustedGroups": [987654321],
  "privateMemoryGroups": []
}
```

#### ③ 定制角色人设并启动

编辑 `bots/bot_<ID>/roles/persona.txt`（顶部用 `---` 声明 `name`、`keywords`、`topics`，保存即热生效）：

```bash
# Windows：直接双击 bots/bot_<ID>/start.bat（多只 Bot 各自双击即可多开）
# macOS / Linux 或命令行启动：
npm start -- --bot=bot_1000000000

# 手动新增一个独立 Bot 目录模板
npm run init -- --bot=bot_2000000000
```

### 5. （可选）导入历史记录与追回历史图片

```bash
npm run import-history -- --bot=bot_1000000000
npm run recover-media -- --bot=bot_1000000000
npm run sync-memory -- --bot=bot_1000000000
```

---

## 完整配置说明（`config.json`）

| 字段 | 说明 |
| --- | --- |
| `snowluma` | OneBot v11 连接配置：`wsUrl`、`httpUrl`、`accessToken`、`botId` |
| `llm` | 主大模型路由：`active`、`temperature`、`maxTokens`、`thinkingLevel`、`maxContextTurns`（默认 `20`）及 `providers`（`gemini` / `openai` / `deepseek` / `claude` / `antigravity`） |
| `helperLlm` | **共用免费小模型**（默认智谱 `glm-4-flash` + fallback `glm-4-flash-250414`，引用 `${ZHIPU_API_KEY}`）：供 `summary`、`semanticJudge` 与 `slang.asyncLlmLearn` 共同复用，未填 Key 自动回退 |
| `proxyUrl` | 可选 HTTP/HTTPS 代理地址（`127.0.0.1/localhost` 自动直连） |
| `ownerId` | **必配**：管理员/主人账号（私聊全记忆、好感度/心情绑定、待办、跨群传话与接收群聊乐子搬运） |
| `identity` | 静态身份防冒充：`ownerTitle`、`ownerNickname`、`aiBots`（同群其他 AI 伙伴防互怼，多开 `init` 自动互填） |
| `allowAllGroups` / `allowAllPrivate` / `allow` / `deny` | 消息收发白名单与黑名单（`deny` 永远最高优先级） |
| `memoryPrivacy` | 四级隐私隔离：`trustedGroups`（亲密小群完全互通）、`privateMemoryGroups`（熟人群打通日常记忆但硬禁隐私工具）、其余外群全量隔离 |
| `groupTrigger` | 群聊唤醒策略：`atMention`、`replyToMe`、`keywords`、`topicKeywords`、管理员优先唤醒、续聊回声直判、`semanticJudge`（自动复用 `helperLlm`）、`maxConsecutiveWithoutOwner` |
| `reply` | 回复节奏与防八股：`maxBurstParts`（默认 `4`）、`maxImageBytes`（`5MB`）、`typingDelay`、首句与气泡打字停顿、`clicheFilter`（拦截科普/客服腔静默重 Roll） |
| `video` | **短视频视觉+听觉理解**（`src/video.js`）：`ffmpeg` 抽帧拼分镜图（`2×2` / `3×3`）+ 硅基流动免费 `FunAudioLLM/SenseVoiceSmall` 人声转写字幕（`maxVideoBytes` 默认 `30MB`，`ffmpegPath` 留空自动探测系统或 `imageio-ffmpeg`） |
| `safety` | 统一风控护栏：`minGlobalSendGapMs~maxGlobalSendGapMs`、`globalMaxSendPerHour`（`200`）、`maxMessageChars`（`500`）、`sensitiveCheck`、`wakeLimit`、`retcodeGuard` |
| `proactive` | 主动冒泡：`enabled`、`privateEnabled`、`groupIds`、`idleThresholdMs`（45 分）、`checkIntervalMinMs/MaxMs`（15~25 分）、`startupGraceMs`（10 分）、`probability`（0.35 起自动递增至 85%）、`unansweredResetHours`（12h 解锁）、`quietStartHour/EndHour` |
| `contextFade` | 短期滑窗时间阶梯淡出（`state/context.db`）：`fullWindowHours`（`12`）、`overnightMaxTurns`（`4`）、`maxAgeHours`（`48`） |
| `summary` | **免费小模型详尽滚动摘要**（`state/summaries.json`）：`enabled`、`triggerEveryMessages`（`6`）、`slimContextTurns`（`8` 轮）、`slimGroupRecentMessages`（`10` 条，滞后自动放宽防断层）、`timeoutMs`（`25000`）；长连接模型（`persistent`）自动跳过未变摘要防堆积 |
| `autoRecall` | **毫秒级关键词 + 免费向量语义混合联想**（`src/auto-recall.js` + `src/semantic-recall.js`，不入历史）：默认 `mode: "http_only"`，跨聊零延迟 + 日常事件问句优先命中主人发言 + 免费 `BAAI/bge-m3` 语义补召回（`state/vectors.db`） |
| `autoMemory` | **后台自动记小本本**（`src/auto-memory.js`，写 `state/memory.json`）：默认 `mode: "http_only"`，免费小模型定期及每晚写日记后扫描主人发言，自动去重沉淀偏好/忌口/习惯/纪念日 |
| `timeline` | **今日共享时间线 + 跨聊无缝接话桥**（`src/timeline.js`，`state/today-timeline.json`）：后台免费小模型提炼当天「私聊+亲密群」大事记防刷屏洗丢记忆；`bridgeMode: "http_only"` 在私聊↔亲密群切换时无缝带入另一边最近 4~6 句原话（不入 `context.db`） |
| `emotion` | 好感与心情引擎（`state/emotion.json`）：`style`（`balanced` / `direct` / `tsundere`）、`syncMoodToExternalGroups`、`runtimeMoodHint`、好感增长/冷却/日上限与心情回归参数 |
| `todos` | 动态待办清单（`state/todos.json`）：`enabled`、`maxItems`（`20`）、`staleDays`（`7`）、`injectMaxItems`（`5`） |
| `diary` | **每日自动写日记**（`tools/Diary/YYYY-MM-DD.md` + `memory.db`）：`enabled`、`hour/minute`（默认 `22:40`）、`catchupYesterday`（漏写补记）、`minMessages`（`4`）、`maxChars`（`280`）、`useHelperLlm`（默认 `false` 走主模型贴人设，异常回退小模型） |
| `forward` | 合并转发与乐子搬运：`autoExpand`、`maxExpandItems`（`60`）、`maxExpandDepth`（`5`）、`maxExpandImages`（`4`）、`maxSendNodes`（`20`）、`funShare`（`enabled` / `ownerSilentMinutes: 10` / `cooldownMinutes: 45` / `hintChance: 0.55`） |
| `tools` | 联网检索开关：`webSearch`（免费搜索与正文抓取）、`googleSearch`（Gemini 原生搜索） |
| `imageGen` | 多协议 AI 画图（`chat_draw_image`）：支持 `siliconflow`（`Qwen/Qwen-Image` + `editModel: Qwen/Qwen-Image-Edit-2509` 自动带 `assets/` 参考图一致生图）、`antigravity`（`agy-cli` 免 Key + 参考图）、`zhipu`（免费 `cogview-3-flash`）、`gemini`、`openai`，支持 `fallbackProviders` 自动兜底 |
| `impressions` | 人物印象库（`state/impressions.db`）：`enabled`、`injectMaxUsers`（`2`）、`maxCharsPerUser`（`60`） |
| `slang` | 三层本地梗库（`state/slang.db`）：`enabled`、`seedBuiltins`、`autoSniff`、`repeatDetect`、`asyncLlmLearn`（默认 `false` 按需开启）、`sniffTimeoutMs`、`injectMaxHits` |
| `expression` | 动态表情包与小黄脸引擎：`enabled`、`faceEnabled`（关闭时硬剥离短码）、`memeEnabled`、`memeBaseChance`（`0.28`）、`memeTagMatchBoost`（`0.45`）、`memeCooldownTurns/Ms`（3 轮且 2 分钟）、`emojiChance`（`0.38`，设 `0` 严格关闭）、`maxSuggestMemes`（`6`） |
| `mediaArchive` | 图片记忆归档（`state/media/`）：`enabled`、`autoCaption`、`captionModel`、`maxFiles`（`300`）、`maxTotalMB`（`200`） |
| `startupCatchup` | 上线确定性离线同步门控：`enabled`、`replyUnread`、`replyGroupOwner`、`preloadCount`、`maxAgeMinutes`（`120`）、`mentionMaxAgeMinutes`（`720`）、`mentionReplyLastOnly` |
| `paths` | 相对路径配置：`personaFile`、`toolsPromptFile`、`memeDir`、`diaryDir`、`pythonBin` |

---

## 内置工具列表

| 类别 | 工具名 | 说明 |
| --- | --- | --- |
| **联网检索** | `web_search` / `web_fetch` | 免费实时搜索新闻、天气、热梗（支持 `intent="meme"` 与萌娘百科完整梗段）与读取公开网页正文 |
| **本地梗库** | `chat_slang_learn` (`save` / `list` / `delete`) | 记住网络新梗或群内自造黑话（公开梗全局共享、群黑话按群严格隔离） |
| **历史记忆** | `chat_recall` / `chat_view_memory_image` | 检索本地 `state/memory.db`（FTS5 + 图注 + 隐私硬过滤）；按 `message_id` 回看历史原图 |
| **实时上下文** | `get_recent_messages` / `get_current_time` | 翻看当前会话最近 30 条记录 / 获取当前准确时间与时段 |
| **小本本与日记** | `memory_save` / `memory_list` / `memory_delete` / `diary_write` / `diary_read` | 跨 `/reset` 的长期小本本与每日 Markdown 日记（`tools/Diary/YYYY-MM-DD.md`） |
| **动态待办清单** | `chat_todo` (`add` / `done` / `list`) | 零轮询单定时器准点提醒，超 7 天未做自动随口确认后再删（外部群隐藏） |
| **好感与心情** | `chat_affection_adjust` / `chat_mood_adjust` | 长期好感度与即时心情双向调节（Prompt 隐藏数字防出戏） |
| **人物印象库** | `chat_impression_update` | 按账号动态增删改群友/熟人印象、关系与演变日志（按群物理隔离） |
| **形象参考图** | `get_self_image` / `send_self_image` | 按需查看或发送 `assets/` 中的角色三视图/参考图 |
| **AI 画图** | `chat_draw_image` | 现场画图并转 `base64://` 发送（支持 `agy-cli` / 智谱免费生图 / 硅基流动 / Gemini / OpenAI，支持带角色参考图） |
| **本地表情包** | `meme_list` / `meme_send` / `meme_save` | 浏览、发送或偷图收藏到 `tools/meme/`（亦支持回复末尾 `[meme:名字]` 零轮次直发） |
| **Chat 原生互动** | `chat_reply_message` / `chat_send_poke` / `chat_get_forward_msg` / `chat_forward_messages` / `chat_list_stickers` / `chat_send_sticker` | 引用回复、拍一拍、自动展开合并转发、单条/打包转发（含任意群单向转主人私聊）、发送收藏表情 |
| **跨聊传话** | `chat_dm_owner` / `chat_send_to_group` | 群内悄悄私聊管理员打小报告（带冷却）；管理员私聊遥控向群里带话（鉴权锁死） |

---

## 聊天指令

- `/reset`、`/清空`、`重置记忆`：清空当前窗口在 `state/context.db` 中的短期对话上下文（**不会**删除 `state/memory.json` 长期小本本、`state/emotion.json` 情感状态、`state/slang.db` 梗库、`state/summaries.json` 摘要和 `state/memory.db` 历史库）。

---

## 致谢与声明

- 感谢 `qq-bridge` 作者开源，本项目基于 `qq-bridge` 更改。
- 请勿将真实 `.env`、`config.json`、`state/`、`bots/`、`assets/` 以及个人隐私表情包（`tools/meme/`）提交至公开仓库（均已在 `.gitignore` 中默认排除）。
- 本项目仅作为 OneBot v11 与各类大模型 API 的学习与技术交流示例，请遵守相关平台服务条款与当地法律法规。

## License

[MIT](LICENSE)
