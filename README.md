# agent-evolver

agent-evolver 把编码助手会话和人工登记中的重复失误，提炼成可审阅、可回滚的方法论。独立核心负责采集、脱敏、评估与部署，Paseo 插件是在所选主机上操作核心的图形界面。**有 Paseo 就选图形安装。只用终端、CI 或服务器，装独立核心就够了。**

首次安装无需准备自己的 Git 方法论仓库。安装器生成 `config.json`，探测 Claude Code、Antigravity、DSH、OpenCode、Codex 的本地会话来源和部署目录，也检查 PATH 中可用的 CLI 执行器。它会使用去敏的内置方法论包 `v1.0.0`，其中包含 12 条原则和诊断、架构、验证、协作四本技能手册。首次安装会向启用的目标部署，并为支持的目标配置会话启动 Hook。已有配置和已初始化的包在普通升级时保留。

安装和体检不要求调用模型。启用定时任务后，周期进化会使用配置的执行器。如果没有找到已登录且可用的执行器，仍可同步、采集和体检，但应先配置执行器再运行进化。

## 安装

核心要求 **Node.js 24 或更新版本**以及 **Git**。下面的本地命令从含 `scripts/` 与 `assets/starter-pack/` 的源码根目录运行。安装器可以从源码直接生成核心，不要求先全局安装依赖；软件和数据都安装在运行命令或 Paseo 守护进程的那台机器上。

### 方式一 · Paseo 完整安装（推荐）

适合已经使用 Paseo 的 Ubuntu/Linux 与 Windows 用户（要求 Paseo `0.18.2` 或更新版本）。在目标机器安装并启用 `agent-evolver` 插件后，全程可在 Paseo 图形界面完成核心安装、升级与体检：

```sh
# 在线直接安装插件（Ubuntu / Linux / Windows 通用）
paseo plugin install git:https://github.com/mshuyan-paseo/agent-evolver.git:paseo-plugin
# 或从本地源码目录注册插件（该目录应保留）
paseo plugin install --id agent-evolver ./paseo-plugin
```

1. 在 Paseo 打开「设置 → Agent 自我进化 → 概览」，确认右上或页面选中的是要安装的目标主机。
2. 未安装核心时，点击「安装核心」，在确认弹窗里留空使用内置初始方法论包或填写守护进程可访问的 Git 地址 / 本机目录；容器等无系统调度器环境或只需手动同步时，在弹窗里关闭「启用定时任务」。
3. 点击「确认安装」。未显式提供源码时，安装器先从官方 GitHub 仓库获取与插件版本对应的标签，手动安装只有确认标签不存在才回退到默认分支。安装完成后会显示核心版本、方法论版本、实际同步目标及逐项体检结果。

通过 Paseo 升级插件后，插件只从 agent-evolver 官方 GitHub 仓库获取匹配的发布标签，再升级较旧的托管核心。自动升级需要 Git 和 GitHub 网络连通，不使用相邻源码、不回退默认分支。开发仓库或自定义路径的核心不会被改动。「核心与维护」仍提供手动安装和升级。

核心升级会按当前配置更新已有计划任务，保留每条任务的启停状态，不补建缺失任务。调度刷新失败会报告警告，不会取消已经通过体检的核心升级。

也可从终端一次安装核心和插件。先确认 `paseo` 在 PATH 中，并指向目标守护进程。

```bash
bash scripts/install.sh --with-paseo
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 --with-paseo
```

### 方式二 · 独立核心（无 Paseo）

Ubuntu/Linux 在源码目录运行以下任一命令。

```bash
bash scripts/install.sh
# 或直接运行 Node 安装器
node scripts/install.mjs
```

也可以直接在全新机器上克隆仓库并运行对应系统的安装脚本：

```bash
# Ubuntu / Linux 在线克隆并安装
checkout="$(mktemp -d)"
git clone --depth 1 https://github.com/mshuyan-paseo/agent-evolver.git "$checkout"
cd "$checkout"
bash scripts/install.sh
```

```powershell
# Windows 在线克隆并安装
$checkout = Join-Path ([IO.Path]::GetTempPath()) ("agent-evolver-" + [Guid]::NewGuid().ToString("N"))
git clone --depth 1 https://github.com/mshuyan-paseo/agent-evolver.git $checkout
Set-Location $checkout
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
```

默认启动器写到 `~/.local/bin/agent-evolver`。若终端找不到命令，执行 `export PATH="$HOME/.local/bin:$PATH"`。需要永久生效时，将该行加入所用 shell 的启动配置。

Windows 在源码目录运行以下任一命令。PowerShell 包装脚本默认将识别到的托管启动器目录加入用户 PATH，完成后打开一个新终端。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
# 或直接运行 Node 安装器
node scripts/install.mjs
```

直接运行 Node 安装器或通过 Paseo 安装时，不会改 Windows 用户 PATH。可把 `%LOCALAPPDATA%\agent-evolver\bin` 加入用户 PATH，或在 PowerShell 中直接运行 `& "$env:LOCALAPPDATA\agent-evolver\bin\agent-evolver.cmd" --version`。两类系统都可以用 `--bin-dir` 指定启动器目录。

## 四步上手

### 1 · 安装后 30 秒验证

```sh
agent-evolver --version
agent-evolver doctor
agent-evolver sync
agent-evolver collect --dry-run
agent-evolver eval --dry-run
```

本版核心应显示 `0.10.5`，新安装且未指定其他包时，方法论应显示 `1.0.0`。先看 `doctor` 是否有失败项。刚安装或没有新增会话时，采集与评估显示零记录是正常的。`sync` 会按配置更新部署，两个 `--dry-run` 命令仅预览。Paseo 中对应入口为「核心与维护 → 体检」和「扫描与进化 → 采集 → 预览」。实际耗时取决于本机及订阅源。

### 2 · 日常开箱运行

- 对支持 SessionStart 的部署目标，会话启动时会在后台触发增量同步检查；装了 Paseo 插件时，Paseo 启动后也会检查一次。两者都受 `pack.syncTtlHours`（默认 4 小时）节流，并共用 `targets.syncHooks` 开关。没有支持的 Hook 时可手动执行 `sync`。
- 安装系统定时任务后，默认每 6 小时检查同步，每天 03:00 运行日常进化，每周日 04:00 运行周度进化。默认配置时区为 `Asia/Shanghai`。以 `agent-evolver scheduler status` 报告为准。
- Linux 使用 systemd 用户定时时会尝试为当前账户开启 linger，失败只提示，不阻断安装。「核心与维护 → 定时任务」区分「已暂停」和「本机没有可用的定时后端」。没有系统后端时，可选择开启 Paseo 兜底；Paseo 离线期间错过的任务不补跑。
- 遇到值得吸取的失误时主动登记，例如 `agent-evolver record-mistake --summary "改动前没有核对接口的可空约束"`。不要将令牌、密钥或敏感原文写入摘要。记录用于后续评估，不会直接改规则。

### 3 · 手动运行、审批和回滚

```sh
agent-evolver evolve --mode daily --dry-run
agent-evolver evolve --mode weekly
agent-evolver rollback --revert v1.0.1 --reason "撤销该次发布"
```

日常试运行不会发布结果，但当有足够材料需要分析时，仍可能调用模型并产生费用。周度正式运行按发布配置处理结果，可能更新本地方法论包和部署。回滚需要已有可用的历史版本，新装只有一个版本时先不要回滚。也可在 Paseo「概览」审批待发布的全局版本，在「获取与应用 → 规则来源」发起回滚。想先审后发，可以在「扫描与进化 → 发布」把「新规则生效方式」改为「我审批后生效」。

启用 v2 的仓库同步后，正式进化按配置先拉取。允许推送时，只在生成结果已经本机生效后处理待推改动。先确认分支推送，再确认标签，推送失败不撤销本机发布。默认回滚撤销一条发布并保留其后的不相关修改；恢复到历史版本是另一项操作，先预览会撤销的发布，再确认。

从核心 `0.10.0` 起，每次正式进化（包括失败）都会在数据目录的 `private/reports/` 生成一份中文报告，保留最近 30 天。用 `agent-evolver report` 查看最新一份，`agent-evolver report --list` 列出历史，`agent-evolver report --id <编号>` 查看指定报告。Paseo 的「概览」显示最新报告，「扫描与进化 → 进化报告」可按结果筛选。分组内的「新报告通知」默认只提醒发布、待审批、失败和回滚，也可改成每次通知或关闭。通知由进化完成或报告文件变化触发，并标明生成报告的主机。命令中心的「同步方法论包」会在概览显示本次结果。

### 4 · 订阅、项目和可观测性

在 Paseo「核心与维护 → 核心」编辑规则仓库的 URL、分支与 HTTPS 或 SSH 凭据，并选择本机是否进化、拉取或推送。开启推送需同时开启进化和拉取。终端也可使用本机方法论 Git 仓库的绝对路径，不要把令牌写入 URL。`--no-scheduler` 不会重装或移除现有定时任务。

所有同步入口（包括打开软件时的检查）都先用 Git 和结构化规则处理更新。只有剩余的文本或清单冲突才会交给配置的模型，可能产生费用。v2 模型合并未通过校验时保留已生效的本机版本，记录待处理状态，下次自动重试，不用远端内容代替未决结果。遇到历史或本机工作区异常时先保留本地恢复点，不随规则仓库推送。用 `agent-evolver recovery list` 查看，并按快照类型选择 `recovery restore` 或 `recovery export`。

```sh
agent-evolver subscribe 'git@example.com:team/methodology.git' --no-scheduler
```

在目标项目根目录执行以下命令。第一条登记项目并要求人工评审；`apply` 需要已生成的待审记录，`rollback` 需要项目已有快照。

```sh
agent-evolver project enable . --publish-mode review
agent-evolver project status .
agent-evolver project apply .
agent-evolver project rollback . --reason "恢复已验证的项目规则"
```

配置执行器和只保留在本机的脱敏词。示例要求 `codex` 命令可用，实际可选择已安装并登录的其他执行器。

```sh
agent-evolver config --set-runner codex-cli/default
agent-evolver config --set 'redaction.denylistPatterns=PRIVATE_TERM_1,PRIVATE_TERM_2'
agent-evolver logs --limit 20
agent-evolver audit --json
```

`denylistPatterns` 是逗号分隔的私有阻断词列表，`--set` 会替换这个设置的现有值。用 `logs` 查最近触发、状态和版本变化，用只读 `audit` 核查流水线约束和脱敏证据。本机读取与脱敏不表示模型分析始终在本机，进化时整理过的输入会发送给配置的执行器或模型服务。只在你接受其数据处理方式时启用自动进化。

执行器需要经代理访问模型服务时，设置 `runner.proxy`。它对所有触发方式都生效，包括系统定时任务，这些任务不会继承桌面程序或终端里的代理环境变量。支持 `http://`、`https://`、`socks5://` 和 `socks5h://`，不允许在地址中写账号密码。本机地址始终直连，`openai-compatible` 执行器在进程内发请求，不使用这个设置。

```sh
agent-evolver config --set runner.proxy=socks5://127.0.0.1:7890
agent-evolver config --set runner.proxy=null
```

## 卸载与数据保留

默认解除可识别的托管部署、会话钩子和系统调度，并保留配置和数据。**CLI 的 `uninstall` 清理运行状态和部署，不删除其正在运行的核心目录与启动器。** 要一起移除托管核心和启动器，请从源码目录使用独立卸载脚本，或用 Paseo「核心与维护 → 卸载独立核心」。表中的选项同时适用于 CLI 和脚本。

| 模式 | 参数 | `config.json` | 默认 `private/` 与 `pack/` |
| --- | --- | --- | --- |
| 默认保留 | 无。脚本无交互执行可加 `--yes` | 保留 | 保留 |
| 仅删配置 | `--delete-config` | 删除 | 保留 |
| 仅删数据 | `--delete-data` | 保留 | 删除 |
| 清理两类 | `--purge` | 删除 | 删除 |

```sh
agent-evolver uninstall
bash scripts/uninstall.sh --yes
node scripts/uninstall.mjs --yes
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1 --yes
```

这些是可选入口，选一个即可。脚本支持用 `--evolver-home`、`--bin-dir` 指向非默认目录。加 `--keep-core` 可保留核心目录。若确实还要移除 Paseo 插件，可给独立脚本加 `--with-paseo`；插件界面卸载核心不会移除插件本身。

图形卸载直接在卸载确认弹窗里选择是否删配置或删数据，两个删除开关每次打开默认关闭。确认框会列出要删除和保留的范围，结果会显示实际移除的启动器、数据目录、保留路径及警告。不会删除用户自建的 `CLAUDE.md` 或 `AGENTS.md` 中的用户内容、非托管技能及外部自定义包目录。若没有可用核心，脚本可按请求清理本机默认状态，但可能无法处理目标部署与调度，检查卸载报告再决定下一步。

## 跨平台与常见排障

- **找不到命令。** 先检查 `node --version` 和 `git --version`，再检查前面的 PATH。Paseo 的显式 CLI 路径优先于自动发现。若设过旧路径，升级后可清空并保存，让它重新探测托管核心。默认核心入口为 `~/.agent-evolver/core/dist/cli.js`。
- **装好但没有定时任务。** Linux 优先尝试用户级 systemd，再尝试 cron；macOS 优先使用用户级 launchd；Windows 使用 Task Scheduler 下的 `\AgentEvolver\` 任务。环境不支持或权限不足时可能降级为无调度，仍可使用会话 Hook 或手动同步。先用 `agent-evolver scheduler status` 与 `agent-evolver doctor` 检查。仅需要手动运行时，安装用 `--no-scheduler`。
- **隔离多个实例。** `--evolver-home` 或环境变量 `AGENT_EVOLVER_HOME` 只改变核心数据根目录，不隔离系统任务、启动器或助手的部署位置。测试应另设 `AGENT_EVOLVER_TEST_HOME`，配合独立的核心目录、`--bin-dir` 与 `--no-scheduler`。例如在 Ubuntu/Linux 中运行下面的命令。

```bash
sandbox_dir="$(mktemp -d)"
AGENT_EVOLVER_TEST_HOME="$sandbox_dir/user" node scripts/install.mjs \
  --evolver-home "$sandbox_dir/evolver" --bin-dir "$sandbox_dir/bin" --no-scheduler
```
