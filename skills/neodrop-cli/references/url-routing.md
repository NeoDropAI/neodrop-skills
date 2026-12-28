# Neodrop / Tipo URL → CLI command mapping

When the user pastes a `neodrop.ai` or `tipo.space` link and wants details, extract the id from the path, make sure the matching profile is active (e.g., `--profile tipo` for `tipo.space`), and call the matching command below.

| URL pattern | id meaning | Call |
|---|---|---|
| `neodrop.ai/post/<id>`, `tipo.space/post/<id>` | post id | `posts get <id>` |
| `neodrop.ai/feed/<id>`, `tipo.space/feed/<id>` | legacy post id | `posts get <id>` |
| `neodrop.ai/channel/<id>`, `tipo.space/channel/<id>` | channelId | `channels get <id>` |
| `neodrop.ai/user/<id>`, `tipo.space/user/<id>` | userId | `api user.getById --json '{"id":"<id>"}'` |
| `neodrop.ai/discover`, `tipo.space/discover` | public discover page | `channels list --locale <l>` / `channels by-category <slug>` |
| `neodrop.ai/search?q=...`, `tipo.space/search?q=...` | site-wide search | `channels search "<q>"` + `posts search "<q>"` |

## Reverse: how to give the user a link back

**Don't hand-craft from memory** — `posts get` / `posts export` / `channels get` / `channels run --wait` / `me` already print a `🔗 <canonical-url>` line to stderr using the active profile's `webOrigin`; quote that line directly.

Don't assemble `/grain/<id>` or legacy `/feed/<id>` (both migrate to `/post/<id>`). If a command didn't print a canonical URL, derive it from the active profile's `webOrigin` (shown in `neodrop whoami`):

- channelId → `<webOrigin>/channel/<id>`
- postId → `<webOrigin>/post/<id>`
- userId → `<webOrigin>/user/<id>`
