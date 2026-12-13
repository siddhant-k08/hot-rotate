import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, maskSecret } from './lib/env.mjs';
import { createOneClawClient, registerOneClawExitCounter } from './lib/1claw.mjs';
import { color, formatTime, printBanner } from './lib/ui.mjs';

const STATE_FILE = path.resolve(process.cwd(), '.rotation-state.json');

function parseArgs(argv) {
  const args = {
    noGrace: false,
    init: false,
    graceOverride: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--no-grace') {
      args.noGrace = true;
    } else if (token === '--init') {
      args.init = true;
    } else if (token === '--grace' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        console.error(color.red(`Invalid --grace value: "${argv[i + 1]}"`));
        process.exit(1);
      }
      args.graceOverride = parsed;
      i += 1;
    } else if (token === '--help' || token === '-h') {
      console.log('Usage: node rotate.mjs [--init] [--no-grace] [--grace <seconds>]');
      process.exit(0);
    } else {
      console.error(color.red(`Unknown flag: ${token}`));
      console.log('Usage: node rotate.mjs [--init] [--no-grace] [--grace <seconds>]');
      process.exit(1);
    }
  }

  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkUpstreamHealth(upstreamBaseUrl) {
  let res;
  try {
    res = await fetch(`${upstreamBaseUrl}/health`);
  } catch (err) {
    throw new Error(
      `Upstream mock unreachable at ${upstreamBaseUrl} (${err.message}). Start it first with: npm run mock`
    );
  }
  if (!res.ok) {
    throw new Error(`Upstream mock health check failed with HTTP ${res.status}`);
  }
}

async function registerUpstreamKey(upstreamBaseUrl, key) {
  const res = await fetch(`${upstreamBaseUrl}/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Failed to register key at upstream mock (${res.status})`);
  }
  return data;
}

async function revokeUpstreamKey(upstreamBaseUrl, key) {
  const res = await fetch(`${upstreamBaseUrl}/keys`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Failed to revoke old key at upstream mock (${res.status})`);
  }
  return data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = getConfig({ requireOneClaw: true });
  const graceSeconds = args.noGrace
    ? 0
    : args.graceOverride !== null
      ? args.graceOverride
      : config.graceSeconds;

  const modeLabel = args.init
    ? 'Initial Key Bootstrap (--init)'
    : args.noGrace
      ? 'Key Rotation (BAD MODE: --no-grace, 0s)'
      : `Key Rotation (Graceful: ${graceSeconds}s)`;

  printBanner(modeLabel);

  const oneclaw = createOneClawClient(config);
  registerOneClawExitCounter(oneclaw, 'rotate.mjs');

  console.log(color.dim(`[${formatTime()}] Checking upstream mock at ${config.upstreamBaseUrl}...`));
  await checkUpstreamHealth(config.upstreamBaseUrl);

  let oldKey = null;
  let oldKeyVersion = null;
  try {
    const existing = await oneclaw.getSecret();
    oldKey = existing.value;
    oldKeyVersion = existing.keyVersion;
    console.log(
      color.white(
        `[${formatTime()}] Found existing vault secret at ${config.secretPath} (keyVersion=${oldKeyVersion}, key=${maskSecret(oldKey)})`
      )
    );
  } catch (err) {
    if (err.status === 404) {
      console.log(
        color.yellow(
          `[${formatTime()}] No existing secret at ${config.secretPath} (404). Creating initial version.`
        )
      );
    } else {
      throw err;
    }
  }

  const newKey = `up_live_${crypto.randomBytes(24).toString('hex')}`;
  console.log(
    color.cyan(
      `[${formatTime()}] Step 1/3: Generated new random key (${maskSecret(newKey)})`
    )
  );

  const reg = await registerUpstreamKey(config.upstreamBaseUrl, newKey);
  console.log(
    color.cyan(
      `[${formatTime()}] Step 2/3: Registered new key at upstream mock (activeKeys=${reg.activeKeys})`
    )
  );

  const putResult = await oneclaw.putSecret(newKey);
  const rotatedAtMs = Date.now();
  const rotatedAtIso = new Date(rotatedAtMs).toISOString();

  console.log(
    color.teal(
      `[${formatTime()}] Step 3/3: Wrote new key to 1Claw vault at ${config.secretPath} (keyVersion=${putResult.keyVersion})`
    )
  );

  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify(
      {
        rotatedAtMs,
        rotatedAtIso,
        fromVersion: oldKeyVersion,
        toVersion: putResult.keyVersion,
        mode: args.noGrace ? 'no-grace' : args.init ? 'init' : 'grace',
        graceSeconds,
      },
      null,
      2
    )
  );

  if (!oldKey || args.init) {
    if (oldKey && args.init) {
      console.log(
        color.yellow(
          `[${formatTime()}] --init specified: skipping revocation of previous key (${maskSecret(oldKey)}).`
        )
      );
    } else {
      console.log(color.green(`[${formatTime()}] Initial secret bootstrapped successfully.`));
    }
    return;
  }

  if (oldKey === newKey) {
    return;
  }

  if (graceSeconds === 0) {
    console.log(
      color.red(
        `[${formatTime()}] --no-grace active: revoking old key (${maskSecret(oldKey)}) IMMEDIATELY!`
      )
    );
    const rev = await revokeUpstreamKey(config.upstreamBaseUrl, oldKey);
    console.log(
      color.red(
        `[${formatTime()}] Old key revoked (activeKeys=${rev.activeKeys}). Expect 401/502 errors until api.mjs cache expires.`
      )
    );
    return;
  }

  console.log(
    color.yellow(
      `[${formatTime()}] Waiting ${graceSeconds}s grace period before revoking old key (${maskSecret(oldKey)})...`
    )
  );

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    console.log(
      color.red(
        `\n[${formatTime()}] Interrupted during grace period. Old key (${maskSecret(oldKey)}) was NOT revoked.`
      )
    );
    process.exit(130);
  };
  process.on('SIGINT', onAbort);
  process.on('SIGTERM', onAbort);

  let remaining = graceSeconds;
  while (remaining > 0 && !aborted) {
    const step = remaining > 15 ? 15 : remaining > 5 ? 5 : remaining;
    await sleep(step * 1000);
    remaining -= step;
    if (remaining > 0) {
      console.log(color.dim(`[${formatTime()}] Grace window: ${remaining}s remaining...`));
    }
  }

  process.off('SIGINT', onAbort);
  process.off('SIGTERM', onAbort);

  const rev = await revokeUpstreamKey(config.upstreamBaseUrl, oldKey);
  console.log(
    color.green(
      `[${formatTime()}] Old key (${maskSecret(oldKey)}) revoked after ${graceSeconds}s grace period (activeKeys=${rev.activeKeys}).`
    )
  );
}

main().catch((err) => {
  console.error(color.red(`[${formatTime()}] Rotation failed: ${err.message}`));
  process.exit(1);
});
