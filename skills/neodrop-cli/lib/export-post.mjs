// Export a Neodrop post into a local multimodal asset bundle:
//   <outDir>/content.md
//   <outDir>/manifest.json
//   <outDir>/media/{cover.<ext>, 01.<ext>, video.<ext>, audio.<ext>, ...}

import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { USER_AGENT } from './api.mjs';
import { postUrl } from './web-urls.mjs';

export const DEFAULT_CDN_ORIGIN =
  process.env.NEODROP_CDN || 'https://storage.neodrop.ai';

const MEDIA_TIMEOUT_MS = 60_000;

const CONTENT_TYPE_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'text/vtt': '.vtt',
  'application/x-subrip': '.srt',
};

const DEFAULT_EXT_BY_TYPE = {
  image: '.jpg',
  video: '.mp4',
  audio: '.mp3',
  subtitle: '.vtt',
};

export function sanitizeSlug(value, fallback = 'item') {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export function defaultExportDir(postId, cwd = process.cwd()) {
  return resolve(cwd, `neodrop-export-${sanitizeSlug(postId, 'post')}`);
}

export function validateOutDir(outDir, { overwrite = false } = {}) {
  if (!outDir || typeof outDir !== 'string' || outDir.includes('\0')) {
    throw new Error('Invalid output directory path.');
  }
  const absDir = resolve(outDir);
  if (existsSync(absDir)) {
    const st = statSync(absDir);
    if (!st.isDirectory()) {
      throw new Error(`Output path exists and is not a directory: ${absDir}`);
    }
    if (!overwrite && readdirSync(absDir).length > 0) {
      throw new Error(
        `Output directory is not empty: ${absDir}. Pass --overwrite or choose a different --out directory.`,
      );
    }
  }
  return absDir;
}

export function resolveMediaUrl(rawUri, cdnOrigin = DEFAULT_CDN_ORIGIN) {
  if (typeof rawUri !== 'string') return null;
  const trimmed = rawUri.trim();
  if (!trimmed) return null;

  // Skip leaked unrooted container paths that cannot be fetched remotely.
  if (trimmed.startsWith('home/grain/') || trimmed.startsWith('/home/grain/')) {
    return null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).toString();
    } catch {
      return null;
    }
  }

  const normalized = trimmed.replace(/^oss:\/\//i, '').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').includes('..')) {
    return null;
  }
  return `${cdnOrigin.replace(/\/+$/, '')}/${normalized}`;
}

export function extFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const rawExt = extname(pathname).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(rawExt)) {
      return rawExt;
    }
  } catch {
    return '';
  }
  return '';
}

export function extFromContentType(contentType) {
  if (!contentType) return '';
  const mime = String(contentType).split(';')[0].trim().toLowerCase();
  return CONTENT_TYPE_EXT[mime] || '';
}

function extractInlineMarkdownImages(markdown) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const urls = [];
  const regex = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
  for (const match of markdown.matchAll(regex)) {
    urls.push(match[1]);
  }
  return urls;
}

/**
 * Collect unique downloadable media descriptors from a grain.getById response.
 */
export function collectPostMedia(post, cdnOrigin = DEFAULT_CDN_ORIGIN) {
  const items = [];
  const seen = new Set();
  const metadata =
    post.metadata &&
    typeof post.metadata === 'object' &&
    !Array.isArray(post.metadata)
      ? post.metadata
      : {};

  const pushItem = (rawUri, type, baseName, role = null) => {
    const url = resolveMediaUrl(rawUri, cdnOrigin);
    if (!url || seen.has(url)) return false;
    seen.add(url);
    items.push({ type, role, baseName, url });
    return true;
  };

  pushItem(post.coverUrl, 'image', 'cover', 'cover');

  let imageIndex = 1;
  if (Array.isArray(metadata.images)) {
    for (const img of metadata.images) {
      const idx = String(imageIndex).padStart(2, '0');
      if (
        pushItem(
          typeof img === 'string' ? img : null,
          'image',
          idx,
          'attachment',
        )
      ) {
        imageIndex += 1;
      }
    }
  }

  for (const inlineUri of extractInlineMarkdownImages(post.content)) {
    const idx = String(imageIndex).padStart(2, '0');
    if (pushItem(inlineUri, 'image', idx, 'inline')) {
      imageIndex += 1;
    }
  }

  pushItem(metadata.videoUrl, 'video', 'video', 'video');
  pushItem(metadata.audioUrl, 'audio', 'audio', 'audio');

  if (Array.isArray(metadata.subtitles)) {
    metadata.subtitles.forEach((track, i) => {
      if (!track || typeof track !== 'object') return;
      const lang = sanitizeSlug(track.lang || String(i + 1), String(i + 1));
      pushItem(track.url, 'subtitle', `subtitle-${lang}`, 'subtitle');
    });
  }

  return items;
}

export function buildContentMarkdown({ title, summary, content }) {
  const parts = [];
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
  const cleanContent = typeof content === 'string' ? content.trim() : '';

  if (cleanTitle) {
    parts.push(`# ${cleanTitle}`);
  }
  if (cleanSummary && cleanSummary !== cleanContent) {
    parts.push(`> ${cleanSummary.replace(/\r?\n/g, '\n> ')}`);
  }
  if (cleanContent) {
    parts.push(cleanContent);
  }

  return parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
}

async function downloadFile(url, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Failed to download media (HTTP ${res.status}): ${url}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get('content-type') || '';
  return { bytes, contentType };
}

/**
 * Export a fetched post object to disk and return the manifest & output summary.
 */
export async function exportPostBundle(
  post,
  {
    outDir,
    overwrite = false,
    downloadMedia = true,
    webOrigin = 'https://neodrop.ai',
    cdnOrigin = DEFAULT_CDN_ORIGIN,
    fetchImpl = fetch,
    now = () => new Date().toISOString(),
  } = {},
) {
  const postId = post.id;
  if (!postId) {
    throw new Error('Post payload is missing required field: id');
  }

  const targetDir = validateOutDir(outDir || defaultExportDir(postId), {
    overwrite,
  });
  mkdirSync(targetDir, { recursive: true });

  const mediaDescriptors = collectPostMedia(post, cdnOrigin);
  const mediaDir = join(targetDir, 'media');
  if (downloadMedia && mediaDescriptors.length > 0) {
    mkdirSync(mediaDir, { recursive: true });
  }

  const media = [];
  let coverPath = null;

  for (const item of mediaDescriptors) {
    let localPath = null;
    if (downloadMedia) {
      const { bytes, contentType } = await downloadFile(item.url, fetchImpl);
      const ext =
        extFromUrl(item.url) ||
        extFromContentType(contentType) ||
        DEFAULT_EXT_BY_TYPE[item.type] ||
        '';
      const fileName = `${item.baseName}${ext}`;
      writeFileSync(join(mediaDir, fileName), bytes);
      localPath = `media/${fileName}`;
      if (item.role === 'cover') {
        coverPath = localPath;
      }
    }
    media.push({
      type: item.type,
      role: item.role,
      url: item.url,
      localPath,
    });
  }

  const title = typeof post.title === 'string' ? post.title : '';
  const summary = typeof post.summary === 'string' ? post.summary : null;
  const contentMarkdown = typeof post.content === 'string' ? post.content : '';
  const channelId = post.channelId ?? post.channel?.id ?? null;
  const sourceUrl = postUrl(webOrigin, postId);
  const exportedAt = now();

  const contentFile = join(targetDir, 'content.md');
  writeFileSync(
    contentFile,
    buildContentMarkdown({ title, summary, content: contentMarkdown }),
    'utf-8',
  );

  const manifest = {
    postId,
    channelId,
    title,
    summary,
    contentMarkdown,
    coverPath,
    media,
    sourceUrl,
    publishedAt: post.publishedAt ?? null,
    exportedAt,
  };

  const manifestFile = join(targetDir, 'manifest.json');
  writeFileSync(
    manifestFile,
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf-8',
  );

  return {
    ok: true,
    postId,
    channelId,
    title,
    outDir: targetDir,
    contentPath: contentFile,
    manifestPath: manifestFile,
    coverPath,
    mediaCount: media.length,
    downloadedMediaCount: media.filter((m) => m.localPath !== null).length,
    media,
    sourceUrl,
    exportedAt,
  };
}
