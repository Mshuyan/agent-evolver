# Agent 自我进化（agent-evolver）

面向 agent-evolver 跨智能体自我进化核心的可选 Paseo 增强插件。核心本身是独立 CLI，负责维护 `~/.agent-evolver` 下的方法论包与进化数据；本插件不替代核心，只提供 Paseo 侧的监控、操作与工具入口。

## 功能

- 状态监控：设置页展示全局方法论版本、同步时间、已部署目标、评分卡、复盘和固化建议，也显示默认进化域、已注册项目数及各项目的启用状态、发布模式、包版本、原则数和待应用审校数。
- 一键同步：「立即同步」运行 `agent-evolver sync`（另有强制同步）；「预览采集」运行 `collect --dry-run`，只预览会话采集、Arc 拼接与摩擦统计，零 LLM 调用、零写入。
- Agent 工具：向顶层交互式会话注入 `evolver_record_mistake`（失误登记）、`evolver_methodology_lookup`（方法论检索）、`evolver_sync_methodology`（手动同步）三个工具，并附加三行调用指引。后台会话、非交互式打开与带 `paseo.parent-agent-id` 标签的子代理不注入。
  - `evolver_record_mistake` 接受可选的 `scope`（`global` 或 `project`）和 `projectDir`。指定项目域但未提供路径时，使用当前 Agent 的工作目录。不指定进化域时，沿用 CLI 的默认行为。
  - `evolver_methodology_lookup` 接受 `scope`（`global`、`project` 或 `all`，默认 `all`）和可选的 `projectDir`（默认当前 Agent 的工作目录），返回带范围标记的摘录。
- 在线主机推送：启用后，同步完成时检测远端 Paseo 主机，仅向在线主机派发同步；离线或不支持的主机如实报告，不中断整体流程。
- Command Center 提供 `sync-methodology` 全局动作，触发同步后打开设置页查看结果。

## 工作原理

服务端桥接按顺序解析 CLI：插件设置的显式路径 → 插件同级/上层打包路径 `../dist/cli.js`（兼容符号链接与真实路径）→ `PATH` 上的 `agent-evolver`。`.js` 入口通过当前 Node 进程执行，子进程默认 30 秒超时；数据目录覆盖通过 `AGENT_EVOLVER_HOME` 环境变量传给 CLI。

状态只从本地文件读取。全局数据来自 `~/.agent-evolver` 下的配置、同步记录、部署记录、评分卡、复盘和固化建议，以及 `config.pack.localRepo` 指向的方法论包清单。项目列表来自 `config.projects.registered`，版本和原则数来自各项目的 `.evolver/manifest.json`，待应用审校数来自进化数据目录下 `private/projects/<id>/reviews/` 中的 JSON 文件数。缺失或损坏的数据会降级为空值。

方法论检索支持原则 ID、技能名和关键词。全局域读取 `CORE.md`、`manifest.json` 和 `skills/methodology-*/SKILL.md`，检索 `P-*` 原则和 `methodology-*` 技能。项目域读取 `.evolver/manifest.json`、`AGENTS.md` 的 `AGENT-METHODOLOGY-PROJECT` 托管块和 `.agents/skills/project-*/SKILL.md`，检索 `PP-*` 原则和 `project-*` 技能。若路径位于已注册项目根目录内，检索会使用该根目录。按原则 ID 检索时也会返回可读取的关联手册。插件只提供按需摘录，不向会话注入 `CORE.md` 原文。

在线主机推送使用 Paseo SDK 真实存在的接口：`hosts.list` 统计在线/离线主机，`hosts.client(serverId)` 取得远端 API，再经远端 `workspaces.list` 与 `terminals.create` 在远端可用工作区创建一个名为 `agent-evolver-sync` 的短生命周期终端执行 `agent-evolver sync`，读取结果后关闭终端。任一主机离线、缺少可用工作区、远端未安装 CLI 或执行失败，都只记录在该主机的报告条目中。

## 配置项

- `cliPath`：可选显式 `agent-evolver` CLI 路径；留空按内置候选解析。
- `evolverHome`：可选覆盖 `~/.agent-evolver`；留空走默认（也尊重 `AGENT_EVOLVER_HOME` 环境变量）。
- `injectTools`：是否向顶层交互式会话注入 `evolver_*` 工具，默认开启。
- `pushOnlineHosts`：执行同步时是否尝试检测并向在线远端 Paseo 主机推送同步，默认关闭。

## 权限与限制

- 需要 Paseo 0.18.2 及以上；守护进程机器上需有可用的 agent-evolver 核心（打包的 `dist/cli.js` 或 `PATH` 上的可执行文件）。核心未安装时设置页给出明确提示，监控与同步不可用。
- 项目失误登记要求核心支持 `record-mistake` 的 `--scope` 和 `--project` 参数。旧版核心可能忽略这些参数，请勿用它登记项目失误。
- 插件服务端代码以受信代码身份运行于守护进程子进程：读取上述数据文件，并执行 CLI 子进程。`record-mistake` 会写入当日失误池，`sync` 会写入各启用目标的规则与技能文件；`collect --dry-run` 只读。
- 在线主机推送会在在线远端主机上创建并随后关闭一个短生命周期终端；要求远端 `PATH` 上有 `agent-evolver` 且存在可用工作区，否则如实报告不支持或失败原因。
- 运行依赖限于 Paseo 插件 SDK 及其对等依赖（react、react-native、zod、TanStack Query），不引入其他第三方包；除你配置的 Paseo 主机外，不向任何外部服务发送数据。
