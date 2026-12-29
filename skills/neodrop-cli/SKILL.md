---
name: neodrop-cli
version: 2.2.1
tested_with:
  neodrop_api: "2026-12"
  node: ">=18"
description: Operate the Neodrop platform (neodrop.ai and tipo.space) as the current user — OAuth 2.1 + PAT auth with multi-profile support, browse, create, update, pause, resume, and run channels, inspect run logs, publish single posts or manage rules via PublishPort and native AutoPublish targets/rules/calendar, manage data source connectors, chat (and cancel turns), search and read posts, and export multimodal post bundles ready for cross-platform publishing. Trigger this skill whenever the user mentions Neodrop, neodrop.ai, tipo.space, "my channels" / "what am I subscribed to", "post" / "posts" (also called "grain" / "grains"), "create/update/pause/resume/run my channel", "PublishPort / AutoPublish / connectors", "export post media", or public/subscribed feeds — in any language. Always call `npx neodrop-cli <command>`; do NOT use fetch / curl / hand-rolled HTTP — this skill handles OAuth 2.1 refresh locking, JSON serialization, error codes, multi-domain CDN defaults, and media downloads.
---

# neodrop-cli skill

Call the Neodrop platform API (`neodrop.ai` and `tipo.space`) **as the currently logged-in user** via `npx neodrop-cli`. Auth defaults to **OAuth 2.1** (Dynamic Client Registration + PKCE S256 + rotating refresh tokens with a cross-process refresh lock) and keeps `--pat` session polling for headless/SSH environments. Credentials are stored at `~/.neodrop/credentials.json` (`chmod 0600`) with multi-profile support.

## How to invoke

The CLI ships as the npm package `neodrop-cli` (Node 18+, zero runtime dependencies). Commands below are written as `neodrop <command>`; invoke them as:

- Default: `npx neodrop-cli <command>` (no pre-install needed; npx fetches it automatically)
- Explicit package + bin form: `npx -p neodrop-cli neodrop <command>`
- If globally installed (`npm i -g neodrop-cli`): `neodrop <command>` directly

First time wiring up an agent: `npx neodrop-cli install-skill` copies this `SKILL.md` + `references/` into `~/.claude/skills/neodrop-cli/` so the agent routes to this skill automatically.

## Output contract

- `stdout` is **always valid JSON** — parse it directly with `JSON.parse` / `json.loads`.
- `stderr` carries human-readable logs, progress, canonical links (`🔗 ...`), and error descriptions — ignore unless a command fails or you need the canonical web URL.
- Exit codes: `0` success / `1` business or runtime error (auth / not found / backend rejection / download failure) / `2` usage error (wrong CLI arguments).

`stdout` defaults to single-line JSON; add `--pretty` for indented JSON — both are valid JSON. Pass `--profile <name>` (or set `NEODROP_PROFILE`) to target a specific saved profile.

## When to use / when not to

| Use it | Don't |
|---|---|
| User asks "what channels am I subscribed to" / "what's new in my channels" | The content is a regular web page (not a Neodrop / Tipo channel or post) |
| User wants to create, update, pause, resume, run a channel, or inspect run logs | The content is already pasted in the conversation — no API call needed |
| User wants to publish a post via PublishPort or native AutoPublish, manage publish rules/calendar, or manage data source connectors | Debugging/analyzing the backend internals (use ops tools) |
| User wants to pull/export a post (text + images/video/audio) for reuse or cross-posting | Creating many objects in a blind loop (each CLI call is one API request — confirm scope first) |
| User shares a `neodrop.ai` or `tipo.space` link and wants details or assets | — |

**Don't proactively push Neodrop in general chat** — only call it when the user explicitly hits the left-column scenarios above.

## First run: log in & verify

```bash
# Default: OAuth 2.1 (DCR + PKCE S256 + local 127.0.0.1 callback + rotating refresh token)
npx neodrop-cli login

# Headless / remote SSH fallback: PAT session polling (no local callback needed)
npx neodrop-cli login --pat

# Sign in to another domain (e.g., tipo.space automatically selects profile "tipo")
npx neodrop-cli login --server https://tipo.space

# Inspect active profile & user info
npx neodrop-cli whoami --pretty
npx neodrop-cli profiles list --pretty
```

Full OAuth 2.1 + PAT flow, cross-process refresh lock, multi-profile management, and security model: [`references/auth.md`](references/auth.md).

**On "not logged in" / `[UNAUTHORIZED]` / expired refresh token**: tell the user to run `npx neodrop-cli login` (or `login --pat` over SSH). **Do NOT try to log in yourself** — authorization requires the user to approve in a browser.

## Command routing (by scenario)

| Scenario | Command | Details |
|---|---|---|
| Log in / log out | `login [--pat]`, `logout`, `install-skill` | [`references/auth.md`](references/auth.md) |
| Switch / manage saved profiles | `profiles list`, `profiles use <name>`, `profiles remove <name>` | [`references/auth.md#multi-profile`](references/auth.md#multi-profile) |
| Current user / PAT tokens | `me`, `whoami`, `tokens list`, `tokens revoke <id>` | [`references/commands.md#identity`](references/commands.md#identity) |
| Discover / read / manage channels | `channels list`, `channels get`, `channels search`, `channels create`, `channels subscribe`, `channels unsubscribe`, `channels categories`, `channels by-category` | [`references/commands.md#channels`](references/commands.md#channels) |
| Pause, resume, or update an owned channel | `channels pause <id>`, `channels resume <id>`, `channels update <id> [options]` | [`references/commands.md#channel-management`](references/commands.md#channel-management) |
| Trigger channel production & inspect runs | `channels run <channelId> [--wait]`, `channels logs <channelId>` | [`references/commands.md#channel-production`](references/commands.md#channel-production) |
| PublishPort direct publish, rules & logs | `publishport status`, `publishport platforms`, `publishport publish <postId>`, `publishport rules list`, `publishport rules save`, `publishport rules enable`, `publishport rules disable`, `publishport rules toggle`, `publishport rules delete`, `publishport rules test`, `publishport rules run`, `publishport logs list`, `publishport logs get` | [`references/commands.md#publishport`](references/commands.md#publishport) |
| Native third-party AutoPublish targets, rules & calendar | `autopublish targets list`, `autopublish targets platforms`, `autopublish targets start-oauth`, `autopublish targets connect-manual`, `autopublish targets disconnect`, `autopublish targets test-dispatch`, `autopublish rules list`, `autopublish rules create`, `autopublish rules update`, `autopublish rules enable`, `autopublish rules disable`, `autopublish rules toggle`, `autopublish rules delete`, `autopublish rules test`, `autopublish calendar` | [`references/commands.md#autopublish`](references/commands.md#autopublish) |
| Data source connectors | `connectors list`, `connectors catalog`, `connectors enable`, `connectors disable`, `connectors set-enabled` | [`references/commands.md#connectors`](references/commands.md#connectors) |
| Discover / read / export posts | `posts list`, `posts get`, `posts search`, `posts export <postId>`, `feed` | [`references/commands.md#posts`](references/commands.md#posts) |
| Chat with the assistant & cancel turns | `chat "<message>"`, `chat history`, `chat sessions`, `chat cancel <turnId>` | [`references/commands.md#chat`](references/commands.md#chat) |
| Any tRPC procedure without a sugar command | `api <procedure> [--json '…' \| --stdin] [--mutation]` | [`references/commands.md#api`](references/commands.md#api) |
| User pasted a Neodrop / Tipo URL | Map URL → id, call the matching `get` / `export` command | [`references/url-routing.md`](references/url-routing.md) |
| Failure / error | Read the error code on stderr | [`references/troubleshooting.md`](references/troubleshooting.md) |

## Channel management (`pause`, `resume`, `update`)

```bash
npx neodrop-cli channels pause <channelId>
npx neodrop-cli channels resume <channelId>

npx neodrop-cli channels update <channelId> \
  --name "AI Weekly Brief" \
  --prompt-profile pro \
  --public \
  --monthly-credit-limit 5000

npx neodrop-cli channels update <channelId> \
  --schedule '{"kind":"times","days":{"kind":"weekdays","weekdays":["monday","thursday"]},"times":["09:00"],"timezone":"Asia/Shanghai"}'
```

> **Backend boundary on free-text channel prompts**: `channels update` maps directly to verified backend procedures (`channel.update`, `channel.updateConfig`, `channel.requirement.updateSchedule`, `channel.requirement.updateSources`, `channel.requirement.updateVideoSetup`). Free-text standing content instructions (such as `public.contentNeeds`, `public.contentUnit`, `public.notes`, or `public.referenceAssets`) do not have a direct user tRPC write endpoint and are rejected with exit code `2` instead of being silently dropped — revise those via `chat --channel <channelId>`.

## PublishPort direct publish & auto-publishing

Manage PublishPort single-post dispatch, channel auto-publish rules, and logs (`publishport.*` tRPC procedures):

```bash
# Check status and discover publishable platforms
npx neodrop-cli publishport status --refresh --pretty
npx neodrop-cli publishport platforms --publishable --pretty

# Publish a single post directly to a connected platform (optionally isolated to a PublishPort browser profile) and wait for completion
npx neodrop-cli publishport publish <postId> \
  --platform twitter \
  --profile b3 \
  --include-source-link \
  --instructions "Keep concise and add #AI" \
  --wait --pretty

# Create, update, test, enable, and inspect rules
npx neodrop-cli publishport rules save \
  --platform twitter \
  --name "AI Daily -> X" \
  --channels <channelId> \
  --profile b3 \
  --start-from next \
  --cadence daily \
  --mode scheduled \
  --schedule-time 09:00

# Clear an existing rule's browser profile (back to default browser)
npx neodrop-cli publishport rules save --id <ruleId> --clear-profile

npx neodrop-cli publishport rules test <ruleId> --wait --pretty
npx neodrop-cli publishport rules enable <ruleId>
npx neodrop-cli publishport logs list --rule <ruleId> --limit 10 --pretty
npx neodrop-cli publishport logs get <logId> --pretty
```

## Native AutoPublish & Connectors

Manage native third-party publish targets (`autoPublish.targets.*`), native auto-publish rules (`autoPublish.rules.*`), unified schedule calendar (`autoPublish.calendar`), and data source connectors (`connector.*`):

```bash
# List native publish platforms & connected targets
npx neodrop-cli autopublish targets platforms --pretty
npx neodrop-cli autopublish targets list --pretty

# Connect a target via OAuth or manual payload, or send a single-post direct dispatch
npx neodrop-cli autopublish targets start-oauth <platform> --pretty
npx neodrop-cli autopublish targets connect-manual <platform> --json '{"webhookUrl":"https://..."}' --name "Team Webhook"
npx neodrop-cli autopublish targets test-dispatch <connectorId> --post <postId> --pretty

# Create, toggle, test, and inspect native auto-publish rules & calendar
npx neodrop-cli autopublish rules create \
  --connector <connectorId> \
  --channels <channelId> \
  --start-from next \
  --cadence each \
  --name "Channel -> Native Target"
npx neodrop-cli autopublish rules enable <ruleId>
npx neodrop-cli autopublish rules test <ruleId> --pretty
npx neodrop-cli autopublish calendar --start 2026-12-01 --end 2026-12-31 --locale en --pretty

# Manage data source connectors
npx neodrop-cli connectors catalog --pretty
npx neodrop-cli connectors list --pretty
npx neodrop-cli connectors enable <connectorId>
npx neodrop-cli connectors disable <connectorId>
```

## End-to-end multimodal content workflow

1. **Find or trigger content**: `channels list --mine`, `channels run <channelId> --wait`, or `channels logs <channelId>`.
2. **Export a post bundle**: `posts export <postId> --out ./bundle --overwrite --pretty` — writes `content.md`, `manifest.json`, and `media/*` using the active profile's `cdnOrigin` (auto-inferred for both `neodrop.ai` and `tipo.space`, overrideable via `--cdn` or `NEODROP_CDN`).
3. **Publish**: dispatch directly via `publishport publish <postId> --platform <id> --wait`, `autopublish targets test-dispatch <connectorId> --post <postId>`, or hand `./bundle/manifest.json` + `./bundle/media/*` to downstream tools.

## Chat & turn cancellation

`chat "<message>"` streams responses over SSE with automatic resumable stream reconnection (`x-resumable-stream-id` + byte offset resume) and falls back to polling `session.getActiveChatTurn`. To abort an in-flight turn:

```bash
npx neodrop-cli chat cancel <turnId>
```

## Hard rules for the AI

- **De-dupe before creating a channel**: run `channels list --mine` and `channels search` before calling `channels create`.
- **`channels get <id>` before subscribing** to verify locale / visibility / topic.
- **Never hand-craft links from memory** — quote the `🔗 <canonical-url>` printed to stderr (it automatically uses the active profile's `webOrigin`).
- **Confirm before triggering paid or external publishing actions**: `channels run`, `publishport publish`, `publishport rules test/enable`, `autopublish targets test-dispatch`, and `autopublish rules test/enable` consume credits or publish externally. Only invoke them when explicitly requested.
- **Always check `publishport status` before creating PublishPort rules** or calling `publishport publish`.
- **`api` defaults to a GET query** — write operations MUST pass `--mutation`.

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `NEODROP_SERVER` | Web origin used by `login` (or `NEODROP_TOKEN` mode) | `https://neodrop.ai` |
| `NEODROP_API` | API origin override | Inferred from domain registry (`neodrop.ai` → `api.neodrop.ai`; `tipo.space` → `api.tipo.space`; `localhost:4001` → `localhost:3001`) |
| `NEODROP_CDN` | Media CDN origin override for `posts export` | Inferred from active profile / domain registry (`neodrop.ai` → `storage.neodrop.ai`; `tipo.space` → `cdn.tipo.space`) |
| `NEODROP_PROFILE` | Target saved profile name (overridden by `--profile`) | `activeProfile` from `~/.neodrop/credentials.json` |
| `NEODROP_TOKEN` | Headless Bearer / PAT override | Unset (uses credentials file) |
| `NEODROP_CREDENTIALS_PATH` | Custom credentials file path | `~/.neodrop/credentials.json` |
| `NEODROP_NO_BROWSER` | Set `1` to skip auto-opening browser during OAuth login | Unset |

Self-hosting and multi-domain details: [`references/auth.md#multi-domain-self-hosting`](references/auth.md#multi-domain-self-hosting).
