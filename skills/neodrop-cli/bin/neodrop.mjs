#!/usr/bin/env node
// neodrop CLI entry point. Shared by AI agents and humans — talks to the Neodrop
// tRPC HTTP API directly (Bearer PAT auth), not over MCP.
//
// Invocation:
//   npx neodrop-cli <command> [args...]
//   or, when installed globally: neodrop <command> [args...]
//
// Output:
//   stdout = JSON (parse it directly); --pretty switches to indented JSON for humans
//   stderr = logs / progress / error descriptions
// Exit codes: 0 success / 1 business error / 2 usage error

import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { ApiError, trpcMutation, trpcQuery } from "../lib/api.mjs";
import {
  buildIdentityConfirmInput,
  describeIdentityCard,
  findChannelIdentityCard,
} from "../lib/channel-identity.mjs";
import { resolveChatSession, sendAndAwaitReply, slimMessage } from "../lib/chat.mjs";
import {
  clearCredentials,
  credentialsPath,
  readCredentials,
  requireCredentials,
  writeCredentials,
} from "../lib/credentials.mjs";
import { defaultSkillDest, installSkill } from "../lib/install-skill.mjs";
import { inferApiOrigin } from "../lib/origins.mjs";
import { emit, note, setPretty } from "../lib/output.mjs";
import { channelUrl, postUrl, userUrl } from "../lib/web-urls.mjs";

const DEFAULT_SERVER = process.env.NEODROP_SERVER || "https://neodrop.ai";
const ENV_API_OVERRIDE = process.env.NEODROP_API;

// Usage error → exit code 2 (distinct from business error 1).
class UsageError extends Error {}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Client identifier — shown on the consent page and settings/cli-tokens so the user can recognize it.
function detectClientName() {
  const host = hostname() || "host";
  const term = process.env.TERM_PROGRAM || "";
  if (process.env.CLAUDECODE) return `Claude Code @ ${host}`;
  if (process.env.CURSOR_TRACE_ID) return `Cursor @ ${host}`;
  if (term === "vscode") return `VS Code @ ${host}`;
  if (term === "WarpTerminal") return `Warp @ ${host}`;
  return `neodrop-cli @ ${host}`;
}

function authedCtx() {
  const creds = requireCredentials();
  return { apiOrigin: creds.apiOrigin, token: creds.token, creds };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

// One of `--json '<input>'` / `--stdin` (mutually exclusive, checked by the caller); returns undefined if neither is given.
async function loadInput(values) {
  if (values.json) {
    try {
      return JSON.parse(values.json);
    } catch (err) {
      throw new UsageError(`--json failed to parse: ${err.message}`);
    }
  }
  if (values.stdin) {
    return JSON.parse(await readStdin());
  }
  return undefined;
}

// parseArgs wrapper: unknown flags / missing values become a UsageError (exit code 2).
function parse(argv, options) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
}

function toLimit(value) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new UsageError(`--limit must be a number, got "${value}"`);
  return n;
}

// A flag measured in seconds: absent → default, present → must be a positive number.
function readSecondsFlag(value, fallback, flagName) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new UsageError(`${flagName} must be a positive number of seconds, got "${value}"`);
  }
  return n;
}

function requirePositional(positionals, index, hint) {
  const value = positionals[index];
  if (value === undefined) throw new UsageError(hint);
  return value;
}

// ---- meta commands ----------------------------------------------------

// Unified login: session-polling flow.
//   1. startSession returns sessionId + pollSecret + verification URL
//      (pollSecret is held only in this process — the sole credential for polling the token, never in the URL)
//   2. print the URL for the user to open in a browser (nothing is auto-launched, no local server, no callback)
//   3. poll pollSession with the pollSecret until APPROVED / DENIED / EXPIRED
//   4. on success, write the token to ~/.neodrop/credentials.json
async function cmdLogin(argv) {
  const { values } = parse(argv, {
    server: { type: "string" },
    api: { type: "string" },
    name: { type: "string" },
  });

  const webOrigin = (values.server || DEFAULT_SERVER).replace(/\/+$/, "");
  // explicit --api > NEODROP_API env > heuristic inference
  const apiOrigin = values.api || ENV_API_OVERRIDE || inferApiOrigin(webOrigin);
  const clientName = values.name || detectClientName();

  note(`web   = ${webOrigin}`);
  note(`api   = ${apiOrigin}`);

  // 1. start a session
  const session = await trpcMutation({ apiOrigin, token: null }, "cliToken.startSession", {
    clientName,
    webOrigin,
  });
  const sessionId = session.sessionId;
  // pollSecret is a private claim credential the backend hands only to this CLI process; it is never in the
  // verification URL. You must send it back when polling to claim the token. The URL carries only the sessionId,
  // so a leaked screenshot / forward cannot claim the token.
  const pollSecret = session.pollSecret;
  const verificationUrl = session.verificationUrl;
  const pollInterval = Math.max(1, Number(session.pollIntervalSeconds || 2));

  note("");
  note("👉 Open the URL below in any browser (phone / laptop / this machine) to authorize:");
  note("");
  // The URL is printed flush-left on its own line (no indent): it contains a 256-bit ?session= string, always
  // exceeds 80 columns and the terminal wraps it. Flush-left on its own line makes it easiest to triple-click /
  // drag-select the whole line and copy the full URL in one go.
  note(verificationUrl);
  note("");
  note("   (Long URLs wrap — when copying, select all the way through the trailing ?session=...)");
  note(`   Client name "${clientName}" (confirm it on the consent page — it's this CLI launch)`);
  note("   The link is valid for 10 minutes. After approving, return to this terminal — the CLI detects it automatically.");
  note("");

  // 2. poll
  const deadline = Date.now() + 10 * 60 * 1000; // aligned with the backend session lifetime
  let waitedDots = 0;
  let token = null;
  let tokenId = null;
  let expiresAt = null;
  while (Date.now() < deadline) {
    await sleep(pollInterval * 1000);
    let res;
    try {
      res = await trpcQuery({ apiOrigin, token: null }, "cliToken.pollSession", {
        sessionId,
        pollSecret,
      });
    } catch (err) {
      // NOT_FOUND usually means the backend already cleaned up the session; rethrow any other error too
      throw new Error(`Failed to poll for authorization: ${err.message}`);
    }

    const status = res.status;
    if (status === "APPROVED") {
      if (res.alreadyClaimed) {
        throw new Error(
          "The authorization token was already claimed (rare — normally this CLI claims it itself). Please run `npx neodrop-cli login` again.",
        );
      }
      token = res.token;
      tokenId = res.tokenId;
      const ea = res.tokenExpiresAt;
      expiresAt = typeof ea === "string" ? ea : ea ? String(ea) : null;
      if (!token) throw new Error("Authorization returned APPROVED but no token; please run `npx neodrop-cli login` again");
      break;
    }
    if (status === "DENIED") {
      throw new Error("Authorization was denied by the user. If needed, run `npx neodrop-cli login` again and check the client name.");
    }
    if (status === "EXPIRED") {
      throw new Error("The authorization link expired (not approved within 10 minutes). Please run `npx neodrop-cli login` again.");
    }
    // still PENDING — print a progress dot (one dot every 5 polls, to avoid spamming)
    waitedDots += 1;
    if (waitedDots % 5 === 0) note(".", "");
  }

  if (!token) throw new Error("Timed out waiting for authorization. Please run `npx neodrop-cli login` again.");

  note("");

  // 3. write the credential
  writeCredentials({
    webOrigin,
    apiOrigin,
    token,
    tokenId: tokenId || "",
    name: clientName,
    expiresAt: expiresAt || "",
    createdAt: new Date().toISOString(),
  });

  // 4. verify + output
  const me = await trpcQuery({ apiOrigin, token }, "user.getMe");
  note(`✅ Logged in: ${me.email || me.id || "<unknown>"}`);
  note(`   credentials = ${credentialsPath()}`);
  emit({
    ok: true,
    webOrigin,
    apiOrigin,
    user: me,
    tokenId,
    tokenName: clientName,
    expiresAt,
  });
}

async function cmdLogout() {
  const creds = readCredentials();
  if (creds === null) {
    note("Not logged in — nothing to log out of.");
    emit({ ok: true, alreadyLoggedOut: true });
    return;
  }
  let revoked = false;
  try {
    await trpcMutation({ apiOrigin: creds.apiOrigin, token: creds.token }, "cliToken.revoke", {
      id: creds.tokenId,
    });
    revoked = true;
    note(`✅ Revoked ${creds.tokenId}`);
  } catch (err) {
    note(`⚠ Revocation failed (clearing local credential anyway): ${err.message}`);
  }
  clearCredentials();
  emit({ ok: true, revoked });
}

async function cmdWhoami() {
  const { apiOrigin, token, creds } = authedCtx();
  const me = await trpcQuery({ apiOrigin, token }, "user.getMe");
  emit({
    webOrigin: creds.webOrigin,
    apiOrigin,
    tokenName: creds.name,
    tokenId: creds.tokenId,
    expiresAt: creds.expiresAt,
    user: me,
  });
}

async function cmdMe() {
  const { apiOrigin, token, creds } = authedCtx();
  const me = await trpcQuery({ apiOrigin, token }, "user.getMe");
  emit(me);
  if (me && typeof me === "object" && me.id) {
    note(`🔗 ${userUrl(creds.webOrigin, me.id)}`);
  }
}

async function cmdTokensList() {
  const { apiOrigin, token } = authedCtx();
  emit(await trpcQuery({ apiOrigin, token }, "cliToken.list"));
}

async function cmdTokensRevoke(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(positionals, 0, "Usage: neodrop tokens revoke <id>");
  const { apiOrigin, token, creds } = authedCtx();
  const r = await trpcMutation({ apiOrigin, token }, "cliToken.revoke", { id });
  if (id === creds.tokenId) {
    clearCredentials();
    note("(That was this machine's current token — the local credential has been cleared. You'll need to run neodrop login again.)");
  }
  emit(r);
}

// ---- channel commands -------------------------------------------------

async function cmdChannelsList(argv) {
  const { values } = parse(argv, {
    mine: { type: "boolean" },
    limit: { type: "string" },
    cursor: { type: "string" },
    locale: { type: "string", default: "en" }, // default en, matching the web default locale
  });
  const { apiOrigin, token } = authedCtx();
  if (values.mine) {
    emit(await trpcQuery({ apiOrigin, token }, "channel.getMyChannels"));
    return;
  }
  const payload = { limit: toLimit(values.limit) ?? 20, locale: values.locale };
  if (values.cursor) payload.cursor = values.cursor;
  emit(await trpcQuery({ apiOrigin, token }, "channel.list", payload));
}

async function cmdChannelsGet(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(positionals, 0, "Usage: neodrop channels get <channelId>");
  const { apiOrigin, token, creds } = authedCtx();
  emit(await trpcQuery({ apiOrigin, token }, "channel.getById", { id }));
  note(`🔗 ${channelUrl(creds.webOrigin, id)}`);
}

// Creating a channel is a conversation, not a single call.
//
// The channel's configuration is no longer something a caller hands over up
// front; it is settled by talking to the assistant, which produces a first
// issue for the user to look at. Only once they approve it does the naming /
// cadence card appear, and confirming that card is what builds the channel.
// The backend's old "submit a creation task" entry point is closed, so these
// commands walk the conversation instead: `create` opens it, `confirm` settles
// it, `create-status` watches the channel get built.
const CREATE_CARRIERS = ["Article", "ImagePost", "Podcast", "Music", "Video"];

// The brief the user gives on the command line, written out as the opening
// message of the conversation. Plain sentences, not a form: the assistant reads
// this the way it reads anything a user types.
function buildCreationBrief(values) {
  const lines = [];
  if (values.prompt) lines.push(values.prompt.trim());
  if (values.name) lines.push(`I'd like to call it "${values.name.trim()}".`);
  if (values.description) lines.push(`In one line, it's about: ${values.description.trim()}`);
  if (values.carrier) lines.push(`Produce it as ${values.carrier}.`);
  return lines.join("\n");
}

async function cmdChannelsCreate(argv) {
  const { values } = parse(argv, {
    name: { type: "string" },
    prompt: { type: "string" },
    description: { type: "string" },
    locale: { type: "string", default: "en" },
    carrier: { type: "string" },
    timeout: { type: "string" },
    "poll-interval": { type: "string" },
    wait: { type: "boolean" },
    json: { type: "string" },
    stdin: { type: "boolean" },
  });
  if (values.json || values.stdin) {
    throw new UsageError(
      "--json / --stdin passed a raw creation-task payload straight to the backend; that entry point is closed. Describe the channel with --prompt instead, then settle it with: neodrop channels confirm --session <id>",
    );
  }
  if (values.wait) {
    throw new UsageError(
      "--wait has nothing to wait for here: this command opens the conversation, it does not create the channel. Reply with `neodrop chat` until the naming card appears, then: neodrop channels confirm --session <id> --wait",
    );
  }
  if (values.carrier && !CREATE_CARRIERS.includes(values.carrier)) {
    throw new UsageError(`--carrier must be one of ${CREATE_CARRIERS.join(" | ")}`);
  }
  const brief = buildCreationBrief(values);
  if (!brief) {
    throw new UsageError(
      'Usage: neodrop channels create --prompt "<what the channel should cover, for whom, in what style, how often>" [--name <preferred name>] [--description <one-line summary>] [--carrier Article|ImagePost|Podcast|Music|Video] [--locale en]\n' +
        "Creating a channel is a conversation: this opens it and returns the assistant's reply. Keep answering with `neodrop chat \"…\" --session <id>`; once the assistant asks what to call the channel and how often it should update, run `neodrop channels confirm --session <id>`.",
    );
  }
  const timeoutMs = readSecondsFlag(values.timeout, 600, "--timeout") * 1000;
  const pollIntervalMs = readSecondsFlag(values["poll-interval"], 2, "--poll-interval") * 1000;

  const { apiOrigin, token } = authedCtx();
  const sessionId = await resolveChatSession({ apiOrigin, token });
  note(`💬 Creation conversation started: session=${sessionId}`);
  const result = await sendAndAwaitReply({
    apiOrigin,
    token,
    sessionId,
    text: brief,
    locale: values.locale,
    timeoutMs,
    pollIntervalMs,
  });
  note(`   Keep talking:  neodrop chat "<your answer>" --session ${sessionId}`);
  note(`   Then settle:   neodrop channels confirm --session ${sessionId} --wait`);
  emit({ ...result, nextStep: "chat until the naming card appears, then `channels confirm`" });
}

// Settle the creation conversation: read the naming / cadence card the
// assistant put up, submit it, and (with --wait) stay until the channel exists.
//
// Confirming is deliberately a separate command rather than something `chat`
// does on its own: it is the one irreversible step in the flow — it spends
// credits and produces a real channel — so it takes an explicit act, the same
// way the web card takes an explicit click.
async function cmdChannelsConfirm(argv) {
  const { values } = parse(argv, {
    session: { type: "string" },
    name: { type: "string" },
    cadence: { type: "string" },
    wait: { type: "boolean" },
    timeout: { type: "string" },
    "poll-interval": { type: "string" },
    "dry-run": { type: "boolean" },
  });
  if (!values.session) {
    throw new UsageError(
      'Usage: neodrop channels confirm --session <sessionId> [--name "<channel name>"] [--cadence "<how often>"] [--wait] [--dry-run]\n' +
        "Reads the naming / cadence card from that conversation and creates the channel from the issue you approved. --dry-run prints the card without creating anything.",
    );
  }
  const timeoutSec = readSecondsFlag(values.timeout, 20 * 60, "--timeout");
  const pollIntervalMs = readSecondsFlag(values["poll-interval"], 10, "--poll-interval") * 1000;

  const ctx = authedCtx();
  const { apiOrigin, token } = ctx;
  const messages = await trpcQuery({ apiOrigin, token }, "session.getMessages", {
    sessionId: values.session,
  });
  const card = findChannelIdentityCard(messages);
  if (!card) {
    throw new ApiError(
      `No naming card in session ${values.session} yet. It appears once the assistant has produced a first issue and you've approved it — keep replying with: neodrop chat "…" --session ${values.session}`,
      "PRECONDITION_FAILED",
    );
  }
  const described = describeIdentityCard(card);
  const input = buildIdentityConfirmInput({
    identity: card.identity,
    cardId: card.cardId,
    sessionId: values.session,
    name: values.name,
    cadence: values.cadence,
  });
  // What the user would be agreeing to, card plus overrides — the thing to show
  // them before spending their credits.
  const settling = {
    channelName: input.channelName,
    cadence: input.config[0].value,
    schedule: input.schedule ?? null,
    locale: input.locale ?? null,
    firstIssueGrainId: input.firstIssueGrainId ?? null,
  };
  if (values["dry-run"]) {
    note("ℹ Dry run — nothing was created.");
    emit({ card: described, wouldSettle: settling });
    return;
  }

  note(`→ Confirming "${settling.channelName}" (${settling.cadence}) …`);
  const { channelIntentId } = await trpcMutation(ctx, "agentTask.creationIntent.confirm", input);
  note(`✅ Confirmed. The channel is being built: intent=${channelIntentId}`);

  if (!values.wait) {
    note(`   Check on it:   neodrop channels create-status ${channelIntentId}`);
    emit({ channelIntentId, card: described, settled: settling, channel: null });
    return;
  }
  const state = await waitForChannelCreated({
    ctx,
    channelIntentId,
    deadline: Date.now() + timeoutSec * 1000,
    pollIntervalMs,
  });
  emit({ channelIntentId, card: described, settled: settling, channel: state.channel });
}

// Poll until the channel exists. `channel` stays null until the very last step
// of creation has been written, so it is the one honest "it's done" signal —
// the channel row itself goes live earlier, mid-way through.
async function waitForChannelCreated({ ctx, channelIntentId, deadline, pollIntervalMs }) {
  for (;;) {
    const state = await trpcQuery(ctx, "agentTask.creationIntent.state", { channelIntentId });
    if (state?.channel) {
      note(`🎉 Channel created: ${state.channel.name} (${state.channel.id})`);
      note(`🔗 ${channelUrl(ctx.creds.webOrigin, state.channel.id)}`);
      return state;
    }
    if (state?.task?.pausedReason === "credits_exhausted") {
      throw new ApiError(
        "Creation is paused: this account is out of credits. It resumes on its own after a top-up; check with: neodrop channels create-status " + channelIntentId,
        "PAUSED",
      );
    }
    if (Date.now() > deadline) {
      throw new ApiError(
        `Timed out waiting for the channel. It is still being built server-side — check with: neodrop channels create-status ${channelIntentId}`,
        "TIMEOUT",
      );
    }
    note("… still building");
    await sleep(pollIntervalMs);
  }
}

// How far along a confirmed creation is. `channel` non-null means done.
async function cmdChannelsCreateStatus(argv) {
  const { positionals } = parse(argv, {});
  const channelIntentId = requirePositional(
    positionals,
    0,
    "Usage: neodrop channels create-status <channelIntentId>\n" +
      "The id is printed by `channels confirm` (field `channelIntentId`).",
  );
  const ctx = authedCtx();
  const state = await trpcQuery(ctx, "agentTask.creationIntent.state", { channelIntentId });
  if (!state) {
    throw new ApiError(`No creation found for ${channelIntentId}`, "NOT_FOUND");
  }
  if (state.channel) note(`🔗 ${channelUrl(ctx.creds.webOrigin, state.channel.id)}`);
  emit(state);
}

// Manually trigger a channel to produce one run of content (channel.triggerRun). The channel must have
// finished creation (or be DRAFT but already have a runnable config — the backend activates it automatically).
async function cmdChannelsRun(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(positionals, 0, "Usage: neodrop channels run <channelId>");
  const { apiOrigin, token } = authedCtx();
  emit(await trpcMutation({ apiOrigin, token }, "channel.triggerRun", { channelId: id }));
}

async function cmdChannelsSubscribe(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(positionals, 0, "Usage: neodrop channels subscribe <channelId>");
  const { apiOrigin, token } = authedCtx();
  emit(await trpcMutation({ apiOrigin, token }, "channel.subscribe", { channelId: id }));
}

async function cmdChannelsUnsubscribe(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(positionals, 0, "Usage: neodrop channels unsubscribe <channelId>");
  const { apiOrigin, token } = authedCtx();
  emit(await trpcMutation({ apiOrigin, token }, "channel.unsubscribe", { channelId: id }));
}

async function cmdChannelsSearch(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: "string" },
    locale: { type: "string" },
    strict: { type: "boolean" },
  });
  const query = requirePositional(positionals, 0, 'Usage: neodrop channels search "<query>"');
  const { apiOrigin, token } = authedCtx();
  const payload = { query };
  const limit = toLimit(values.limit);
  if (limit !== undefined) payload.limit = limit;
  if (values.locale) payload.locale = values.locale;
  if (values.strict) payload.strictLocale = true;
  emit(await trpcQuery({ apiOrigin, token }, "channel.searchPublic", payload));
}

async function cmdChannelsCategories() {
  const { apiOrigin, token } = authedCtx();
  emit(await trpcQuery({ apiOrigin, token }, "channel.getCategories"));
}

async function cmdChannelsByCategory(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: "string" },
    cursor: { type: "string" },
    locale: { type: "string" },
    sort: { type: "string" },
  });
  const slug = requirePositional(positionals, 0, "Usage: neodrop channels by-category <slug>");
  if (values.sort && values.sort !== "latest" && values.sort !== "popular") {
    throw new UsageError("--sort must be latest or popular");
  }
  const { apiOrigin, token } = authedCtx();
  const payload = { categorySlug: slug };
  const limit = toLimit(values.limit);
  if (limit !== undefined) payload.limit = limit;
  if (values.cursor) payload.cursor = values.cursor;
  if (values.locale) payload.locale = values.locale;
  if (values.sort) payload.sortBy = values.sort;
  emit(await trpcQuery({ apiOrigin, token }, "channel.listByCategory", payload));
}

// ---- post commands ----------------------------------------------------
// The user-facing term is unified as post; the tRPC procedure names are still the backend contract `grain.*`, unchanged.

async function cmdPostsList(argv) {
  const { values } = parse(argv, {
    channel: { type: "string" },
    subscribed: { type: "boolean" },
    limit: { type: "string" },
    cursor: { type: "string" },
    locale: { type: "string" },
  });
  const { apiOrigin, token } = authedCtx();
  const limit = toLimit(values.limit) ?? 20;
  if (values.subscribed) {
    const payload = { limit };
    if (values.cursor) payload.cursor = values.cursor;
    if (values.channel) payload.channelId = values.channel;
    emit(await trpcQuery({ apiOrigin, token }, "grain.listSubscribed", payload));
    return;
  }
  if (values.channel) {
    const payload = { channelId: values.channel, limit };
    if (values.cursor) payload.cursor = values.cursor;
    emit(await trpcQuery({ apiOrigin, token }, "grain.list", payload));
    return;
  }
  // otherwise listRecent (public feed)
  const payload = { limit };
  if (values.cursor) payload.cursor = values.cursor;
  if (values.locale) payload.locale = values.locale;
  emit(await trpcQuery({ apiOrigin, token }, "grain.listRecent", payload));
}

async function cmdPostsGet(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(positionals, 0, "Usage: neodrop posts get <postId>");
  const { apiOrigin, token, creds } = authedCtx();
  emit(await trpcQuery({ apiOrigin, token }, "grain.getById", { id }));
  note(`🔗 ${postUrl(creds.webOrigin, id)}`);
}

async function cmdPostsSearch(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: "string" },
    locale: { type: "string" },
    strict: { type: "boolean" },
  });
  const query = requirePositional(positionals, 0, 'Usage: neodrop posts search "<query>"');
  const { apiOrigin, token } = authedCtx();
  const payload = { query };
  const limit = toLimit(values.limit);
  if (limit !== undefined) payload.limit = limit;
  if (values.locale) payload.locale = values.locale;
  if (values.strict) payload.strictLocale = true;
  emit(await trpcQuery({ apiOrigin, token }, "grain.searchPublic", payload));
}

async function cmdFeed(argv) {
  const { values } = parse(argv, {
    limit: { type: "string" },
    cursor: { type: "string" },
  });
  const { apiOrigin, token } = authedCtx();
  const payload = { limit: toLimit(values.limit) ?? 20 };
  if (values.cursor) payload.cursor = values.cursor;
  emit(await trpcQuery({ apiOrigin, token }, "grain.listSubscribed", payload));
}

// ---- chat commands ----------------------------------------------------

async function cmdChatSend(argv) {
  const { values, positionals } = parse(argv, {
    session: { type: "string" },
    channel: { type: "string" },
    locale: { type: "string", default: "en" },
    timeout: { type: "string" },
    "poll-interval": { type: "string" },
  });
  const text = requirePositional(
    positionals,
    0,
    'Usage: neodrop chat "<message>" [--session <id> | --channel <id>] [--locale en] [--timeout <seconds>]\n' +
      "       neodrop chat history --session <id>",
  );
  if (values.session && values.channel) {
    throw new UsageError("--session and --channel are mutually exclusive: --session continues an existing session, --channel gets that channel's assistant session");
  }
  const timeoutSec = readSecondsFlag(values.timeout, 600, "--timeout");
  const pollSec = readSecondsFlag(values["poll-interval"], 2, "--poll-interval");

  const { apiOrigin, token } = authedCtx();
  let sessionId = values.session;
  if (!sessionId) {
    sessionId = await resolveChatSession({ apiOrigin, token, channelId: values.channel });
    note(`session ${sessionId} (continue with: neodrop chat "…" --session ${sessionId})`);
  }

  const result = await sendAndAwaitReply({
    apiOrigin,
    token,
    sessionId,
    text,
    locale: values.locale,
    timeoutMs: timeoutSec * 1000,
    pollIntervalMs: pollSec * 1000,
  });
  if (!result.reply) {
    note("⚠ No assistant text reply this turn (generation may have failed or been cancelled); newMessages holds every message added this turn.");
  }
  emit(result);
}

async function cmdChatHistory(argv) {
  const { values } = parse(argv, {
    session: { type: "string" },
  });
  if (!values.session) {
    throw new UsageError("Usage: neodrop chat history --session <id>");
  }
  const { apiOrigin, token } = authedCtx();
  const messages = await trpcQuery({ apiOrigin, token }, "session.getMessages", {
    sessionId: values.session,
  });
  emit(messages.map(slimMessage));
}

async function cmdChatSessions() {
  const { apiOrigin, token } = authedCtx();
  emit(await trpcQuery({ apiOrigin, token }, "session.list"));
}

async function cmdChat(argv) {
  const sub = argv[0];
  if (sub === "history") return cmdChatHistory(argv.slice(1));
  if (sub === "sessions") return cmdChatSessions();
  return cmdChatSend(argv);
}

// ---- escape hatch -----------------------------------------------------

async function cmdApi(argv) {
  const { values, positionals } = parse(argv, {
    json: { type: "string" },
    stdin: { type: "boolean" },
    mutation: { type: "boolean" },
  });
  if (values.json && values.stdin) {
    throw new UsageError("--json and --stdin are mutually exclusive, pass only one");
  }
  const procedure = requirePositional(positionals, 0, "Usage: neodrop api <procedure> [--json '...' | --stdin] [--mutation]");
  const { apiOrigin, token } = authedCtx();
  const input = await loadInput(values);
  if (values.mutation) {
    emit(await trpcMutation({ apiOrigin, token }, procedure, input));
  } else {
    emit(await trpcQuery({ apiOrigin, token }, procedure, input));
  }
}

// ---- skill install ----------------------------------------------------

async function cmdInstallSkill(argv) {
  const { values } = parse(argv, {
    dest: { type: "string" },
  });
  const { target, copied } = installSkill({ dest: values.dest });
  note(`✅ Installed skill to ${target}`);
  note(`   Copied: ${copied.join(", ")}`);
  note("   After restarting Claude Code (or opening a new session), the AI will route Neodrop-related questions to this skill automatically.");
  emit({ ok: true, target, copied });
}

// ---- help -------------------------------------------------------------

const HELP = `neodrop — Neodrop CLI (shared by AI agents and humans, stdout = JSON)

Usage:
  npx neodrop-cli <command> [args...]

Meta:
  login [--server <url>] [--api <url>] [--name <name>]  Authorize and write a PAT to ~/.neodrop/credentials.json
  logout                                               Revoke the PAT + delete the local credential
  whoami                                               Current token + user info
  me                                                   Current user info (user.getMe)
  tokens list                                          List every PAT
  tokens revoke <id>                                   Revoke a specific PAT
  install-skill [--dest <dir>]                         Install SKILL.md + references into the agent's skill dir
                                                       (default ${defaultSkillDest()})

Channels:
  channels list [--mine] [--limit N] [--cursor C] [--locale L]
  channels get <channelId>
  channels create --prompt "<brief>" [--name <X>] [--description <Y>] [--locale L]
                  [--carrier Article|ImagePost|Podcast|Music|Video]
                                                       Open the creation conversation (creating a channel is a
                                                       conversation: keep replying with 'chat --session <id>')
  channels confirm --session <id> [--name <X>] [--cadence "<how often>"] [--wait] [--dry-run]
                                                       Confirm the naming card and create the channel
  channels create-status <channelIntentId>             Check how far along a confirmed creation is
  channels run <channelId>                             Manually trigger one run of content
  channels subscribe <channelId>
  channels unsubscribe <channelId>
  channels search "<query>" [--limit N] [--locale L] [--strict]
  channels categories
  channels by-category <slug> [--limit N] [--cursor C] [--locale L] [--sort latest|popular]

Content (Post):
  posts list [--subscribed | --channel <id>] [--limit N] [--cursor C] [--locale L]
  posts get <postId>
  posts search "<query>" [--limit N] [--locale L] [--strict]
  feed [--limit N] [--cursor C]                        = posts list --subscribed

Chat:
  chat "<message>" [--session <id> | --channel <id>] [--locale L] [--timeout <seconds>]
                                                       Send a message to the AI assistant and wait for the full
                                                       reply (defaults to a new global-assistant session;
                                                       --session continues a session; --channel talks to that
                                                       channel's assistant)
  chat history --session <id>                          View a session's full message list
  chat sessions                                        List my sessions

Escape hatch:
  api <procedure> [--json '...' | --stdin] [--mutation]

Global:
  --pretty                                             Indented JSON output (still valid JSON)

Environment variables: NEODROP_SERVER (web origin) / NEODROP_API (api origin)
See SKILL.md and references/ for more.`;

// ---- routing ----------------------------------------------------------

const TOKENS_SUB = {
  list: cmdTokensList,
  revoke: cmdTokensRevoke,
};
const CHANNELS_SUB = {
  list: cmdChannelsList,
  get: cmdChannelsGet,
  create: cmdChannelsCreate,
  confirm: cmdChannelsConfirm,
  "create-status": cmdChannelsCreateStatus,
  run: cmdChannelsRun,
  subscribe: cmdChannelsSubscribe,
  unsubscribe: cmdChannelsUnsubscribe,
  search: cmdChannelsSearch,
  categories: cmdChannelsCategories,
  "by-category": cmdChannelsByCategory,
};
const POSTS_SUB = {
  list: cmdPostsList,
  get: cmdPostsGet,
  search: cmdPostsSearch,
};

async function dispatchGroup(name, table, argv) {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    throw new UsageError(`Usage: neodrop ${name} <${Object.keys(table).join(" | ")}>`);
  }
  const handler = table[sub];
  if (!handler) {
    throw new UsageError(`Unknown subcommand ${name} ${sub} (available: ${Object.keys(table).join(" / ")})`);
  }
  await handler(argv.slice(1));
}

async function dispatch(rawArgs) {
  // The global --pretty can appear anywhere: strip it out first, hand the rest to each command's parser.
  const pretty = rawArgs.includes("--pretty");
  setPretty(pretty);
  const args = rawArgs.filter((a) => a !== "--pretty");

  const cmd = args[0];
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    note(HELP);
    return;
  }

  const rest = args.slice(1);
  switch (cmd) {
    case "login":
      return cmdLogin(rest);
    case "logout":
      return cmdLogout();
    case "whoami":
      return cmdWhoami();
    case "me":
      return cmdMe();
    case "tokens":
      return dispatchGroup("tokens", TOKENS_SUB, rest);
    case "channels":
      return dispatchGroup("channels", CHANNELS_SUB, rest);
    case "grains": // backward compatible: old command name, renamed to posts
    case "posts":
      return dispatchGroup("posts", POSTS_SUB, rest);
    case "feed":
      return cmdFeed(rest);
    case "chat":
      return cmdChat(rest);
    case "api":
      return cmdApi(rest);
    case "install-skill":
      return cmdInstallSkill(rest);
    default:
      throw new UsageError(`Unknown command "${cmd}". Run neodrop --help to see every command.`);
  }
}

async function main() {
  try {
    await dispatch(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      note(`✗ ${err.message}`);
      process.exitCode = 2;
      return;
    }
    // ApiError (tRPC business error) and other runtime errors share exit code 1
    note(`✗ ${err.message}`);
    process.exitCode = 1;
  }
}

await main();
