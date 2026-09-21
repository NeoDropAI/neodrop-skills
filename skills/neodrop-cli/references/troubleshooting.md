# Troubleshooting

When the CLI errors, **first read the error code in brackets on stderr**, then match it below.

## Auth / login

| Symptom | Meaning | Fix |
|---|---|---|
| `not logged in` | `~/.neodrop/credentials.json` wasn't found | Tell the user to run `npx neodrop-cli login` |
| Consent page says "invalid authorization request / missing valid session parameter" | The opened URL has no valid `?session=cas_...`. **Most often the CLI is outdated** — old versions used a callback mode and print `/cli-auth?callback=&state=&name=`, which the new session-polling consent page rejects; otherwise the `?session=` tail was dropped when copying | Check the URL shape: ① `?callback=&state=` (or those keys all empty) → the CLI is stale (npx hit a cached old version); force the latest with `npx neodrop-cli@latest login`, the new link looks like `?session=cas_...`; ② already `?session=` but partial → rerun `login` and copy the whole line. Links are valid 10 minutes; reissue if expired |
| `[UNAUTHORIZED]` | PAT is invalid (expired / revoked / user logged out) | Ask the user to `login` again; for headless environments see [auth.md](auth.md) |
| `[FORBIDDEN]` | The PAT lacks permission for this procedure (e.g. an admin procedure) | Don't re-login — a PAT is always a regular-user identity; switch commands or have a real admin do it |

## Network / domains

| Symptom | Fix |
|---|---|
| `connection failed: ECONNREFUSED` | Backend isn't up / wrong port. Local dev: re-login with `NEODROP_SERVER=http://localhost:4001 npx neodrop-cli login` |
| `connection failed: ENOTFOUND` / `EAI_AGAIN` | DNS failure; check whether `apiOrigin` is wrong (see `whoami` output) |
| `connection failed: self-signed certificate` / `unable to verify ... certificate` | A self-hosted instance uses a self-signed cert; unsupported today — use LetsEncrypt or a reverse proxy with a valid cert |
| `connection failed: HeadersTimeoutError` / hangs ~30 s then errors | Network flakiness / unresponsive backend (the CLI times out a single request at 30 s and already retried once); try again later |

## Backend business errors

| Symptom | Meaning | Fix |
|---|---|---|
| `[NOT_FOUND]` | id / slug doesn't exist | List with `channels list` / `posts list` first to verify the id |
| `[BAD_REQUEST]` | Input schema is wrong (most common with `--json`), including unknown keys on `channel.create` / `channel.update` — those two reject unrecognized fields instead of stripping them | Read the stderr detail; cross-check `neodrop <cmd> --help` and the field contracts in [commands.md#api](commands.md#api); for complex input, get it working with a sugar command first, then drop to `--json` |
| `[FORBIDDEN]` mentioning credits on `channels confirm` | Creating a channel costs credits and the account balance is insufficient | Ask the user to top up / check in on the web app, then retry |
| Error saying the channel is still a draft with no runnable config on `channels run` | The channel is a bare `DRAFT` shell — it was never created through the conversation | Create it properly: `channels create --prompt "…"`, answer with `chat --session <id>`, then `channels confirm --session <id>`. A shell can't be activated in place |
| `[PRECONDITION_FAILED]` on `channels create` from an older CLI: "channel creation has moved into chat" | CLI 2.x and earlier submitted a creation task straight to the backend; that entry point is closed | Upgrade: `npx neodrop-cli@latest`. Creating a channel is now `create` → `chat` → `confirm` |
| `confirm` says there's no naming card in the session yet | The conversation hasn't reached the card — it appears after the assistant has produced a first issue and the user has accepted it | Keep answering with `chat "…" --session <id>`, then retry `confirm` |
| `[CONFLICT]` on `confirm`: this card already created a channel | That card was confirmed once already; a card settles exactly one channel | `channels list --mine` to find the channel. To make another one, start a new conversation |
| `[BAD_REQUEST]` on `confirm` mentioning `schedule` | The cadence preset carried a schedule the backend wouldn't take | Pass the cadence in your own words instead: `confirm --cadence "every Tuesday morning"` — worded cadences carry no schedule and the platform derives one while building the channel |
| `[INTERNAL_SERVER_ERROR]` | The backend crashed | Retry once; if it persists, open an issue with the full stderr |

## Environment

| Symptom | Fix |
|---|---|
| `npx: command not found` / unsupported syntax / `fetch is not defined` | Node is missing or too old; install Node 18+ (`node --version` to check) |
| `npx` stuck downloading / running a stale version | npx caches packages; force the latest with `npx neodrop-cli@latest <cmd>`, or install globally with `npm i -g neodrop-cli` |
| stdout looks empty / isn't JSON | The command actually failed — read stderr; the CLI only writes JSON to stdout on success |
