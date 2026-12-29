<div align="center">

<img src="./assets/banner.svg" alt="Neodrop Skills" width="720">

<p><strong>让你的 AI agent 以你的身份操作 <a href="https://neodrop.ai">Neodrop</a>（以及 <a href="https://tipo.space">Tipo</a>）</strong> —— 查频道、看与导出内容、触发生产、管理 PublishPort 与原生自动发布、管理信源连接器、对话与取消轮次，全程不离开编辑器。</p>

[![npm version](https://img.shields.io/npm/v/neodrop-cli?color=e2b878&label=neodrop-cli&logo=npm)](https://www.npmjs.com/package/neodrop-cli)
[![node](https://img.shields.io/node/v/neodrop-cli?color=1d1d1d)](https://nodejs.org)
[![downloads](https://img.shields.io/npm/dm/neodrop-cli?color=5a5a5a)](https://www.npmjs.com/package/neodrop-cli)
[![license](https://img.shields.io/npm/l/neodrop-cli?color=1d1d1d)](./LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-2e7d32.svg)](https://github.com/NeoDropAI/neodrop-skills/pulls)

[English](./README.md) · **简体中文**

</div>

---

官方 **Neodrop AI CLI & Skill**（`neodrop-cli`）—— 纯 Node 18+ ESM，**零运行时与开发第三方依赖**。

## ✨ 装好之后 AI 能帮你做什么

所有操作都以**你的身份**进行（默认走 **OAuth 2.1** 双刷认证与透明刷新，同时保留 `--pat` 轮询登录供无头 / SSH 环境兜底）。

| 你说…… | AI 就会 |
|---|---|
| *「我订阅了哪些频道？」* | 直接调 CLI 拿真实数据回答你 |
| *「帮我暂停这个频道，或把更新频率改成每周一早上 9 点」* | 执行 `channels pause <id>` / `channels update <id> --schedule '...'` |
| *「把这篇文章通过 PublishPort 直接发到 X 并等结果」* | 执行 `publishport publish <postId> --platform twitter --wait` |
| *「查看或管理原生第三方发布目标、规则和发布日历」* | 组合调用 `autopublish targets`、`autopublish rules`、`autopublish calendar` |
| *「查看或开关我的数据源连接器」* | 执行 `connectors list` / `connectors catalog` / `connectors enable` / `connectors disable` |
| *「运行我的频道并导出最新内容包到本地」* | 执行 `channels run <id> --wait` 与 `posts export <postId>` |
| *「切到我的 tipo.space 账号」* | 执行 `profiles use tipo` 或传 `--profile tipo` |

## 🚀 快速开始

### 1 · 准备

| 要求 | 说明 |
|---|---|
| **Node 18+** | `node --version` 自查，自带 `npx`。没有就去 [nodejs.org](https://nodejs.org/) 装 LTS。 |
| **Neodrop 或 Tipo 账号** | 支持 [neodrop.ai](https://neodrop.ai) 与 [tipo.space](https://tipo.space)。 |
| **一个 AI agent** | Claude Code / Cursor / Codex —— 任何能跑 shell 的 agent。 |

> 基于 Node 原生 `fetch` 实现，**零第三方依赖** —— `npx neodrop-cli` 即用。

### 2 · 登录（一次）

```bash
# 默认：OAuth 2.1（DCR 动态注册 + PKCE S256 + 127.0.0.1 本地回环 + 轮换刷新令牌）
npx neodrop-cli login

# 无头 / 远程 SSH 兜底：PAT 会话轮询（无需本地回环端口）
npx neodrop-cli login --pat

# 登录国内域 tipo.space（自动推断 api.tipo.space、cdn.tipo.space 与默认 profile "tipo"）
npx neodrop-cli login --server https://tipo.space
```

<div align="center">
<img src="./assets/auth-flow.svg" alt="neodrop login 工作原理" width="880">
</div>

OAuth access token 在距过期 ≤60 秒或遇 401 时自动经跨进程文件锁透明刷新并重试，避免并发进程复用已轮换旧 refresh token 触发吊销。完整认证与多 Profile 说明见 [`references/auth.md`](./skills/neodrop-cli/references/auth.md)。

验证：

```bash
npx neodrop-cli whoami --pretty
npx neodrop-cli profiles list --pretty
```

### 3 · 接入你的 AI agent

<details open>
<summary><strong>Claude Code</strong></summary>

<br>

一条命令将 skill 装进 Claude Code 目录：

```bash
npx neodrop-cli install-skill
```

它会把 `SKILL.md` + `references/` 复制到 `~/.claude/skills/neodrop-cli/`。重启 Claude Code（或新开会话）即生效。

可选 —— 在 `~/.claude/settings.json` 加入 Bash allowlist：

```json
{
  "permissions": {
    "allow": ["Bash(npx neodrop-cli:*)"]
  }
}
```

</details>

<details>
<summary><strong>Cursor / 其他 agent</strong></summary>

<br>

将 [`SKILL.md`](./skills/neodrop-cli/SKILL.md) 复制到 Cursor 的 `.cursorrules` / system prompt（或任何 agent 指令）中，提示它通过 `npx neodrop-cli …` 操作 Neodrop。

</details>

## 📖 命令速查

```
元命令        login [--pat] / logout / whoami / me / install-skill
多 Profile    profiles list / profiles use <name> / profiles remove <name>
PAT 管理      tokens list / tokens revoke <id>
频道          channels list [--mine] / channels get <id> / channels create
              channels subscribe <id> / channels unsubscribe <id>
              channels search <q> / channels categories / channels by-category <slug>
              channels run <id> [--wait] / channels logs <id>
              channels update <id> / channels pause <id> / channels resume <id>
PublishPort   publishport status [--refresh] / publishport platforms [--publishable]
              publishport publish <postId> --platform <platformId> [--profile <name>] [--wait]
              publishport rules list / publishport rules save [--profile <name> | --clear-profile] / publishport rules enable <id>
              publishport rules disable <id> / publishport rules toggle <id> / publishport rules delete <id>
              publishport rules test <id> [--wait] / publishport rules run <id>
              publishport logs list [--rule <id>] / publishport logs get <logId>
AutoPublish   autopublish targets list / autopublish targets platforms
              autopublish targets start-oauth <platform> / autopublish targets connect-manual <platform>
              autopublish targets disconnect <connectorId> / autopublish targets test-dispatch <connectorId>
              autopublish rules list / autopublish rules create / autopublish rules update <id>
              autopublish rules enable <id> / autopublish rules disable <id>
              autopublish rules toggle <id> / autopublish rules delete <id> / autopublish rules test <id>
              autopublish calendar [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--locale L]
连接器        connectors list / connectors catalog / connectors enable <id>
              connectors disable <id> / connectors set-enabled <id> --enabled|--disabled
Posts         posts list [--subscribed | --channel <id>] / posts get <id> / posts search <q>
              posts export <id> [--out <dir>] [--overwrite] [--no-media] [--cdn <url>]
              feed  (= posts list --subscribed)
Chat          chat "<message>" [--session <id> | --channel <id>]
              chat history --session <id> / chat sessions / chat cancel <turnId>
兜底          api <procedure> [--json '…' | --stdin] [--mutation]
全局          --profile <name> / --pretty
```

详细用法：`npx neodrop-cli --help` 或 [`SKILL.md`](./skills/neodrop-cli/SKILL.md) · [`references/commands.md`](./skills/neodrop-cli/references/commands.md)。

## 🔌 输出契约

| 通道 | 内容 |
|---|---|
| `stdout` | **永远是合法 JSON** —— AI 直接 `JSON.parse` |
| `stderr` | 日志、进度、`🔗` 规范链接与人类可读错误描述 |
| 退出码 `0` | 成功 |
| 退出码 `1` | 业务或运行时错误（鉴权失败 / 找不到 / 后端拒绝） |
| 退出码 `2` | 参数错误（CLI 用法不对） |

## 🔐 数据安全与多 Profile

- 凭证以多 Profile v2 格式原子写入 `~/.neodrop/credentials.json`（`chmod 0600`），100% 向下兼容旧版单账号凭证文件。
- OAuth 刷新通过跨进程锁文件（`<credentialsPath>.refresh.lock`）串行化，加锁后先重读磁盘避免多进程并发复用已轮换旧 refresh token。
- `npx neodrop-cli logout` 对 OAuth 调 `/api/auth/oauth2/revoke`（对 PAT 调 `cliToken.revoke`）并清理本地 Profile。

## 🏠 多域与私有部署

```bash
# 多域自动推断（API、CDN 与默认 Profile）
npx neodrop-cli login --server https://neodrop.ai   # api.neodrop.ai / storage.neodrop.ai / profile "default"
npx neodrop-cli login --server https://tipo.space   # api.tipo.space / cdn.tipo.space / profile "tipo"

# 私有部署自定义域名
npx neodrop-cli --profile staging login \
  --server https://your-neodrop.example.com \
  --api https://api.your-neodrop.example.com \
  --cdn https://cdn.your-neodrop.example.com
```

## 🛠 开发与发布

纯 Node >=18 ESM，零第三方依赖：

```bash
npm test && npm run check
node bin/neodrop.mjs --help
```

发布到 npm 由打 git tag 触发，走 OIDC 可信发布，见 [`publish.yml`](./.github/workflows/publish.yml)。

## 🤝 反馈与贡献

- 发现问题或缺少命令？[开 issue](https://github.com/NeoDropAI/neodrop-skills/issues)。
- 欢迎提 PR。

<div align="center">
<br>
<img src="./assets/logo.svg" alt="" width="40">
<br><sub>MIT · Built by <a href="https://neodrop.ai">Neodrop</a></sub>
</div>
