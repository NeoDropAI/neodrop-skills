import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runChannelProduction } from '../lib/channel-run.mjs';

describe('runChannelProduction', () => {
  it('triggers asynchronously when wait is false', async () => {
    const calls = [];
    const res = await runChannelProduction({
      channelId: 'ch_123',
      promptProfile: 'pro',
      wait: false,
      query: async () => {
        throw new Error('query should not be called when wait is false');
      },
      mutation: async (proc, payload) => {
        calls.push({ proc, payload });
        return { success: true, jobId: 'job_99' };
      },
    });

    assert.deepEqual(calls, [
      {
        proc: 'channel.triggerRun',
        payload: { channelId: 'ch_123', promptProfile: 'pro' },
      },
    ]);
    assert.deepEqual(res, {
      ok: true,
      channelId: 'ch_123',
      jobId: 'job_99',
      status: 'TRIGGERED',
    });
  });

  it('polls channel.getLogs until the new run reaches SUCCESS and returns produced posts', async () => {
    let pollStep = 0;
    const snapshots = [
      // Pre-trigger snapshot
      { items: [{ id: 'log_old', status: 'SUCCESS', grains: [] }] },
      // Poll 1: still running
      {
        items: [
          { id: 'log_new', status: 'RUNNING', grains: [] },
          { id: 'log_old', status: 'SUCCESS', grains: [] },
        ],
      },
      // Poll 2: finished with a post
      {
        items: [
          {
            id: 'log_new',
            status: 'SUCCESS',
            summary: 'Published 1 post',
            grains: [
              { id: 'post_777', title: 'Fresh Issue', slug: 'fresh-issue' },
            ],
          },
          { id: 'log_old', status: 'SUCCESS', grains: [] },
        ],
      },
    ];

    const pollStatuses = [];
    const res = await runChannelProduction({
      channelId: 'ch_123',
      wait: true,
      intervalMs: 1,
      timeoutMs: 10_000,
      sleep: async () => {},
      query: async (proc) => {
        assert.equal(proc, 'channel.getLogs');
        return snapshots[pollStep++];
      },
      mutation: async () => ({ success: true, jobId: 'job_100' }),
      onPoll: ({ status }) => pollStatuses.push(status),
    });

    assert.deepEqual(pollStatuses, ['RUNNING', 'SUCCESS']);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'SUCCESS');
    assert.equal(res.jobId, 'job_100');
    assert.equal(res.log.id, 'log_new');
    assert.deepEqual(res.posts, [
      { id: 'post_777', title: 'Fresh Issue', slug: 'fresh-issue' },
    ]);
  });

  it('fails fast when the polled run transitions to FAILED', async () => {
    let step = 0;
    const responses = [
      { items: [] },
      {
        items: [
          {
            id: 'log_fail',
            status: 'FAILED',
            error: 'Upstream quota exceeded',
            grains: [],
          },
        ],
      },
    ];

    await assert.rejects(
      () =>
        runChannelProduction({
          channelId: 'ch_123',
          wait: true,
          intervalMs: 1,
          timeoutMs: 10_000,
          sleep: async () => {},
          query: async () => responses[step++],
          mutation: async () => ({ success: true, jobId: 'job_101' }),
        }),
      /Channel run failed \(log_fail\): Upstream quota exceeded/,
    );
  });

  it('times out with an actionable error message', async () => {
    let clock = 1000;
    await assert.rejects(
      () =>
        runChannelProduction({
          channelId: 'ch_timeout',
          wait: true,
          intervalMs: 500,
          timeoutMs: 1000,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          query: async () => ({ items: [] }),
          mutation: async () => ({ success: true, jobId: 'job_102' }),
        }),
      /Timed out waiting for channel ch_timeout.*neodrop channels logs ch_timeout/,
    );
  });
});
