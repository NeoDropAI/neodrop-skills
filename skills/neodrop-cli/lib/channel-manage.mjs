// Channel management helpers: pause/resume (`channel.setPaused`) and direct updates
// across `channel.update`, `channel.getConfig` + `channel.updateConfig`, and
// `channel.requirement.{get,updateSchedule,updateSources,updateVideoSetup}`.

import { UsageError } from './errors.mjs';

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'name',
  'description',
  'avatar',
  'isPublic',
  'allowClone',
  'locale',
  'promptProfile',
  'monthlyCreditLimit',
  'schedule',
  'sources',
  'videoSetup',
  'publicRequirement',
  'expectedHeadSha',
  'expectedVersion',
]);

const SUPPORTED_PUBLIC_REQUIREMENT_KEYS = new Set([
  'schedule',
  'whitelist',
  'blacklist',
  'whitelistOnly',
  'videoSetup',
]);

const CONFIG_KEYS = new Set([
  'isPublic',
  'allowClone',
  'locale',
  'promptProfile',
  'monthlyCreditLimit',
]);

const SCHEDULE_KINDS = new Set([
  'manual',
  'event',
  'interval',
  'times',
  'cron',
  'plan',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new UsageError(`${label} must be an array of strings.`);
  }
  return value;
}

function validateSchedule(schedule) {
  if (!isPlainObject(schedule)) {
    throw new UsageError('schedule must be a JSON object.');
  }
  if (typeof schedule.kind !== 'string' || !SCHEDULE_KINDS.has(schedule.kind)) {
    throw new UsageError(
      `schedule.kind must be one of: ${[...SCHEDULE_KINDS].join(', ')}.`,
    );
  }
  return schedule;
}

function validateSources(sources) {
  if (!isPlainObject(sources)) {
    throw new UsageError('sources must be a JSON object.');
  }
  const allowed = new Set(['whitelist', 'blacklist', 'whitelistOnly']);
  const unknown = Object.keys(sources).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new UsageError(
      `Unknown sources field(s): ${unknown.join(', ')}. Allowed: whitelist, blacklist, whitelistOnly.`,
    );
  }
  const out = {};
  if (sources.whitelist !== undefined) {
    out.whitelist = assertStringArray(sources.whitelist, 'sources.whitelist');
  }
  if (sources.blacklist !== undefined) {
    out.blacklist = assertStringArray(sources.blacklist, 'sources.blacklist');
  }
  if (sources.whitelistOnly !== undefined) {
    if (typeof sources.whitelistOnly !== 'boolean') {
      throw new UsageError('sources.whitelistOnly must be a boolean.');
    }
    out.whitelistOnly = sources.whitelistOnly;
  }
  if (Object.keys(out).length === 0) {
    throw new UsageError(
      'sources must include at least one of: whitelist, blacklist, whitelistOnly.',
    );
  }
  return out;
}

function validateVideoSetup(videoSetup) {
  if (!isPlainObject(videoSetup)) {
    throw new UsageError('videoSetup must be a JSON object.');
  }
  const allowed = new Set([
    'aspectRatio',
    'duration',
    'customDurationSeconds',
    'musicSource',
  ]);
  const unknown = Object.keys(videoSetup).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new UsageError(
      `Unknown videoSetup field(s): ${unknown.join(', ')}. Allowed: aspectRatio, duration, customDurationSeconds, musicSource.`,
    );
  }
  const out = {};
  for (const key of ['aspectRatio', 'duration', 'musicSource']) {
    if (key in videoSetup) {
      const val = videoSetup[key];
      if (val !== null && typeof val !== 'string') {
        throw new UsageError(`videoSetup.${key} must be a string or null.`);
      }
      out[key] = val;
    }
  }
  if ('customDurationSeconds' in videoSetup) {
    const val = videoSetup.customDurationSeconds;
    if (val !== null && (!Number.isInteger(val) || val <= 0)) {
      throw new UsageError(
        'videoSetup.customDurationSeconds must be a positive integer or null.',
      );
    }
    out.customDurationSeconds = val;
  }
  if (Object.keys(out).length === 0) {
    throw new UsageError(
      'videoSetup must include at least one of: aspectRatio, duration, customDurationSeconds, musicSource.',
    );
  }
  return out;
}

/**
 * Pause or resume a channel via `channel.setPaused`.
 */
export async function setChannelPaused({ channelId, paused, mutation }) {
  if (!channelId || typeof channelId !== 'string') {
    throw new UsageError('channelId is required.');
  }
  return mutation('channel.setPaused', {
    channelId,
    paused: Boolean(paused),
  });
}

/**
 * Validate and normalize a channel update payload before issuing any backend mutation.
 */
export function normalizeChannelUpdateInput(rawUpdates) {
  if (!isPlainObject(rawUpdates)) {
    throw new UsageError('Channel update input must be a JSON object.');
  }

  if ('prompt' in rawUpdates && rawUpdates.prompt !== undefined) {
    throw new UsageError(
      'Direct free-text channel prompt updates are not supported by the current Neodrop backend tRPC API. ' +
        'Use --prompt-profile standard|pro to change the execution profile; to revise standing content instructions (public.contentNeeds / notes), use the channel conversation agent.',
    );
  }

  const unknownTopKeys = Object.keys(rawUpdates).filter(
    (k) => !ALLOWED_TOP_LEVEL_KEYS.has(k),
  );
  if (unknownTopKeys.length > 0) {
    throw new UsageError(
      `Unknown channel update field(s): ${unknownTopKeys.join(', ')}. ` +
        `Supported fields: ${[...ALLOWED_TOP_LEVEL_KEYS].join(', ')}.`,
    );
  }

  const normalized = {};

  if (rawUpdates.name !== undefined) {
    if (typeof rawUpdates.name !== 'string' || !rawUpdates.name.trim()) {
      throw new UsageError('name must be a non-empty string.');
    }
    normalized.name = rawUpdates.name.trim();
  }
  if (rawUpdates.description !== undefined) {
    if (typeof rawUpdates.description !== 'string') {
      throw new UsageError('description must be a string.');
    }
    normalized.description = rawUpdates.description;
  }
  if (rawUpdates.avatar !== undefined) {
    if (
      typeof rawUpdates.avatar !== 'string' ||
      !/^https?:\/\//i.test(rawUpdates.avatar)
    ) {
      throw new UsageError('avatar must be an http(s) URL.');
    }
    normalized.avatar = rawUpdates.avatar;
  }
  if (rawUpdates.isPublic !== undefined) {
    if (typeof rawUpdates.isPublic !== 'boolean') {
      throw new UsageError('isPublic must be a boolean.');
    }
    normalized.isPublic = rawUpdates.isPublic;
  }
  if (rawUpdates.allowClone !== undefined) {
    if (typeof rawUpdates.allowClone !== 'boolean') {
      throw new UsageError('allowClone must be a boolean.');
    }
    normalized.allowClone = rawUpdates.allowClone;
  }
  if (rawUpdates.locale !== undefined) {
    if (typeof rawUpdates.locale !== 'string' || !rawUpdates.locale.trim()) {
      throw new UsageError('locale must be a non-empty string.');
    }
    normalized.locale = rawUpdates.locale.trim();
  }
  if (rawUpdates.promptProfile !== undefined) {
    if (
      rawUpdates.promptProfile !== 'standard' &&
      rawUpdates.promptProfile !== 'pro'
    ) {
      throw new UsageError('promptProfile must be "standard" or "pro".');
    }
    normalized.promptProfile = rawUpdates.promptProfile;
  }
  if (rawUpdates.monthlyCreditLimit !== undefined) {
    const lim = rawUpdates.monthlyCreditLimit;
    if (lim !== null && (!Number.isInteger(lim) || lim <= 0)) {
      throw new UsageError(
        'monthlyCreditLimit must be a positive integer or null.',
      );
    }
    normalized.monthlyCreditLimit = lim;
  }
  if (rawUpdates.expectedHeadSha !== undefined) {
    if (
      typeof rawUpdates.expectedHeadSha !== 'string' ||
      !rawUpdates.expectedHeadSha.trim()
    ) {
      throw new UsageError('expectedHeadSha must be a non-empty string.');
    }
    normalized.expectedHeadSha = rawUpdates.expectedHeadSha.trim();
  }
  if (rawUpdates.expectedVersion !== undefined) {
    if (
      !Number.isInteger(rawUpdates.expectedVersion) ||
      rawUpdates.expectedVersion < 0
    ) {
      throw new UsageError('expectedVersion must be a non-negative integer.');
    }
    normalized.expectedVersion = rawUpdates.expectedVersion;
  }

  let schedule =
    rawUpdates.schedule !== undefined
      ? validateSchedule(rawUpdates.schedule)
      : undefined;
  let sources =
    rawUpdates.sources !== undefined
      ? validateSources(rawUpdates.sources)
      : undefined;
  let videoSetup =
    rawUpdates.videoSetup !== undefined
      ? validateVideoSetup(rawUpdates.videoSetup)
      : undefined;

  if (rawUpdates.publicRequirement !== undefined) {
    const pub = rawUpdates.publicRequirement;
    if (!isPlainObject(pub)) {
      throw new UsageError('publicRequirement must be a JSON object.');
    }
    const pubKeys = Object.keys(pub);
    if (pubKeys.length === 0) {
      throw new UsageError('publicRequirement must not be empty.');
    }
    const unsupported = pubKeys.filter(
      (k) => !SUPPORTED_PUBLIC_REQUIREMENT_KEYS.has(k),
    );
    if (unsupported.length > 0) {
      throw new UsageError(
        `Unsupported publicRequirement field(s) for direct API update: ${unsupported.join(', ')}. ` +
          'Current backend direct-edit procedures support: schedule, whitelist, blacklist, whitelistOnly, videoSetup. ' +
          'Free-text content fields (such as contentNeeds, contentUnit, notes, referenceAssets) must be updated via the channel conversation agent.',
      );
    }

    if (pub.schedule !== undefined) {
      if (schedule !== undefined) {
        throw new UsageError(
          'Specify either schedule or publicRequirement.schedule, not both.',
        );
      }
      schedule = validateSchedule(pub.schedule);
    }

    const pubSources = {};
    if (pub.whitelist !== undefined) pubSources.whitelist = pub.whitelist;
    if (pub.blacklist !== undefined) pubSources.blacklist = pub.blacklist;
    if (pub.whitelistOnly !== undefined)
      pubSources.whitelistOnly = pub.whitelistOnly;
    if (Object.keys(pubSources).length > 0) {
      if (sources !== undefined) {
        throw new UsageError(
          'Specify either sources or publicRequirement whitelist/blacklist/whitelistOnly, not both.',
        );
      }
      sources = validateSources(pubSources);
    }

    if (pub.videoSetup !== undefined) {
      if (videoSetup !== undefined) {
        throw new UsageError(
          'Specify either videoSetup or publicRequirement.videoSetup, not both.',
        );
      }
      videoSetup = validateVideoSetup(pub.videoSetup);
    }
  }

  if (schedule !== undefined) normalized.schedule = schedule;
  if (sources !== undefined) normalized.sources = sources;
  if (videoSetup !== undefined) normalized.videoSetup = videoSetup;

  const hasMutationTarget =
    normalized.name !== undefined ||
    normalized.description !== undefined ||
    normalized.avatar !== undefined ||
    [...CONFIG_KEYS].some((k) => normalized[k] !== undefined) ||
    normalized.schedule !== undefined ||
    normalized.sources !== undefined ||
    normalized.videoSetup !== undefined;

  if (!hasMutationTarget) {
    throw new UsageError(
      'No update fields specified. Provide at least one field (name, description, avatar, promptProfile, isPublic, allowClone, locale, monthlyCreditLimit, schedule, sources, videoSetup, or publicRequirement).',
    );
  }

  return normalized;
}

/**
 * Update a channel by routing each supported field to the corresponding verified
 * Neodrop backend tRPC procedure.
 */
export async function updateChannel({ channelId, updates, query, mutation }) {
  if (!channelId || typeof channelId !== 'string') {
    throw new UsageError('channelId is required.');
  }

  const parsed = normalizeChannelUpdateInput(updates);
  const updated = [];
  const result = {
    ok: true,
    channelId,
    updated,
  };

  const hasConfigFields = [...CONFIG_KEYS].some((k) => parsed[k] !== undefined);
  const hasBasicFields =
    parsed.name !== undefined ||
    parsed.description !== undefined ||
    parsed.avatar !== undefined;

  if (hasConfigFields) {
    const currentConfig = await query('channel.getConfig', { id: channelId });
    const configPayload = {
      id: channelId,
      name: parsed.name ?? currentConfig.name,
      description:
        parsed.description !== undefined
          ? parsed.description
          : (currentConfig.description ?? ''),
      isPublic:
        parsed.isPublic !== undefined
          ? parsed.isPublic
          : Boolean(currentConfig.isPublic),
      allowClone:
        parsed.allowClone !== undefined
          ? parsed.allowClone
          : Boolean(currentConfig.allowClone),
    };
    if (parsed.locale !== undefined) {
      configPayload.locale = parsed.locale;
    } else if (currentConfig.locale) {
      configPayload.locale = currentConfig.locale;
    }
    if (parsed.promptProfile !== undefined) {
      configPayload.promptProfile = parsed.promptProfile;
    } else if (currentConfig.promptProfile) {
      configPayload.promptProfile = currentConfig.promptProfile;
    }
    if (parsed.monthlyCreditLimit !== undefined) {
      configPayload.monthlyCreditLimit = parsed.monthlyCreditLimit;
    }

    result.config = await mutation('channel.updateConfig', configPayload);
    updated.push('config');

    if (parsed.avatar !== undefined) {
      result.channel = await mutation('channel.update', {
        id: channelId,
        avatar: parsed.avatar,
      });
      updated.push('avatar');
    }
  } else if (hasBasicFields) {
    const channelPayload = { id: channelId };
    if (parsed.name !== undefined) channelPayload.name = parsed.name;
    if (parsed.description !== undefined)
      channelPayload.description = parsed.description;
    if (parsed.avatar !== undefined) channelPayload.avatar = parsed.avatar;
    result.channel = await mutation('channel.update', channelPayload);
    updated.push('channel');
  }

  const hasRequirementFields =
    parsed.schedule !== undefined ||
    parsed.sources !== undefined ||
    parsed.videoSetup !== undefined;

  if (hasRequirementFields) {
    const needsExistingRequirement =
      parsed.expectedHeadSha === undefined ||
      parsed.expectedVersion === undefined ||
      parsed.sources !== undefined ||
      parsed.videoSetup !== undefined;

    let currentReq = null;
    if (needsExistingRequirement) {
      currentReq = await query('channel.requirement.get', { channelId });
    }

    let headSha = parsed.expectedHeadSha ?? currentReq?.headSha ?? null;
    let version = parsed.expectedVersion ?? currentReq?.version;

    if (
      !headSha ||
      version === undefined ||
      version === null ||
      (currentReq && !currentReq.requirement)
    ) {
      throw new Error(
        `Channel ${channelId} does not have an initialized requirement.json; direct requirement updates cannot be applied.`,
      );
    }

    const currentPublic = currentReq?.requirement?.public ?? {};

    if (parsed.schedule !== undefined) {
      const scheduleRes = await mutation('channel.requirement.updateSchedule', {
        channelId,
        schedule: parsed.schedule,
        expectedHeadSha: headSha,
        expectedVersion: version,
      });
      result.schedule = scheduleRes;
      if (scheduleRes?.headSha) headSha = scheduleRes.headSha;
      if (scheduleRes?.version !== undefined) version = scheduleRes.version;
      updated.push('schedule');
    }

    if (parsed.sources !== undefined) {
      const sourcesPayload = {
        channelId,
        whitelist: parsed.sources.whitelist ?? currentPublic.whitelist ?? [],
        blacklist: parsed.sources.blacklist ?? currentPublic.blacklist ?? [],
        whitelistOnly:
          parsed.sources.whitelistOnly ?? Boolean(currentPublic.whitelistOnly),
        expectedHeadSha: headSha,
        expectedVersion: version,
      };
      const sourcesRes = await mutation(
        'channel.requirement.updateSources',
        sourcesPayload,
      );
      result.sources = sourcesRes;
      if (sourcesRes?.headSha) headSha = sourcesRes.headSha;
      if (sourcesRes?.version !== undefined) version = sourcesRes.version;
      updated.push('sources');
    }

    if (parsed.videoSetup !== undefined) {
      const prevVideo = currentPublic.videoSetup ?? {};
      const nextDuration =
        'duration' in parsed.videoSetup
          ? parsed.videoSetup.duration
          : (prevVideo.duration ?? null);
      const nextCustomDuration =
        'customDurationSeconds' in parsed.videoSetup
          ? parsed.videoSetup.customDurationSeconds
          : nextDuration === 'custom'
            ? (prevVideo.customDurationSeconds ?? null)
            : null;
      const videoPayload = {
        channelId,
        aspectRatio:
          'aspectRatio' in parsed.videoSetup
            ? parsed.videoSetup.aspectRatio
            : (prevVideo.aspectRatio ?? null),
        duration: nextDuration,
        customDurationSeconds: nextCustomDuration,
        musicSource:
          'musicSource' in parsed.videoSetup
            ? parsed.videoSetup.musicSource
            : (prevVideo.musicSource ?? null),
        expectedHeadSha: headSha,
        expectedVersion: version,
      };
      const videoRes = await mutation(
        'channel.requirement.updateVideoSetup',
        videoPayload,
      );
      result.videoSetup = videoRes;
      if (videoRes?.headSha) headSha = videoRes.headSha;
      if (videoRes?.version !== undefined) version = videoRes.version;
      updated.push('videoSetup');
    }

    result.headSha = headSha;
    result.version = version;
  }

  return result;
}
