# WorkBuddy vs OpenClaw 深入对比报告

> 调研日期：2026-07-14
> 调研方式：Playwright 导航 + webfetch 系统抓取 WorkBuddy 文档站核心页面；GitHub 抓取 OpenClaw 生态仓库 README

---

## 调研说明

- **WorkBuddy**：通过 Playwright 导航 + webfetch 系统抓取了腾讯 WorkBuddy 文档站核心页面（Overview / Quickstart / Create-Task / Task-Management / Conversation / Results / Assistant / Expert-Center / Skills-Market / Connector / Explore / Automation / Memory / Model / AI-Self-Driven / Changelog / Claw-Slack 等），覆盖其文档「入门指南」「功能说明」「实践案例」「平台接入」四大板块的主体。
- **OpenClaw**：抓取了 `openclaw/openclaw`（383k★）主仓库 README、`openclaw/clawhub`（9.1k★）技能注册中心、`VoltAgent/awesome-openclaw-skills`（51.2k★，5300+ skills）、`hesamsheikh/awesome-openclaw-usecases`（31.5k★，42 用例）四个仓库的 README。

> 说明：OpenClaw 的 stars/forks 数据来自 GitHub 页面渲染，可能含动态占位，但其架构与功能描述来自官方 README，可信。

---

## 一、两者速览

| 维度 | Tencent WorkBuddy | OpenClaw |
|---|---|---|
| **本质** | 腾讯商业 SaaS 桌面工作台（CodeBuddy 产品线下与 IDE/CLI 并列） | 开源（MIT）个人 AI 助理框架 |
| **定位** | 「全场景职场 AI 智能体桌面工作台」 | 「Your own personal AI assistant. Any OS. Any Platform.」 |
| **代号/隐喻** | WorkBuddy（工作伙伴） | 🦞 The lobster way（龙虾爪，为 Molty 打造） |
| **作者/归属** | 腾讯云 | Peter Steinberger + 社区（前身 ClawdBot/MoltBot） |
| **开源** | ❌ 闭源商业 | ✅ MIT，68k+ commits，223 releases |
| **技术栈** | 桌面 GUI 应用（Electron 类） | TypeScript 89% + Swift/Kotlin（原生 app） |
| **核心形态** | 三栏 GUI 工作台（侧边栏+对话区+结果区） | Gateway 守护进程 + CLI + 可选 companion apps |
| **数据归属** | own-**Tencent**-cloud（腾讯云端，隐私政策约束） | own-**your**-data（本地优先 `~/.openclaw/`） |
| **目标用户** | 中国职场通用办公人群 | 全球技术爱好者/开发者/极客 |
| **运行方式** | 桌面应用 + 腾讯账号登录 + 云端模型 | `npm i -g openclaw` + `openclaw onboard` + 本地守护进程 |

---

## 二、WorkBuddy 功能全景（按文档页面归纳）

**1. 核心交互模型** — 一句话下达任务 → 自主规划拆解 → 执行 → 交付可验收结果。三栏布局：左侧任务列表/工作空间、中间对话区（消息+执行过程+中断继续）、右侧结果区（产物/全部文件/变更/预览四视图，含表格/文档/网页预览+内置浏览器）。

**2. 任务管理** — 任务列表（按文件夹分组）+ 工作空间（按项目）；6 种状态（进行中/已完成/失败/待处理/规划中/已归档）；置顶/重命名/归档/保存到工作空间（可开多 Agent 协作）；搜索+状态/日期筛选；继续处理已有任务。

**3. 助理（远程控制）** ⭐ — 手机 IM 远程控制电脑：Slack/Telegram/Discord/微信助理/企微/QQ/元宝派/钉钉/飞书 共 9 平台。手机发消息→电脑 WorkBuddy 执行→结果回手机。

**4. 专家 / 专家团** ⭐ — **专家**（Agent 型：能力+经验，角色化人设/方法论/工具链）；**专家团**（Team 型：团长自动拆解→分配团员并行执行→整合交付，积分消耗数倍）。三者关系：Skill=能力、专家=能力+经验、专家团=多专家+协作流程。

**5. 技能（Skills 市场）** — 已安装/推荐分区；上传技能包/查找技能/创建技能（描述需求自动生成）；启用/关闭/搜索/卸载/批量卸载。

**6. 连接器（MCP）** — 基于 MCP 标准化协议对接外部服务；内置 QQ邮箱/腾讯乐享/腾讯文档/TAPD/微云；支持自定义 MCP 连接器；OAuth 扫码授权。

**7. 探索** — 官方精选案例库，「制作我的版本」一键预填 Prompt+Skill+专家配置，零配置复刻。

**8. 自动化** — 定时任务（cron）+ 生效日期区间 + 指定工作空间/模型/技能 + 任务模板（新闻推送/周报/体检预约/学习计划）+ 推送到 Tencent WorkBuddy 小程序。

**9. 记忆** — 对话记忆默认开启（每晚重新生成摘要）；可查看/编辑/对话式让 WorkBuddy 记住或忘记；支持从其他 AI 导入使用习惯。

**10. 模型配置** — 自动模式（按任务选模型）/内置模型/自定义模型（UI 增删改，无需改配置文件）；接入方式：腾讯云 Token Plan（混元/MiniMax/Kimi/GLM）、Coding Plan（腾讯云/智谱/Kimi）、自定义 API（主流厂商预设）、**Ollama 本地部署**（隐私/内网/离线）、自定义协议（非标准 URL）。

**11. AI 自驱动** — 目标驱动：自主拆解步骤→执行→自检后交付，减少人工介入。

**12. 工作模式** — 日常办公（默认：文档/数据/PPT/研究/邮件/批量文件）+ 代码开发（编码/审查/Bug修复/项目理解/网站开发）。

**13. 平台接入指南** — 8 个详细图文指南（Slack/Telegram/Discord/企微/飞书/钉钉/QQ/微信助理）。

---

## 三、OpenClaw 功能全景

**1. 核心架构：Local-first Gateway** — 单一控制平面管理 sessions/channels/tools/events；`openclaw onboard --install-daemon` 装成 launchd/systemd 用户服务常驻；CLI 优先（`openclaw gateway/message/agent/nodes/doctor`）。

**2. Multi-channel Inbox（多渠道收件箱）** ⭐⭐ — **24+ 渠道**统一收件箱：WhatsApp/Telegram/Slack/Discord/Google Chat/Signal/iMessage/IRC/Microsoft Teams/Matrix/Feishu/LINE/Mattermost/Nextcloud Talk/Nostr/Synology Chat/Tlon/Twitch/Zalo/WeChat/QQ/WebChat + macOS/iOS/Android。这是 OpenClaw 最核心的差异化能力。

**3. Multi-agent Routing** ⭐ — 将不同渠道/账号/对端路由到**隔离的 agent**（独立 workspace + per-agent sessions）；`sessions_spawn` 多 session 协作。

**4. Voice Wake + Talk Mode** — macOS/iOS 唤醒词、Android 连续语音（ElevenLabs + 系统 TTS fallback）；电话/语音助理用例。

**5. Live Canvas（A2UI）** — agent 驱动的可视化工作区，agent 可渲染并控制 UI。

**6. 一等工具集** — browser/canvas/nodes/cron/sessions/Discord&Slack actions。

**7. Companion Apps（可选）** — Windows Hub（tray/chat/node/local MCP）、macOS menu bar app（Gateway 健康+Voice Wake+WebChat+SSH 远程控制）、iOS/Android nodes（配对为 WS 节点，暴露 Canvas/Camera/Screen capture/设备命令）。

**8. Skills 生态（ClawHub）** ⭐⭐ — 公共 skill registry（clawhub.ai）：发布/版本管理/向量搜索（OpenAI embeddings + Convex vector search）/star/comment/审核；code plugin + bundle plugin catalog；CLI（`clawhub login/search/explore/install/pin/publish`）；SKILL.md frontmatter 声明运行时需求；Nix plugins；**VirusTotal 安全扫描**。社区 awesome 列表收录 **5300+ skills**，分 30+ 类别（Coding Agents&IDEs 1184、Web&Frontend 920、DevOps&Cloud 393、Search&Research 345、Browser&Automation 323…）。

**9. 模型支持** — **25+ LLM providers**（Anthropic/OpenAI 等），model failover（auth profile 轮换+fallback），单配置切换。

**10. 自动化** — cron jobs + webhooks + Gmail Pub/Sub。

**11. 安全模型** ⭐ — DM pairing（配对码，未知发件人不处理）；allowlist；sandbox 模式（Docker/SSH/OpenShell 后端，非 main session 沙箱，工具级 allow/deny）；`openclaw doctor` 检测风险配置；Gateway exposure runbook。把 inbound DM 当**untrusted input**。

**12. Workspace** — `~/.openclaw/workspace`；注入 `AGENTS.md`/`SOUL.md`/`TOOLS.md`；skills 在 `workspace/skills/<skill>/SKILL.md`；优先级 Workspace > Local > Bundled。

**13. Chat commands** — `/status /new /reset /compact /think <level> /verbose /trace /usage /restart /activation`。

**14. 真实用例生态** — 42 个社区验证用例：Daily Reddit/YouTube Digest、多 Agent 内容工厂、自治游戏开发流水线、自愈家庭服务器、Personal CRM、Second Brain、电话个人助理、会议纪要→Jira/Linear、Polymarket 自动交易、arXiv 论文阅读、LaTeX 写作等。

---

## 四、核心维度深入对比

| 对比维度 | WorkBuddy | OpenClaw | 差异要点 |
|---|---|---|---|
| **产品形态** | 桌面 GUI 工作台（重可视化产物） | Gateway 守护进程+CLI+消息驱动（重多渠道触达） | WorkBuddy=看结果；OpenClaw=接消息 |
| **交互主入口** | 桌面应用对话区+结果区 | 24+ IM 渠道+CLI+可选 Control UI | OpenClaw 天然「永远在线、随处可达」 |
| **远程控制** | 9 个 IM（中国本土为主） | 24+ 渠道（全球）+DM pairing 安全模型 | OpenClaw 渠道更广且有配对安全机制 |
| **多 Agent** | 专家团（团长拆解分配并行整合） | multi-agent routing（渠道→隔离 agent）+sessions_spawn | WorkBuddy 偏「团队协作」；OpenClaw 偏「路由隔离」 |
| **扩展机制** | 技能市场（内置）+连接器（MCP，5 内置+自定义） | ClawHub 公共 registry + code/bundle plugin + MCP | OpenClaw 有公共 registry 与 5300+ 社区 skills |
| **技能来源** | 官方+用户自建/上传，探索=官方精选 | ClawHub 社区发布+向量搜索+审核+VirusTotal 扫描 | OpenClaw 生态开放且自带安全审计 |
| **模型支持** | 内置+腾讯云 Token/Coding Plan+Ollama+自定义 API（偏国产） | 25+ providers+failover（偏全球/Claude/GPT） | WorkBuddy 国产模型与腾讯云计费更深 |
| **自动化** | cron+小程序推送+任务模板 | cron+webhooks+Gmail Pub/Sub | OpenClaw 事件驱动更通用 |
| **记忆** | 对话记忆（每晚摘要）+跨 AI 导入，腾讯云存储 | 本地 workspace（AGENTS/SOUL/TOOLS.md）+语义搜索 skill | WorkBuddy 托管；OpenClaw 本地+可检索 |
| **数据归属** | 腾讯云端（隐私政策，记忆仅本人可见） | **own-your-data**，完全本地 | 哲学性差异，决定信任模型 |
| **安全模型** | 账号授权+连接器 OAuth | DM pairing+sandbox(Docker/SSH)+allowlist+runbook+doctor | OpenClaw 暴露面更大故安全机制更重 |
| **语音能力** | 文档未明确（文本+文件为主） | Voice Wake+Talk Mode(ElevenLabs)+电话助理 | OpenClaw 有完整语音栈 |
| **可视化** | 结果区预览（文档/表格/网页+内置浏览器） | Live Canvas（A2UI，agent 驱动 UI） | WorkBuddy 偏预览；OpenClaw 偏 agent 生成 UI |
| **代码开发** | 有「代码开发」模式（编码/审查/项目理解） | 源自 coding agent 基因（1184 个 coding skills） | OpenClaw 开发者基因更深 |
| **办公场景** | 核心场景（文档/表格/PPT/数据/周报/邮件） | 由 skills/usecases 实现（非开箱主打） | WorkBuddy 办公开箱即用 |
| **部署/安装** | 桌面安装包+腾讯账号登录 | `npm i -g`+onboard 守护进程+Node 24.15+ | OpenClaw 需技术能力 |
| **成熟度** | 更新日志「敬请期待」（文档/产品较新） | 223 releases、68k commits、2026.7.1 | OpenClaw 迭代更久更成熟 |
| **开源/社区** | 闭源，官方主导 | MIT，383k★社区，51.2k★skills 列表 | OpenClaw 社区生态碾压 |
| **成本** | 积分制（专家团消耗数倍）+腾讯云计费 | 自托管免费（模型 API 自付）+可选 MyClaw 托管 | OpenClaw 边际成本低 |
| **合规/本土化** | 中国合规、国产模型、企微/钉钉/飞书深度 | 全球化，需自担合规 | WorkBuddy 中国企业更友好 |

---

## 五、架构与哲学差异（深度分析）

### 1.「工作台」vs「收件箱」——两种产品形态的根本分野

**WorkBuddy 是「坐在电脑前用的工作台」**：核心是三栏 GUI，强调「看得到的过程和可验收的产物」——对话区展示执行阶段、结果区四视图（产物/全部文件/变更/预览）让你在交付前检查。它的心智模型是「我有个任务，打开工作台，看着它干完，验收结果」。

**OpenClaw 是「随时随地收消息的收件箱」**：核心是 Gateway 把 24+ IM 渠道聚合成统一 inbox，你不一定要在电脑前——飞机上用 Telegram 发消息、开车时用语音、电话响铃提醒。它的心智模型是「助理永远在线，我在任何渠道喊它，它就在那个渠道回我」。这从它的 `openclaw message send --target` 和 `--thinking high` 的 CLI 设计可见一斑——消息即指令。

这导致两者能力侧重完全不同：WorkBuddy 投资于**产物可视化**（表格预览、文档预览、网页预览、变更 diff），OpenClaw 投资于**渠道广度与触达**（24 渠道、语音唤醒、电话通知、Canvas 推送到设备）。

### 2.「专家团」vs「Multi-agent Routing」——多 Agent 的两种范式

**WorkBuddy 的专家团**是**任务内**的多 Agent：一个复杂任务进来，团长拆解、分配给不同角色团员（如研究员/写手/审核）**并行**执行后整合交付。这是「为一个任务组建临时项目组」。代价是积分消耗数倍。

**OpenClaw 的 multi-agent routing**是**跨渠道/跨身份**的多 Agent：不同渠道（工作 Telegram vs 家庭 WhatsApp）或不同对端路由到**隔离的 agent**（独立 workspace+session），各 agent 有人设（SOUL.md）。这是「一个助理有多个分身，各管一摊」。再加 `sessions_spawn` 做会话级并行。

两者解决的是不同问题：WorkBuddy 解决「单任务复杂度」，OpenClaw 解决「多上下文隔离」。

### 3.「腾讯云托管」vs「own-your-data」——信任模型的哲学对立

这是最根本的差异。WorkBuddy 的记忆、任务、产物在腾讯云端（隐私政策保证仅本人可见），换取的是**零运维**——装个桌面应用、登录腾讯账号就能用，模型、存储、更新都腾讯管。代价是数据不在你手里，且依赖腾讯服务可用性。

OpenClaw 的 `own-your-data` 是其存在理由：所有数据在 `~/.openclaw/`，Gateway 跑在自己设备，模型 API 自己选。代价是**要会装会运维**（Node 24.15、守护进程、Docker sandbox、安全 runbook）。OpenClaw 文档反复强调「exposure runbook」「DM 当 untrusted input」「sandbox mode」——因为本地暴露面大，安全责任全在用户。

一句话：**WorkBuddy 用数据归属换便利，OpenClaw 用运维成本换主权**。

### 4. 扩展生态：官方精选 vs 开放市场

**WorkBuddy** 的「探索」是**官方精选**案例库（七大场景），技能可自建但**没有公共发布/分享的 registry**——技能在用户本地或工作空间内流转。连接器是 MCP 但内置仅 5 个腾讯系服务。

**OpenClaw** 有 **ClawHub** 公共 registry（向量搜索、版本管理、VirusTotal 扫描、软删除/rename 重定向），社区 awesome 列表收录 **5300+ skills** 横跨 30+ 领域，还有 code plugin / bundle plugin / Nix plugin 多种形态。这是成熟的**技能市场经济学**：发布者、消费者、审核、安全扫描、托管（MyClaw）分工明确。

这意味着 OpenClaw 的能力上限远高于 WorkBuddy——你想做的事大概率有人做过 skill；WorkBuddy 的能力边界则由腾讯官方定义。

### 5. 安全模型的对称差异

WorkBuddy 的安全相对简单：账号体系+连接器 OAuth 授权+电脑需开机。因为它是单用户桌面工具，信任边界清晰。

OpenClaw 因为要把助理暴露到 24 个真实 IM 渠道，inbound DM 可能是任意人，所以安全模型复杂得多：DM pairing（配对码准入）、allowlist、sandbox（Docker/SSH/OpenShell 三后端）、工具级 allow/deny（典型默认 deny browser/canvas/nodes/cron/discord/gateway）、`openclaw doctor` 体检。这是「暴露面越大，防御越重」的必然。

---

## 六、适用场景与选型建议

### 选 WorkBuddy，如果你：

- 中国职场办公人群，要的是**开箱即用的文档/表格/PPT/数据分析/周报**，不想折腾环境
- 需要国产模型（混元/MiniMax/Kimi/GLM）与腾讯云计费体系
- 团队用企微/钉钉/飞书，要远程控制电脑干活
- 接受数据托管在腾讯云，换取零运维
- 非技术背景，偏好 GUI 工作台而非 CLI

### 选 OpenClaw，如果你：

- 开发者/技术极客，要 **own-your-data**、完全自主可控
- 要助理在 **WhatsApp/Telegram/iMessage/Signal** 等全球 IM 上「永远在线」
- 要语音唤醒、电话助理、Live Canvas
- 要海量社区 skills（5300+）和可发布自己的 skill 到公共 registry
- 能接受 Node 环境、守护进程、Docker sandbox 的运维成本
- 数据敏感（金融/政企/内网），要本地 Ollama 离线运行
- 要多 agent 路由隔离（工作/生活/不同身份分身）

### 重叠区（两者都能做）：

- 远程 IM 控制电脑执行任务（WorkBuddy 助理 vs OpenClaw multi-channel）
- 定时自动化（WorkBuddy 自动化 vs OpenClaw cron/webhook）
- 多 Agent 协作（WorkBuddy 专家团 vs OpenClaw routing+spawn）
- 技能扩展（WorkBuddy 技能+连接器 vs OpenClaw Skills+ClawHub）
- 本地模型（WorkBuddy Ollama vs OpenClaw 25+ providers）
- 记忆（WorkBuddy 对话记忆 vs OpenClaw workspace+SOUL.md）

---

## 一句话总结

**WorkBuddy 是「腾讯出品、开箱即用、办公优先、GUI 工作台」的中国职场 AI 同事；OpenClaw 是「开源自托管、own-your-data、24 渠道收件箱、5300+ 社区 skills」的极客个人 AI 助理框架**——前者用数据托管换便利与办公开箱即用，后者用运维成本换主权、触达广度与生态上限，二者在「远程控制」「多 Agent」「技能扩展」上有能力交集，但产品哲学和目标人群几乎不重叠。
