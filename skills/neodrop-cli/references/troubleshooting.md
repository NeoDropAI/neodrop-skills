# Troubleshooting

When the CLI errors, **first read the error code in brackets on stderr**, then match it below.

## Auth / login

| Symptom | Meaning | Fix |
|---|---|---|
| `not logged in` | No saved profile found in `~/.neodrop/credentials.json` | Tell the user to run `npx neodrop-cli login` (or `npx neodrop-cli login --pat` on headless/SSH hosts) |
| `OAuth session expired or refresh token was revoked` | Rotating refresh token expired or was invalidated | Re-authenticate with `npx neodrop-cli login` (specify `--profile <name>` if targeting a non-default profile) |
| `OAuth login timed out` / browser cannot reach `127.0.0.1` | Running on a remote SSH host or container without local browser loopback | Run `npx neodrop-cli login --pat` instead — it uses session polling with no local callback port |
| `Timed out waiting for OAuth refresh lock` | Another CLI process is stuck holding `<credentialsPath>.refresh.lock` | Wait a few seconds and retry; stale locks older than 30 s are reclaimed automatically |
| `[UNAUTHORIZED]` | Access token refresh failed or PAT is expired/revoked | Ask the user to run `npx neodrop-cli login` (or `login --pat`); for CI set `NEODROP_TOKEN` |
| `[FORBIDDEN]` | Credential lacks permission for this procedure (e.g., admin procedure or minting a PAT from a CLI session) | Do not re-login — CLI credentials always represent a regular user identity |
| `Profile "<name>" not found` | Requested `--profile` or `NEODROP_PROFILE` is not saved | Run `npx neodrop-cli profiles list` to inspect available profiles, or log in with `--profile <name>` |

## Network / domains

| Symptom | Fix |
|---|---|
| `connection failed: ECONNREFUSED` | Backend isn't up or wrong port. Local dev: `npx neodrop-cli login --server http://localhost:4001` |
| `connection failed: ENOTFOUND` / `EAI_AGAIN` | DNS failure; inspect `apiOrigin` in `npx neodrop-cli whoami` |
| `connection failed: self-signed certificate` | Self-hosted instance uses an untrusted cert; terminate TLS with a valid certificate |
| `connection failed: HeadersTimeoutError` | Network flakiness / unresponsive backend (each request times out at 30 s and retries once on transport errors) |

## Publishing & chat

| Symptom | Meaning | Fix |
|---|---|---|
| `publishport status` shows `connection: null` | PublishPort is not linked yet | Ask the user to link PublishPort in web/app settings before calling `publishport publish` or `publishport rules save` |
| `PublishPort publish timed out` / `run timed out` | External publish agent took longer than `--timeout` | Inspect the returned `logId` via `publishport logs get <logId>` |
| `Chat stream dropped` | Network interrupted `/api/chat` SSE | The CLI automatically resumes via `GET /api/chat/stream/:streamId?offset=...` and falls back to `session.getActiveChatTurn` polling; if a turn hangs, cancel with `chat cancel <turnId>` |

## Backend business errors

| Symptom | Meaning | Fix |
|---|---|---|
| `[NOT_FOUND]` | id / slug doesn't exist (or belongs to another profile/domain) | Check active profile with `whoami`, then list ids with `channels list` / `posts list` |
| `[BAD_REQUEST]` | Input schema is wrong (common with `--json` or unpaired calendar dates) | Read stderr detail and run `neodrop <cmd> --help` |
| `[INTERNAL_SERVER_ERROR]` | Backend error | Retry once; if persistent, inspect logs or report with full stderr |

## Environment

| Symptom | Fix |
|---|---|
| `npx: command not found` / unsupported syntax / `fetch is not defined` | Install Node 18+ (`node --version` to verify) |
| `npx` running a stale cached version | Run `npx neodrop-cli@latest <cmd>` or install globally with `npm i -g neodrop-cli` |
| stdout looks empty / isn't JSON | The command exited non-zero — inspect stderr |
