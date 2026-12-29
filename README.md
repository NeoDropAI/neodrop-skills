<div align="center">

<img src="./assets/banner.svg" alt="Neodrop Skills" width="720">

<p><strong>Let your AI agent operate <a href="https://neodrop.ai">Neodrop</a> (and <a href="https://tipo.space">Tipo</a>) as you</strong> — browse channels, read and export posts, run channels, publish via PublishPort & native AutoPublish, and chat without leaving your editor.</p>

[![npm version](https://img.shields.io/npm/v/neodrop-cli?color=e2b878&label=neodrop-cli&logo=npm)](https://www.npmjs.com/package/neodrop-cli)
[![node](https://img.shields.io/node/v/neodrop-cli?color=1d1d1d)](https://nodejs.org)
[![downloads](https://img.shields.io/npm/dm/neodrop-cli?color=5a5a5a)](https://www.npmjs.com/package/neodrop-cli)
[![license](https://img.shields.io/npm/l/neodrop-cli?color=1d1d1d)](./LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-2e7d32.svg)](https://github.com/NeoDropAI/neodrop-skills/pulls)

**English** · [简体中文](./README.zh-CN.md)

</div>

---

Official **Neodrop AI CLI & Skill** (`neodrop-cli`) — pure Node 18+ ESM with **zero runtime or dev dependencies**.

## ✨ What your AI can do once this is installed

Every action runs **as you** (authenticated via **OAuth 2.1** with rotating refresh tokens by default, or PAT polling via `--pat` for headless/SSH machines).

| You say… | Your agent does |
|---|---|
| *"What channels am I subscribed to?"* | Calls the CLI and answers from real data |
| *"Build me a channel tracking the AI industry"* | Assembles the input and runs `channels create` |
| *"Pause my channel or change its schedule to every Monday at 9am"* | Runs `channels pause <id>` / `channels update <id> --schedule '...'` |
| *"Publish this post to X via PublishPort and wait for the result"* | Runs `publishport publish <postId> --platform twitter --wait` |
| *"Set up native AutoPublish targets, rules, or check the publish calendar"* | Uses `autopublish targets`, `autopublish rules`, and `autopublish calendar` |
| *"Check or toggle my data source connectors"* | Uses `connectors list`, `connectors catalog`, `connectors enable/disable` |
| *"Run my channel and export the latest post for cross-posting"* | Runs `channels run <id> --wait` then `posts export <postId>` |
| *"Switch to my tipo.space account"* | Runs `profiles use tipo` or passes `--profile tipo` |

## 🚀 Quick start

### 1 · Prerequisites

| Requirement | Notes |
|---|---|
| **Node 18+** | Check with `node --version`; ships with `npx`. Install LTS from [nodejs.org](https://nodejs.org/) if missing. |
| **A Neodrop or Tipo account** | Sign up at [neodrop.ai](https://neodrop.ai) or [tipo.space](https://tipo.space). |
| **An AI agent** | Claude Code / Cursor / Codex — anything that can run a shell. |

> Built on Node's native `fetch` with **zero third-party dependencies** — `npx neodrop-cli` just works.

### 2 · Log in (once)

```bash
# Default: OAuth 2.1 (DCR + PKCE S256 + local 127.0.0.1 callback + rotating refresh token)
npx neodrop-cli login

# Headless / remote SSH fallback: PAT session polling (no local callback port needed)
npx neodrop-cli login --pat

# Sign in to tipo.space (auto-infers api.tipo.space, cdn.tipo.space, and profile "tipo")
npx neodrop-cli login --server https://tipo.space
```

<div align="center">
<img src="./assets/auth-flow.svg" alt="How neodrop login works" width="880">
</div>

OAuth tokens refresh transparently with a cross-process file lock so concurrent agents never replay a rotated refresh token. Full auth & multi-profile details: [`references/auth.md`](./skills/neodrop-cli/references/auth.md).

Verify:

```bash
npx neodrop-cli whoami --pretty
npx neodrop-cli profiles list --pretty
```

### 3 · Connect your AI agent

<details open>
<summary><strong>Claude Code</strong></summary>

<br>

Install the skill description into Claude Code's skills directory with one command:

```bash
npx neodrop-cli install-skill
```

This copies `SKILL.md` + `references/` into `~/.claude/skills/neodrop-cli/`. Restart Claude Code (or open a new session) to activate it.

Optional — allowlist `npx neodrop-cli` in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": ["Bash(npx neodrop-cli:*)"]
  }
}
```

</details>

<details>
<summary><strong>Cursor / any other agent</strong></summary>

<br>

Paste [`SKILL.md`](./skills/neodrop-cli/SKILL.md) into Cursor's `.cursorrules` / system prompt (or any agent's instructions) and instruct it to call `npx neodrop-cli …`.

</details>

## 📖 Command cheat sheet

```
Meta          login [--pat] / logout / whoami / me / install-skill
Profiles      profiles list / profiles use <name> / profiles remove <name>
PAT mgmt      tokens list / tokens revoke <id>
Channels      channels list [--mine] / channels get <id> / channels create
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
Connectors    connectors list / connectors catalog / connectors enable <id>
              connectors disable <id> / connectors set-enabled <id> --enabled|--disabled
Posts         posts list [--subscribed | --channel <id>] / posts get <id> / posts search <q>
              posts export <id> [--out <dir>] [--overwrite] [--no-media] [--cdn <url>]
              feed  (= posts list --subscribed)
Chat          chat "<message>" [--session <id> | --channel <id>]
              chat history --session <id> / chat sessions / chat cancel <turnId>
Escape hatch  api <procedure> [--json '…' | --stdin] [--mutation]
Global        --profile <name> / --pretty
```

Full usage: `npx neodrop-cli --help` or [`SKILL.md`](./skills/neodrop-cli/SKILL.md) · [`references/commands.md`](./skills/neodrop-cli/references/commands.md).

## 🔌 Output contract

| Channel | Content |
|---|---|
| `stdout` | **Always valid JSON** — parse directly with `JSON.parse` |
| `stderr` | Logs, progress, canonical `🔗` URLs, human-readable error descriptions |
| exit `0` | Success |
| exit `1` | Business or runtime error (auth / not found / backend rejection) |
| exit `2` | Usage error (wrong CLI arguments) |

## 🔐 Data safety & multi-profile storage

- Credentials are stored atomically in `~/.neodrop/credentials.json` (`chmod 0600`) using multi-profile schema v2 (100% compatible with legacy single-account files).
- OAuth refresh uses a cross-process lock file (`<credentialsPath>.refresh.lock`) and re-reads disk before calling `/api/auth/oauth2/token`, preventing concurrent processes from replaying rotated refresh tokens.
- `npx neodrop-cli logout` revokes OAuth tokens via `/api/auth/oauth2/revoke` (or PATs via `cliToken.revoke`) and removes the local profile.

## 🏠 Multi-domain & self-hosting

```bash
# Multi-domain (auto-inferred API + CDN + default profile)
npx neodrop-cli login --server https://neodrop.ai   # api.neodrop.ai, storage.neodrop.ai, profile "default"
npx neodrop-cli login --server https://tipo.space   # api.tipo.space, cdn.tipo.space, profile "tipo"

# Custom / self-hosted instance
npx neodrop-cli --profile staging login \
  --server https://your-neodrop.example.com \
  --api https://api.your-neodrop.example.com \
  --cdn https://cdn.your-neodrop.example.com
```

## 🛠 Development & publishing

Pure Node >=18 ESM, zero external dependencies:

```bash
npm test && npm run check
node bin/neodrop.mjs --help
```

Publishing to npm runs via OIDC trusted publishing on git tag — see [`publish.yml`](./.github/workflows/publish.yml).

## 🤝 Feedback & contributing

- Found a bug or missing command? [Open an issue](https://github.com/NeoDropAI/neodrop-skills/issues).
- PRs welcome.

<div align="center">
<br>
<img src="./assets/logo.svg" alt="" width="40">
<br><sub>MIT · Built by <a href="https://neodrop.ai">Neodrop</a></sub>
</div>
