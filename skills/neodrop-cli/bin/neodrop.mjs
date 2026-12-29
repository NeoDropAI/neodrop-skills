#!/usr/bin/env node
// neodrop CLI entrypoint. Shared by AI agents and humans — calls Neodrop tRPC/REST
// endpoints using OAuth 2.1 (with transparent cross-process refresh) or PAT Bearer auth.
//
// Invocation:
//   npx neodrop-cli <command> [args...]
//   or when installed globally: neodrop <command> [args...]
//
// Output contract:
//   stdout = valid JSON (parseable directly via JSON.parse); --pretty formats with 2-space indent
//   stderr = logs / progress / canonical links / error descriptions
// Exit codes: 0 success / 1 runtime or API error / 2 usage error

import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import { ApiError, trpcMutation, trpcQuery } from '../lib/api.mjs';
import {
  OAuthRefreshError,
  revokeOAuthToken,
  runOAuthLoginFlow,
} from '../lib/auth-oauth.mjs';
import {
  connectAutoPublishTargetManual,
  createAutoPublishRule,
  deleteAutoPublishRule,
  disconnectAutoPublishTarget,
  getAutoPublishCalendar,
  listAutoPublishPlatforms,
  listAutoPublishRules,
  listAutoPublishTargets,
  listConnectorCatalog,
  listConnectors,
  setConnectorEnabled,
  startAutoPublishTargetOAuth,
  testDispatchAutoPublishRule,
  testDispatchAutoPublishTarget,
  toggleAutoPublishRule,
  updateAutoPublishRule,
} from '../lib/autopublish.mjs';
import { setChannelPaused, updateChannel } from '../lib/channel-manage.mjs';
import { runChannelProduction } from '../lib/channel-run.mjs';
import {
  cancelChatTurn,
  resolveChatSession,
  sendAndAwaitReply,
  slimMessage,
} from '../lib/chat.mjs';
import {
  credentialsPath,
  getExplicitProfileName,
  listProfiles,
  readCredentials,
  removeProfile,
  requireCredentials,
  setProfileOverride,
  useProfile,
  writeCredentials,
} from '../lib/credentials.mjs';
import { UsageError } from '../lib/errors.mjs';
import { exportPostBundle } from '../lib/export-post.mjs';
import { defaultSkillDest, installSkill } from '../lib/install-skill.mjs';
import {
  DEFAULT_WEB_ORIGIN,
  inferCdnOrigin,
  inferOrigins,
} from '../lib/origins.mjs';
import { emit, note, setPretty } from '../lib/output.mjs';
import {
  deletePublishPortRule,
  getPublishPortLog,
  getPublishPortStatus,
  listPublishPortLogs,
  listPublishPortPlatforms,
  listPublishPortRules,
  normalizeChannelIds,
  publishGrainToPublishPort,
  savePublishPortRule,
  testPublishPortRule,
  togglePublishPortRule,
} from '../lib/publishport.mjs';
import { channelUrl, postUrl, userUrl } from '../lib/web-urls.mjs';

const DEFAULT_SERVER = process.env.NEODROP_SERVER || DEFAULT_WEB_ORIGIN;
const ENV_API_OVERRIDE = process.env.NEODROP_API;
const ENV_CDN_OVERRIDE = process.env.NEODROP_CDN;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectClientName() {
  const host = hostname() || 'host';
  const term = process.env.TERM_PROGRAM || '';
  if (process.env.CLAUDECODE) return `Claude Code @ ${host}`;
  if (process.env.CURSOR_TRACE_ID) return `Cursor @ ${host}`;
  if (term === 'vscode') return `VS Code @ ${host}`;
  if (term === 'WarpTerminal') return `Warp @ ${host}`;
  return `neodrop-cli @ ${host}`;
}

function authedCtx() {
  const creds = requireCredentials();
  return { apiOrigin: creds.apiOrigin, token: creds.token, creds };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

function parseJsonValue(raw, flagName) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`${flagName} JSON parse failed: ${err.message}`);
  }
}

async function loadInput(values) {
  if (values.json !== undefined) {
    return parseJsonValue(values.json, '--json');
  }
  if (values.stdin) {
    const raw = await readStdin();
    return parseJsonValue(raw, '--stdin');
  }
  return undefined;
}

function parse(argv, options) {
  try {
    return parseArgs({
      args: argv,
      options,
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    throw new UsageError(err.message);
  }
}

function hasHelpFlag(argv) {
  return argv.includes('--help') || argv.includes('-h');
}

function toLimit(value) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n))
    throw new UsageError(`--limit must be a number, got "${value}"`);
  return n;
}

function toPositiveNumber(value, flagName) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new UsageError(
      `${flagName} must be a positive number, got "${value}"`,
    );
  }
  return n;
}

function toNonNegativeInt(value, flagName) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new UsageError(
      `${flagName} must be a non-negative integer, got "${value}"`,
    );
  }
  return n;
}

function parseMonthlyCreditLimit(value) {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'none' || trimmed === 'null' || trimmed === 'unlimited') {
    return null;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new UsageError(
      `--monthly-credit-limit must be a positive integer or "none", got "${value}"`,
    );
  }
  return n;
}

function requirePositional(positionals, index, hint) {
  const value = positionals[index];
  if (value === undefined) throw new UsageError(hint);
  return value;
}

/**
 * Extract global flags (`--pretty`, `--profile <name>`) while preserving
 * subcommand-scoped `--profile` flags after `channels run`,
 * `publishport publish`, and `publishport rules save`.
 */
function extractGlobalFlags(rawArgs) {
  let pretty = false;
  let profile = null;
  const rest = [];
  const positionals = [];

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--pretty') {
      pretty = true;
      continue;
    }

    const isSubcommandProfile =
      (positionals[0] === 'channels' && positionals[1] === 'run') ||
      (positionals[0] === 'publishport' && positionals[1] === 'publish') ||
      (positionals[0] === 'publishport' &&
        positionals[1] === 'rules' &&
        positionals[2] === 'save');
    if (
      !isSubcommandProfile &&
      (arg === '--profile' || arg.startsWith('--profile='))
    ) {
      let value;
      if (arg.startsWith('--profile=')) {
        value = arg.slice('--profile='.length);
      } else {
        value = rawArgs[i + 1];
        if (value === undefined || value.startsWith('-')) {
          throw new UsageError('--profile requires a profile name.');
        }
        i += 1;
      }
      if (!value) {
        throw new UsageError('--profile requires a profile name.');
      }
      profile = value;
      continue;
    }

    if (!arg.startsWith('-')) {
      positionals.push(arg);
    }
    rest.push(arg);
  }

  return { pretty, profile, args: rest };
}

// ---- Help texts -------------------------------------------------------

const HELP = `neodrop — Neodrop CLI (for AI agents and humans, stdout = JSON)

Usage:
  npx neodrop-cli [--profile <name>] [--pretty] <command> [args...]

Meta:
  login [--server <url>] [--api <url>] [--cdn <url>] [--name <name>] [--pat] [--no-browser]
                                                       Authorize via OAuth 2.1 (default) or PAT polling (--pat)
  logout                                               Revoke current credential (OAuth revoke / PAT revoke) and remove local profile
  whoami                                               Current profile, credential metadata, and user info
  me                                                   Current user profile (user.getMe)
  profiles list                                        List saved local profiles
  profiles use <name>                                  Switch the active local profile
  profiles remove <name>                               Remove a saved local profile
  tokens list                                          List all PATs
  tokens revoke <id>                                   Revoke a PAT by ID
  install-skill [--dest <dir>]                         Install SKILL.md + references into an agent skill directory
                                                       (default: ${defaultSkillDest()})

Channels:
  channels list [--mine] [--limit N] [--cursor C] [--locale L]
  channels get <channelId>
  channels create --name <X> [--description <Y>] [--type PUBLIC|PRIVATE] [--locale L]
  channels create --json '{...}' | --stdin
  channels update <channelId> [options]                Update channel metadata, config, schedule, sources, or videoSetup
  channels pause <channelId>                           Pause automatic updates for a channel
  channels resume <channelId>                          Resume automatic updates for a channel
  channels subscribe <channelId>
  channels unsubscribe <channelId>
  channels search "<query>" [--limit N] [--locale L] [--strict]
  channels categories
  channels by-category <slug> [--limit N] [--cursor C] [--locale L] [--sort latest|popular]
  channels run <channelId> [--profile standard|pro] [--rerun <logId>] [--wait] [--interval S] [--timeout S]
  channels logs <channelId> [--limit N] [--cursor C]

PublishPort (aggregated auto-publishing & direct publish):
  publishport status [--refresh]                       Show PublishPort connection status (--refresh syncs live)
  publishport platforms [--locale L] [--publishable]   List PublishPort platform registry
  publishport publish <postId> --platform <platformId> [--profile <browserProfile>] [--no-cover] [--include-source-link] [--instructions "..."] [--wait] [--interval S] [--timeout S]
                                                       Publish a single post directly via PublishPort
  publishport rules list                               List PublishPort auto-publish rules
  publishport rules save [options]                     Create or update a PublishPort auto-publish rule
  publishport rules enable <ruleId>                    Enable an auto-publish rule
  publishport rules disable <ruleId>                   Disable an auto-publish rule
  publishport rules toggle <ruleId> --enabled | --disabled
  publishport rules delete <ruleId>                    Delete an auto-publish rule
  publishport rules test <ruleId> [--wait] [--interval S] [--timeout S]
                                                       Trigger a test publish run
  publishport rules run <ruleId> [--wait]              Alias for rules test
  publishport logs list [--rule <ruleId>] [--limit N] [--cursor C]
  publishport logs get <logId>                         Inspect a publish log including full agent transcript

AutoPublish (native third-party targets, rules & calendar):
  autopublish targets list                             List connected native publish targets
  autopublish targets platforms                        List supported native publish platforms
  autopublish targets start-oauth <platform> [--mode redirect|popup] [--return-to <url>]
                                                       Start OAuth connection for a native publish target
  autopublish targets connect-manual <platform> (--json '{...}' | --stdin) [--name <displayName>]
                                                       Connect a non-OAuth native publish target manually
  autopublish targets disconnect <connectorId>         Disconnect a native publish target
  autopublish targets test-dispatch <connectorId> [--post <postId> | --sample-title "<text>"]
                                                       Dispatch a single post or sample to a native target
  autopublish rules list                               List native auto-publish rules
  autopublish rules create [options]                   Create a native auto-publish rule
  autopublish rules update <ruleId> [options]          Update a native auto-publish rule
  autopublish rules enable <ruleId>                    Enable a native auto-publish rule
  autopublish rules disable <ruleId>                   Disable a native auto-publish rule
  autopublish rules toggle <ruleId> --enabled | --disabled
  autopublish rules delete <ruleId>                    Delete a native auto-publish rule
  autopublish rules test <ruleId> [--channel <channelId>]
                                                       Test dispatch a native auto-publish rule
  autopublish calendar [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--locale L]
                                                       View unified publishing schedule & history calendar

Connectors (data source connectors):
  connectors list                                      List connected data source connectors
  connectors catalog                                   List available data source connector catalog
  connectors enable <connectorId>                      Enable a paused data source connector
  connectors disable <connectorId>                     Pause a data source connector
  connectors set-enabled <connectorId> --enabled | --disabled
                                                       Explicitly enable or pause a data source connector

Posts:
  posts list [--subscribed | --channel <id>] [--limit N] [--cursor C] [--locale L]
  posts get <postId>
  posts search "<query>" [--limit N] [--locale L] [--strict]
  posts export <postId> [--out <dir>] [--overwrite] [--no-media] [--cdn <url>]
  feed [--limit N] [--cursor C]                        Alias for posts list --subscribed

Chat:
  chat "<message>" [--session <id> | --channel <id> | --category <name>] [--locale L] [--timeout S]
  chat history --session <id>
  chat sessions
  chat cancel <turnId> [--no-notice]                   Cancel an active chat turn

Escape hatch:
  api <procedure> [--json '...' | --stdin] [--mutation]

Global:
  --profile <name>                                     Target a specific saved profile (or set NEODROP_PROFILE)
  --pretty                                             Pretty-print JSON output (still valid JSON)

Environment variables: NEODROP_SERVER (web origin), NEODROP_API (api origin), NEODROP_CDN (media CDN origin),
  NEODROP_PROFILE (profile name), NEODROP_TOKEN (headless bearer/PAT), NEODROP_CREDENTIALS_PATH (credential file),
  NEODROP_NO_BROWSER (set 1 to skip auto-opening browser during OAuth login)
Run "neodrop <command> --help" for command-specific details. See SKILL.md and references/ for full docs.`;

const PROFILES_HELP = `Usage: neodrop profiles <subcommand> [args...]

Subcommands:
  list                  List all saved profiles (without printing secret tokens)
  use <name>            Switch active profile
  remove <name>         Delete a saved profile from local credentials`;

const CHANNELS_HELP = `Usage: neodrop channels <subcommand> [args...]

Subcommands:
  list [--mine] [--limit N] [--cursor C] [--locale L]
  get <channelId>
  create --name <X> [--description <Y>] [--type PUBLIC|PRIVATE] [--locale L] | --json '{...}' | --stdin
  update <channelId> [options]      Run "neodrop channels update --help" for all update options
  pause <channelId>                 Pause a channel (channel.setPaused paused=true)
  resume <channelId>                Resume a channel (channel.setPaused paused=false)
  subscribe <channelId>
  unsubscribe <channelId>
  search "<query>" [--limit N] [--locale L] [--strict]
  categories
  by-category <slug> [--limit N] [--cursor C] [--locale L] [--sort latest|popular]
  run <channelId> [--profile standard|pro] [--rerun <logId>] [--wait] [--interval S] [--timeout S]
  logs <channelId> [--limit N] [--cursor C]`;

const CHANNELS_UPDATE_HELP = `Usage: neodrop channels update <channelId> [options]

Update an owned channel via verified Neodrop backend tRPC procedures.

Basic & config options (channel.update / channel.updateConfig):
  --name <name>                     Channel display name
  --description <text>              Channel description (max 500 chars)
  --avatar <url>                    Channel avatar http(s) URL
  --prompt-profile <standard|pro>   Execution prompt profile
  --public / --private              Set channel visibility
  --allow-clone / --no-allow-clone  Allow or disallow cloning this channel
  --locale <locale>                 Channel locale (e.g. en, zh-cn, ja, ko, es)
  --monthly-credit-limit <N|none>   Monthly credit cap (positive integer or "none")

Direct requirement.public options (channel.requirement.updateSchedule / updateSources / updateVideoSetup):
  --schedule '<json>'               Structured ChannelSchedule object
  --sources '<json>'                Sources object: '{"whitelist":[...],"blacklist":[...],"whitelistOnly":false}'
  --video-setup '<json>'            Video channel setup: '{"aspectRatio":"9:16","duration":"30to60s","musicSource":"originalInstrumental"}'
  --public-requirement '<json>'     Partial requirement.public object supporting schedule, whitelist, blacklist, whitelistOnly, videoSetup
  --head-sha <sha>                  Optional optimistic lock headSha (auto-fetched if omitted)
  --version <N>                     Optional optimistic lock version (auto-fetched if omitted)

Raw JSON payload:
  --json '<object>' | --stdin       Pass any combination of the above keys as JSON`;

const PUBLISHPORT_HELP = `Usage: neodrop publishport <subcommand> [args...]

Subcommands:
  status [--refresh]                       Show PublishPort connection status (--refresh syncs live)
  platforms [--locale L] [--publishable]   List platforms from PublishPort registry
  publish <postId> --platform <platformId> [--profile <browserProfile>] [--no-cover] [--include-source-link] [--instructions "..."] [--wait] [--interval S] [--timeout S]
                                           Publish a single post directly via PublishPort
  rules <list|save|enable|disable|toggle|delete|test|run>
                                           Manage channel auto-publish rules (run "neodrop publishport rules --help")
  logs <list|get>                          Inspect auto-publish execution logs (run "neodrop publishport logs --help")`;

const PUBLISHPORT_RULES_HELP = `Usage: neodrop publishport rules <subcommand> [args...]

Subcommands:
  list                                     List all PublishPort auto-publish rules
  save [options]                           Create or update a rule (run "neodrop publishport rules save --help")
  enable <ruleId>                          Enable a rule (publishport.rules.toggle enabled=true)
  disable <ruleId>                         Disable a rule (publishport.rules.toggle enabled=false)
  toggle <ruleId> --enabled | --disabled   Explicitly enable or disable a rule
  delete <ruleId>                          Delete a rule (publishport.rules.delete)
  test <ruleId> [--wait] [--interval S] [--timeout S]
                                           Trigger a manual test run (publishport.rules.run; alias: run)`;

const PUBLISHPORT_RULES_SAVE_HELP = `Usage: neodrop publishport rules save [options]

Create a new PublishPort auto-publish rule (omit --id) or update an existing one (pass --id).

Options:
  --id <ruleId>                     Existing rule ID (edit mode; unspecified flags keep current values)
  --platform <platformId>           PublishPort platform ID (e.g. twitter, xiaohongshu, linkedin)
  --name <name>                     Optional display name for the rule
  --channels <id1,id2,...>          Comma-separated owned channel IDs to link
  --channel <channelId>             Link a channel ID (repeatable)
  --mode <immediate|scheduled>      Publish mode (default: immediate)
  --schedule-time <HH:mm>           Daily trigger time in 24-hour HH:mm (required for --mode scheduled)
  --start-from <earliest|next>      Start from earliest unpublished issue or next issue (required on create)
  --cadence <each|daily>            Publish every issue or at most one per day (required on create)
  --include-cover / --no-include-cover
                                    Include cover image (default: true)
  --include-source-link / --no-include-source-link
                                    Include Neodrop source link (default: false)
  --instructions <text>             Extra instructions for the publish agent
  --profile <name>                  Optional PublishPort browser profile (e.g. b3; pass "" to clear)
  --clear-profile                   Clear saved PublishPort browser profile (use default browser)
  --json '<object>' | --stdin       Pass raw publishport.rules.save payload directly`;

const PUBLISHPORT_LOGS_HELP = `Usage: neodrop publishport logs <subcommand> [args...]

Subcommands:
  list [--rule <ruleId>] [--limit N] [--cursor C]   List publish logs (limit 1-50, default 20)
  get <logId>                                       Fetch full publish log including AI transcript`;

const AUTOPUBLISH_HELP = `Usage: neodrop autopublish <subcommand> [args...]

Subcommands:
  targets <list|platforms|start-oauth|connect-manual|disconnect|test-dispatch>
                                           Manage native third-party publish targets
  rules <list|create|update|enable|disable|toggle|delete|test>
                                           Manage native auto-publish rules
  calendar [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--locale L]
                                           View publishing schedule and dispatch history`;

const AUTOPUBLISH_TARGETS_HELP = `Usage: neodrop autopublish targets <subcommand> [args...]

Subcommands:
  list                                     List connected native publish targets
  platforms                                List publishable native platforms
  start-oauth <platform> [--mode redirect|popup] [--return-to <url>]
                                           Start OAuth authorization for a native publish platform
  connect-manual <platform> (--json '{...}' | --stdin) [--name <displayName>]
                                           Connect a non-OAuth native publish target
  disconnect <connectorId>                 Disconnect a native publish target
  test-dispatch <connectorId> [--post <postId> | --sample-title "<text>"]
                                           Send a single post or sample draft directly to a target`;

const AUTOPUBLISH_RULES_HELP = `Usage: neodrop autopublish rules <subcommand> [args...]

Subcommands:
  list                                     List native auto-publish rules
  create [options]                         Create a native auto-publish rule (--connector, --channels, --start-from, --cadence)
  update <ruleId> [options]                Update an existing native auto-publish rule
  enable <ruleId>                          Enable a native auto-publish rule
  disable <ruleId>                         Disable a native auto-publish rule
  toggle <ruleId> --enabled | --disabled   Explicitly enable or disable a rule
  delete <ruleId>                          Delete a native auto-publish rule
  test <ruleId> [--channel <channelId>]    Trigger a test dispatch for a native auto-publish rule`;

const CONNECTORS_HELP = `Usage: neodrop connectors <subcommand> [args...]

Subcommands:
  list                                     List connected data source connectors
  catalog                                  List available data source connector catalog
  enable <connectorId>                     Enable a paused data source connector
  disable <connectorId>                    Pause a data source connector
  set-enabled <connectorId> --enabled | --disabled
                                           Explicitly enable or pause a data source connector`;

// ---- Meta commands ----------------------------------------------------

async function cmdLogin(argv) {
  const { values } = parse(argv, {
    server: { type: 'string' },
    api: { type: 'string' },
    cdn: { type: 'string' },
    name: { type: 'string' },
    pat: { type: 'boolean' },
    'no-browser': { type: 'boolean' },
  });

  const webOrigin = (values.server || DEFAULT_SERVER).replace(/\/+$/, '');
  const inferred = inferOrigins(webOrigin);
  const apiOrigin = (
    values.api ||
    ENV_API_OVERRIDE ||
    inferred.apiOrigin
  ).replace(/\/+$/, '');
  const cdnOrigin = (
    values.cdn ||
    ENV_CDN_OVERRIDE ||
    inferred.cdnOrigin
  ).replace(/\/+$/, '');
  const profileName = getExplicitProfileName() || inferred.defaultProfile;
  const clientName = values.name || detectClientName();

  note(`profile = ${profileName}`);
  note(`web     = ${webOrigin}`);
  note(`api     = ${apiOrigin}`);
  note(`cdn     = ${cdnOrigin}`);

  if (values.pat) {
    const session = await trpcMutation(
      { apiOrigin, token: null },
      'cliToken.startSession',
      {
        clientName,
        webOrigin,
      },
    );
    const sessionId = session.sessionId;
    const pollSecret = session.pollSecret;
    const verificationUrl = session.verificationUrl;
    const pollInterval = Math.max(1, Number(session.pollIntervalSeconds || 2));

    note('');
    note(
      'Open this URL in any browser (this machine, phone, or another device) to authorize:',
    );
    note('');
    note(verificationUrl);
    note('');
    note(
      '  (The URL may wrap across lines; copy the entire URL including ?session=...)',
    );
    note(`  Client name: "${clientName}" (verify this on the consent page)`);
    note(
      '  Link expires in 10 minutes. Return here after approving — the CLI polls automatically.',
    );
    note('');

    const deadline = Date.now() + 10 * 60 * 1000;
    let waitedDots = 0;
    let token = null;
    let tokenId = null;
    let expiresAt = null;
    while (Date.now() < deadline) {
      await sleep(pollInterval * 1000);
      const res = await trpcQuery(
        { apiOrigin, token: null },
        'cliToken.pollSession',
        {
          sessionId,
          pollSecret,
        },
      );

      const status = res.status;
      if (status === 'APPROVED') {
        if (res.alreadyClaimed) {
          throw new Error(
            'Authorization token was already claimed. Run `npx neodrop-cli login --pat` again.',
          );
        }
        token = res.token;
        tokenId = res.tokenId;
        const ea = res.tokenExpiresAt;
        expiresAt = typeof ea === 'string' ? ea : ea ? String(ea) : null;
        if (!token) {
          throw new Error(
            'Authorization returned APPROVED without a token. Run `npx neodrop-cli login --pat` again.',
          );
        }
        break;
      }
      if (status === 'DENIED') {
        throw new Error(
          'Authorization was denied. Run `npx neodrop-cli login --pat` again and verify the client name.',
        );
      }
      if (status === 'EXPIRED') {
        throw new Error(
          'Authorization link expired (10 minutes). Run `npx neodrop-cli login --pat` again.',
        );
      }
      waitedDots += 1;
      if (waitedDots % 5 === 0) note('.', '');
    }

    if (!token) {
      throw new Error(
        'Timed out waiting for authorization. Run `npx neodrop-cli login --pat` again.',
      );
    }

    note('');

    const saved = writeCredentials(
      {
        authType: 'pat',
        webOrigin,
        apiOrigin,
        cdnOrigin,
        token,
        tokenId: tokenId || '',
        name: clientName,
        expiresAt: expiresAt || '',
        createdAt: new Date().toISOString(),
      },
      { profile: profileName, setActive: true },
    );

    const me = await trpcQuery(
      { apiOrigin, token, creds: saved },
      'user.getMe',
    );
    note(
      `Logged in as ${me.email || me.id || '<unknown>'} (PAT, profile: ${profileName})`,
    );
    note(`  credentials = ${credentialsPath()}`);
    emit({
      ok: true,
      authType: 'pat',
      profile: profileName,
      webOrigin,
      apiOrigin,
      cdnOrigin,
      user: me,
      tokenId,
      tokenName: clientName,
      expiresAt,
    });
    return;
  }

  const saved = await runOAuthLoginFlow({
    webOrigin,
    apiOrigin,
    cdnOrigin,
    clientName,
    profile: profileName,
    openBrowser: !values['no-browser'],
  });

  const me = await trpcQuery(
    { apiOrigin: saved.apiOrigin, token: saved.token, creds: saved },
    'user.getMe',
  );
  note(
    `Logged in as ${me.email || me.id || '<unknown>'} (OAuth 2.1, profile: ${profileName})`,
  );
  note(`  credentials = ${credentialsPath()}`);
  emit({
    ok: true,
    authType: 'oauth',
    profile: profileName,
    webOrigin: saved.webOrigin,
    apiOrigin: saved.apiOrigin,
    cdnOrigin: saved.cdnOrigin,
    clientId: saved.clientId,
    scope: saved.scope,
    tokenName: clientName,
    expiresAt: saved.expiresAt,
    user: me,
  });
}

async function cmdLogout() {
  if (process.env.NEODROP_TOKEN) {
    throw new Error(
      'Unset NEODROP_TOKEN to end the environment session. Run logout without it to revoke a saved credential.',
    );
  }
  const creds = readCredentials();
  if (creds === null) {
    note('Not logged in.');
    emit({ ok: true, alreadyLoggedOut: true });
    return;
  }
  let revoked = false;
  try {
    if (creds.authType === 'oauth') {
      const res = await revokeOAuthToken({
        apiOrigin: creds.apiOrigin,
        clientId: creds.clientId,
        refreshToken: creds.refreshToken,
        accessToken: creds.accessToken || creds.token,
      });
      revoked = Boolean(res.revoked);
      note(`Revoked OAuth token for profile "${creds.profile}"`);
    } else if (creds.tokenId) {
      await trpcMutation(
        { apiOrigin: creds.apiOrigin, token: creds.token, creds },
        'cliToken.revoke',
        { id: creds.tokenId },
      );
      revoked = true;
      note(`Revoked token ${creds.tokenId}`);
    }
  } catch (err) {
    note(
      `Warning: remote revoke failed (clearing local credentials anyway): ${err.message}`,
    );
  }
  const removal = removeProfile(creds.profile);
  emit({
    ok: true,
    revoked,
    profile: creds.profile,
    authType: creds.authType,
    activeProfile: removal.activeProfile,
  });
}

async function cmdWhoami() {
  const auth = authedCtx();
  const me = await trpcQuery(auth, 'user.getMe');
  const creds = auth.creds;
  emit({
    profile: creds.profile,
    authType: creds.authType,
    webOrigin: creds.webOrigin,
    apiOrigin: auth.apiOrigin,
    cdnOrigin: creds.cdnOrigin,
    tokenName: creds.name,
    ...(creds.authType === 'oauth'
      ? {
          clientId: creds.clientId,
          scope: creds.scope,
          resource: creds.resource,
        }
      : { tokenId: creds.tokenId }),
    expiresAt: creds.expiresAt,
    user: me,
  });
}

async function cmdMe() {
  const auth = authedCtx();
  const me = await trpcQuery(auth, 'user.getMe');
  emit(me);
  if (me && typeof me === 'object' && me.id) {
    note(`🔗 ${userUrl(auth.creds.webOrigin, me.id)}`);
  }
}

async function cmdProfilesList(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop profiles list');
    return;
  }
  parse(argv, {});
  emit(listProfiles());
}

async function cmdProfilesUse(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop profiles use <name>');
    return;
  }
  const { positionals } = parse(argv, {});
  const name = requirePositional(
    positionals,
    0,
    'Usage: neodrop profiles use <name>',
  );
  const result = useProfile(name);
  note(`Switched active profile to "${name}" (${result.profile.webOrigin})`);
  emit(result);
}

async function cmdProfilesRemove(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop profiles remove <name>');
    return;
  }
  const { positionals } = parse(argv, {});
  const name = requirePositional(
    positionals,
    0,
    'Usage: neodrop profiles remove <name>',
  );
  const result = removeProfile(name);
  note(
    result.activeProfile
      ? `Removed profile "${name}" (active profile: "${result.activeProfile}")`
      : `Removed profile "${name}" (no saved profiles remaining)`,
  );
  emit(result);
}

async function cmdTokensList() {
  const auth = authedCtx();
  emit(await trpcQuery(auth, 'cliToken.list'));
}

async function cmdTokensRevoke(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop tokens revoke <id>',
  );
  const auth = authedCtx();
  const r = await trpcMutation(auth, 'cliToken.revoke', { id });
  if (auth.creds.authType === 'pat' && id === auth.creds.tokenId) {
    removeProfile(auth.creds.profile);
    note(
      `Revoked the active local token and removed profile "${auth.creds.profile}". Run \`neodrop login\` to sign in again.`,
    );
  }
  emit(r);
}

// ---- Channel commands -------------------------------------------------

async function cmdChannelsList(argv) {
  const { values } = parse(argv, {
    mine: { type: 'boolean' },
    limit: { type: 'string' },
    cursor: { type: 'string' },
    locale: { type: 'string', default: 'en' },
  });
  const auth = authedCtx();
  if (values.mine) {
    emit(await trpcQuery(auth, 'channel.getMyChannels'));
    return;
  }
  const payload = { limit: toLimit(values.limit) ?? 20, locale: values.locale };
  if (values.cursor) payload.cursor = values.cursor;
  emit(await trpcQuery(auth, 'channel.list', payload));
}

async function cmdChannelsGet(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels get <channelId>',
  );
  const auth = authedCtx();
  emit(await trpcQuery(auth, 'channel.getById', { id }));
  note(`🔗 ${channelUrl(auth.creds.webOrigin, id)}`);
}

async function cmdChannelsCreate(argv) {
  const { values } = parse(argv, {
    name: { type: 'string' },
    description: { type: 'string' },
    type: { type: 'string' },
    locale: { type: 'string' },
    json: { type: 'string' },
    stdin: { type: 'boolean' },
  });
  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  if (values.type && values.type !== 'PUBLIC' && values.type !== 'PRIVATE') {
    throw new UsageError('--type must be PUBLIC or PRIVATE.');
  }
  const auth = authedCtx();
  let input = await loadInput(values);
  if (input === undefined) {
    if (!values.name) {
      throw new UsageError(
        'Usage: neodrop channels create --name <X> [--description <Y>] [--type PUBLIC|PRIVATE] [--locale en]\n' +
          '   or: neodrop channels create --json \'{"name":"X","locale":"en"}\'\n' +
          '   or: neodrop channels create --stdin',
      );
    }
    input = { name: values.name };
    if (values.description) input.description = values.description;
    if (values.type) input.type = values.type;
    if (values.locale) input.locale = values.locale;
  }
  emit(await trpcMutation(auth, 'channel.create', input));
}

async function cmdChannelsPause(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop channels pause <channelId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const channelId = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels pause <channelId>',
  );
  const auth = authedCtx();
  const res = await setChannelPaused({
    channelId,
    paused: true,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Paused channel ${channelId}`);
  note(`🔗 ${channelUrl(auth.creds.webOrigin, channelId)}`);
  emit(res);
}

async function cmdChannelsResume(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop channels resume <channelId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const channelId = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels resume <channelId>',
  );
  const auth = authedCtx();
  const res = await setChannelPaused({
    channelId,
    paused: false,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Resumed channel ${channelId}`);
  note(`🔗 ${channelUrl(auth.creds.webOrigin, channelId)}`);
  emit(res);
}

async function cmdChannelsUpdate(argv) {
  if (hasHelpFlag(argv)) {
    note(CHANNELS_UPDATE_HELP);
    return;
  }
  const { values, positionals } = parse(argv, {
    name: { type: 'string' },
    description: { type: 'string' },
    avatar: { type: 'string' },
    prompt: { type: 'string' },
    'prompt-profile': { type: 'string' },
    public: { type: 'boolean' },
    private: { type: 'boolean' },
    'allow-clone': { type: 'boolean' },
    'no-allow-clone': { type: 'boolean' },
    locale: { type: 'string' },
    'monthly-credit-limit': { type: 'string' },
    schedule: { type: 'string' },
    sources: { type: 'string' },
    'video-setup': { type: 'string' },
    'public-requirement': { type: 'string' },
    'head-sha': { type: 'string' },
    version: { type: 'string' },
    json: { type: 'string' },
    stdin: { type: 'boolean' },
  });

  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  if (values.public && values.private) {
    throw new UsageError('--public and --private are mutually exclusive.');
  }
  if (values['allow-clone'] && values['no-allow-clone']) {
    throw new UsageError(
      '--allow-clone and --no-allow-clone are mutually exclusive.',
    );
  }

  const channelId = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels update <channelId> [options] (run `neodrop channels update --help` for options)',
  );

  const baseInput = (await loadInput(values)) ?? {};
  if (
    typeof baseInput !== 'object' ||
    baseInput === null ||
    Array.isArray(baseInput)
  ) {
    throw new UsageError('--json / --stdin must be a JSON object.');
  }

  const updates = { ...baseInput };
  if (values.name !== undefined) updates.name = values.name;
  if (values.description !== undefined)
    updates.description = values.description;
  if (values.avatar !== undefined) updates.avatar = values.avatar;
  if (values.prompt !== undefined) updates.prompt = values.prompt;
  if (values['prompt-profile'] !== undefined)
    updates.promptProfile = values['prompt-profile'];
  if (values.public) updates.isPublic = true;
  if (values.private) updates.isPublic = false;
  if (values['allow-clone']) updates.allowClone = true;
  if (values['no-allow-clone']) updates.allowClone = false;
  if (values.locale !== undefined) updates.locale = values.locale;
  if (values['monthly-credit-limit'] !== undefined) {
    updates.monthlyCreditLimit = parseMonthlyCreditLimit(
      values['monthly-credit-limit'],
    );
  }
  if (values.schedule !== undefined) {
    updates.schedule = parseJsonValue(values.schedule, '--schedule');
  }
  if (values.sources !== undefined) {
    updates.sources = parseJsonValue(values.sources, '--sources');
  }
  if (values['video-setup'] !== undefined) {
    updates.videoSetup = parseJsonValue(values['video-setup'], '--video-setup');
  }
  if (values['public-requirement'] !== undefined) {
    updates.publicRequirement = parseJsonValue(
      values['public-requirement'],
      '--public-requirement',
    );
  }
  if (values['head-sha'] !== undefined) {
    updates.expectedHeadSha = values['head-sha'];
  }
  if (values.version !== undefined) {
    updates.expectedVersion = toNonNegativeInt(values.version, '--version');
  }

  const auth = authedCtx();
  const result = await updateChannel({
    channelId,
    updates,
    query: (proc, input) => trpcQuery(auth, proc, input),
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });

  note(`Updated channel ${channelId} (${result.updated.join(', ')})`);
  note(`🔗 ${channelUrl(auth.creds.webOrigin, channelId)}`);
  emit(result);
}

async function cmdChannelsSubscribe(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels subscribe <channelId>',
  );
  const auth = authedCtx();
  emit(await trpcMutation(auth, 'channel.subscribe', { channelId: id }));
}

async function cmdChannelsUnsubscribe(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels unsubscribe <channelId>',
  );
  const auth = authedCtx();
  emit(await trpcMutation(auth, 'channel.unsubscribe', { channelId: id }));
}

async function cmdChannelsSearch(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: 'string' },
    locale: { type: 'string' },
    strict: { type: 'boolean' },
  });
  const query = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels search "<query>"',
  );
  const auth = authedCtx();
  const payload = { query };
  const limit = toLimit(values.limit);
  if (limit !== undefined) payload.limit = limit;
  if (values.locale) payload.locale = values.locale;
  if (values.strict) payload.strictLocale = true;
  emit(await trpcQuery(auth, 'channel.searchPublic', payload));
}

async function cmdChannelsCategories() {
  const auth = authedCtx();
  emit(await trpcQuery(auth, 'channel.getCategories'));
}

async function cmdChannelsByCategory(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: 'string' },
    cursor: { type: 'string' },
    locale: { type: 'string' },
    sort: { type: 'string' },
  });
  const slug = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels by-category <slug>',
  );
  if (values.sort && values.sort !== 'latest' && values.sort !== 'popular') {
    throw new UsageError('--sort must be "latest" or "popular".');
  }
  const auth = authedCtx();
  const payload = { categorySlug: slug };
  const limit = toLimit(values.limit);
  if (limit !== undefined) payload.limit = limit;
  if (values.cursor) payload.cursor = values.cursor;
  if (values.locale) payload.locale = values.locale;
  if (values.sort) payload.sortBy = values.sort;
  emit(await trpcQuery(auth, 'channel.listByCategory', payload));
}

async function cmdChannelsLogs(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: 'string' },
    cursor: { type: 'string' },
  });
  const channelId = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels logs <channelId> [--limit N] [--cursor C]',
  );
  const auth = authedCtx();
  const payload = { channelId, limit: toLimit(values.limit) ?? 20 };
  if (values.cursor) payload.cursor = values.cursor;
  emit(await trpcQuery(auth, 'channel.getLogs', payload));
}

async function cmdChannelsRun(argv) {
  const { values, positionals } = parse(argv, {
    profile: { type: 'string' },
    'prompt-profile': { type: 'string' },
    rerun: { type: 'string' },
    wait: { type: 'boolean' },
    interval: { type: 'string' },
    timeout: { type: 'string' },
  });
  const channelId = requirePositional(
    positionals,
    0,
    'Usage: neodrop channels run <channelId> [--profile standard|pro] [--rerun <logId>] [--wait] [--interval <sec>] [--timeout <sec>]',
  );
  const promptProfile = values['prompt-profile'] || values.profile;
  if (
    promptProfile &&
    promptProfile !== 'standard' &&
    promptProfile !== 'pro'
  ) {
    throw new UsageError(
      '--profile for `channels run` must be "standard" or "pro" (to select a credential profile, put `--profile <name>` before `channels run`)',
    );
  }
  const intervalSec = toPositiveNumber(values.interval, '--interval') ?? 5;
  const timeoutSec = toPositiveNumber(values.timeout, '--timeout') ?? 600;

  const auth = authedCtx();

  if (values.wait) {
    note(
      `Triggering run for channel ${channelId} and waiting for completion...`,
    );
  }

  const result = await runChannelProduction({
    channelId,
    promptProfile,
    rerunOfLogId: values.rerun,
    wait: Boolean(values.wait),
    intervalMs: Math.round(intervalSec * 1000),
    timeoutMs: Math.round(timeoutSec * 1000),
    query: (proc, input) => trpcQuery(auth, proc, input),
    mutation: (proc, input) => trpcMutation(auth, proc, input),
    onPoll: ({ pollCount }) => {
      if (pollCount % 3 === 0) note('.', '');
    },
  });

  if (values.wait) {
    note('');
    note(`Run finished with status: ${result.status}`);
    for (const p of result.posts || []) {
      if (p?.id) note(`🔗 ${postUrl(auth.creds.webOrigin, p.id)}`);
    }
  } else {
    note(
      `Triggered run for channel ${channelId} (jobId: ${result.jobId || 'pending'})`,
    );
  }

  emit(result);
}

// ---- PublishPort commands ---------------------------------------------

async function cmdPublishPortStatus(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport status [--refresh]');
    return;
  }
  const { values } = parse(argv, {
    refresh: { type: 'boolean' },
  });
  const auth = authedCtx();
  const result = await getPublishPortStatus({
    refresh: Boolean(values.refresh),
    query: (proc, input) => trpcQuery(auth, proc, input),
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  emit(result);
}

async function cmdPublishPortPlatforms(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport platforms [--locale L] [--publishable]');
    return;
  }
  const { values } = parse(argv, {
    locale: { type: 'string', default: 'en' },
    publishable: { type: 'boolean' },
  });
  const auth = authedCtx();
  const result = await listPublishPortPlatforms({
    locale: values.locale,
    publishableOnly: Boolean(values.publishable),
    query: (proc, input) => trpcQuery(auth, proc, input),
  });
  emit(result);
}

async function cmdPublishPortPublish(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop publishport publish <postId> --platform <platformId> [--profile <browserProfile>] [--no-cover] [--include-source-link] [--instructions "..."] [--wait] [--interval S] [--timeout S]',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    platform: { type: 'string' },
    profile: { type: 'string' },
    'no-cover': { type: 'boolean' },
    'include-cover': { type: 'boolean' },
    'include-source-link': { type: 'boolean' },
    'no-include-source-link': { type: 'boolean' },
    instructions: { type: 'string' },
    wait: { type: 'boolean' },
    interval: { type: 'string' },
    timeout: { type: 'string' },
  });
  const postId = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport publish <postId> --platform <platformId> [--profile <browserProfile>] [--no-cover] [--include-source-link] [--instructions "..."] [--wait] [--interval S] [--timeout S]',
  );
  if (values['no-cover'] && values['include-cover']) {
    throw new UsageError(
      '--no-cover and --include-cover are mutually exclusive.',
    );
  }
  if (values['include-source-link'] && values['no-include-source-link']) {
    throw new UsageError(
      '--include-source-link and --no-include-source-link are mutually exclusive.',
    );
  }
  if (!values.platform) {
    throw new UsageError('--platform <platformId> is required.');
  }
  const intervalSec = toPositiveNumber(values.interval, '--interval') ?? 3;
  const timeoutSec = toPositiveNumber(values.timeout, '--timeout') ?? 300;
  const auth = authedCtx();

  if (values.wait) {
    note(
      `Publishing post ${postId} to ${values.platform} via PublishPort and waiting...`,
    );
  }

  const result = await publishGrainToPublishPort({
    postId,
    platformId: values.platform,
    includeCover: !values['no-cover'],
    includeSourceLink: Boolean(values['include-source-link']),
    extraInstructions: values.instructions,
    profile: values.profile,
    wait: Boolean(values.wait),
    intervalMs: Math.round(intervalSec * 1000),
    timeoutMs: Math.round(timeoutSec * 1000),
    query: (proc, input) => trpcQuery(auth, proc, input),
    mutation: (proc, input) => trpcMutation(auth, proc, input),
    onPoll: ({ pollCount }) => {
      if (pollCount % 3 === 0) note('.', '');
    },
  });

  if (values.wait) {
    note('');
    note(
      `Publish finished with status: ${result.status} (logId: ${result.logId})`,
    );
  } else {
    note(
      `Triggered PublishPort publish for post ${postId} (logId: ${result.logId})`,
    );
  }
  emit(result);
}

async function cmdPublishPortRulesList(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport rules list');
    return;
  }
  parse(argv, {});
  const auth = authedCtx();
  emit(
    await listPublishPortRules({
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdPublishPortRulesSave(argv) {
  if (hasHelpFlag(argv)) {
    note(PUBLISHPORT_RULES_SAVE_HELP);
    return;
  }
  const { values } = parse(argv, {
    id: { type: 'string' },
    platform: { type: 'string' },
    name: { type: 'string' },
    channels: { type: 'string' },
    channel: { type: 'string', multiple: true },
    mode: { type: 'string' },
    'schedule-time': { type: 'string' },
    'start-from': { type: 'string' },
    cadence: { type: 'string' },
    'include-cover': { type: 'boolean' },
    'no-include-cover': { type: 'boolean' },
    'include-source-link': { type: 'boolean' },
    'no-include-source-link': { type: 'boolean' },
    instructions: { type: 'string' },
    profile: { type: 'string' },
    'clear-profile': { type: 'boolean' },
    json: { type: 'string' },
    stdin: { type: 'boolean' },
  });

  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  if (values['clear-profile'] && values.profile !== undefined) {
    throw new UsageError(
      '--profile and --clear-profile are mutually exclusive.',
    );
  }
  if (values['include-cover'] && values['no-include-cover']) {
    throw new UsageError(
      '--include-cover and --no-include-cover are mutually exclusive.',
    );
  }
  if (values['include-source-link'] && values['no-include-source-link']) {
    throw new UsageError(
      '--include-source-link and --no-include-source-link are mutually exclusive.',
    );
  }

  const rawInput = await loadInput(values);
  const rawChannelSpecs = [];
  if (values.channels !== undefined) rawChannelSpecs.push(values.channels);
  if (Array.isArray(values.channel)) rawChannelSpecs.push(...values.channel);
  const hasChannelFlags = rawChannelSpecs.length > 0;
  const linkedChannelIds = hasChannelFlags
    ? normalizeChannelIds(rawChannelSpecs)
    : undefined;

  let includeCover;
  if (values['include-cover']) includeCover = true;
  if (values['no-include-cover']) includeCover = false;

  let includeSourceLink;
  if (values['include-source-link']) includeSourceLink = true;
  if (values['no-include-source-link']) includeSourceLink = false;

  const auth = authedCtx();
  const result = await savePublishPortRule({
    id: values.id,
    platformId: values.platform,
    name: values.name,
    linkedChannelIds,
    publishMode: values.mode,
    scheduleTime: values['schedule-time'],
    startFrom: values['start-from'],
    cadence: values.cadence,
    includeCover,
    includeSourceLink,
    extraInstructions: values.instructions,
    profile: values.profile,
    clearProfile: Boolean(values['clear-profile']),
    rawInput,
    query: (proc, input) => trpcQuery(auth, proc, input),
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });

  note(
    values.id || rawInput?.id
      ? `Saved PublishPort rule ${result?.id || values.id || rawInput?.id}`
      : `Created PublishPort rule ${result?.id || '(saved, currently disabled — enable with `neodrop publishport rules enable <id>`)'}`,
  );
  emit(result);
}

async function cmdPublishPortRulesEnable(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport rules enable <ruleId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport rules enable <ruleId>',
  );
  const auth = authedCtx();
  const result = await togglePublishPortRule({
    id,
    enabled: true,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Enabled PublishPort rule ${id}`);
  emit(result);
}

async function cmdPublishPortRulesDisable(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport rules disable <ruleId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport rules disable <ruleId>',
  );
  const auth = authedCtx();
  const result = await togglePublishPortRule({
    id,
    enabled: false,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Disabled PublishPort rule ${id}`);
  emit(result);
}

async function cmdPublishPortRulesToggle(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop publishport rules toggle <ruleId> --enabled | --disabled',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    enabled: { type: 'boolean' },
    disabled: { type: 'boolean' },
  });
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport rules toggle <ruleId> --enabled | --disabled',
  );
  if (Boolean(values.enabled) === Boolean(values.disabled)) {
    throw new UsageError('Specify exactly one of --enabled or --disabled.');
  }
  const enabled = Boolean(values.enabled);
  const auth = authedCtx();
  const result = await togglePublishPortRule({
    id,
    enabled,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`${enabled ? 'Enabled' : 'Disabled'} PublishPort rule ${id}`);
  emit(result);
}

async function cmdPublishPortRulesDelete(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport rules delete <ruleId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport rules delete <ruleId>',
  );
  const auth = authedCtx();
  const result = await deletePublishPortRule({
    id,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Deleted PublishPort rule ${id}`);
  emit(result);
}

async function cmdPublishPortRulesTest(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop publishport rules test <ruleId> [--wait] [--interval <sec>] [--timeout <sec>]',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    wait: { type: 'boolean' },
    interval: { type: 'string' },
    timeout: { type: 'string' },
  });
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport rules test <ruleId> [--wait] [--interval <sec>] [--timeout <sec>]',
  );
  const intervalSec = toPositiveNumber(values.interval, '--interval') ?? 3;
  const timeoutSec = toPositiveNumber(values.timeout, '--timeout') ?? 300;

  const auth = authedCtx();

  if (values.wait) {
    note(
      `Triggering PublishPort test run for rule ${id} and waiting for completion...`,
    );
  }

  const result = await testPublishPortRule({
    id,
    wait: Boolean(values.wait),
    intervalMs: Math.round(intervalSec * 1000),
    timeoutMs: Math.round(timeoutSec * 1000),
    query: (proc, input) => trpcQuery(auth, proc, input),
    mutation: (proc, input) => trpcMutation(auth, proc, input),
    onPoll: ({ pollCount }) => {
      if (pollCount % 3 === 0) note('.', '');
    },
  });

  if (values.wait) {
    note('');
    note(
      `Publish test finished with status: ${result.status} (logId: ${result.logId})`,
    );
  } else {
    note(
      `Triggered PublishPort test run for rule ${id} (logId: ${result.logId})`,
    );
  }

  emit(result);
}

async function cmdPublishPortLogsList(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop publishport logs list [--rule <ruleId>] [--limit N] [--cursor C]',
    );
    return;
  }
  const { values } = parse(argv, {
    rule: { type: 'string' },
    limit: { type: 'string' },
    cursor: { type: 'string' },
  });
  const auth = authedCtx();
  const limit = values.limit !== undefined ? toLimit(values.limit) : 20;
  emit(
    await listPublishPortLogs({
      ruleId: values.rule,
      limit,
      cursor: values.cursor,
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdPublishPortLogsGet(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop publishport logs get <logId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop publishport logs get <logId>',
  );
  const auth = authedCtx();
  emit(
    await getPublishPortLog({
      id,
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

// ---- Native AutoPublish commands --------------------------------------

async function cmdAutoPublishTargetsList(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish targets list');
    return;
  }
  parse(argv, {});
  const auth = authedCtx();
  emit(
    await listAutoPublishTargets({
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdAutoPublishTargetsPlatforms(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish targets platforms');
    return;
  }
  parse(argv, {});
  const auth = authedCtx();
  emit(
    await listAutoPublishPlatforms({
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdAutoPublishTargetsStartOAuth(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop autopublish targets start-oauth <platform> [--mode redirect|popup] [--return-to <url>]',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    mode: { type: 'string', default: 'redirect' },
    'return-to': { type: 'string' },
  });
  const platform = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish targets start-oauth <platform> [--mode redirect|popup] [--return-to <url>]',
  );
  const auth = authedCtx();
  const result = await startAutoPublishTargetOAuth({
    platform,
    mode: values.mode,
    returnTo: values['return-to'],
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  if (result?.authUrl) {
    note(
      `Open this URL in a browser to authorize ${platform}: ${result.authUrl}`,
    );
  }
  emit(result);
}

async function cmdAutoPublishTargetsConnectManual(argv) {
  if (hasHelpFlag(argv)) {
    note(
      "Usage: neodrop autopublish targets connect-manual <platform> (--json '{...}' | --stdin) [--name <displayName>]",
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    json: { type: 'string' },
    stdin: { type: 'boolean' },
    name: { type: 'string' },
  });
  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  const platform = requirePositional(
    positionals,
    0,
    "Usage: neodrop autopublish targets connect-manual <platform> (--json '{...}' | --stdin) [--name <displayName>]",
  );
  const payload = await loadInput(values);
  const auth = authedCtx();
  const result = await connectAutoPublishTargetManual({
    platform,
    payload,
    displayName: values.name,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Connected native publish target ${platform} (${result?.id || 'ok'})`);
  emit(result);
}

async function cmdAutoPublishTargetsDisconnect(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish targets disconnect <connectorId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const connectorId = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish targets disconnect <connectorId>',
  );
  const auth = authedCtx();
  const result = await disconnectAutoPublishTarget({
    connectorId,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Disconnected native publish target ${connectorId}`);
  emit(result);
}

async function cmdAutoPublishTargetsTestDispatch(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop autopublish targets test-dispatch <connectorId> [--post <postId> | --sample-title "<text>"]',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    post: { type: 'string' },
    'sample-title': { type: 'string' },
  });
  const connectorId = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish targets test-dispatch <connectorId> [--post <postId> | --sample-title "<text>"]',
  );
  const auth = authedCtx();
  const result = await testDispatchAutoPublishTarget({
    connectorId,
    postId: values.post,
    sampleTitle: values['sample-title'],
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  emit(result);
}

async function cmdAutoPublishRulesList(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish rules list');
    return;
  }
  parse(argv, {});
  const auth = authedCtx();
  emit(
    await listAutoPublishRules({
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdAutoPublishRulesCreate(argv) {
  if (hasHelpFlag(argv)) {
    note(
      "Usage: neodrop autopublish rules create --connector <id> --channels <id1,id2> --start-from earliest|next --cadence each|daily [--name <name>] [--include-cover|--no-include-cover] [--chat-webhook <url>] | --json '{...}' | --stdin",
    );
    return;
  }
  const { values } = parse(argv, {
    connector: { type: 'string' },
    name: { type: 'string' },
    channels: { type: 'string' },
    channel: { type: 'string', multiple: true },
    'start-from': { type: 'string' },
    cadence: { type: 'string' },
    'include-cover': { type: 'boolean' },
    'no-include-cover': { type: 'boolean' },
    'chat-webhook': { type: 'string' },
    json: { type: 'string' },
    stdin: { type: 'boolean' },
  });
  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  if (values['include-cover'] && values['no-include-cover']) {
    throw new UsageError(
      '--include-cover and --no-include-cover are mutually exclusive.',
    );
  }
  const rawInput = await loadInput(values);
  const rawChannelSpecs = [];
  if (values.channels !== undefined) rawChannelSpecs.push(values.channels);
  if (Array.isArray(values.channel)) rawChannelSpecs.push(...values.channel);
  const linkedChannelIds =
    rawChannelSpecs.length > 0
      ? normalizeChannelIds(rawChannelSpecs)
      : undefined;

  let includeCover;
  if (values['include-cover']) includeCover = true;
  if (values['no-include-cover']) includeCover = false;

  const auth = authedCtx();
  const result = await createAutoPublishRule({
    connectorId: values.connector,
    name: values.name,
    linkedChannelIds,
    startFrom: values['start-from'],
    cadence: values.cadence,
    includeCover,
    chatWebhookUrl: values['chat-webhook'],
    rawInput,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Created native auto-publish rule ${result?.id || '(saved disabled)'}`);
  emit(result);
}

async function cmdAutoPublishRulesUpdate(argv) {
  if (hasHelpFlag(argv)) {
    note(
      "Usage: neodrop autopublish rules update <ruleId> [--name <name>] [--connector <id>] [--channels <id1,id2>] [--include-cover|--no-include-cover] [--chat-webhook <url>] | --json '{...}' | --stdin",
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    name: { type: 'string' },
    connector: { type: 'string' },
    channels: { type: 'string' },
    channel: { type: 'string', multiple: true },
    'include-cover': { type: 'boolean' },
    'no-include-cover': { type: 'boolean' },
    'chat-webhook': { type: 'string' },
    json: { type: 'string' },
    stdin: { type: 'boolean' },
  });
  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  if (values['include-cover'] && values['no-include-cover']) {
    throw new UsageError(
      '--include-cover and --no-include-cover are mutually exclusive.',
    );
  }
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish rules update <ruleId> [options]',
  );
  const rawInput = await loadInput(values);
  const rawChannelSpecs = [];
  if (values.channels !== undefined) rawChannelSpecs.push(values.channels);
  if (Array.isArray(values.channel)) rawChannelSpecs.push(...values.channel);
  const linkedChannelIds =
    rawChannelSpecs.length > 0
      ? normalizeChannelIds(rawChannelSpecs)
      : undefined;

  let includeCover;
  if (values['include-cover']) includeCover = true;
  if (values['no-include-cover']) includeCover = false;

  const auth = authedCtx();
  const result = await updateAutoPublishRule({
    id,
    name: values.name,
    connectorId: values.connector,
    linkedChannelIds,
    includeCover,
    chatWebhookUrl: values['chat-webhook'],
    rawInput,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Updated native auto-publish rule ${id}`);
  emit(result);
}

async function cmdAutoPublishRulesEnable(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish rules enable <ruleId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish rules enable <ruleId>',
  );
  const auth = authedCtx();
  const result = await toggleAutoPublishRule({
    id,
    enabled: true,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Enabled native auto-publish rule ${id}`);
  emit(result);
}

async function cmdAutoPublishRulesDisable(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish rules disable <ruleId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish rules disable <ruleId>',
  );
  const auth = authedCtx();
  const result = await toggleAutoPublishRule({
    id,
    enabled: false,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Disabled native auto-publish rule ${id}`);
  emit(result);
}

async function cmdAutoPublishRulesToggle(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop autopublish rules toggle <ruleId> --enabled | --disabled',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    enabled: { type: 'boolean' },
    disabled: { type: 'boolean' },
  });
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish rules toggle <ruleId> --enabled | --disabled',
  );
  if (Boolean(values.enabled) === Boolean(values.disabled)) {
    throw new UsageError('Specify exactly one of --enabled or --disabled.');
  }
  const enabled = Boolean(values.enabled);
  const auth = authedCtx();
  const result = await toggleAutoPublishRule({
    id,
    enabled,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`${enabled ? 'Enabled' : 'Disabled'} native auto-publish rule ${id}`);
  emit(result);
}

async function cmdAutoPublishRulesDelete(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop autopublish rules delete <ruleId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish rules delete <ruleId>',
  );
  const auth = authedCtx();
  const result = await deleteAutoPublishRule({
    id,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Deleted native auto-publish rule ${id}`);
  emit(result);
}

async function cmdAutoPublishRulesTest(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop autopublish rules test <ruleId> [--channel <channelId>]',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    channel: { type: 'string' },
  });
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop autopublish rules test <ruleId> [--channel <channelId>]',
  );
  const auth = authedCtx();
  const result = await testDispatchAutoPublishRule({
    id,
    channelId: values.channel,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  emit(result);
}

async function cmdAutoPublishCalendar(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop autopublish calendar [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--locale en|zh-cn|ja|ko|es]',
    );
    return;
  }
  const { values } = parse(argv, {
    start: { type: 'string' },
    end: { type: 'string' },
    locale: { type: 'string', default: 'en' },
  });
  const auth = authedCtx();
  emit(
    await getAutoPublishCalendar({
      startDate: values.start,
      endDate: values.end,
      locale: values.locale,
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

// ---- Connectors commands ----------------------------------------------

async function cmdConnectorsList(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop connectors list');
    return;
  }
  parse(argv, {});
  const auth = authedCtx();
  emit(
    await listConnectors({
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdConnectorsCatalog(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop connectors catalog');
    return;
  }
  parse(argv, {});
  const auth = authedCtx();
  emit(
    await listConnectorCatalog({
      query: (proc, input) => trpcQuery(auth, proc, input),
    }),
  );
}

async function cmdConnectorsEnable(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop connectors enable <connectorId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const connectorId = requirePositional(
    positionals,
    0,
    'Usage: neodrop connectors enable <connectorId>',
  );
  const auth = authedCtx();
  const result = await setConnectorEnabled({
    connectorId,
    enabled: true,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Enabled connector ${connectorId}`);
  emit(result);
}

async function cmdConnectorsDisable(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop connectors disable <connectorId>');
    return;
  }
  const { positionals } = parse(argv, {});
  const connectorId = requirePositional(
    positionals,
    0,
    'Usage: neodrop connectors disable <connectorId>',
  );
  const auth = authedCtx();
  const result = await setConnectorEnabled({
    connectorId,
    enabled: false,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`Disabled connector ${connectorId}`);
  emit(result);
}

async function cmdConnectorsSetEnabled(argv) {
  if (hasHelpFlag(argv)) {
    note(
      'Usage: neodrop connectors set-enabled <connectorId> --enabled | --disabled',
    );
    return;
  }
  const { values, positionals } = parse(argv, {
    enabled: { type: 'boolean' },
    disabled: { type: 'boolean' },
  });
  const connectorId = requirePositional(
    positionals,
    0,
    'Usage: neodrop connectors set-enabled <connectorId> --enabled | --disabled',
  );
  if (Boolean(values.enabled) === Boolean(values.disabled)) {
    throw new UsageError('Specify exactly one of --enabled or --disabled.');
  }
  const enabled = Boolean(values.enabled);
  const auth = authedCtx();
  const result = await setConnectorEnabled({
    connectorId,
    enabled,
    mutation: (proc, input) => trpcMutation(auth, proc, input),
  });
  note(`${enabled ? 'Enabled' : 'Disabled'} connector ${connectorId}`);
  emit(result);
}

// ---- Post commands ----------------------------------------------------
// User-facing terminology is "post"; backend tRPC procedures remain `grain.*`.

async function cmdPostsList(argv) {
  const { values } = parse(argv, {
    channel: { type: 'string' },
    subscribed: { type: 'boolean' },
    limit: { type: 'string' },
    cursor: { type: 'string' },
    locale: { type: 'string' },
  });
  const auth = authedCtx();
  const limit = toLimit(values.limit) ?? 20;
  if (values.subscribed) {
    const payload = { limit };
    if (values.cursor) payload.cursor = values.cursor;
    if (values.channel) payload.channelId = values.channel;
    emit(await trpcQuery(auth, 'grain.listSubscribed', payload));
    return;
  }
  if (values.channel) {
    const payload = { channelId: values.channel, limit };
    if (values.cursor) payload.cursor = values.cursor;
    emit(await trpcQuery(auth, 'grain.list', payload));
    return;
  }
  const payload = { limit };
  if (values.cursor) payload.cursor = values.cursor;
  if (values.locale) payload.locale = values.locale;
  emit(await trpcQuery(auth, 'grain.listRecent', payload));
}

async function cmdPostsGet(argv) {
  const { positionals } = parse(argv, {});
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop posts get <postId>',
  );
  const auth = authedCtx();
  emit(await trpcQuery(auth, 'grain.getById', { id }));
  note(`🔗 ${postUrl(auth.creds.webOrigin, id)}`);
}

async function cmdPostsSearch(argv) {
  const { values, positionals } = parse(argv, {
    limit: { type: 'string' },
    locale: { type: 'string' },
    strict: { type: 'boolean' },
  });
  const query = requirePositional(
    positionals,
    0,
    'Usage: neodrop posts search "<query>"',
  );
  const auth = authedCtx();
  const payload = { query };
  const limit = toLimit(values.limit);
  if (limit !== undefined) payload.limit = limit;
  if (values.locale) payload.locale = values.locale;
  if (values.strict) payload.strictLocale = true;
  emit(await trpcQuery(auth, 'grain.searchPublic', payload));
}

async function cmdPostsExport(argv) {
  const { values, positionals } = parse(argv, {
    out: { type: 'string' },
    overwrite: { type: 'boolean' },
    'no-media': { type: 'boolean' },
    cdn: { type: 'string' },
  });
  const id = requirePositional(
    positionals,
    0,
    'Usage: neodrop posts export <postId> [--out <dir>] [--overwrite] [--no-media] [--cdn <url>]',
  );
  const auth = authedCtx();
  const post = await trpcQuery(auth, 'grain.getById', { id });
  const cdnOrigin =
    values.cdn ||
    auth.creds.cdnOrigin ||
    process.env.NEODROP_CDN ||
    inferCdnOrigin(auth.creds.webOrigin);
  const result = await exportPostBundle(post, {
    outDir: values.out,
    overwrite: Boolean(values.overwrite),
    downloadMedia: !values['no-media'],
    webOrigin: auth.creds.webOrigin,
    cdnOrigin,
  });
  note(`Exported post ${result.postId} to ${result.outDir}`);
  note(`🔗 ${result.sourceUrl}`);
  emit(result);
}

async function cmdFeed(argv) {
  const { values } = parse(argv, {
    limit: { type: 'string' },
    cursor: { type: 'string' },
  });
  const auth = authedCtx();
  const payload = { limit: toLimit(values.limit) ?? 20 };
  if (values.cursor) payload.cursor = values.cursor;
  emit(await trpcQuery(auth, 'grain.listSubscribed', payload));
}

// ---- Chat commands ----------------------------------------------------

async function cmdChatSend(argv) {
  const { values, positionals } = parse(argv, {
    category: { type: 'string' },
    session: { type: 'string' },
    channel: { type: 'string' },
    locale: { type: 'string', default: 'en' },
    timeout: { type: 'string' },
    'poll-interval': { type: 'string' },
  });
  const text = requirePositional(
    positionals,
    0,
    'Usage: neodrop chat "<message>" [--session <id> | --channel <id> | --category <name>] [--locale en] [--timeout <seconds>]\n' +
      '       neodrop chat history --session <id>\n' +
      '       neodrop chat cancel <turnId> [--no-notice]',
  );
  if (values.session && values.channel) {
    throw new UsageError(
      "--session and --channel are mutually exclusive: --session continues an existing session, --channel gets that channel's assistant session",
    );
  }
  if (
    values.category !== undefined &&
    (values.session ||
      values.channel ||
      !['discovery', 'creation', 'content', 'account'].includes(
        values.category,
      ))
  ) {
    throw new UsageError(
      '--category selects discovery, creation, content or account for a new session',
    );
  }
  const timeoutSec = toPositiveNumber(values.timeout, '--timeout') ?? 600;
  const pollSec =
    toPositiveNumber(values['poll-interval'], '--poll-interval') ?? 2;

  const auth = authedCtx();
  let sessionId = values.session;
  if (!sessionId) {
    sessionId = await resolveChatSession({
      apiOrigin: auth.apiOrigin,
      token: auth.token,
      creds: auth.creds,
      channelId: values.channel,
      category: values.category,
    });
    note(
      `session ${sessionId} (continue with: neodrop chat "…" --session ${sessionId})`,
    );
  }

  const result = await sendAndAwaitReply({
    apiOrigin: auth.apiOrigin,
    token: auth.token,
    creds: auth.creds,
    sessionId,
    text,
    locale: values.locale,
    timeoutMs: timeoutSec * 1000,
    pollIntervalMs: pollSec * 1000,
  });
  if (!result.reply) {
    note(
      '⚠ No assistant text reply this turn (generation may have failed or been cancelled); newMessages holds every message added this turn.',
    );
  }
  emit(result);
}

async function cmdChatHistory(argv) {
  const { values } = parse(argv, {
    session: { type: 'string' },
  });
  if (!values.session) {
    throw new UsageError('Usage: neodrop chat history --session <id>');
  }
  const auth = authedCtx();
  const messages = await trpcQuery(auth, 'session.getMessages', {
    sessionId: values.session,
  });
  emit(messages.map(slimMessage));
}

async function cmdChatSessions() {
  const auth = authedCtx();
  emit(await trpcQuery(auth, 'session.list'));
}

async function cmdChatCancel(argv) {
  if (hasHelpFlag(argv)) {
    note('Usage: neodrop chat cancel <turnId> [--no-notice]');
    return;
  }
  const { values, positionals } = parse(argv, {
    'no-notice': { type: 'boolean' },
  });
  const turnId = requirePositional(
    positionals,
    0,
    'Usage: neodrop chat cancel <turnId> [--no-notice]',
  );
  const auth = authedCtx();
  const result = await cancelChatTurn({
    apiOrigin: auth.apiOrigin,
    token: auth.token,
    creds: auth.creds,
    turnId,
    showCancelledNotice: !values['no-notice'],
  });
  note(`Cancelled chat turn ${turnId}`);
  emit(result);
}

async function cmdChat(argv) {
  const sub = argv[0];
  if (sub === 'history') return cmdChatHistory(argv.slice(1));
  if (sub === 'sessions') return cmdChatSessions();
  if (sub === 'cancel') return cmdChatCancel(argv.slice(1));
  return cmdChatSend(argv);
}

// ---- Escape hatch -----------------------------------------------------

async function cmdApi(argv) {
  const { values, positionals } = parse(argv, {
    json: { type: 'string' },
    stdin: { type: 'boolean' },
    mutation: { type: 'boolean' },
  });
  if (values.json !== undefined && values.stdin) {
    throw new UsageError('--json and --stdin are mutually exclusive.');
  }
  const procedure = requirePositional(
    positionals,
    0,
    "Usage: neodrop api <procedure> [--json '...' | --stdin] [--mutation]",
  );
  const auth = authedCtx();
  const input = await loadInput(values);
  if (values.mutation) {
    emit(await trpcMutation(auth, procedure, input));
  } else {
    emit(await trpcQuery(auth, procedure, input));
  }
}

// ---- Skill installation -----------------------------------------------

async function cmdInstallSkill(argv) {
  const { values } = parse(argv, {
    dest: { type: 'string' },
  });
  const { target, copied } = installSkill({ dest: values.dest });
  note(`Installed skill to ${target}`);
  note(`  copied: ${copied.join(', ')}`);
  note('  Restart Claude Code (or open a new session) to activate the skill.');
  emit({ ok: true, target, copied });
}

// ---- Routing ----------------------------------------------------------

const PROFILES_SUB = {
  list: cmdProfilesList,
  use: cmdProfilesUse,
  remove: cmdProfilesRemove,
};

const TOKENS_SUB = {
  list: cmdTokensList,
  revoke: cmdTokensRevoke,
};

const CHANNELS_SUB = {
  list: cmdChannelsList,
  get: cmdChannelsGet,
  create: cmdChannelsCreate,
  update: cmdChannelsUpdate,
  pause: cmdChannelsPause,
  resume: cmdChannelsResume,
  subscribe: cmdChannelsSubscribe,
  unsubscribe: cmdChannelsUnsubscribe,
  search: cmdChannelsSearch,
  categories: cmdChannelsCategories,
  'by-category': cmdChannelsByCategory,
  run: cmdChannelsRun,
  logs: cmdChannelsLogs,
};

const PUBLISHPORT_RULES_SUB = {
  list: cmdPublishPortRulesList,
  save: cmdPublishPortRulesSave,
  enable: cmdPublishPortRulesEnable,
  disable: cmdPublishPortRulesDisable,
  toggle: cmdPublishPortRulesToggle,
  delete: cmdPublishPortRulesDelete,
  test: cmdPublishPortRulesTest,
  run: cmdPublishPortRulesTest,
};

const PUBLISHPORT_LOGS_SUB = {
  list: cmdPublishPortLogsList,
  get: cmdPublishPortLogsGet,
};

const PUBLISHPORT_SUB = {
  status: cmdPublishPortStatus,
  platforms: cmdPublishPortPlatforms,
  publish: cmdPublishPortPublish,
  rules: (rest) =>
    dispatchGroup(
      'publishport rules',
      PUBLISHPORT_RULES_SUB,
      rest,
      PUBLISHPORT_RULES_HELP,
    ),
  logs: (rest) =>
    dispatchGroup(
      'publishport logs',
      PUBLISHPORT_LOGS_SUB,
      rest,
      PUBLISHPORT_LOGS_HELP,
    ),
};

const AUTOPUBLISH_TARGETS_SUB = {
  list: cmdAutoPublishTargetsList,
  platforms: cmdAutoPublishTargetsPlatforms,
  'start-oauth': cmdAutoPublishTargetsStartOAuth,
  'connect-manual': cmdAutoPublishTargetsConnectManual,
  disconnect: cmdAutoPublishTargetsDisconnect,
  'test-dispatch': cmdAutoPublishTargetsTestDispatch,
};

const AUTOPUBLISH_RULES_SUB = {
  list: cmdAutoPublishRulesList,
  create: cmdAutoPublishRulesCreate,
  update: cmdAutoPublishRulesUpdate,
  enable: cmdAutoPublishRulesEnable,
  disable: cmdAutoPublishRulesDisable,
  toggle: cmdAutoPublishRulesToggle,
  delete: cmdAutoPublishRulesDelete,
  test: cmdAutoPublishRulesTest,
};

const AUTOPUBLISH_SUB = {
  targets: (rest) =>
    dispatchGroup(
      'autopublish targets',
      AUTOPUBLISH_TARGETS_SUB,
      rest,
      AUTOPUBLISH_TARGETS_HELP,
    ),
  rules: (rest) =>
    dispatchGroup(
      'autopublish rules',
      AUTOPUBLISH_RULES_SUB,
      rest,
      AUTOPUBLISH_RULES_HELP,
    ),
  calendar: cmdAutoPublishCalendar,
};

const CONNECTORS_SUB = {
  list: cmdConnectorsList,
  catalog: cmdConnectorsCatalog,
  enable: cmdConnectorsEnable,
  disable: cmdConnectorsDisable,
  'set-enabled': cmdConnectorsSetEnabled,
};

const POSTS_SUB = {
  list: cmdPostsList,
  get: cmdPostsGet,
  search: cmdPostsSearch,
  export: cmdPostsExport,
};

async function dispatchGroup(name, table, argv, helpText = null) {
  const sub = argv[0];
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    note(
      helpText || `Usage: neodrop ${name} <${Object.keys(table).join(' | ')}>`,
    );
    return;
  }
  if (!sub) {
    throw new UsageError(
      `Usage: neodrop ${name} <${Object.keys(table).join(' | ')}>`,
    );
  }
  const handler = table[sub];
  if (!handler) {
    throw new UsageError(
      `Unknown subcommand "${name} ${sub}" (available: ${Object.keys(table).join(', ')})`,
    );
  }
  await handler(argv.slice(1));
}

async function dispatch(rawArgs) {
  const { pretty, profile, args } = extractGlobalFlags(rawArgs);
  setPretty(pretty);
  setProfileOverride(profile);

  const cmd = args[0];
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    note(HELP);
    return;
  }

  const rest = args.slice(1);
  const hasDetailedHelp =
    cmd === 'publishport' ||
    cmd === 'autopublish' ||
    cmd === 'connectors' ||
    cmd === 'profiles' ||
    (cmd === 'channels' &&
      (hasHelpFlag(rest.slice(0, 1)) ||
        ['update', 'pause', 'resume'].includes(rest[0]))) ||
    (cmd === 'chat' && rest[0] === 'cancel');
  if (!hasDetailedHelp && hasHelpFlag(rest)) {
    const group = cmd === 'grains' ? 'posts' : cmd;
    const sub = rest[0]?.startsWith('-') ? '' : rest[0];
    const prefix =
      ['tokens', 'channels', 'posts', 'chat'].includes(group) && sub
        ? `${group} ${sub}`
        : group;
    const lines = HELP.split('\n').filter(
      (line) => line.startsWith(`  ${prefix} `) || line === `  ${prefix}`,
    );
    if (!lines.length) throw new UsageError(`Unknown command: ${prefix}`);
    note(lines.join('\n'));
    return;
  }

  switch (cmd) {
    case 'login':
      return cmdLogin(rest);
    case 'logout':
      return cmdLogout();
    case 'whoami':
      return cmdWhoami();
    case 'me':
      return cmdMe();
    case 'profiles':
      return dispatchGroup('profiles', PROFILES_SUB, rest, PROFILES_HELP);
    case 'tokens':
      return dispatchGroup('tokens', TOKENS_SUB, rest);
    case 'channels':
      return dispatchGroup('channels', CHANNELS_SUB, rest, CHANNELS_HELP);
    case 'publishport':
      return dispatchGroup(
        'publishport',
        PUBLISHPORT_SUB,
        rest,
        PUBLISHPORT_HELP,
      );
    case 'autopublish':
      return dispatchGroup(
        'autopublish',
        AUTOPUBLISH_SUB,
        rest,
        AUTOPUBLISH_HELP,
      );
    case 'connectors':
      return dispatchGroup('connectors', CONNECTORS_SUB, rest, CONNECTORS_HELP);
    case 'grains': // Legacy alias kept for backward compatibility
    case 'posts':
      return dispatchGroup('posts', POSTS_SUB, rest);
    case 'feed':
      return cmdFeed(rest);
    case 'chat':
      return cmdChat(rest);
    case 'api':
      return cmdApi(rest);
    case 'install-skill':
      return cmdInstallSkill(rest);
    default:
      throw new UsageError(
        `Unknown command "${cmd}". Run "neodrop --help" to list all commands.`,
      );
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
    note(`✗ ${err.message}`);
    if (
      err instanceof OAuthRefreshError ||
      (err instanceof ApiError &&
        (err.httpStatus === 401 || err.code === 'UNAUTHORIZED'))
    ) {
      note(
        'Authorization expired or rejected. Run npx neodrop-cli login again.',
      );
    }
    process.exitCode = 1;
  }
}

await main();
