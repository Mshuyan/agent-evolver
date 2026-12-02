# agent-evolver

Cross-agent self-evolution CLI, collector, redactor, evaluator, and methodology compiler.

- **Runtime philosophy**: Standalone-first (works independently via local CLI + OS schedulers, zero hard dependency on Paseo), with an optional native Paseo enhancement layer (Paseo schedule templates, MCP tools, and online multi-host push sync).
- **Orthogonal 3-axis model**:
  - **Sources**: Configurable transcript collectors (`claude`, `antigravity`, `dsh`, `opencode`, `codex`) with cross-agent Task Arc stitching.
  - **Runner**: User-selectable single agent + single model (with internal two-pass analysis & self-critique + deterministic `lint` hard gate; optional `fallback` and optional `reviewer` disabled by default).
  - **Targets**: Deterministic atomic sync to native global rules and `skills/` directories across Claude Code, Antigravity, DSH, OpenCode, Codex, and shared `~/.agents/skills`.
- **Architecture Specification**: See [`../../docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md).
