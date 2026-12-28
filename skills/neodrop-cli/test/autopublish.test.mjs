import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
import { UsageError } from '../lib/errors.mjs';

const execFileAsync = promisify(execFile);
const cliBin = fileURLToPath(new URL('../bin/neodrop.mjs', import.meta.url));

describe('autoPublish.targets.*', () => {
  it('maps list, platforms, startOAuth, connectManual, disconnect, and testDispatch', async () => {
    const calls = [];
    const query = async (proc, payload) => {
      calls.push({ kind: 'query', proc, payload });
      return [{ id: 'item_1' }];
    };
    const mutation = async (proc, payload) => {
      calls.push({ kind: 'mutation', proc, payload });
      return { ok: true, proc };
    };

    await listAutoPublishTargets({ query });
    await listAutoPublishPlatforms({ query });
    await startAutoPublishTargetOAuth({
      platform: 'wordpress',
      mode: 'popup',
      returnTo: 'https://neodrop.ai/settings/publishing',
      mutation,
    });
    await connectAutoPublishTargetManual({
      platform: 'webhook',
      payload: { webhookUrl: 'https://hooks.example.com/abc' },
      displayName: 'Team Hook',
      mutation,
    });
    await disconnectAutoPublishTarget({ connectorId: 'conn_1', mutation });
    await testDispatchAutoPublishTarget({
      connectorId: 'conn_1',
      postId: 'post_99',
      mutation,
    });
    await testDispatchAutoPublishTarget({
      connectorId: 'conn_1',
      sampleTitle: 'Sample Headline',
      mutation,
    });

    assert.deepEqual(calls, [
      { kind: 'query', proc: 'autoPublish.targets.list', payload: undefined },
      {
        kind: 'query',
        proc: 'autoPublish.targets.listPublishablePlatformOptions',
        payload: undefined,
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.targets.startOAuth',
        payload: {
          platform: 'wordpress',
          mode: 'popup',
          returnTo: 'https://neodrop.ai/settings/publishing',
        },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.targets.connectManual',
        payload: {
          platform: 'webhook',
          payload: { webhookUrl: 'https://hooks.example.com/abc' },
          displayName: 'Team Hook',
        },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.targets.disconnect',
        payload: { connectorId: 'conn_1' },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.targets.testDispatch',
        payload: { connectorId: 'conn_1', grainId: 'post_99' },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.targets.testDispatch',
        payload: { connectorId: 'conn_1', sampleTitle: 'Sample Headline' },
      },
    ]);
  });

  it('validates invalid target options', async () => {
    const noop = async () => ({});
    await assert.rejects(
      () =>
        startAutoPublishTargetOAuth({
          platform: 'x',
          mode: 'iframe',
          mutation: noop,
        }),
      (err) => err instanceof UsageError && /--mode must be/.test(err.message),
    );
    await assert.rejects(
      () =>
        connectAutoPublishTargetManual({
          platform: 'webhook',
          payload: 'bad',
          mutation: noop,
        }),
      (err) => err instanceof UsageError && /JSON object/.test(err.message),
    );
    await assert.rejects(
      () =>
        testDispatchAutoPublishTarget({
          connectorId: 'conn_1',
          postId: 'p1',
          sampleTitle: 'Hello',
          mutation: noop,
        }),
      (err) =>
        err instanceof UsageError && /mutually exclusive/.test(err.message),
    );
  });
});

describe('autoPublish.rules.*, autoPublish.calendar & connector.*', () => {
  it('handles rules CRUD, calendar range validation, and connector commands', async () => {
    const calls = [];
    const query = async (proc, payload) => {
      calls.push({ kind: 'query', proc, payload });
      return [];
    };
    const mutation = async (proc, payload) => {
      calls.push({ kind: 'mutation', proc, payload });
      return { ok: true };
    };

    await listAutoPublishRules({ query });
    await createAutoPublishRule({
      connectorId: 'conn_1',
      name: 'Daily Digest',
      linkedChannelIds: ['ch_1, ch_2', 'ch_2'],
      includeCover: false,
      chatWebhookUrl: 'https://hooks.example.com/chat',
      startFrom: 'next',
      cadence: 'daily',
      mutation,
    });
    await updateAutoPublishRule({
      id: 'arule_1',
      name: 'Renamed',
      linkedChannelIds: ['ch_3'],
      includeCover: true,
      mutation,
    });
    await toggleAutoPublishRule({ id: 'arule_1', enabled: true, mutation });
    await testDispatchAutoPublishRule({
      id: 'arule_1',
      channelId: 'ch_3',
      mutation,
    });
    await deleteAutoPublishRule({ id: 'arule_1', mutation });
    await getAutoPublishCalendar({
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      locale: 'zh-cn',
      query,
    });
    await listConnectors({ query });
    await listConnectorCatalog({ query });
    await setConnectorEnabled({
      connectorId: 'conn_2',
      enabled: false,
      mutation,
    });

    assert.deepEqual(calls, [
      { kind: 'query', proc: 'autoPublish.rules.list', payload: undefined },
      {
        kind: 'mutation',
        proc: 'autoPublish.rules.create',
        payload: {
          connectorId: 'conn_1',
          name: 'Daily Digest',
          linkedChannelIds: ['ch_1', 'ch_2'],
          includeCover: false,
          chatWebhookUrl: 'https://hooks.example.com/chat',
          choices: { startFrom: 'next', cadence: 'daily' },
        },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.rules.update',
        payload: {
          id: 'arule_1',
          name: 'Renamed',
          linkedChannelIds: ['ch_3'],
          includeCover: true,
        },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.rules.toggle',
        payload: { id: 'arule_1', enabled: true },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.rules.testDispatch',
        payload: { id: 'arule_1', grainChannelId: 'ch_3' },
      },
      {
        kind: 'mutation',
        proc: 'autoPublish.rules.delete',
        payload: { id: 'arule_1' },
      },
      {
        kind: 'query',
        proc: 'autoPublish.calendar',
        payload: {
          startDate: '2026-12-01',
          endDate: '2026-12-31',
          locale: 'zh-cn',
        },
      },
      { kind: 'query', proc: 'connector.list', payload: undefined },
      { kind: 'query', proc: 'connector.listCatalog', payload: undefined },
      {
        kind: 'mutation',
        proc: 'connector.setEnabled',
        payload: { connectorId: 'conn_2', enabled: false },
      },
    ]);

    await assert.rejects(
      () =>
        getAutoPublishCalendar({
          startDate: '2026-12-01',
          locale: 'en',
          query,
        }),
      (err) =>
        err instanceof UsageError && /specified together/.test(err.message),
    );
    await assert.rejects(
      () =>
        getAutoPublishCalendar({
          startDate: '2026-12-31',
          endDate: '2026-12-01',
          locale: 'en',
          query,
        }),
      (err) => err instanceof UsageError && /on or before/.test(err.message),
    );
    await assert.rejects(
      () => updateAutoPublishRule({ id: 'arule_1', mutation }),
      (err) =>
        err instanceof UsageError && /at least one field/.test(err.message),
    );
  });
});

describe('CLI black-box autopublish & connectors commands', () => {
  it('routes all autopublish and connectors commands cleanly against mock tRPC', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'neodrop-ap-cli-'));
    const seen = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const proc = url.pathname.replace(/^\/trpc\//, '');
      let input;
      if (req.method === 'GET') {
        const raw = url.searchParams.get('input');
        input = raw ? JSON.parse(raw).json : undefined;
      } else {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks).toString('utf8');
        input = body ? JSON.parse(body).json : undefined;
      }
      seen.push({ method: req.method, proc, input });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: { data: { json: { ok: true, proc, input } } },
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    });

    const env = {
      ...process.env,
      NEODROP_TOKEN: 'grain_pat_ap',
      NEODROP_API: origin,
      NEODROP_SERVER: origin,
      NEODROP_CREDENTIALS_PATH: join(dir, 'credentials.json'),
    };
    const run = (...args) =>
      execFileAsync(process.execPath, [cliBin, ...args], { env });

    const r1 = JSON.parse(
      (
        await run(
          'autopublish',
          'targets',
          'test-dispatch',
          'conn_1',
          '--post',
          'grain_42',
        )
      ).stdout,
    );
    assert.equal(r1.proc, 'autoPublish.targets.testDispatch');
    assert.deepEqual(r1.input, { connectorId: 'conn_1', grainId: 'grain_42' });

    const r2 = JSON.parse(
      (
        await run(
          'autopublish',
          'rules',
          'create',
          '--connector',
          'conn_1',
          '--channels',
          'ch_1,ch_2',
          '--start-from',
          'next',
          '--cadence',
          'each',
        )
      ).stdout,
    );
    assert.equal(r2.proc, 'autoPublish.rules.create');
    assert.deepEqual(r2.input.choices, { startFrom: 'next', cadence: 'each' });

    const r3 = JSON.parse(
      (
        await run(
          'autopublish',
          'calendar',
          '--start',
          '2026-12-01',
          '--end',
          '2026-12-07',
          '--locale',
          'en',
        )
      ).stdout,
    );
    assert.equal(r3.proc, 'autoPublish.calendar');

    const r4 = JSON.parse(
      (await run('connectors', 'enable', 'conn_src_1')).stdout,
    );
    assert.equal(r4.proc, 'connector.setEnabled');
    assert.deepEqual(r4.input, { connectorId: 'conn_src_1', enabled: true });

    const r5 = JSON.parse((await run('connectors', 'catalog')).stdout);
    assert.equal(r5.proc, 'connector.listCatalog');
    assert.equal(seen.length, 5);
  });
});
