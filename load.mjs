import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './lib/env.mjs';
import { color, formatTime, printBanner } from './lib/ui.mjs';

const STATE_FILE = path.resolve(process.cwd(), '.rotation-state.json');

function parseArgs(argv) {
  const args = { count: null, durationSec: null };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--count' && argv[i + 1]) {
      args.count = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (token === '--duration' && argv[i + 1]) {
      args.durationSec = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (token === '--help' || token === '-h') {
      console.log('Usage: node load.mjs [--count <n>] [--duration <seconds>]');
      process.exit(0);
    } else {
      console.error(color.red(`Unknown flag: ${token}`));
      console.log('Usage: node load.mjs [--count <n>] [--duration <seconds>]');
      process.exit(1);
    }
  }

  return args;
}

function readRotationState(sinceMs) {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (typeof parsed?.rotatedAtMs === 'number' && parsed.rotatedAtMs >= sinceMs) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = getConfig({ requireOneClaw: false });
  const startedAtMs = Date.now();

  printBanner(`Load Generator (${config.apiUrl} every ${config.loadIntervalMs / 1000}s)`);
  console.log(color.dim('Press Ctrl+C to stop and print the rotation summary.\n'));

  let totalRequests = 0;
  let failures = 0;
  let firstFailureMs = null;
  let lastFailureMs = null;
  let lastKeyVersion = null;
  let changedAtMs = null;
  let changedFrom = null;
  let changedTo = null;
  let stopped = false;
  let timer = null;

  function printSummary() {
    const rotationState = readRotationState(startedAtMs);

    console.log('');
    console.log(color.bold(color.white('=== Load Summary ===')));
    console.log(`Total requests      : ${color.white(String(totalRequests))}`);
    console.log(
      `Failures            : ${failures === 0 ? color.green('0 (zero failed requests)') : color.red(String(failures))}`
    );

    if (failures > 0 && firstFailureMs && lastFailureMs) {
      const windowSec = ((lastFailureMs - firstFailureMs) / 1000).toFixed(1);
      console.log(
        color.red(
          `Failure window      : ${formatTime(new Date(firstFailureMs))} to ${formatTime(new Date(lastFailureMs))} (${windowSec}s)`
        )
      );
    }

    if (rotationState) {
      const rotTimeStr = formatTime(new Date(rotationState.rotatedAtMs));
      console.log(
        `Rotation time       : ${color.cyan(`${rotTimeStr} (${rotationState.rotatedAtIso}, mode=${rotationState.mode})`)}`
      );
    } else if (changedAtMs) {
      console.log(
        `Rotation time       : ${color.yellow('Not recorded locally (rotate.mjs state not found)')}`
      );
    } else {
      console.log(`Rotation time       : ${color.dim('No rotation occurred during this run')}`);
    }

    if (changedAtMs && rotationState) {
      const pickupSec = ((changedAtMs - rotationState.rotatedAtMs) / 1000).toFixed(1);
      console.log(
        `Time to pick up key : ${color.teal(`${pickupSec}s (${changedFrom} -> ${changedTo})`)}`
      );
    } else if (changedAtMs) {
      console.log(
        `Key version changed : ${color.teal(`${changedFrom} -> ${changedTo} at ${formatTime(new Date(changedAtMs))}`)}`
      );
    } else {
      console.log(`Time to pick up key : ${color.dim('N/A (keyVersion did not change)')}`);
    }
    console.log('');
  }

  function stopAndExit(code = 0) {
    if (stopped) {
      return;
    }
    stopped = true;
    if (timer) {
      clearInterval(timer);
    }
    printSummary();
    process.exit(code);
  }

  process.on('SIGINT', () => stopAndExit(0));
  process.on('SIGTERM', () => stopAndExit(0));

  async function sendOne() {
    if (stopped) {
      return;
    }

    totalRequests += 1;
    const reqNum = totalRequests;
    const ts = formatTime();

    try {
      const res = await fetch(config.apiUrl);
      const data = await res.json().catch(() => null);
      const keyVersion = data?.keyVersion || 'unknown';
      const ok = res.ok && data?.ok === true;

      if (!ok) {
        failures += 1;
        const nowMs = Date.now();
        if (!firstFailureMs) {
          firstFailureMs = nowMs;
        }
        lastFailureMs = nowMs;

        const errMsg = data?.error ? ` - ${data.error}` : '';
        console.log(
          color.red(
            `[${ts}] status=${res.status} keyVersion=${keyVersion} (req #${reqNum})${errMsg}`
          )
        );
      } else if (lastKeyVersion !== null && keyVersion !== lastKeyVersion) {
        changedAtMs = Date.now();
        changedFrom = lastKeyVersion;
        changedTo = keyVersion;
        console.log(
          color.teal(
            color.bold(
              `[${ts}] status=${res.status} keyVersion=${keyVersion} (req #${reqNum}) *** KEY VERSION CHANGED: ${changedFrom} -> ${changedTo} ***`
            )
          )
        );
      } else {
        console.log(
          color.green(
            `[${ts}] status=${res.status} keyVersion=${keyVersion} (req #${reqNum})`
          )
        );
      }

      if (keyVersion !== 'unknown' && keyVersion !== 'none' && keyVersion !== 'unavailable') {
        lastKeyVersion = keyVersion;
      }
    } catch (err) {
      failures += 1;
      const nowMs = Date.now();
      if (!firstFailureMs) {
        firstFailureMs = nowMs;
      }
      lastFailureMs = nowMs;
      console.log(
        color.red(
          `[${ts}] status=ERR keyVersion=${lastKeyVersion || 'none'} (req #${reqNum}) - ${err.message}`
        )
      );
    }

    if (args.count !== null && totalRequests >= args.count) {
      stopAndExit(0);
    }
    if (
      args.durationSec !== null &&
      Date.now() - startedAtMs >= args.durationSec * 1000
    ) {
      stopAndExit(0);
    }
  }

  await sendOne();
  if (!stopped) {
    timer = setInterval(sendOne, config.loadIntervalMs);
  }
}

main().catch((err) => {
  console.error(color.red(`load.mjs failed: ${err.message}`));
  process.exit(1);
});
