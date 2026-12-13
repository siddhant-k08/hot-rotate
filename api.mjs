import express from 'express';
import { getConfig, maskSecret } from './lib/env.mjs';
import { createOneClawClient, registerOneClawExitCounter } from './lib/1claw.mjs';
import { color, formatTime, printBanner } from './lib/ui.mjs';

const config = getConfig({ requireOneClaw: true });
const oneclaw = createOneClawClient(config);
registerOneClawExitCounter(oneclaw, 'api.mjs');

const app = express();
let lastKnownKeyVersion = 'none';

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    secretPath: config.secretPath,
    cacheTtlMs: config.cacheTtlMs,
    cacheAgeMs: oneclaw.getCacheAgeMs(),
    lastKnownKeyVersion,
    oneclawStats: oneclaw.getStats(),
  });
});

app.get('/quote', async (_req, res) => {
  let secret;
  try {
    secret = await oneclaw.getSecret();
    lastKnownKeyVersion = secret.keyVersion;
  } catch (err) {
    console.error(color.red(`[${formatTime()}] 1Claw fetch error: ${err.message}`));
    return res.status(503).json({
      ok: false,
      keyVersion: lastKnownKeyVersion,
      error: err.message,
    });
  }

  try {
    const upstreamRes = await fetch(config.upstreamUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secret.value}`,
      },
    });

    let upstreamBody = null;
    try {
      upstreamBody = await upstreamRes.json();
    } catch {
      upstreamBody = null;
    }

    if (!upstreamRes.ok) {
      console.log(
        color.red(
          `[${formatTime()}] 502 UPSTREAM_ERR status=${upstreamRes.status} keyVersion=${secret.keyVersion} cached=${secret.cached}`
        )
      );
      return res.status(502).json({
        ok: false,
        keyVersion: secret.keyVersion,
        upstreamStatus: upstreamRes.status,
        error: upstreamBody?.error || `Upstream returned ${upstreamRes.status}`,
      });
    }

    const cacheLabel = secret.cached ? 'cache-hit' : 'vault-refresh';
    console.log(
      color.green(
        `[${formatTime()}] 200 OK keyVersion=${secret.keyVersion} (${cacheLabel})`
      )
    );

    return res.json({
      ok: true,
      keyVersion: secret.keyVersion,
      quote: upstreamBody,
    });
  } catch (err) {
    console.error(
      color.red(
        `[${formatTime()}] 503 UPSTREAM_DOWN keyVersion=${secret.keyVersion} error=${err.message}`
      )
    );
    return res.status(503).json({
      ok: false,
      keyVersion: secret.keyVersion,
      error: `Upstream request failed: ${err.message}`,
    });
  }
});

const server = app.listen(config.port, '127.0.0.1', () => {
  printBanner('Express API Server (GET /quote)');
  console.log(color.white(`Listening on http://127.0.0.1:${config.port}`));
  console.log(color.dim(`Upstream URL : ${config.upstreamUrl}`));
  console.log(color.dim(`Vault ID     : ${config.vaultId}`));
  console.log(color.dim(`Agent ID     : ${config.oneclawAgentId}`));
  console.log(color.dim(`API Key      : ${maskSecret(config.oneclawApiKey)}`));
  console.log(color.dim(`Secret Path  : ${config.secretPath}`));
  console.log(color.dim(`Cache TTL    : ${config.cacheTtlMs / 1000}s\n`));
});

function shutdown() {
  console.log(color.dim('\nShutting down api.mjs...'));
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
