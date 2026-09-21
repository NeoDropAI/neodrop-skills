# neodrop-cli command reference

> Invocation convention: `npx neodrop-cli <command>` (see [SKILL.md → How to invoke](../SKILL.md#how-to-invoke)).
> Equivalent explicit form: `npx -p neodrop-cli neodrop <command>`. Examples below are written as `neodrop <command>`.
>
> Every command prints **valid JSON to stdout**; logs, progress and `🔗` links go to stderr. Add `--pretty` for indented JSON, `--help` on any command for its arguments.

## identity

| Command | What it does |
|---|---|
| `neodrop me` | Current user info (`user.getMe`). |
| `neodrop whoami` | `me` plus token metadata — which credential is in use and when it expires. |
| `neodrop tokens list` | Every Personal Access Token you've issued. |
| `neodrop tokens revoke <id>` | Revoke a PAT. If it's this machine's token, the local credential is cleared too. |

## channels

**View & search**

| Command | What it does |
|---|---|
| `neodrop channels list --mine` | Channels you own. |
| `neodrop channels list --locale en --limit 20` | Public channels, paginated. |
| `neodrop channels get <channelId>` | Single channel detail, including `requirement.public`. |
| `neodrop channels categories` | All channel categories. |
| `neodrop channels by-category <category> --sort latest --limit 20` | Channels in a category. |
| `neodrop channels search "<query>" --locale en --limit 10` | Full-text search over the public pool. |

**Create (a conversation, ending in one confirmation)**

Creating a channel is a conversation, not a single call. You describe what you want; the assistant asks what it needs to know, produces a **first issue** for the user to actually look at, and only once they're happy with it does it ask what the channel should be called and how often it should update. Confirming that last card is what creates the channel — it is built from the issue the user approved, so nothing is created on spec.

Three commands walk that arc:

| Command | What it does |
|---|---|
| `neodrop channels create --prompt "<brief>"` | Opens the conversation and returns the assistant's first reply, along with the `sessionId` to continue in. |
| `neodrop chat "<your answer>" --session <sessionId>` | Keep answering. Repeat until the assistant asks for a name and an update cadence. |
| `neodrop channels confirm --session <sessionId> --wait` | Confirm that card. Creates the channel and blocks until it exists. |
| `neodrop channels create-status <channelIntentId>` | Where a confirmed creation has got to, if you didn't `--wait`. |

**`channels create` flags**

| Flag | Purpose |
|---|---|
| `--prompt` | What the channel should cover, for whom, in what style, how often. This is the opening message — write it as a sentence, not as keywords. |
| `--name` | A name you already have in mind. It's a preference, not a decision: the name is settled at `confirm`. |
| `--description` | One-line summary of the channel's purpose. |
| `--carrier Article\|ImagePost\|Podcast\|Music\|Video` | Ask for a specific content modality. |
| `--locale <code>` (default `en`) | Language of the assistant's error messages. |
| `--timeout <seconds>` (default `600`) | Max wait for this one reply. |

**`channels confirm` flags**

| Flag | Purpose |
|---|---|
| `--session <id>` (required) | The conversation to settle. |
| `--name "<channel name>"` | Override the name the assistant suggested. Omit to accept the suggestion. |
| `--cadence "<how often>"` | Override the update cadence. Pass one of the options on the card to get its exact schedule; anything else is taken as a cadence in your own words, and the platform works out the schedule while building the channel. |
| `--dry-run` | Print the card — suggested name, cadence options — and create nothing. Use it to show the user what they're about to confirm. |
| `--wait` | Block until the channel exists (default off). |
| `--timeout <seconds>` (default `1200`) | How long `--wait` waits before handing back the `channelIntentId`. |

- **`confirm` spends credits and creates a real channel.** It is the one irreversible step; treat it the way the web UI treats the button, and don't run it on the user's behalf without them having seen the issue.
- `confirm` prints `channelIntentId`. `create-status <channelIntentId>` returns `channel: null` while the channel is still being built and the channel itself once it's ready.
- If `confirm` says there's no naming card yet, the conversation hasn't got there — keep replying with `chat --session <id>`.
- New channels default to **PUBLIC** visibility; flip it later on the web manage page.
- A bare `channel.create` (shell only, stays `DRAFT` forever, no runnable config) is intentionally **not** a sugar command; if you really need it: `api channel.create --json '{"name":"X"}' --mutation`.

**Run (produce one issue now)**

| Command | What it does |
|---|---|
| `neodrop channels run <channelId>` | `channel.triggerRun` — manual production run. Requires a runnable config (creation finished; a `DRAFT` with config is auto-activated). Fails with a clear error while creation is still in progress. |

**Subscribe**

| Command | What it does |
|---|---|
| `neodrop channels subscribe <channelId>` | Subscribe to a channel. |
| `neodrop channels unsubscribe <channelId>` | Unsubscribe from a channel. |

> **Locale defaults**: `channels list` defaults to `en` (the product's default public pool). `channels search` / `by-category` omit locale unless you pass `--locale`, letting the backend decide. Pass `--locale en` (etc.) explicitly to query across locales.

## posts

> The content unit is a **post**. The old name `grains` stays as a backward-compatible alias; new code should use `posts`.

| Command | What it does |
|---|---|
| `neodrop posts list --limit 10` | Public feed. |
| `neodrop posts list --subscribed --limit 10` | Posts from your subscriptions (same as `neodrop feed --limit 10`). |
| `neodrop posts list --channel <channelId> --limit 10` | Posts from one channel. |
| `neodrop posts get <postId>` | Single post detail. |
| `neodrop posts search "<query>" --limit 10` | Full-text search over posts. |
| `neodrop feed --limit 10` | Alias for `posts list --subscribed`. |

## chat

Talk to Neodrop's AI assistants as the current user. The command **blocks until the reply is fully generated** (replies come from a backend worker and survive disconnects), then prints the complete result as JSON.

| Command | What it does |
|---|---|
| `neodrop chat "<message>"` | Send a message to the **global assistant** in a new session. |
| `neodrop chat "<message>" --session <sessionId>` | Continue an existing session. |
| `neodrop chat "<message>" --channel <channelId>` | Talk to a **channel assistant** (owner: can edit the channel's config; reader: Q&A about the channel). |
| `neodrop chat history --session <sessionId>` | Full message list of a session. |
| `neodrop chat sessions` | Your sessions — find one to continue. |

**Flags**

| Flag | Default | Purpose |
|---|---|---|
| `--session <id>` | — | Continue a specific session instead of starting a new one. |
| `--channel <id>` | — | Target a channel assistant instead of the global assistant. |
| `--locale <code>` | `en` | Language of the assistant's error messages. |
| `--timeout <seconds>` | `600` | Max total wait. On timeout the reply keeps generating server-side — fetch it later with `chat history`. |

**Output shape**: `{sessionId, reply: {text, parts} | null, newMessages: [...]}` — `reply.text` is the assistant's final text; `newMessages` is every message produced this turn (tool calls, cards, …). `reply` can be `null` if generation failed; inspect `newMessages` then.

- A new conversation prints its `sessionId` on stderr — **reuse it with `--session` for follow-ups**, don't start a fresh session per question.
- Chat consumes the account's AI credits like the web app does; a `402 insufficient_credits` error means the user must top up.

## api

For tRPC procedures with no sugar command, fall back to `api`:

| Command | What it does |
|---|---|
| `neodrop api <procedure>` | Call any tRPC **query** (GET). |
| `neodrop api <procedure> --json '{...}' --mutation` | Call a **write** — `--mutation` is required or the backend rejects it as a query. |
| `echo '{...}' \| neodrop api <procedure> --stdin --mutation` | Read the JSON input from stdin (great for heredocs / pipelines). |

- **Defaults to a GET query** — every write MUST add `--mutation` explicitly.
- To find a procedure's full name, check the main repo's `packages/backend/src/api/trpc/routers.ts`, or probe `curl /api/trpc/<router>.<procedure>?input=...` against a dev backend.
- **Field contracts are strict where it matters**: `channel.update` accepts exactly `{id, name?, description?, avatar?}` and `channel.create` exactly `{name, description?, type?, locale?}` — unknown keys are rejected with `BAD_REQUEST` (they are **not** a way to write channel configuration; the runnable config is owned by the creation agent, see [channels → Create](#channels)). Other procedures may still silently strip unknown keys (standard zod behavior), so don't infer "accepted" from a success response — verify the response body.

## Global flags

| Flag | Purpose |
|---|---|
| `--pretty` | Indented JSON for humans (still valid JSON). |
| `--help` | Show a subcommand's arguments. |
