import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UsageError } from '../lib/errors.mjs';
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

describe('PublishPort status, platforms, and logs', () => {
  it('fetches status with and without live refresh', async () => {
    const calls = [];
    const query = async (proc, payload) => {
      calls.push({ type: 'query', proc, payload });
      return {
        configured: true,
        profiles: [
          {
            id: 'b3',
            label: 'Brand Account 1',
            device: 'Mac-Studio',
            online: true,
            platformStatuses: { xiaohongshu: 'logged_in' },
          },
        ],
        connection: { status: 'ACTIVE', online: true },
      };
    };
    const mutation = async (proc, payload) => {
      calls.push({ type: 'mutation', proc, payload });
      return { online: true, status: 'ACTIVE', profiles: [] };
    };

    const cached = await getPublishPortStatus({
      refresh: false,
      query,
      mutation,
    });
    assert.equal(cached.configured, true);
    assert.equal(cached.profiles[0].id, 'b3');
    assert.equal('refreshed' in cached, false);

    const refreshed = await getPublishPortStatus({
      refresh: true,
      query,
      mutation,
    });
    assert.equal(refreshed.refreshed, true);
    assert.equal(refreshed.profiles[0].label, 'Brand Account 1');
    assert.deepEqual(calls, [
      { type: 'query', proc: 'publishport.status', payload: undefined },
      {
        type: 'mutation',
        proc: 'publishport.refreshStatus',
        payload: undefined,
      },
      { type: 'query', proc: 'publishport.status', payload: undefined },
    ]);
  });

  it('filters publishable platforms when publishableOnly is true', async () => {
    const registry = await listPublishPortPlatforms({
      locale: 'en',
      publishableOnly: true,
      query: async (proc, payload) => {
        assert.equal(proc, 'publishport.getRegistry');
        assert.deepEqual(payload, { locale: 'en' });
        return {
          categories: [{ id: 'social', label: 'Social' }],
          platforms: [
            { id: 'twitter', name: 'X', publishable: true },
            { id: 'hn', name: 'Hacker News', publishable: false },
          ],
        };
      },
    });
    assert.deepEqual(registry.platforms, [
      { id: 'twitter', name: 'X', publishable: true },
    ]);
  });

  it('lists and fetches publish logs with limit bounds validation', async () => {
    const calls = [];
    const query = async (proc, payload) => {
      calls.push({ proc, payload });
      if (proc === 'publishport.logs.list')
        return { items: [{ id: 'log_1' }], nextCursor: null };
      if (proc === 'publishport.logs.get')
        return { id: 'log_1', status: 'SUCCESS', transcript: [] };
      throw new Error(`Unexpected query ${proc}`);
    };

    const listed = await listPublishPortLogs({
      ruleId: 'rule_1',
      limit: 10,
      cursor: 'c0',
      query,
    });
    assert.equal(listed.items.length, 1);

    const detail = await getPublishPortLog({ id: 'log_1', query });
    assert.equal(detail.status, 'SUCCESS');

    assert.deepEqual(calls, [
      {
        proc: 'publishport.logs.list',
        payload: { ruleId: 'rule_1', limit: 10, cursor: 'c0' },
      },
      { proc: 'publishport.logs.get', payload: { id: 'log_1' } },
    ]);

    await assert.rejects(
      () => listPublishPortLogs({ limit: 51, query }),
      (err) =>
        err instanceof UsageError && /between 1 and 50/i.test(err.message),
    );
  });
});

describe('PublishPort rules CRUD', () => {
  it('deduplicates comma-separated and repeated channel IDs preserving order', () => {
    assert.deepEqual(normalizeChannelIds(['ch_1, ch_2', 'ch_2', 'ch_3,ch_1']), [
      'ch_1',
      'ch_2',
      'ch_3',
    ]);
  });

  it('creates a new scheduled rule with required choices and validates missing fields', async () => {
    const calls = [];
    const saved = await savePublishPortRule({
      platformId: 'twitter',
      name: 'AI Daily -> X',
      linkedChannelIds: ['ch_1', 'ch_2'],
      publishMode: 'scheduled',
      scheduleTime: '09:30',
      startFrom: 'next',
      cadence: 'daily',
      includeCover: false,
      includeSourceLink: true,
      extraInstructions: 'Add #AI',
      query: async () => {
        throw new Error('query should not run on create');
      },
      mutation: async (proc, payload) => {
        calls.push({ proc, payload });
        return { id: 'rule_new', enabled: false, ...payload };
      },
    });

    assert.equal(saved.id, 'rule_new');
    assert.deepEqual(calls, [
      {
        proc: 'publishport.rules.save',
        payload: {
          platformId: 'twitter',
          name: 'AI Daily -> X',
          config: {
            linkedChannelIds: ['ch_1', 'ch_2'],
            includeCover: false,
            includeSourceLink: true,
            publishMode: 'scheduled',
            scheduleTime: '09:30',
            extraInstructions: 'Add #AI',
            choices: { startFrom: 'next', cadence: 'daily' },
          },
        },
      },
    ]);

    // Missing choices on create
    await assert.rejects(
      () =>
        savePublishPortRule({
          platformId: 'twitter',
          linkedChannelIds: ['ch_1'],
          query: async () => [],
          mutation: async () => ({}),
        }),
      (err) =>
        err instanceof UsageError &&
        /--start-from.*--cadence/i.test(err.message),
    );

    // Invalid scheduleTime format
    await assert.rejects(
      () =>
        savePublishPortRule({
          platformId: 'twitter',
          linkedChannelIds: ['ch_1'],
          publishMode: 'scheduled',
          scheduleTime: '25:99',
          startFrom: 'next',
          cadence: 'each',
          query: async () => [],
          mutation: async () => ({}),
        }),
      (err) =>
        err instanceof UsageError && /Invalid scheduleTime/i.test(err.message),
    );
  });

  it('merges partial edits onto an existing rule fetched from publishport.rules.list', async () => {
    const calls = [];
    const updated = await savePublishPortRule({
      id: 'rule_1',
      publishMode: 'immediate',
      query: async (proc) => {
        assert.equal(proc, 'publishport.rules.list');
        return [
          {
            id: 'rule_1',
            platformId: 'xiaohongshu',
            name: 'Visual Notes',
            config: {
              linkedChannelIds: ['ch_1'],
              includeCover: true,
              includeSourceLink: false,
              publishMode: 'scheduled',
              scheduleTime: '08:00',
              extraInstructions: 'Use emoji headings',
              automation: { startFrom: 'next', cadence: 'daily' },
            },
          },
        ];
      },
      mutation: async (proc, payload) => {
        calls.push({ proc, payload });
        return { id: 'rule_1', ...payload };
      },
    });

    assert.equal(updated.id, 'rule_1');
    assert.deepEqual(calls, [
      {
        proc: 'publishport.rules.save',
        payload: {
          id: 'rule_1',
          platformId: 'xiaohongshu',
          name: 'Visual Notes',
          config: {
            linkedChannelIds: ['ch_1'],
            includeCover: true,
            includeSourceLink: false,
            publishMode: 'immediate',
            extraInstructions: 'Use emoji headings',
          },
        },
      },
    ]);
  });

  it('saves, preserves, updates, and clears config.profile on rules', async () => {
    const calls = [];
    const existingRule = {
      id: 'rule_p',
      platformId: 'xiaohongshu',
      name: 'Visual Notes',
      config: {
        linkedChannelIds: ['ch_1'],
        includeCover: true,
        includeSourceLink: false,
        publishMode: 'immediate',
        profile: 'b3',
      },
    };
    const query = async () => [existingRule];
    const mutation = async (proc, payload) => {
      calls.push({ proc, payload });
      return { id: payload.id ?? 'rule_created', ...payload };
    };

    // Create with profile
    await savePublishPortRule({
      platformId: 'xiaohongshu',
      linkedChannelIds: ['ch_1'],
      startFrom: 'next',
      cadence: 'each',
      profile: ' b3 ',
      query,
      mutation,
    });

    // Edit without profile preserves existing.config.profile
    await savePublishPortRule({
      id: 'rule_p',
      name: 'Renamed',
      query,
      mutation,
    });

    // Edit with new profile overwrites it
    await savePublishPortRule({
      id: 'rule_p',
      profile: 'b4',
      query,
      mutation,
    });

    // Edit with clearProfile removes config.profile
    await savePublishPortRule({
      id: 'rule_p',
      clearProfile: true,
      query,
      mutation,
    });

    // Edit with empty string profile removes config.profile
    await savePublishPortRule({
      id: 'rule_p',
      profile: '',
      query,
      mutation,
    });

    assert.equal(calls[0].payload.config.profile, 'b3');
    assert.equal(calls[1].payload.config.profile, 'b3');
    assert.equal(calls[2].payload.config.profile, 'b4');
    assert.equal('profile' in calls[3].payload.config, false);
    assert.equal('profile' in calls[4].payload.config, false);

    await assert.rejects(
      () =>
        savePublishPortRule({
          id: 'rule_p',
          profile: 'b3',
          clearProfile: true,
          query,
          mutation,
        }),
      (err) =>
        err instanceof UsageError && /mutually exclusive/i.test(err.message),
    );

    for (const badProfile of ['bad;profile', '.', '..', '-foo', '.hidden']) {
      await assert.rejects(
        () =>
          savePublishPortRule({
            id: 'rule_p',
            profile: badProfile,
            query,
            mutation,
          }),
        (err) =>
          err instanceof UsageError &&
          /Invalid PublishPort browser profile/i.test(err.message),
      );
    }
  });

  it('lists, toggles, and deletes rules', async () => {
    const calls = [];
    const query = async (proc) => {
      calls.push({ type: 'query', proc });
      return [{ id: 'rule_1' }];
    };
    const mutation = async (proc, payload) => {
      calls.push({ type: 'mutation', proc, payload });
      return { ok: true };
    };

    const rules = await listPublishPortRules({ query });
    assert.equal(rules.length, 1);
    await togglePublishPortRule({ id: 'rule_1', enabled: true, mutation });
    await deletePublishPortRule({ id: 'rule_1', mutation });

    assert.deepEqual(calls, [
      { type: 'query', proc: 'publishport.rules.list' },
      {
        type: 'mutation',
        proc: 'publishport.rules.toggle',
        payload: { id: 'rule_1', enabled: true },
      },
      {
        type: 'mutation',
        proc: 'publishport.rules.delete',
        payload: { id: 'rule_1' },
      },
    ]);
  });
});

describe('testPublishPortRule', () => {
  it('triggers asynchronously when wait is false', async () => {
    const res = await testPublishPortRule({
      id: 'rule_1',
      wait: false,
      query: async () => {
        throw new Error('query should not be called when wait is false');
      },
      mutation: async (proc, payload) => {
        assert.equal(proc, 'publishport.rules.run');
        assert.deepEqual(payload, { id: 'rule_1' });
        return { logId: 'plog_123' };
      },
    });

    assert.deepEqual(res, {
      ok: true,
      ruleId: 'rule_1',
      logId: 'plog_123',
      status: 'RUNNING',
    });
  });

  it('polls publishport.logs.get until SUCCESS when wait is true', async () => {
    let step = 0;
    const snapshots = [
      { id: 'plog_200', status: 'RUNNING', stepCount: 1 },
      {
        id: 'plog_200',
        status: 'SUCCESS',
        summary: 'Posted to X',
        stepCount: 3,
      },
    ];
    const seen = [];

    const res = await testPublishPortRule({
      id: 'rule_1',
      wait: true,
      intervalMs: 1,
      timeoutMs: 10_000,
      sleep: async () => {},
      mutation: async () => ({ logId: 'plog_200' }),
      query: async (proc, payload) => {
        assert.equal(proc, 'publishport.logs.get');
        assert.deepEqual(payload, { id: 'plog_200' });
        return snapshots[step++];
      },
      onPoll: ({ status }) => seen.push(status),
    });

    assert.deepEqual(seen, ['RUNNING', 'SUCCESS']);
    assert.equal(res.status, 'SUCCESS');
    assert.equal(res.log.summary, 'Posted to X');
  });

  it('fails fast on FAILED status and reports timeout cleanly', async () => {
    await assert.rejects(
      () =>
        testPublishPortRule({
          id: 'rule_1',
          wait: true,
          intervalMs: 1,
          timeoutMs: 10_000,
          sleep: async () => {},
          mutation: async () => ({ logId: 'plog_fail' }),
          query: async () => ({
            id: 'plog_fail',
            status: 'FAILED',
            error: 'Platform login expired',
          }),
        }),
      /Publish test failed \(plog_fail\): Platform login expired/,
    );

    let clock = 0;
    await assert.rejects(
      () =>
        testPublishPortRule({
          id: 'rule_1',
          wait: true,
          intervalMs: 500,
          timeoutMs: 1000,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          mutation: async () => ({ logId: 'plog_slow' }),
          query: async () => ({ id: 'plog_slow', status: 'RUNNING' }),
        }),
      /Timed out waiting for publish test plog_slow.*neodrop publishport logs get plog_slow/,
    );
  });
});

describe('publishGrainToPublishPort (direct single-post publish)', () => {
  it('dispatches publishport.publishGrain asynchronously with cover/sourceLink/instructions', async () => {
    const calls = [];
    const res = await publishGrainToPublishPort({
      postId: 'grain_123',
      platformId: 'twitter',
      includeCover: false,
      includeSourceLink: true,
      extraInstructions: 'Keep it punchy',
      wait: false,
      query: async () => {
        throw new Error('query should not run when wait is false');
      },
      mutation: async (proc, payload) => {
        calls.push({ proc, payload });
        return { logId: 'plog_direct_1' };
      },
    });

    assert.deepEqual(calls, [
      {
        proc: 'publishport.publishGrain',
        payload: {
          grainId: 'grain_123',
          platformId: 'twitter',
          includeCover: false,
          includeSourceLink: true,
          extraInstructions: 'Keep it punchy',
        },
      },
    ]);
    assert.deepEqual(res, {
      ok: true,
      postId: 'grain_123',
      platformId: 'twitter',
      logId: 'plog_direct_1',
      status: 'RUNNING',
    });
  });

  it('polls publishport.logs.get until SUCCESS when wait is true and rejects on FAILED/timeout', async () => {
    let step = 0;
    const snapshots = [
      { id: 'plog_d2', status: 'RUNNING' },
      { id: 'plog_d2', status: 'SUCCESS', summary: 'Direct published' },
    ];
    const seen = [];
    const okRes = await publishGrainToPublishPort({
      postId: 'grain_2',
      platformId: 'xiaohongshu',
      wait: true,
      intervalMs: 1,
      timeoutMs: 5000,
      sleep: async () => {},
      mutation: async () => ({ logId: 'plog_d2' }),
      query: async (proc, payload) => {
        assert.equal(proc, 'publishport.logs.get');
        assert.deepEqual(payload, { id: 'plog_d2' });
        return snapshots[step++];
      },
      onPoll: ({ status }) => seen.push(status),
    });

    assert.deepEqual(seen, ['RUNNING', 'SUCCESS']);
    assert.equal(okRes.status, 'SUCCESS');
    assert.equal(okRes.log.summary, 'Direct published');

    await assert.rejects(
      () =>
        publishGrainToPublishPort({
          postId: 'grain_3',
          platformId: 'twitter',
          wait: true,
          intervalMs: 1,
          timeoutMs: 5000,
          sleep: async () => {},
          mutation: async () => ({ logId: 'plog_dfail' }),
          query: async () => ({
            id: 'plog_dfail',
            status: 'FAILED',
            error: 'Session expired',
          }),
        }),
      /Publish failed \(plog_dfail\): Session expired/,
    );

    await assert.rejects(
      () =>
        publishGrainToPublishPort({
          postId: 'grain_4',
          platformId: '',
          query: async () => ({}),
          mutation: async () => ({}),
        }),
      (err) =>
        err instanceof UsageError &&
        /--platform <platformId>/.test(err.message),
    );
  });

  it('forwards optional profile on publishGrainToPublishPort and rejects invalid names', async () => {
    const calls = [];
    const mutation = async (proc, payload) => {
      calls.push({ proc, payload });
      return { logId: 'plog_prof' };
    };
    await publishGrainToPublishPort({
      postId: 'grain_10',
      platformId: 'xiaohongshu',
      profile: ' b3 ',
      mutation,
      query: async () => ({}),
    });
    await publishGrainToPublishPort({
      postId: 'grain_11',
      platformId: 'xiaohongshu',
      profile: '',
      mutation,
      query: async () => ({}),
    });

    assert.equal(calls[0].payload.profile, 'b3');
    assert.equal('profile' in calls[1].payload, false);

    for (const badProfile of ['b3 && whoami', '.', '..', '-foo', '.hidden']) {
      await assert.rejects(
        () =>
          publishGrainToPublishPort({
            postId: 'grain_12',
            platformId: 'xiaohongshu',
            profile: badProfile,
            mutation,
            query: async () => ({}),
          }),
        (err) =>
          err instanceof UsageError &&
          /Invalid PublishPort browser profile/i.test(err.message),
      );
    }
  });
});
