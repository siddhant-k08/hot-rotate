import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { maskSecret } from '../src/lib/env.mjs';
import { createOneClawClient, deriveKeyVersion } from '../src/lib/1claw.mjs';
import { STATE_FILE } from '../src/lib/state.mjs';

test('maskSecret never exposes full secret values', () => {
  assert.equal(maskSecret(''), '(empty)');
  assert.equal(maskSecret('abcd'), '****');
  assert.equal(maskSecret('up_live_secret_9876'), '***9876');
});

test('deriveKeyVersion prefers vault version and falls back to 4-char hash', () => {
  assert.equal(deriveKeyVersion('secret-val', 3), 'v3');
  const hashed = deriveKeyVersion('secret-val', null);
  assert.match(hashed, /^h-[0-9a-f]{4}$/);
  assert.equal(hashed.includes('secret-val'), false);
});

test('rotate.mjs fails fast on missing env vars and CACHE_TTL_MS < 60000', () => {
  const missing = spawnSync('node', ['src/rotate.mjs'], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ONECLAW_API_KEY.*ONECLAW_AGENT_ID.*VAULT_ID/);

  const lowTtl = spawnSync('node', ['src/rotate.mjs'], {
    env: {
      PATH: process.env.PATH,
      ONECLAW_API_KEY: 'ocv_test',
      ONECLAW_AGENT_ID: 'agent-1',
      VAULT_ID: 'vault-1',
      CACHE_TTL_MS: '5000',
    },
    encoding: 'utf8',
  });
  assert.equal(lowTtl.status, 1);
  assert.match(lowTtl.stderr, /at least 60000/);
});

test('createOneClawClient caches JWT, caches secrets >= 60s, and tracks request counts', async () => {
  let authHits = 0;
  let getHits = 0;
  let putHits = 0;
  let currentVal = 'up_live_initial_1234';
  let currentVer = 1;

  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/auth/agent-token') {
        authHits += 1;
        return res.end(JSON.stringify({ access_token: 'jwt_tok_1', expires_in: 3600 }));
      }
      if (req.url === '/v1/vaults/v123/secrets/api-keys/upstream') {
        assert.equal(req.headers.authorization, 'Bearer jwt_tok_1');
        if (req.method === 'GET') {
          getHits += 1;
          return res.end(JSON.stringify({ value: currentVal, version: currentVer }));
        }
        if (req.method === 'PUT') {
          putHits += 1;
          const parsed = JSON.parse(body);
          currentVal = parsed.value;
          currentVer += 1;
          res.statusCode = 201;
          return res.end(JSON.stringify({ version: currentVer }));
        }
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const client = createOneClawClient({
      oneclawBaseUrl: `http://127.0.0.1:${port}`,
      oneclawApiKey: 'ocv_secret_key',
      oneclawAgentId: 'agent-uuid',
      vaultId: 'v123',
      secretPath: 'api-keys/upstream',
      cacheTtlMs: 60000,
    });

    const s1 = await client.getSecret();
    assert.equal(s1.keyVersion, 'v1');
    assert.equal(s1.cached, false);

    const s2 = await client.getSecret();
    assert.equal(s2.keyVersion, 'v1');
    assert.equal(s2.cached, true);
    assert.equal(getHits, 1);
    assert.equal(authHits, 1);

    const p1 = await client.putSecret('up_live_rotated_5678');
    assert.equal(p1.keyVersion, 'v2');
    assert.equal(putHits, 1);
    assert.equal(authHits, 1);

    assert.deepEqual(client.getStats(), {
      auth: 1,
      read: 1,
      write: 1,
      total: 3,
    });
  } finally {
    srv.close();
  }
});

test('end-to-end rotation: --init steady state and --no-grace failure window', async () => {
  let storedSecret = null;
  let version = 0;

  const oneclawSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/auth/agent-token') {
        return res.end(JSON.stringify({ access_token: 'jwt_e2e', expires_in: 3600 }));
      }
      if (req.url === '/v1/vaults/v1/secrets/api-keys/upstream') {
        if (req.method === 'GET') {
          if (!storedSecret) {
            res.statusCode = 404;
            return res.end(JSON.stringify({ error: 'Not found' }));
          }
          return res.end(JSON.stringify({ value: storedSecret, version }));
        }
        if (req.method === 'PUT') {
          const parsed = JSON.parse(body);
          storedSecret = parsed.value;
          version += 1;
          res.statusCode = 201;
          return res.end(JSON.stringify({ version }));
        }
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'Not found' }));
    });
  });

  await new Promise((r) => oneclawSrv.listen(0, '127.0.0.1', r));
  const ocPort = oneclawSrv.address().port;

  const env = {
    ...process.env,
    ONECLAW_API_KEY: 'ocv_e2e_test',
    ONECLAW_AGENT_ID: 'agent-e2e',
    VAULT_ID: 'v1',
    ONECLAW_BASE_URL: `http://127.0.0.1:${ocPort}`,
    PORT: '4200',
    UPSTREAM_PORT: '4201',
    UPSTREAM_BASE_URL: 'http://127.0.0.1:4201',
    UPSTREAM_URL: 'http://127.0.0.1:4201/quote',
    API_URL: 'http://127.0.0.1:4200/quote',
    CACHE_TTL_MS: '60000',
    LOAD_INTERVAL_MS: '250',
  };

  function runOnce(script, args = []) {
    return new Promise((resolve, reject) => {
      const child = spawn('node', [script, ...args], { env, encoding: 'utf8' });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.stderr.on('data', (d) => {
        err += d;
      });
      child.on('exit', (code) => resolve({ code, out, err }));
      child.on('error', reject);
    });
  }

  async function waitForHealth(url) {
    for (let i = 0; i < 30; i += 1) {
      try {
        const r = await fetch(url);
        if (r.ok) {
          return;
        }
      } catch {
        // retry until ready
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for ${url}`);
  }

  const mockProc = spawn('node', ['src/upstream-mock.mjs'], { env });
  let apiProc = null;

  try {
    await waitForHealth('http://127.0.0.1:4201/health');

    const initRes = await runOnce('src/rotate.mjs', ['--init']);
    assert.equal(initRes.code, 0, initRes.err || initRes.out);
    assert.match(initRes.out, /keyVersion=v1/);

    apiProc = spawn('node', ['src/api.mjs'], { env });
    await waitForHealth('http://127.0.0.1:4200/health');

    const load1 = await runOnce('src/load.mjs', ['--count', '3']);
    assert.equal(load1.code, 0);
    assert.match(load1.out, /Failures\s+:.*0 \(zero failed requests\)/);
    assert.match(load1.out, /keyVersion=v1/);

    const badRot = await runOnce('src/rotate.mjs', ['--no-grace']);
    assert.equal(badRot.code, 0, badRot.err || badRot.out);
    assert.match(badRot.out, /keyVersion=v2/);

    const load2 = await runOnce('src/load.mjs', ['--count', '2']);
    assert.equal(load2.code, 0);
    assert.match(load2.out, /status=502 keyVersion=v1/);
    assert.match(load2.out, /Failures\s+:.*2/);
  } finally {
    if (apiProc) {
      apiProc.kill('SIGINT');
    }
    mockProc.kill('SIGINT');
    oneclawSrv.close();
    if (fs.existsSync(STATE_FILE)) {
      fs.unlinkSync(STATE_FILE);
    }
  }
});
