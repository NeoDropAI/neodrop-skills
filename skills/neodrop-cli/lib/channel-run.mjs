// Trigger a channel production run via `channel.triggerRun` and optionally poll
// `channel.getLogs` until the new run reaches a terminal status.

const TERMINAL_STATUSES = new Set(['SUCCESS', 'SKIPPED', 'FAILED']);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Trigger a manual channel run and optionally wait for it to finish.
 */
export async function runChannelProduction({
  channelId,
  promptProfile,
  rerunOfLogId,
  wait = false,
  intervalMs = 5000,
  timeoutMs = 600_000,
  query,
  mutation,
  sleep = defaultSleep,
  now = Date.now,
  onPoll = null,
}) {
  // Snapshot existing log IDs before triggering so --wait tracks only the new run.
  let priorLogIds = new Set();
  if (wait) {
    const before = await query('channel.getLogs', { channelId, limit: 10 });
    const items = Array.isArray(before?.items) ? before.items : [];
    priorLogIds = new Set(items.map((item) => item.id));
  }

  const triggerPayload = { channelId };
  if (promptProfile) triggerPayload.promptProfile = promptProfile;
  if (rerunOfLogId) triggerPayload.rerunOfLogId = rerunOfLogId;

  const triggerStartedAt = now();
  const triggered = await mutation('channel.triggerRun', triggerPayload);
  const jobId = triggered?.jobId ?? null;

  if (!wait) {
    return {
      ok: true,
      channelId,
      jobId,
      status: 'TRIGGERED',
    };
  }

  const deadline = triggerStartedAt + timeoutMs;
  let pollCount = 0;

  while (now() < deadline) {
    await sleep(intervalMs);
    pollCount += 1;

    const logsRes = await query('channel.getLogs', { channelId, limit: 10 });
    const items = Array.isArray(logsRes?.items) ? logsRes.items : [];
    const candidate = items.find((item) => {
      if (item.id === 'creation') return false;
      if (!priorLogIds.has(item.id)) return true;
      return false;
    });

    if (onPoll) {
      onPoll({ pollCount, status: candidate?.status || 'PENDING' });
    }

    if (candidate && TERMINAL_STATUSES.has(candidate.status)) {
      if (candidate.status === 'FAILED') {
        const detail =
          candidate.error || candidate.summary || 'Channel run failed.';
        throw new Error(`Channel run failed (${candidate.id}): ${detail}`);
      }
      return {
        ok: true,
        channelId,
        jobId,
        status: candidate.status,
        log: candidate,
        posts: Array.isArray(candidate.grains) ? candidate.grains : [],
      };
    }
  }

  throw new Error(
    `Timed out waiting for channel ${channelId} run after ${Math.round(timeoutMs / 1000)}s. ` +
      `Check status later with: neodrop channels logs ${channelId}`,
  );
}
