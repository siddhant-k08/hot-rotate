import express from 'express';
import { getConfig, maskSecret } from './lib/env.mjs';
import { color, formatTime, printBanner } from './lib/ui.mjs';

const config = getConfig({ requireOneClaw: false });
const app = express();
app.use(express.json());

/**
 * In-memory set of currently valid upstream API keys.
 * Never logged or returned in plaintext.
 */
const validKeys = new Set();

function extractApiKey(req) {
  const authHeader = req.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const xApiKey = req.get('x-api-key');
  return xApiKey ? xApiKey.trim() : '';
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    activeKeys: validKeys.size,
  });
});

app.get('/quote', (req, res) => {
  const key = extractApiKey(req);
  if (!key || !validKeys.has(key)) {
    console.log(
      color.red(
        `[${formatTime()}] 401 REJECTED key=${maskSecret(key)} (activeKeys=${validKeys.size})`
      )
    );
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized: invalid or revoked upstream key',
    });
  }

  const basePrice = 3200;
  const jitter = Number(((Math.random() - 0.5) * 25).toFixed(2));
  const price = Number((basePrice + jitter).toFixed(2));

  console.log(
    color.green(
      `[${formatTime()}] 200 OK       key=${maskSecret(key)} price=${price}`
    )
  );

  return res.json({
    ok: true,
    symbol: 'ETH-USD',
    price,
    ts: new Date().toISOString(),
  });
});

app.post('/keys', (req, res) => {
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (!key) {
    return res.status(400).json({ ok: false, error: 'Missing non-empty string "key"' });
  }

  validKeys.add(key);
  const hint = maskSecret(key);
  console.log(
    color.cyan(`[${formatTime()}] + ADDED KEY  key=${hint} (activeKeys=${validKeys.size})`)
  );

  return res.status(201).json({
    ok: true,
    keyHint: hint,
    activeKeys: validKeys.size,
  });
});

function handleRevoke(req, res) {
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (!key) {
    return res.status(400).json({ ok: false, error: 'Missing non-empty string "key"' });
  }

  const removed = validKeys.delete(key);
  const hint = maskSecret(key);
  console.log(
    color.yellow(
      `[${formatTime()}] - REVOKED    key=${hint} removed=${removed} (activeKeys=${validKeys.size})`
    )
  );

  return res.json({
    ok: true,
    removed,
    keyHint: hint,
    activeKeys: validKeys.size,
  });
}

app.delete('/keys', handleRevoke);
app.post('/keys/revoke', handleRevoke);

const server = app.listen(config.upstreamPort, '127.0.0.1', () => {
  printBanner('Local Upstream Mock Server (Demo Only)');
  console.log(
    color.white(`Listening on http://127.0.0.1:${config.upstreamPort}`)
  );
  console.log(
    color.dim('Endpoints: GET /quote, POST /keys, DELETE /keys, GET /health')
  );
  console.log(
    color.dim('Waiting for rotate.mjs --init (or rotate.mjs) to register an initial key...\n')
  );
});

function shutdown() {
  console.log(color.dim('\nShutting down upstream-mock...'));
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
