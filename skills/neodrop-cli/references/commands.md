# neodrop-cli command reference

> Invocation convention: use `npx neodrop-cli <command>` (see [SKILL.md → How to invoke](../SKILL.md#how-to-invoke)).
> Equivalent explicit package + bin form: `npx -p neodrop-cli neodrop <command>`.
> Examples below are written as `neodrop <command>`.

## identity

```bash
neodrop login [--server <url>] [--api <url>] [--cdn <url>] [--name <name>] [--pat] [--no-browser]
neodrop logout                     # revoke current OAuth/PAT token and remove the local profile
neodrop install-skill [--dest <dir>]
neodrop me                         # current user info (user.getMe)
neodrop whoami                     # active profile + credential metadata + user info
neodrop profiles list              # list saved local profiles (never prints secret tokens)
neodrop profiles use <name>        # switch active profile
neodrop profiles remove <name>     # remove a saved profile from local credentials
neodrop tokens list                # list all PATs issued for this account
neodrop tokens revoke <id>         # revoke a PAT; if it matches the active PAT profile, removes it locally too
```

## channels

### View / search

```bash
neodrop channels list --mine                       # channels you own
neodrop channels list --locale en --limit 20       # public channels, paginated
neodrop channels get <channelId>                   # single channel detail (incl. requirement.public)
neodrop channels categories                        # all categories
neodrop channels by-category tech --sort latest --limit 20
neodrop channels search "AI weekly" --locale en --limit 10
```

### Create / subscribe

```bash
neodrop channels create --name "AI industry tracker" --description "..." --locale en
neodrop channels create --json '{"name":"X","locale":"en","type":"PRIVATE"}'
neodrop channels subscribe <channelId>
neodrop channels unsubscribe <channelId>
```

**Default locale**: `channels list` defaults to `en`. `channels search` and `channels by-category` omit locale when `--locale` is not provided so the backend chooses the default.

## channel-management

Manage owned channels directly via verified backend tRPC procedures (`channel.setPaused`, `channel.update`, `channel.updateConfig`, and `channel.requirement.{get,updateSchedule,updateSources,updateVideoSetup}`):

```bash
neodrop channels pause <channelId>
neodrop channels resume <channelId>

neodrop channels update <channelId> --name "AI Daily" --description "Concise AI news" --avatar https://example.com/a.png
neodrop channels update <channelId> --prompt-profile pro --public --allow-clone --locale en --monthly-credit-limit 5000
neodrop channels update <channelId> --monthly-credit-limit none
neodrop channels update <channelId> --schedule '{"kind":"times","days":{"kind":"everyDay"},"times":["09:00"],"timezone":"Asia/Shanghai"}'
neodrop channels update <channelId> --sources '{"whitelist":["reuters.com"],"whitelistOnly":false}'
neodrop channels update <channelId> --video-setup '{"aspectRatio":"9:16","duration":"30to60s","musicSource":"originalInstrumental"}'
neodrop channels update <channelId> --public-requirement '{"schedule":{"kind":"interval","everyMinutes":120,"timezone":"UTC"},"blacklist":["spam.example"]}'
```

**Supported direct `publicRequirement` keys**: `schedule`, `whitelist`, `blacklist`, `whitelistOnly`, `videoSetup`. Free-text standing instructions (`contentNeeds`, `contentUnit`, `notes`, `referenceAssets`) fail fast with exit code `2`; revise those via `chat --channel <channelId>`.

## channel-production

Trigger a manual production run (`channel.triggerRun`) and inspect run history (`channel.getLogs`):

```bash
neodrop channels run <channelId>
neodrop channels run <channelId> --wait --pretty
neodrop channels run <channelId> --profile pro --wait --interval 5 --timeout 600
neodrop channels run <channelId> --prompt-profile pro --wait
neodrop channels run <channelId> --rerun <logId> --wait
neodrop channels logs <channelId> --limit 10 --pretty
```

Note: when targeting a non-default account profile with `channels run`, place `--profile <accountProfile>` **before** `channels run` (e.g., `neodrop --profile tipo channels run <channelId> --prompt-profile pro --wait`).

## publishport

Manage PublishPort connection status, single-post direct publishing, auto-publish rules, and publish logs (`publishport.*` tRPC procedures):

### Connection status, platform registry & single-post direct publish

```bash
neodrop publishport status --pretty                # cached status + per-platform login hints
neodrop publishport status --refresh --pretty      # sync live from PublishPort first
neodrop publishport platforms --locale en          # localized platform registry
neodrop publishport platforms --publishable        # only platforms currently supporting publishing

# Direct single-post publish (publishport.publishGrain + optional --wait polling publishport.logs.get)
neodrop publishport publish <postId> --platform twitter
neodrop publishport publish <postId> \
  --platform xiaohongshu \
  --profile b3 \
  --no-cover \
  --include-source-link \
  --instructions "Use bullet points" \
  --wait --interval 3 --timeout 300 --pretty
```

### Auto-publish rules

```bash
neodrop publishport rules list --pretty

neodrop publishport rules save \
  --platform twitter \
  --name "Tech Brief -> X" \
  --channels ch_1,ch_2 \
  --profile b3 \
  --start-from next \
  --cadence daily \
  --mode scheduled \
  --schedule-time 09:00 \
  --include-cover \
  --no-include-source-link \
  --instructions "Keep under 260 chars"

neodrop publishport rules save --id <ruleId> --mode immediate
neodrop publishport rules save --id <ruleId> --clear-profile
neodrop publishport rules save --id <ruleId> --profile ""
```

Note: for `publishport publish` and `publishport rules save`, `--profile <browserProfile>` after the subcommand selects the PublishPort browser profile (fail-closed isolation; leave empty to use the default browser). To also select a non-default Neodrop account profile, place `--profile <accountProfile>` **before** `publishport` (e.g. `neodrop --profile tipo publishport publish <postId> --platform twitter --profile b3`).

```bash
neodrop publishport rules enable <ruleId>
neodrop publishport rules disable <ruleId>
neodrop publishport rules toggle <ruleId> --enabled
neodrop publishport rules toggle <ruleId> --disabled
neodrop publishport rules delete <ruleId>
neodrop publishport rules test <ruleId> --wait --interval 3 --timeout 300 --pretty
neodrop publishport rules run <ruleId> --wait      # alias for rules test
```

### Publish logs

```bash
neodrop publishport logs list --limit 20 --pretty
neodrop publishport logs list --rule <ruleId> --limit 10 --pretty
neodrop publishport logs get <logId> --pretty
```

## autopublish

Manage native third-party publish targets (`autoPublish.targets.*`), native auto-publish rules (`autoPublish.rules.*`), and the unified publishing calendar (`autoPublish.calendar`):

### Targets

```bash
neodrop autopublish targets list --pretty
neodrop autopublish targets platforms --pretty
neodrop autopublish targets start-oauth <platform> [--mode redirect|popup] [--return-to <url>]
neodrop autopublish targets connect-manual <platform> --json '{"webhookUrl":"https://..."}' [--name "Display Name"]
neodrop autopublish targets disconnect <connectorId>

# Single-post direct dispatch (or sample dispatch) to a connected native target
neodrop autopublish targets test-dispatch <connectorId> --post <postId> --pretty
neodrop autopublish targets test-dispatch <connectorId> --sample-title "Test dispatch" --pretty
```

### Rules

```bash
neodrop autopublish rules list --pretty

neodrop autopublish rules create \
  --connector <connectorId> \
  --channels ch_1,ch_2 \
  --start-from next \
  --cadence each \
  --name "Daily Digest" \
  --include-cover

neodrop autopublish rules update <ruleId> --name "Renamed" --channels ch_1,ch_3 --no-include-cover
neodrop autopublish rules enable <ruleId>
neodrop autopublish rules disable <ruleId>
neodrop autopublish rules toggle <ruleId> --enabled
neodrop autopublish rules toggle <ruleId> --disabled
neodrop autopublish rules delete <ruleId>
neodrop autopublish rules test <ruleId> [--channel <channelId>]
```

### Calendar

```bash
neodrop autopublish calendar --locale en --pretty
neodrop autopublish calendar --start 2026-12-01 --end 2026-12-31 --locale en --pretty
```

(`--start` and `--end` must be provided together in `YYYY-MM-DD` format.)

## connectors

Manage data source connectors (`connector.list`, `connector.listCatalog`, `connector.setEnabled`):

```bash
neodrop connectors list --pretty
neodrop connectors catalog --pretty
neodrop connectors enable <connectorId>
neodrop connectors disable <connectorId>
neodrop connectors set-enabled <connectorId> --enabled
neodrop connectors set-enabled <connectorId> --disabled
```

## posts

> The content unit is called a **post**. The legacy command name `grains` is kept as a backward-compatible alias; new callers should use `posts`.

```bash
neodrop posts list --limit 10
neodrop posts list --subscribed --limit 10
neodrop posts list --channel <channelId> --limit 10
neodrop posts get <postId>
neodrop posts search "Apple Intelligence" --limit 10
neodrop feed --limit 10                            # alias for posts list --subscribed
```

## exporting-posts

```bash
neodrop posts export <postId>
neodrop posts export <postId> --out ./bundle --overwrite --pretty
neodrop posts export <postId> --out ./bundle --no-media
neodrop posts export <postId> --out ./bundle --cdn https://cdn.tipo.space
```

Media CDN precedence: `--cdn` > active profile `cdnOrigin` > `NEODROP_CDN` > domain-registry inference (`neodrop.ai` → `https://storage.neodrop.ai`, `tipo.space` → `https://cdn.tipo.space`).

Output bundle layout:

- `<outDir>/content.md` — clean Markdown (`# Title`, optional `> Summary`, body)
- `<outDir>/manifest.json` — structured metadata + `media` array (`[{ type, role, url, localPath }]`)
- `<outDir>/media/` — deterministic filenames (`cover.<ext>`, `01.<ext>`, `video.<ext>`, `audio.<ext>`, `subtitle-<lang>.<ext>`)

## chat

```bash
neodrop chat "Find channels about ocean science" --locale en
neodrop chat "Summarize this channel" --channel <channelId>
neodrop chat "Tell me more" --session <sessionId>
neodrop chat history --session <sessionId>
neodrop chat sessions
neodrop chat cancel <turnId> [--no-notice]
```

New sessions default to `discovery`; pass `--category creation|discovery|content|account` to pick another assistant. A channel conversation uses `content`.

The CLI streams `/api/chat` over SSE, resumes dropped connections via `GET /api/chat/stream/:streamId?offset=<bytes>` when `x-resumable-stream-id` is present, and falls back to polling `session.getActiveChatTurn` before reading final messages. `chat cancel <turnId>` calls `POST /api/assistant/cancel/:turnId` (pass `--no-notice` to set `showCancelledNotice: false`).

## api

For tRPC procedures without a sugar command:

```bash
neodrop api channel.update --json '{"id":"<chId>","name":"New name"}' --mutation
neodrop api user.getLinkedAccounts
echo '{...}' | neodrop api channel.create --stdin --mutation
```

- Defaults to a GET query; mutations MUST pass `--mutation`.

## Global

```bash
neodrop --profile <name> <cmd>  # target a specific saved profile (or set NEODROP_PROFILE)
neodrop --pretty <cmd>          # indented JSON for humans (still valid JSON)
neodrop <cmd> --help            # subcommand arguments
```
