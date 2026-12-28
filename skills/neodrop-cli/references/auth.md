# Login, OAuth 2.1, PAT & multi-profile credentials (auth)

## Default login: OAuth 2.1 (DCR + PKCE S256)

```bash
npx neodrop-cli login
```

Default `login` uses OAuth 2.1 with rotating refresh tokens:

1. Starts a local loopback HTTP listener on `http://127.0.0.1:<ephemeral-port>/callback`.
2. Calls Dynamic Client Registration (`POST <apiOrigin>/api/auth/oauth2/register`) as a public client (`token_endpoint_auth_method: "none"`, `grant_types: ["authorization_code", "refresh_token"]`, `scope: "neodrop:api offline_access"`).
3. Generates a PKCE S256 pair (`code_verifier` + `code_challenge`) and random `state`.
4. Opens (unless `--no-browser` or `NEODROP_NO_BROWSER=1`) and prints `<apiOrigin>/api/auth/oauth2/authorize` carrying `resource=<apiOrigin>/api`, `scope=neodrop:api offline_access`, `state`, and `code_challenge`.
5. Receives the browser redirect at `http://127.0.0.1:<port>/callback`, validates `state`, and exchanges `code` at `POST <apiOrigin>/api/auth/oauth2/token` (`application/x-www-form-urlencoded`, with `code_verifier` and `resource`).
6. Writes the profile atomically to `~/.neodrop/credentials.json` (`chmod 0600`).

### Transparent refresh & cross-process file lock

OAuth access tokens are short-lived (1 hour) and refresh tokens rotate on every refresh. Replaying an already-rotated refresh token triggers server-side token family revocation. To make concurrent agents/shells safe:

- Whenever `access_token` is within **60 seconds** of expiry, or an API call returns HTTP `401` / tRPC `UNAUTHORIZED`, the CLI acquires a cross-process lock file (`<credentialsPath>.refresh.lock`, created atomically with `O_CREAT | O_EXCL` plus stale-lock recovery).
- Inside the lock, the CLI **re-reads `~/.neodrop/credentials.json` first**. If another process already rotated the token while waiting for the lock, the CLI adopts the fresh credentials without calling `/api/auth/oauth2/token` again.
- Otherwise it calls `POST <apiOrigin>/api/auth/oauth2/token` (`grant_type=refresh_token` + `resource`), writes the rotated `access_token` and `refresh_token` atomically, releases the lock, and transparently retries the failed request once.
- If the refresh token is revoked or expired, the CLI surfaces a clear message instructing the user to run `npx neodrop-cli login`.

`npx neodrop-cli logout` revokes OAuth tokens via `POST <apiOrigin>/api/auth/oauth2/revoke` (`application/x-www-form-urlencoded`) before removing the local profile.

## Headless / remote SSH fallback: PAT session polling

```bash
npx neodrop-cli login --pat
```

When there is no local browser loopback (remote SSH boxes, cloud sandboxes, containers), pass `--pat`:

1. Calls `cliToken.startSession` to create a one-time session (valid 10 minutes) and receives a CLI-private `pollSecret` (never in the URL).
2. Prints `<webOrigin>/cli-auth?session=<sid>` to stderr.
3. User opens the URL on any device (laptop/phone), signs in, verifies `clientName`, and approves.
4. The CLI polls `cliToken.pollSession` with `{ sessionId, pollSecret }`, claims the plaintext PAT once, and saves it (`chmod 0600`).

`logout` revokes PAT credentials via `cliToken.revoke` and removes the local profile.

## Multi-profile credentials file {#multi-profile}

`~/.neodrop/credentials.json` uses schema v2 and remains **100% backward-compatible** with legacy single-account v1 files (automatically treated as profile `"default"`):

```jsonc
{
  "version": 2,
  "activeProfile": "default",
  "profiles": {
    "default": {
      "authType": "oauth",
      "webOrigin": "https://neodrop.ai",
      "apiOrigin": "https://api.neodrop.ai",
      "cdnOrigin": "https://storage.neodrop.ai",
      "clientId": "oauth_client_...",
      "accessToken": "eyJ...",
      "refreshToken": "neodrop_oauth_rt_...",
      "scope": "neodrop:api offline_access",
      "resource": "https://api.neodrop.ai/api",
      "name": "Claude Code @ host",
      "expiresAt": "2026-12-28T09:00:00.000Z",
      "createdAt": "2026-12-28T08:00:00.000Z"
    },
    "tipo": {
      "authType": "oauth",
      "webOrigin": "https://tipo.space",
      "apiOrigin": "https://api.tipo.space",
      "cdnOrigin": "https://cdn.tipo.space",
      "clientId": "oauth_client_...",
      "accessToken": "eyJ...",
      "refreshToken": "neodrop_oauth_rt_...",
      "scope": "neodrop:api offline_access",
      "resource": "https://api.tipo.space/api",
      "name": "Claude Code @ host",
      "expiresAt": "2026-12-28T09:00:00.000Z",
      "createdAt": "2026-12-28T08:00:00.000Z"
    }
  }
}
```

Profile selection precedence:

1. Global CLI flag `--profile <name>`
2. Environment variable `NEODROP_PROFILE`
3. `activeProfile` stored in `~/.neodrop/credentials.json`

Manage profiles without printing secret tokens:

```bash
npx neodrop-cli profiles list --pretty
npx neodrop-cli profiles use tipo
npx neodrop-cli --profile default whoami
npx neodrop-cli profiles remove tipo
```

## Multi-domain & self-hosting {#multi-domain-self-hosting}

The domain registry (`lib/origins.mjs`) infers `apiOrigin`, `cdnOrigin`, and default profile name from `--server` / `NEODROP_SERVER`:

| Web origin | Inferred `apiOrigin` | Inferred `cdnOrigin` | Default profile |
|---|---|---|---|
| `https://neodrop.ai`, `https://www.neodrop.ai` | `https://api.neodrop.ai` | `https://storage.neodrop.ai` | `default` |
| `https://tipo.space`, `https://www.tipo.space` | `https://api.tipo.space` | `https://cdn.tipo.space` | `tipo` |
| `http://localhost:4001`, `http://127.0.0.1:4001` | `http://<host>:3001` | `NEODROP_CDN` or `https://storage.neodrop.ai` | `local` |
| Other custom/self-hosted origin | Same as `webOrigin` | `NEODROP_CDN` or `https://storage.neodrop.ai` | Sanitized host name |

Override any inferred origin explicitly:

```bash
npx neodrop-cli --profile staging login \
  --server https://staging.example.com \
  --api https://api.staging.example.com \
  --cdn https://cdn.staging.example.com
```

`posts export` resolves its media CDN in order: `--cdn` > active profile `cdnOrigin` > `NEODROP_CDN` > domain-registry inference.

## CI / headless overrides

- Set `NEODROP_TOKEN` to supply a Bearer/PAT token directly without reading `~/.neodrop/credentials.json`. It uses `NEODROP_SERVER`, `NEODROP_API`, and `NEODROP_CDN` (with domain-registry defaults).
- Set `NEODROP_CREDENTIALS_PATH` to isolate credentials and refresh lock files per runner or workspace.
- Across machines without a browser, you can log in once locally (`login --pat` or `login`) and copy `~/.neodrop/credentials.json` over SSH (`chmod 600`), or run `login --pat` directly on the remote host.

## Security model

| Risk | Defense |
|---|---|
| OAuth authorization code interception | Mandatory PKCE S256 + single-use authorization code + loopback `127.0.0.1` callback |
| Concurrent processes replaying a rotated refresh token | Cross-process lock file (`O_CREAT \| O_EXCL`) + disk re-read before refresh |
| Cross-resource token replay (MCP vs CLI) | Strict `resource=<apiOrigin>/api` audience binding and `neodrop:api` scope |
| CLI credential escalating to admin or minting PATs | Backend strips admin role privileges on CLI sessions and rejects PAT/OAuth calls to `cliToken.approveSession` |
| Local credential exposure | Atomic write with mode `0600` (directory `0700`); `profiles list` and error logs never echo secret tokens |
