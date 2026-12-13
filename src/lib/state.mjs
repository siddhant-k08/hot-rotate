import fs from 'node:fs';
import path from 'node:path';

export const STATE_FILE = path.resolve(process.cwd(), '.rotation-state.json');

/**
 * Persist non-secret rotation metadata for load.mjs latency reporting.
 * @param {object} state
 */
export function writeRotationState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/**
 * Read the most recent rotation metadata recorded at or after sinceMs.
 * @param {number} sinceMs
 * @returns {object | null}
 */
export function readRotationState(sinceMs) {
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
