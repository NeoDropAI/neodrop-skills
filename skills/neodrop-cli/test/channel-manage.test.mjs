import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setChannelPaused, updateChannel } from '../lib/channel-manage.mjs';
import { UsageError } from '../lib/errors.mjs';

describe('setChannelPaused', () => {
  it('calls channel.setPaused with paused=true and paused=false', async () => {
    const calls = [];
    const mutation = async (proc, payload) => {
      calls.push({ proc, payload });
      return { success: true, paused: payload.paused };
    };

    const paused = await setChannelPaused({
      channelId: 'ch_1',
      paused: true,
      mutation,
    });
    const resumed = await setChannelPaused({
      channelId: 'ch_1',
      paused: false,
      mutation,
    });

    assert.deepEqual(paused, { success: true, paused: true });
    assert.deepEqual(resumed, { success: true, paused: false });
    assert.deepEqual(calls, [
      {
        proc: 'channel.setPaused',
        payload: { channelId: 'ch_1', paused: true },
      },
      {
        proc: 'channel.setPaused',
        payload: { channelId: 'ch_1', paused: false },
      },
    ]);
  });
});

describe('updateChannel', () => {
  it('routes basic metadata updates directly to channel.update without calling getConfig', async () => {
    const calls = [];
    const res = await updateChannel({
      channelId: 'ch_basic',
      updates: { name: 'New Name', description: 'Updated desc' },
      query: async () => {
        throw new Error('query should not be called for basic-only updates');
      },
      mutation: async (proc, payload) => {
        calls.push({ proc, payload });
        return { id: 'ch_basic', ...payload };
      },
    });

    assert.deepEqual(calls, [
      {
        proc: 'channel.update',
        payload: {
          id: 'ch_basic',
          name: 'New Name',
          description: 'Updated desc',
        },
      },
    ]);
    assert.deepEqual(res.updated, ['channel']);
    assert.equal(res.channel.name, 'New Name');
  });

  it('merges config updates with channel.getConfig and preserves existing values', async () => {
    const queries = [];
    const mutations = [];
    const res = await updateChannel({
      channelId: 'ch_cfg',
      updates: {
        promptProfile: 'pro',
        monthlyCreditLimit: null,
        avatar: 'https://cdn.example.com/avatar.png',
      },
      query: async (proc, payload) => {
        queries.push({ proc, payload });
        return {
          id: 'ch_cfg',
          name: 'Existing Name',
          description: 'Existing desc',
          isPublic: true,
          allowClone: false,
          locale: 'en',
          promptProfile: 'standard',
          monthlyCreditLimit: 3000,
        };
      },
      mutation: async (proc, payload) => {
        mutations.push({ proc, payload });
        return { success: true, id: 'ch_cfg' };
      },
    });

    assert.deepEqual(queries, [
      { proc: 'channel.getConfig', payload: { id: 'ch_cfg' } },
    ]);
    assert.deepEqual(mutations, [
      {
        proc: 'channel.updateConfig',
        payload: {
          id: 'ch_cfg',
          name: 'Existing Name',
          description: 'Existing desc',
          isPublic: true,
          allowClone: false,
          locale: 'en',
          promptProfile: 'pro',
          monthlyCreditLimit: null,
        },
      },
      {
        proc: 'channel.update',
        payload: {
          id: 'ch_cfg',
          avatar: 'https://cdn.example.com/avatar.png',
        },
      },
    ]);
    assert.deepEqual(res.updated, ['config', 'avatar']);
  });

  it('chains optimistic lock headSha/version across schedule, sources, and videoSetup via publicRequirement', async () => {
    const mutations = [];
    const schedule = {
      kind: 'times',
      days: { kind: 'weekdays', weekdays: ['monday', 'thursday'] },
      times: ['09:00'],
      timezone: 'Asia/Shanghai',
    };

    const res = await updateChannel({
      channelId: 'ch_req',
      updates: {
        publicRequirement: {
          schedule,
          whitelist: ['reuters.com'],
          videoSetup: { aspectRatio: '9:16', duration: '30to60s' },
        },
      },
      query: async (proc, payload) => {
        assert.equal(proc, 'channel.requirement.get');
        assert.deepEqual(payload, { channelId: 'ch_req' });
        return {
          headSha: 'sha_v1',
          version: 1,
          requirement: {
            public: {
              whitelist: ['old.example'],
              blacklist: ['spam.example'],
              whitelistOnly: true,
              videoSetup: {
                aspectRatio: '16:9',
                duration: 'custom',
                customDurationSeconds: 90,
                musicSource: 'originalInstrumental',
              },
            },
          },
        };
      },
      mutation: async (proc, payload) => {
        mutations.push({ proc, payload });
        if (proc === 'channel.requirement.updateSchedule') {
          return { headSha: 'sha_v2', version: 2 };
        }
        if (proc === 'channel.requirement.updateSources') {
          return { headSha: 'sha_v3', version: 3 };
        }
        if (proc === 'channel.requirement.updateVideoSetup') {
          return { headSha: 'sha_v4', version: 4 };
        }
        throw new Error(`Unexpected mutation ${proc}`);
      },
    });

    assert.deepEqual(mutations, [
      {
        proc: 'channel.requirement.updateSchedule',
        payload: {
          channelId: 'ch_req',
          schedule,
          expectedHeadSha: 'sha_v1',
          expectedVersion: 1,
        },
      },
      {
        proc: 'channel.requirement.updateSources',
        payload: {
          channelId: 'ch_req',
          whitelist: ['reuters.com'],
          blacklist: ['spam.example'],
          whitelistOnly: true,
          expectedHeadSha: 'sha_v2',
          expectedVersion: 2,
        },
      },
      {
        proc: 'channel.requirement.updateVideoSetup',
        payload: {
          channelId: 'ch_req',
          aspectRatio: '9:16',
          duration: '30to60s',
          customDurationSeconds: null,
          musicSource: 'originalInstrumental',
          expectedHeadSha: 'sha_v3',
          expectedVersion: 3,
        },
      },
    ]);
    assert.deepEqual(res.updated, ['schedule', 'sources', 'videoSetup']);
    assert.equal(res.headSha, 'sha_v4');
    assert.equal(res.version, 4);
  });

  it('rejects free-text prompt and unsupported publicRequirement keys before making any mutation', async () => {
    let called = false;
    const mutation = async () => {
      called = true;
    };

    await assert.rejects(
      () =>
        updateChannel({
          channelId: 'ch_1',
          updates: { name: 'Safe Name', prompt: 'Cover AI hardware startups' },
          query: async () => ({}),
          mutation,
        }),
      (err) =>
        err instanceof UsageError &&
        /Direct free-text channel prompt updates are not supported/i.test(
          err.message,
        ),
    );
    assert.equal(called, false);

    await assert.rejects(
      () =>
        updateChannel({
          channelId: 'ch_1',
          updates: {
            publicRequirement: {
              contentNeeds: 'Write concise daily summaries',
            },
          },
          query: async () => ({}),
          mutation,
        }),
      (err) =>
        err instanceof UsageError &&
        /Unsupported publicRequirement field\(s\).*contentNeeds/i.test(
          err.message,
        ),
    );
    assert.equal(called, false);
  });

  it('rejects conflicting schedule/sources definitions and uninitialized requirement.json', async () => {
    await assert.rejects(
      () =>
        updateChannel({
          channelId: 'ch_1',
          updates: {
            schedule: { kind: 'manual' },
            publicRequirement: { schedule: { kind: 'manual' } },
          },
          query: async () => ({}),
          mutation: async () => ({}),
        }),
      (err) => err instanceof UsageError && /not both/i.test(err.message),
    );

    await assert.rejects(
      () =>
        updateChannel({
          channelId: 'ch_uninit',
          updates: { schedule: { kind: 'manual' } },
          query: async () => ({ requirement: null, headSha: null, version: 0 }),
          mutation: async () => ({}),
        }),
      /does not have an initialized requirement\.json/i,
    );
  });
});
