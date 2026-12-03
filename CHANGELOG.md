# 更新日志

## v0.10.3

- 修复体检对慢速命令或执行器的超时误报，区分未找到、超时、执行失败和空输出。
- 开启自动推送前使用非交互 Git 试推检查连通与认证。旧核心未声明校验能力时，插件拒绝开启而不写入配置。试推不会更新远端，也不代表实际推送能通过服务端规则。
- Agent Evolver 与规则仓库迁至 GitHub 组织 [mshuyan-paseo](https://github.com/mshuyan-paseo)。插件、安装脚本和维护入口统一使用组织地址。订阅规则使用 [methodology-pack](https://github.com/mshuyan-paseo/methodology-pack)。
