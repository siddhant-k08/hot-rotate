import { createHash } from 'node:crypto';
import { color } from './ui.mjs';

const MIN_POLL_INTERVAL_MS = 60_000;
const JWT_REFRESH_BUFFER_MS = 60_000;

/**
 * Derive a non-secret keyVersion identifier from the vault version or key hash.
 * Never returns or reveals the secret itself.
 * @param {string} secretValue
 * @param {number | string | null | undefined} version
 * @returns {string}
 */
export function deriveKeyVersion(secretValue, version) {
  if (version !== undefined && version !== null && `${version}`.trim() !== '') {
    return `v${version}`;
  }
  const digest = createHash('sha256').update(secretValue).digest('hex');
  return `h-${digest.slice(-4)}`;
}

/**
 * Create a 1Claw REST API client with in-memory JWT caching, >=60s secret caching,
 * and an accurate request counter for free-tier awareness.
 *
 * Uses documented 1Claw REST endpoints:
 * - POST /v1/auth/agent-token
 * - GET  /v1/vaults/{vault_id}/secrets/{path}
 * - PUT  /v1/vaults/{vault_id}/secrets/{path}
 */
export function createOneClawClient(config) {
  const stats = {
    auth: 0,
    read: 0,
    write: 0,
    total: 0,
  };

  let cachedJwt = null;
  let jwtExpiresAtMs = 0;

  let cachedSecret = null;
  let lastSecretFetchMs = 0;
  let inFlightRead = null;

  const encodedPath = config.secretPath
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const secretUrl = `${config.oneclawBaseUrl}/v1/vaults/${encodeURIComponent(config.vaultId)}/secrets/${encodedPath}`;

  /**
   * Exchange agent credentials for a short-lived JWT and cache it in memory.
   * @param {boolean} [force]
   * @returns {Promise<string>}
   */
  async function getJwt(force = false) {
    const now = Date.now();
    if (!force && cachedJwt && now < jwtExpiresAtMs - JWT_REFRESH_BUFFER_MS) {
      return cachedJwt;
    }

    stats.auth += 1;
    stats.total += 1;

    const res = await fetch(`${config.oneclawBaseUrl}/v1/auth/agent-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: config.oneclawAgentId,
        api_key: config.oneclawApiKey,
      }),
    });

    const data = await safeJson(res);
    if (!res.ok || !data?.access_token) {
      const msg = data?.error || data?.message || `HTTP ${res.status}`;
      throw new Error(`1Claw auth failed (${res.status}): ${msg}`);
    }

    const expiresInSec = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
    cachedJwt = data.access_token;
    jwtExpiresAtMs = Date.now() + expiresInSec * 1000;
    return cachedJwt;
  }

  /**
   * Execute an authenticated request against 1Claw, refreshing an expired JWT at most once.
   */
  async function authedFetch(url, init, statKey) {
    let token = await getJwt(false);
    stats[statKey] += 1;
    stats.total += 1;

    let res = await fetch(url, {
      ...init,
      headers: {
        ...(init.headers || {}),
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 401) {
      cachedJwt = null;
      token = await getJwt(true);
      stats[statKey] += 1;
      stats.total += 1;
      res = await fetch(url, {
        ...init,
        headers: {
          ...(init.headers || {}),
          Authorization: `Bearer ${token}`,
        },
      });
    }

    return res;
  }

  /**
   * Fetch the upstream secret from 1Claw, cached in memory for at least 60 seconds.
   * Never polls 1Claw faster than 60s.
   */
  async function getSecret() {
    const now = Date.now();
    const effectiveTtl = Math.max(config.cacheTtlMs, MIN_POLL_INTERVAL_MS);

    if (cachedSecret && now - lastSecretFetchMs < effectiveTtl) {
      return {
        ...cachedSecret,
        cached: true,
        cacheAgeMs: now - lastSecretFetchMs,
      };
    }

    if (inFlightRead) {
      return inFlightRead;
    }

    inFlightRead = (async () => {
      const res = await authedFetch(secretUrl, { method: 'GET' }, 'read');
      const data = await safeJson(res);

      if (!res.ok) {
        const err = new Error(formatOneClawError('read', res.status, data, config.secretPath));
        err.status = res.status;
        throw err;
      }

      const payload = data?.data ?? data;
      const value = payload?.value ?? payload?.decrypted_value ?? payload?.decrypted;
      if (!value || typeof value !== 'string') {
        throw new Error('1Claw secret response did not include a string secret value.');
      }

      const version = payload?.version ?? null;
      const keyVersion = deriveKeyVersion(value, version);

      lastSecretFetchMs = Date.now();
      cachedSecret = { value, version, keyVersion };

      return {
        ...cachedSecret,
        cached: false,
        cacheAgeMs: 0,
      };
    })();

    try {
      return await inFlightRead;
    } finally {
      inFlightRead = null;
    }
  }

  /**
   * Write a new version of the upstream secret at the same path via PUT.
   * @param {string} newValue
   */
  async function putSecret(newValue) {
    const res = await authedFetch(
      secretUrl,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'api_key',
          value: newValue,
        }),
      },
      'write'
    );

    const data = await safeJson(res);
    if (!res.ok) {
      const err = new Error(formatOneClawError('write', res.status, data, config.secretPath));
      err.status = res.status;
      throw err;
    }

    const payload = data?.data ?? data;
    const version = payload?.version ?? null;
    const keyVersion = deriveKeyVersion(newValue, version);

    lastSecretFetchMs = Date.now();
    cachedSecret = { value: newValue, version, keyVersion };

    return { version, keyVersion };
  }

  function getStats() {
    return { ...stats };
  }

  function getCacheAgeMs() {
    if (!lastSecretFetchMs) {
      return null;
    }
    return Date.now() - lastSecretFetchMs;
  }

  return {
    getSecret,
    putSecret,
    getStats,
    getCacheAgeMs,
  };
}

/**
 * Register a single exit summary printer for the 1Claw request counter.
 * @param {ReturnType<typeof createOneClawClient>} client
 * @param {string} componentName
 */
export function registerOneClawExitCounter(client, componentName) {
  let printed = false;

  const printStats = () => {
    if (printed) {
      return;
    }
    printed = true;
    const s = client.getStats();
    console.log('');
    console.log(
      color.cyan(
        `[1Claw Usage | ${componentName}] total=${s.total} (auth=${s.auth}, read=${s.read}, write=${s.write})`
      )
    );
  };

  process.on('exit', printStats);
  return printStats;
}

async function safeJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function formatOneClawError(action, status, data, secretPath) {
  const detail = data?.error || data?.message || `HTTP ${status}`;
  if (status === 403) {
    return `1Claw ${action} forbidden (403) on "${secretPath}": ${detail}. Ensure your agent policy grants ${action} access to "${secretPath}" (or use the 1Claw dashboard / Human API).`;
  }
  return `1Claw ${action} failed (${status}) on "${secretPath}": ${detail}`;
}
