// PublishPort auto-publishing & single-post direct publish helpers wrapping
// verified backend `publishport.*` tRPC procedures.

import { UsageError } from './errors.mjs';

const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PUBLISHPORT_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const START_FROM_VALUES = new Set(['earliest', 'next']);
const CADENCE_VALUES = new Set(['each', 'daily']);
const PUBLISH_MODES = new Set(['immediate', 'scheduled']);
const TERMINAL_LOG_STATUSES = new Set(['SUCCESS', 'FAILED']);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parse comma-separated and/or repeated channel IDs into a deduplicated array.
 */
export function normalizeChannelIds(values) {
  const seen = new Set();
  const out = [];
  for (const raw of values || []) {
    if (typeof raw !== 'string') continue;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function validateScheduleTime(value) {
  if (typeof value !== 'string' || !SCHEDULE_TIME_RE.test(value)) {
    throw new UsageError(
      `Invalid scheduleTime "${value}". Expected 24-hour "HH:mm" (e.g. "09:00", "21:30").`,
    );
  }
  return value;
}

function validatePublishPortProfile(value) {
  if (typeof value !== 'string') {
    throw new UsageError('profile must be a string.');
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!PUBLISHPORT_PROFILE_RE.test(trimmed)) {
    throw new UsageError(
      `Invalid PublishPort browser profile "${value}". Must start with a letter or digit and use 1-64 characters from letters, digits, ".", "_", or "-" with no spaces.`,
    );
  }
  return trimmed;
}

function validateChoices(choices) {
  if (!isPlainObject(choices)) {
    throw new UsageError(
      'config.choices must be an object with startFrom and cadence.',
    );
  }
  if (!START_FROM_VALUES.has(choices.startFrom)) {
    throw new UsageError('startFrom must be "earliest" or "next".');
  }
  if (!CADENCE_VALUES.has(choices.cadence)) {
    throw new UsageError('cadence must be "each" or "daily".');
  }
  return { startFrom: choices.startFrom, cadence: choices.cadence };
}

async function pollPublishPortLog({
  logId,
  startedAt,
  intervalMs,
  timeoutMs,
  query,
  sleep,
  now,
  onPoll,
  failurePrefix,
}) {
  const deadline = startedAt + timeoutMs;
  let pollCount = 0;

  while (now() < deadline) {
    await sleep(intervalMs);
    pollCount += 1;

    const log = await query('publishport.logs.get', { id: logId });
    const status = log?.status || 'RUNNING';

    if (onPoll) {
      onPoll({ pollCount, status });
    }

    if (TERMINAL_LOG_STATUSES.has(status)) {
      if (status === 'FAILED') {
        const detail = log.error || log.summary || `${failurePrefix} failed.`;
        throw new Error(`${failurePrefix} failed (${logId}): ${detail}`);
      }
      return { status, log };
    }
  }

  throw new Error(
    `Timed out waiting for ${failurePrefix.toLowerCase()} ${logId} after ${Math.round(timeoutMs / 1000)}s. ` +
      `Check status later with: neodrop publishport logs get ${logId}`,
  );
}

/**
 * Fetch PublishPort connection status, optionally refreshing live from upstream first.
 */
export async function getPublishPortStatus({
  refresh = false,
  query,
  mutation,
}) {
  if (refresh) {
    await mutation('publishport.refreshStatus');
  }
  const status = await query('publishport.status');
  if (refresh) {
    return { ...status, refreshed: true };
  }
  return status;
}

/**
 * Fetch the PublishPort platform registry (`publishport.getRegistry`).
 */
export async function listPublishPortPlatforms({
  locale = 'en',
  publishableOnly = false,
  query,
}) {
  const registry = await query('publishport.getRegistry', { locale });
  if (!publishableOnly) return registry;
  return {
    ...registry,
    platforms: Array.isArray(registry?.platforms)
      ? registry.platforms.filter((p) => p?.publishable === true)
      : [],
  };
}

/**
 * Direct single-post publish via `publishport.publishGrain` with optional
 * `--wait` polling on `publishport.logs.get`.
 */
export async function publishGrainToPublishPort({
  postId,
  platformId,
  includeCover = true,
  includeSourceLink = false,
  extraInstructions,
  profile,
  wait = false,
  intervalMs = 3000,
  timeoutMs = 300_000,
  query,
  mutation,
  sleep = defaultSleep,
  now = Date.now,
  onPoll = null,
}) {
  if (!postId || typeof postId !== 'string') {
    throw new UsageError('postId is required.');
  }
  if (!platformId || typeof platformId !== 'string' || !platformId.trim()) {
    throw new UsageError('--platform <platformId> is required.');
  }

  const payload = {
    grainId: postId,
    platformId: platformId.trim(),
    includeCover: Boolean(includeCover),
    includeSourceLink: Boolean(includeSourceLink),
  };
  if (typeof extraInstructions === 'string' && extraInstructions.length > 0) {
    payload.extraInstructions = extraInstructions;
  }
  if (profile !== undefined) {
    const normalizedProfile = validatePublishPortProfile(profile);
    if (normalizedProfile !== undefined) {
      payload.profile = normalizedProfile;
    }
  }

  const startedAt = now();
  const res = await mutation('publishport.publishGrain', payload);
  const logId = res?.logId;
  if (!logId) {
    throw new Error('publishport.publishGrain returned no logId.');
  }

  if (!wait) {
    return {
      ok: true,
      postId,
      platformId: payload.platformId,
      logId,
      status: 'RUNNING',
    };
  }

  const { status, log } = await pollPublishPortLog({
    logId,
    startedAt,
    intervalMs,
    timeoutMs,
    query,
    sleep,
    now,
    onPoll,
    failurePrefix: 'Publish',
  });

  return {
    ok: true,
    postId,
    platformId: payload.platformId,
    logId,
    status,
    log,
  };
}

/**
 * List all PublishPort auto-publish rules owned by the current user.
 */
export async function listPublishPortRules({ query }) {
  return query('publishport.rules.list');
}

/**
 * Validate raw JSON input for `publishport.rules.save`.
 */
function validateRawSaveRuleInput(raw) {
  if (!isPlainObject(raw)) {
    throw new UsageError('Rule payload must be a JSON object.');
  }
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !raw.id.trim())) {
    throw new UsageError('id must be a non-empty string when provided.');
  }
  if (typeof raw.platformId !== 'string' || !raw.platformId.trim()) {
    throw new UsageError(
      'platformId is required and must be a non-empty string.',
    );
  }
  if (!isPlainObject(raw.config)) {
    throw new UsageError('config object is required.');
  }
  const cfg = raw.config;
  if (
    !Array.isArray(cfg.linkedChannelIds) ||
    cfg.linkedChannelIds.length === 0 ||
    cfg.linkedChannelIds.some((c) => typeof c !== 'string' || !c.trim())
  ) {
    throw new UsageError(
      'config.linkedChannelIds must be a non-empty array of channel IDs.',
    );
  }
  const publishMode = cfg.publishMode ?? 'immediate';
  if (!PUBLISH_MODES.has(publishMode)) {
    throw new UsageError(
      'config.publishMode must be "immediate" or "scheduled".',
    );
  }
  if (publishMode === 'scheduled') {
    if (!cfg.scheduleTime) {
      throw new UsageError(
        'config.scheduleTime ("HH:mm") is required when publishMode is "scheduled".',
      );
    }
    validateScheduleTime(cfg.scheduleTime);
  } else if (cfg.scheduleTime !== undefined) {
    validateScheduleTime(cfg.scheduleTime);
  }
  if (!raw.id) {
    if (!cfg.choices) {
      throw new UsageError(
        'Creating a new PublishPort rule requires config.choices: { startFrom: "earliest"|"next", cadence: "each"|"daily" }.',
      );
    }
    validateChoices(cfg.choices);
  } else if (cfg.choices !== undefined) {
    validateChoices(cfg.choices);
  }
  if (cfg.profile !== undefined) {
    validatePublishPortProfile(cfg.profile);
  }
  return raw;
}

/**
 * Create or update a PublishPort auto-publish rule via `publishport.rules.save`.
 * In edit mode (`id` provided via flags), merges partial updates onto the existing rule.
 */
export async function savePublishPortRule({
  id,
  platformId,
  name,
  linkedChannelIds,
  publishMode,
  scheduleTime,
  startFrom,
  cadence,
  includeCover,
  includeSourceLink,
  extraInstructions,
  profile,
  clearProfile = false,
  rawInput,
  query,
  mutation,
}) {
  if (rawInput !== undefined) {
    const validated = validateRawSaveRuleInput(rawInput);
    return mutation('publishport.rules.save', validated);
  }

  if (clearProfile && profile !== undefined) {
    throw new UsageError(
      '--profile and --clear-profile are mutually exclusive.',
    );
  }
  const normalizedProfile =
    profile !== undefined ? validatePublishPortProfile(profile) : undefined;

  if (publishMode !== undefined && !PUBLISH_MODES.has(publishMode)) {
    throw new UsageError('--mode must be "immediate" or "scheduled".');
  }
  if (scheduleTime !== undefined) {
    validateScheduleTime(scheduleTime);
  }
  if (startFrom !== undefined && !START_FROM_VALUES.has(startFrom)) {
    throw new UsageError('--start-from must be "earliest" or "next".');
  }
  if (cadence !== undefined && !CADENCE_VALUES.has(cadence)) {
    throw new UsageError('--cadence must be "each" or "daily".');
  }
  if ((startFrom !== undefined) !== (cadence !== undefined)) {
    throw new UsageError(
      '--start-from and --cadence must be specified together.',
    );
  }

  let existing = null;
  if (id) {
    const rules = await query('publishport.rules.list');
    existing = Array.isArray(rules) ? rules.find((r) => r.id === id) : null;
    if (!existing) {
      throw new Error(`PublishPort rule not found: ${id}`);
    }
  }

  const finalPlatformId = platformId ?? existing?.platformId;
  if (!finalPlatformId) {
    throw new UsageError(
      '--platform <platformId> is required when creating a new rule.',
    );
  }

  const finalChannels =
    linkedChannelIds !== undefined
      ? linkedChannelIds
      : Array.isArray(existing?.config?.linkedChannelIds)
        ? existing.config.linkedChannelIds
        : [];
  if (finalChannels.length === 0) {
    throw new UsageError(
      'At least one channel ID is required (--channels <id1,id2> or --channel <id>).',
    );
  }

  const finalMode = publishMode ?? existing?.config?.publishMode ?? 'immediate';
  const finalScheduleTime =
    scheduleTime !== undefined
      ? scheduleTime
      : finalMode === 'scheduled'
        ? existing?.config?.scheduleTime
        : undefined;

  if (finalMode === 'scheduled' && !finalScheduleTime) {
    throw new UsageError(
      '--schedule-time "HH:mm" is required when --mode scheduled is used.',
    );
  }

  if (!id && (!startFrom || !cadence)) {
    throw new UsageError(
      'Creating a new PublishPort rule requires --start-from earliest|next and --cadence each|daily.',
    );
  }

  const config = {
    linkedChannelIds: finalChannels,
    includeCover:
      includeCover !== undefined
        ? Boolean(includeCover)
        : (existing?.config?.includeCover ?? true),
    includeSourceLink:
      includeSourceLink !== undefined
        ? Boolean(includeSourceLink)
        : (existing?.config?.includeSourceLink ?? false),
    publishMode: finalMode,
  };

  if (finalScheduleTime !== undefined) {
    config.scheduleTime = finalScheduleTime;
  }

  const finalInstructions =
    extraInstructions !== undefined
      ? extraInstructions
      : existing?.config?.extraInstructions;
  if (typeof finalInstructions === 'string' && finalInstructions.length > 0) {
    config.extraInstructions = finalInstructions;
  }

  const finalProfile = clearProfile
    ? undefined
    : profile !== undefined
      ? normalizedProfile
      : existing?.config?.profile;
  if (typeof finalProfile === 'string' && finalProfile.length > 0) {
    config.profile = finalProfile;
  }

  if (startFrom && cadence) {
    config.choices = { startFrom, cadence };
  }

  const payload = {
    ...(id ? { id } : {}),
    platformId: finalPlatformId,
    name: name !== undefined ? name : (existing?.name ?? null),
    config,
  };

  return mutation('publishport.rules.save', payload);
}

/**
 * Enable or disable a PublishPort auto-publish rule.
 */
export async function togglePublishPortRule({ id, enabled, mutation }) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  return mutation('publishport.rules.toggle', {
    id,
    enabled: Boolean(enabled),
  });
}

/**
 * Delete a PublishPort auto-publish rule.
 */
export async function deletePublishPortRule({ id, mutation }) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  return mutation('publishport.rules.delete', { id });
}

/**
 * Trigger a manual test run for a PublishPort rule (`publishport.rules.run`) and
 * optionally poll `publishport.logs.get` until SUCCESS or FAILED.
 */
export async function testPublishPortRule({
  id,
  wait = false,
  intervalMs = 3000,
  timeoutMs = 300_000,
  query,
  mutation,
  sleep = defaultSleep,
  now = Date.now,
  onPoll = null,
}) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  const startedAt = now();
  const res = await mutation('publishport.rules.run', { id });
  const logId = res?.logId;
  if (!logId) {
    throw new Error('publishport.rules.run returned no logId.');
  }

  if (!wait) {
    return {
      ok: true,
      ruleId: id,
      logId,
      status: 'RUNNING',
    };
  }

  const { status, log } = await pollPublishPortLog({
    logId,
    startedAt,
    intervalMs,
    timeoutMs,
    query,
    sleep,
    now,
    onPoll,
    failurePrefix: 'Publish test',
  });

  return {
    ok: true,
    ruleId: id,
    logId,
    status,
    log,
  };
}

/**
 * List PublishPort publish logs (`publishport.logs.list`).
 */
export async function listPublishPortLogs({
  ruleId,
  limit = 20,
  cursor,
  query,
}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new UsageError('--limit must be an integer between 1 and 50.');
  }
  const payload = { limit };
  if (ruleId) payload.ruleId = ruleId;
  if (cursor) payload.cursor = cursor;
  return query('publishport.logs.list', payload);
}

/**
 * Get a single PublishPort publish log with full AI transcript (`publishport.logs.get`).
 */
export async function getPublishPortLog({ id, query }) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('logId is required.');
  }
  return query('publishport.logs.get', { id });
}
