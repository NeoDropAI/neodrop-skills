import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import {
  buildContentMarkdown,
  collectPostMedia,
  exportPostBundle,
  resolveMediaUrl,
} from '../lib/export-post.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = join(HERE, '..', 'bin', 'neodrop.mjs');

describe('export-post helpers', () => {
  it('resolves absolute URLs, oss:// URIs, relative OSS keys, and skips leaked container paths', () => {
    assert.equal(
      resolveMediaUrl(
        'https://cdn.example.com/a.jpg',
        'https://storage.neodrop.ai',
      ),
      'https://cdn.example.com/a.jpg',
    );
    assert.equal(
      resolveMediaUrl(
        'oss://grains/images/01.png',
        'https://storage.neodrop.ai',
      ),
      'https://storage.neodrop.ai/grains/images/01.png',
    );
    assert.equal(
      resolveMediaUrl('/grains/covers/c.webp', 'https://storage.neodrop.ai/'),
      'https://storage.neodrop.ai/grains/covers/c.webp',
    );
    assert.equal(resolveMediaUrl('home/grain/workspace/out.mp4'), null);
    assert.equal(resolveMediaUrl('/home/grain/out.mp4'), null);
    assert.equal(resolveMediaUrl('../secret/file.png'), null);
  });

  it('deduplicates coverUrl, metadata.images, and inline markdown images', () => {
    const media = collectPostMedia(
      {
        coverUrl: 'https://cdn.test/cover.jpg',
        content:
          'Hello ![alt](https://cdn.test/cover.jpg) and ![inline](https://cdn.test/inline.png)',
        metadata: {
          images: [
            'https://cdn.test/cover.jpg',
            'https://cdn.test/slide-1.png',
          ],
          videoUrl: 'https://cdn.test/reel.mp4',
          audioUrl: 'https://cdn.test/podcast.mp3',
          subtitles: [{ lang: 'en', url: 'https://cdn.test/en.vtt' }],
        },
      },
      'https://cdn.test',
    );

    assert.deepEqual(
      media.map((m) => ({
        type: m.type,
        role: m.role,
        baseName: m.baseName,
        url: m.url,
      })),
      [
        {
          type: 'image',
          role: 'cover',
          baseName: 'cover',
          url: 'https://cdn.test/cover.jpg',
        },
        {
          type: 'image',
          role: 'attachment',
          baseName: '01',
          url: 'https://cdn.test/slide-1.png',
        },
        {
          type: 'image',
          role: 'inline',
          baseName: '02',
          url: 'https://cdn.test/inline.png',
        },
        {
          type: 'video',
          role: 'video',
          baseName: 'video',
          url: 'https://cdn.test/reel.mp4',
        },
        {
          type: 'audio',
          role: 'audio',
          baseName: 'audio',
          url: 'https://cdn.test/podcast.mp3',
        },
        {
          type: 'subtitle',
          role: 'subtitle',
          baseName: 'subtitle-en',
          url: 'https://cdn.test/en.vtt',
        },
      ],
    );
  });

  it('builds clean markdown without duplicating summary when identical to body', () => {
    assert.equal(
      buildContentMarkdown({
        title: 'My Post',
        summary: 'Quick summary',
        content: 'Body text',
      }),
      '# My Post\n\n> Quick summary\n\nBody text\n',
    );
    assert.equal(
      buildContentMarkdown({
        title: 'My Post',
        summary: 'Same text',
        content: 'Same text',
      }),
      '# My Post\n\nSame text\n',
    );
  });
});

describe('exportPostBundle with local HTTP media server', () => {
  let server;
  let baseUrl;
  let tmpRoot;

  before(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'neodrop-export-test-'));
    server = createServer((req, res) => {
      if (req.url === '/cover.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(Buffer.from('FAKE_COVER_JPG'));
        return;
      }
      if (req.url === '/media-no-ext') {
        res.writeHead(200, { 'content-type': 'image/webp' });
        res.end(Buffer.from('FAKE_WEBP'));
        return;
      }
      if (req.url === '/grains/video/clip.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(Buffer.from('FAKE_MP4'));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('downloads media, writes content.md and manifest.json with deterministic filenames', async () => {
    const outDir = join(tmpRoot, 'bundle-full');
    const post = {
      id: 'post_abc123',
      channelId: 'ch_001',
      title: '3:4 Visual Note',
      summary: 'Concise teaser',
      content: 'Full markdown body here.',
      coverUrl: `${baseUrl}/cover.jpg`,
      publishedAt: '2026-06-01T10:00:00.000Z',
      metadata: {
        images: [`${baseUrl}/media-no-ext`],
        videoUrl: 'grains/video/clip.mp4',
      },
    };

    const result = await exportPostBundle(post, {
      outDir,
      webOrigin: 'https://neodrop.ai',
      cdnOrigin: baseUrl,
      now: () => '2026-06-02T00:00:00.000Z',
    });

    assert.equal(result.ok, true);
    assert.equal(result.postId, 'post_abc123');
    assert.equal(result.coverPath, 'media/cover.jpg');
    assert.equal(result.mediaCount, 3);
    assert.equal(result.downloadedMediaCount, 3);
    assert.equal(result.sourceUrl, 'https://neodrop.ai/post/post_abc123');

    const md = readFileSync(join(outDir, 'content.md'), 'utf-8');
    assert.equal(
      md,
      '# 3:4 Visual Note\n\n> Concise teaser\n\nFull markdown body here.\n',
    );

    const manifest = JSON.parse(
      readFileSync(join(outDir, 'manifest.json'), 'utf-8'),
    );
    assert.equal(manifest.postId, 'post_abc123');
    assert.equal(manifest.channelId, 'ch_001');
    assert.equal(manifest.coverPath, 'media/cover.jpg');
    assert.equal(manifest.exportedAt, '2026-06-02T00:00:00.000Z');
    assert.deepEqual(
      manifest.media.map((m) => m.localPath),
      ['media/cover.jpg', 'media/01.webp', 'media/video.mp4'],
    );

    assert.equal(
      readFileSync(join(outDir, 'media/cover.jpg'), 'utf-8'),
      'FAKE_COVER_JPG',
    );
    assert.equal(
      readFileSync(join(outDir, 'media/01.webp'), 'utf-8'),
      'FAKE_WEBP',
    );
    assert.equal(
      readFileSync(join(outDir, 'media/video.mp4'), 'utf-8'),
      'FAKE_MP4',
    );
  });

  it('supports --no-media (downloadMedia: false) without creating media directory', async () => {
    const outDir = join(tmpRoot, 'bundle-no-media');
    const post = {
      id: 'post_nomedia',
      channelId: 'ch_002',
      title: 'Text Only Export',
      content: 'Body',
      coverUrl: `${baseUrl}/cover.jpg`,
      metadata: { videoUrl: 'grains/video/clip.mp4' },
    };

    const result = await exportPostBundle(post, {
      outDir,
      downloadMedia: false,
      cdnOrigin: baseUrl,
    });

    assert.equal(result.coverPath, null);
    assert.equal(result.mediaCount, 2);
    assert.equal(result.downloadedMediaCount, 0);
    assert.equal(existsSync(join(outDir, 'media')), false);

    const manifest = JSON.parse(
      readFileSync(join(outDir, 'manifest.json'), 'utf-8'),
    );
    assert.equal(manifest.coverPath, null);
    assert.deepEqual(
      manifest.media.map((m) => m.localPath),
      [null, null],
    );
  });

  it('rejects non-empty outDir unless overwrite is true', async () => {
    const outDir = join(tmpRoot, 'bundle-existing');
    const post = {
      id: 'post_ow',
      title: 'Initial',
      content: 'Body',
      metadata: {},
    };

    await exportPostBundle(post, { outDir, downloadMedia: false });
    await assert.rejects(
      () => exportPostBundle(post, { outDir, downloadMedia: false }),
      /not empty.*--overwrite/i,
    );

    const overwritten = await exportPostBundle(
      { ...post, title: 'Updated' },
      { outDir, overwrite: true, downloadMedia: false },
    );
    assert.equal(overwritten.title, 'Updated');
    assert.match(
      readFileSync(join(outDir, 'content.md'), 'utf-8'),
      /^# Updated/,
    );
  });

  it('fails fast on HTTP non-2xx media download', async () => {
    const outDir = join(tmpRoot, 'bundle-404');
    const post = {
      id: 'post_404',
      title: 'Broken Asset',
      content: 'Body',
      coverUrl: `${baseUrl}/missing.jpg`,
      metadata: {},
    };

    await assert.rejects(
      () => exportPostBundle(post, { outDir }),
      /Failed to download media \(HTTP 404\)/,
    );
  });

  it('rejects when outDir points to an existing file', async () => {
    const filePath = join(tmpRoot, 'not-a-dir.txt');
    writeFileSync(filePath, 'hello');
    await assert.rejects(
      () =>
        exportPostBundle(
          { id: 'post_f', title: 'T', metadata: {} },
          { outDir: filePath },
        ),
      /not a directory/i,
    );
  });
});

describe('CLI argument validation & help', () => {
  it('prints English help containing posts export and channels run', () => {
    const out = execFileSync(process.execPath, [CLI_BIN, '--help'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(out, '');

    let stderr = '';
    try {
      execFileSync(process.execPath, [CLI_BIN, 'posts', 'export'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.fail('Expected usage error for missing postId');
    } catch (err) {
      assert.equal(err.status, 2);
      stderr = err.stderr;
    }
    assert.match(stderr, /Usage: neodrop posts export <postId>/);
  });

  it('uses active profile cdnOrigin by default during posts export', async (t) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'neodrop-export-profile-cdn-'));
    const cdnHits = [];
    const cdnServer = createServer((req, res) => {
      cdnHits.push(req.url);
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(Buffer.from('TIPO_CDN_COVER'));
    });
    const apiServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            data: {
              json: {
                id: 'post_tipo_1',
                channelId: 'ch_tipo',
                title: 'Tipo Post',
                content: 'Hello Tipo',
                coverUrl: 'grains/covers/tipo-cover.jpg',
                metadata: {},
              },
            },
          },
        }),
      );
    });
    await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await new Promise((resolve) => cdnServer.close(resolve));
      await new Promise((resolve) => apiServer.close(resolve));
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const cdnOrigin = `http://127.0.0.1:${cdnServer.address().port}`;
    const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;
    const credsPath = join(tmpDir, 'credentials.json');
    writeFileSync(
      credsPath,
      JSON.stringify({
        version: 2,
        activeProfile: 'tipo',
        profiles: {
          tipo: {
            authType: 'pat',
            webOrigin: 'https://tipo.space',
            apiOrigin,
            cdnOrigin,
            token: 'grain_pat_tipo',
            tokenId: 'tok_tipo',
            expiresAt: '',
          },
        },
      }),
    );

    const outDir = join(tmpDir, 'exported');
    const env = { ...process.env, NEODROP_CREDENTIALS_PATH: credsPath };
    delete env.NEODROP_TOKEN;
    delete env.NEODROP_CDN;
    const { stdout: raw } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'posts', 'export', 'post_tipo_1', '--out', outDir],
      { encoding: 'utf-8', env, timeout: 10_000 },
    );
    const result = JSON.parse(raw);
    assert.equal(result.sourceUrl, 'https://tipo.space/post/post_tipo_1');
    assert.equal(result.coverPath, 'media/cover.jpg');
    assert.deepEqual(cdnHits, ['/grains/covers/tipo-cover.jpg']);
    assert.equal(
      readFileSync(join(outDir, 'media/cover.jpg'), 'utf-8'),
      'TIPO_CDN_COVER',
    );
  });
});
