// Native third-party auto-publishing (`autoPublish.targets.*`, `autoPublish.rules.*`,
// `autoPublish.calendar`) and source connector (`connector.{list,listCatalog,setEnabled}`)
// helpers aligned with verified Neodrop backend tRPC procedures.

import { UsageError } from './errors.mjs';
import { normalizeChannelIds } from './publishport.mjs';

const OAUTH_MODES = new Set(['popup', 'redirect']);
const START_FROM_VALUES = new Set(['earliest', 'next']);
const CADENCE_VALUES = new Set(['each', 'daily']);
const APP_LOCALES = new Set(['en', 'zh-cn', 'ja', 'ko', 'es']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateChoices(choices) {
  if (!isPlainObject(choices)) {
    throw new UsageError(
      'choices must be an object with startFrom and cadence.',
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

// ---- autoPublish.targets.* -------------------------------------------

export async function listAutoPublishTargets({ query }) {
  return query('autoPublish.targets.list');
}

export async function listAutoPublishPlatforms({ query }) {
  return query('autoPublish.targets.listPublishablePlatformOptions');
}

export async function startAutoPublishTargetOAuth({
  platform,
  mode = 'redirect',
  returnTo,
  mutation,
}) {
  if (!platform || typeof platform !== 'string' || !platform.trim()) {
    throw new UsageError('platform is required.');
  }
  if (!OAUTH_MODES.has(mode)) {
    throw new UsageError('--mode must be "redirect" or "popup".');
  }
  const input = { platform: platform.trim(), mode };
  if (returnTo) input.returnTo = returnTo;
  return mutation('autoPublish.targets.startOAuth', input);
}

export async function connectAutoPublishTargetManual({
  platform,
  payload,
  displayName,
  mutation,
}) {
  if (!platform || typeof platform !== 'string' || !platform.trim()) {
    throw new UsageError('platform is required.');
  }
  if (!isPlainObject(payload)) {
    throw new UsageError(
      'Manual target connection requires a JSON object payload (--json or --stdin).',
    );
  }
  const input = {
    platform: platform.trim(),
    payload,
  };
  if (displayName !== undefined && displayName.trim()) {
    input.displayName = displayName.trim();
  }
  return mutation('autoPublish.targets.connectManual', input);
}

export async function disconnectAutoPublishTarget({ connectorId, mutation }) {
  if (!connectorId || typeof connectorId !== 'string') {
    throw new UsageError('connectorId is required.');
  }
  return mutation('autoPublish.targets.disconnect', { connectorId });
}

export async function testDispatchAutoPublishTarget({
  connectorId,
  postId,
  sampleTitle,
  mutation,
}) {
  if (!connectorId || typeof connectorId !== 'string') {
    throw new UsageError('connectorId is required.');
  }
  if (postId && sampleTitle) {
    throw new UsageError('--post and --sample-title are mutually exclusive.');
  }
  const input = { connectorId };
  if (postId) input.grainId = postId;
  if (sampleTitle) input.sampleTitle = sampleTitle;
  return mutation('autoPublish.targets.testDispatch', input);
}

// ---- autoPublish.rules.* ---------------------------------------------

export async function listAutoPublishRules({ query }) {
  return query('autoPublish.rules.list');
}

export async function createAutoPublishRule({
  connectorId,
  name,
  linkedChannelIds,
  startFrom,
  cadence,
  includeCover,
  chatWebhookUrl,
  rawInput,
  mutation,
}) {
  if (rawInput !== undefined) {
    if (!isPlainObject(rawInput)) {
      throw new UsageError('Rule payload must be a JSON object.');
    }
    if (
      typeof rawInput.connectorId !== 'string' ||
      !rawInput.connectorId.trim()
    ) {
      throw new UsageError('connectorId is required.');
    }
    if (
      !Array.isArray(rawInput.linkedChannelIds) ||
      rawInput.linkedChannelIds.length === 0
    ) {
      throw new UsageError(
        'linkedChannelIds must be a non-empty array of channel IDs.',
      );
    }
    validateChoices(rawInput.choices);
    return mutation('autoPublish.rules.create', rawInput);
  }

  if (!connectorId || typeof connectorId !== 'string') {
    throw new UsageError('--connector <connectorId> is required.');
  }
  const normalizedChannelIds = normalizeChannelIds(linkedChannelIds);
  if (normalizedChannelIds.length === 0) {
    throw new UsageError(
      'At least one channel ID is required (--channels <id1,id2> or --channel <id>).',
    );
  }
  if (!startFrom || !cadence) {
    throw new UsageError(
      'Creating an auto-publish rule requires --start-from earliest|next and --cadence each|daily.',
    );
  }
  const choices = validateChoices({ startFrom, cadence });

  const input = {
    connectorId,
    linkedChannelIds: normalizedChannelIds,
    choices,
  };
  if (name !== undefined) input.name = name;
  if (includeCover !== undefined) input.includeCover = Boolean(includeCover);
  if (chatWebhookUrl !== undefined) input.chatWebhookUrl = chatWebhookUrl;
  return mutation('autoPublish.rules.create', input);
}

export async function updateAutoPublishRule({
  id,
  name,
  connectorId,
  linkedChannelIds,
  includeCover,
  chatWebhookUrl,
  rawInput,
  mutation,
}) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  if (rawInput !== undefined) {
    if (!isPlainObject(rawInput)) {
      throw new UsageError('Update payload must be a JSON object.');
    }
    return mutation('autoPublish.rules.update', { ...rawInput, id });
  }

  const input = { id };
  let hasField = false;
  if (name !== undefined) {
    input.name = name;
    hasField = true;
  }
  if (connectorId !== undefined) {
    input.connectorId = connectorId;
    hasField = true;
  }
  if (linkedChannelIds !== undefined) {
    const normalizedChannelIds = normalizeChannelIds(linkedChannelIds);
    if (normalizedChannelIds.length === 0) {
      throw new UsageError('linkedChannelIds must not be empty.');
    }
    input.linkedChannelIds = normalizedChannelIds;
    hasField = true;
  }
  if (includeCover !== undefined) {
    input.includeCover = Boolean(includeCover);
    hasField = true;
  }
  if (chatWebhookUrl !== undefined) {
    input.chatWebhookUrl = chatWebhookUrl;
    hasField = true;
  }
  if (!hasField) {
    throw new UsageError(
      'Specify at least one field to update (--name, --connector, --channels, --include-cover/--no-include-cover, or --chat-webhook).',
    );
  }
  return mutation('autoPublish.rules.update', input);
}

export async function toggleAutoPublishRule({ id, enabled, mutation }) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  return mutation('autoPublish.rules.toggle', {
    id,
    enabled: Boolean(enabled),
  });
}

export async function deleteAutoPublishRule({ id, mutation }) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  return mutation('autoPublish.rules.delete', { id });
}

export async function testDispatchAutoPublishRule({ id, channelId, mutation }) {
  if (!id || typeof id !== 'string') {
    throw new UsageError('ruleId is required.');
  }
  const input = { id };
  if (channelId) input.grainChannelId = channelId;
  return mutation('autoPublish.rules.testDispatch', input);
}

// ---- autoPublish.calendar --------------------------------------------

export async function getAutoPublishCalendar({
  startDate,
  endDate,
  locale = 'en',
  query,
}) {
  if (!APP_LOCALES.has(locale)) {
    throw new UsageError(
      `--locale must be one of: ${[...APP_LOCALES].join(', ')}.`,
    );
  }
  if (Boolean(startDate) !== Boolean(endDate)) {
    throw new UsageError(
      '--start and --end must be specified together (YYYY-MM-DD).',
    );
  }
  if (startDate && !ISO_DATE_RE.test(startDate)) {
    throw new UsageError(
      `Invalid --start date "${startDate}". Expected YYYY-MM-DD.`,
    );
  }
  if (endDate && !ISO_DATE_RE.test(endDate)) {
    throw new UsageError(
      `Invalid --end date "${endDate}". Expected YYYY-MM-DD.`,
    );
  }
  if (startDate && endDate && startDate > endDate) {
    throw new UsageError('--start must be on or before --end.');
  }
  const input = { locale };
  if (startDate && endDate) {
    input.startDate = startDate;
    input.endDate = endDate;
  }
  return query('autoPublish.calendar', input);
}

// ---- connector.{list,listCatalog,setEnabled} -------------------------

export async function listConnectors({ query }) {
  return query('connector.list');
}

export async function listConnectorCatalog({ query }) {
  return query('connector.listCatalog');
}

export async function setConnectorEnabled({ connectorId, enabled, mutation }) {
  if (!connectorId || typeof connectorId !== 'string') {
    throw new UsageError('connectorId is required.');
  }
  return mutation('connector.setEnabled', {
    connectorId,
    enabled: Boolean(enabled),
  });
}
