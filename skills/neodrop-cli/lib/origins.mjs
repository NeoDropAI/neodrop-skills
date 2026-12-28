// Deployment domain registry mapping product web origins to backend API and CDN origins.
//
// Registered production domains:
//   - neodrop.ai / www.neodrop.ai  -> api.neodrop.ai  + storage.neodrop.ai (profile: "default")
//   - tipo.space / www.tipo.space  -> api.tipo.space  + cdn.tipo.space     (profile: "tipo")
// Local dev:
//   - localhost:4001 / 127.0.0.1:4001 -> same host :3001 + storage.neodrop.ai
// Self-hosted:
//   - Defaults apiOrigin to the webOrigin (assuming /trpc/* reverse proxy) and falls back
//     to NEODROP_CDN or storage.neodrop.ai unless overridden via --api / --cdn.

export const DEFAULT_WEB_ORIGIN = 'https://neodrop.ai';
export const DEFAULT_CDN_ORIGIN = 'https://storage.neodrop.ai';

export const DOMAIN_REGISTRY = Object.freeze([
  Object.freeze({
    hosts: Object.freeze(['neodrop.ai', 'www.neodrop.ai']),
    canonicalWebOrigin: 'https://neodrop.ai',
    apiOrigin: 'https://api.neodrop.ai',
    cdnOrigin: 'https://storage.neodrop.ai',
    defaultProfile: 'default',
  }),
  Object.freeze({
    hosts: Object.freeze(['tipo.space', 'www.tipo.space']),
    canonicalWebOrigin: 'https://tipo.space',
    apiOrigin: 'https://api.tipo.space',
    cdnOrigin: 'https://cdn.tipo.space',
    defaultProfile: 'tipo',
  }),
]);

function stripTrailingSlashes(value) {
  return String(value || '').replace(/\/+$/, '');
}

function findRegistryEntry(hostname) {
  const host = String(hostname || '').toLowerCase();
  return DOMAIN_REGISTRY.find((entry) => entry.hosts.includes(host)) || null;
}

function sanitizeProfileFromHost(hostname, port) {
  const raw = port ? `${hostname}-${port}` : hostname;
  const cleaned = String(raw || 'default')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'default';
}

export function inferOrigins(webOrigin) {
  const cleaned = stripTrailingSlashes(webOrigin || DEFAULT_WEB_ORIGIN);
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return {
      webOrigin: cleaned,
      apiOrigin: cleaned,
      cdnOrigin: stripTrailingSlashes(
        process.env.NEODROP_CDN || DEFAULT_CDN_ORIGIN,
      ),
      defaultProfile: 'default',
    };
  }

  const origin = stripTrailingSlashes(parsed.origin);
  const host = (parsed.hostname || '').toLowerCase();
  const port = parsed.port;
  const scheme = parsed.protocol.replace(/:$/, '');

  const entry = findRegistryEntry(host);
  if (entry) {
    const apiHost = new URL(entry.apiOrigin).host;
    const cdnHost = new URL(entry.cdnOrigin).host;
    return {
      webOrigin: origin,
      apiOrigin: `${scheme}://${apiHost}`,
      cdnOrigin: `${scheme}://${cdnHost}`,
      defaultProfile: entry.defaultProfile,
    };
  }

  // Local dev: localhost:4001 / 127.0.0.1:4001 -> same host :3001
  if ((host === 'localhost' || host === '127.0.0.1') && port === '4001') {
    return {
      webOrigin: origin,
      apiOrigin: `${scheme}://${host}:3001`,
      cdnOrigin: stripTrailingSlashes(
        process.env.NEODROP_CDN || DEFAULT_CDN_ORIGIN,
      ),
      defaultProfile: 'local',
    };
  }

  // Self-host fallback: assume backend is reverse-proxied under webOrigin.
  return {
    webOrigin: origin,
    apiOrigin: origin,
    cdnOrigin: stripTrailingSlashes(
      process.env.NEODROP_CDN || DEFAULT_CDN_ORIGIN,
    ),
    defaultProfile: sanitizeProfileFromHost(host, port),
  };
}

export function inferApiOrigin(webOrigin) {
  return inferOrigins(webOrigin).apiOrigin;
}

export function inferCdnOrigin(webOrigin) {
  return inferOrigins(webOrigin).cdnOrigin;
}

export function inferDefaultProfile(webOrigin) {
  return inferOrigins(webOrigin).defaultProfile;
}
