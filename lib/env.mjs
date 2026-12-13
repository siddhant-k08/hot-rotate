import fs from 'node:fs';
import path from 'node:path';
import { color } from './ui.mjs';

const MIN_CACHE_TTL_MS = 60_000;

/**
 * Load variables from .env into process.env without overwriting existing env vars.
 * @param {string} [envPath]
 */
export function loadEnvFile(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) {
    return;
  }

  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();

    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

/**
 * Fail fast if any required environment variable is missing or blank.
 * @param {string[]} keys
 */
export function requireEnv(keys) {
  const missing = keys.filter((k) => !process.env[k] || !process.env[k].trim());
  if (missing.length > 0) {
    console.error(
      color.red(
        `Missing required environment variable(s): ${missing.join(', ')}`
      )
    );
    console.error(
      color.yellow(
        'Copy .env.example to .env and fill in ONECLAW_API_KEY, ONECLAW_AGENT_ID, and VAULT_ID.'
      )
    );
    process.exit(1);
  }
}

/**
 * Mask a secret value so only the last 4 characters are shown.
 * @param {string | undefined | null} value
 * @returns {string}
 */
export function maskSecret(value) {
  if (!value || typeof value !== 'string') {
    return '(empty)';
  }
  if (value.length <= 4) {
    return '****';
  }
  return `***${value.slice(-4)}`;
}

/**
 * Parse a positive integer env var with a default fallback.
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function parsePositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(color.red(`Invalid ${name}: "${raw}". Expected a positive integer.`));
    process.exit(1);
  }
  return parsed;
}

/**
 * Load and validate configuration for the hot-rotate components.
 * @param {{ requireOneClaw?: boolean }} [options]
 */
export function getConfig({ requireOneClaw = true } = {}) {
  loadEnvFile();

  if (requireOneClaw) {
    requireEnv(['ONECLAW_API_KEY', 'ONECLAW_AGENT_ID', 'VAULT_ID']);
  }

  const cacheTtlMs = parsePositiveInt('CACHE_TTL_MS', MIN_CACHE_TTL_MS);
  if (cacheTtlMs < MIN_CACHE_TTL_MS) {
    console.error(
      color.red(
        `CACHE_TTL_MS (${cacheTtlMs}) must be at least ${MIN_CACHE_TTL_MS} ms (60s) to protect the 1Claw free tier.`
      )
    );
    process.exit(1);
  }

  const port = parsePositiveInt('PORT', 4000);
  const upstreamPort = parsePositiveInt('UPSTREAM_PORT', 4001);

  return {
    oneclawBaseUrl: (process.env.ONECLAW_BASE_URL || 'https://api.1claw.co').replace(/\/+$/, ''),
    oneclawApiKey: (process.env.ONECLAW_API_KEY || '').trim(),
    oneclawAgentId: (process.env.ONECLAW_AGENT_ID || '').trim(),
    vaultId: (process.env.VAULT_ID || '').trim(),
    secretPath: (process.env.SECRET_PATH || 'api-keys/upstream').replace(/^\/+|\/+$/g, ''),
    cacheTtlMs,
    graceSeconds: parsePositiveInt('GRACE_SECONDS', 90),
    port,
    upstreamPort,
    upstreamBaseUrl: (process.env.UPSTREAM_BASE_URL || `http://127.0.0.1:${upstreamPort}`).replace(/\/+$/, ''),
    upstreamUrl: process.env.UPSTREAM_URL || `http://127.0.0.1:${upstreamPort}/quote`,
    apiUrl: process.env.API_URL || `http://127.0.0.1:${port}/quote`,
    loadIntervalMs: parsePositiveInt('LOAD_INTERVAL_MS', 2000),
  };
}
