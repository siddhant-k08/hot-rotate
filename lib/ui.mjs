/**
 * Terminal ANSI color helpers and the 1Claw ASCII banner.
 */

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RED = '\x1b[91m';
const WHITE = '\x1b[97m';
const GREEN = '\x1b[92m';
const YELLOW = '\x1b[93m';
const CYAN = '\x1b[96m';
const TEAL = '\x1b[38;5;44m';

export const color = {
  red: (s) => `${RED}${s}${RESET}`,
  white: (s) => `${WHITE}${s}${RESET}`,
  green: (s) => `${GREEN}${s}${RESET}`,
  yellow: (s) => `${YELLOW}${s}${RESET}`,
  cyan: (s) => `${CYAN}${s}${RESET}`,
  teal: (s) => `${TEAL}${s}${RESET}`,
  dim: (s) => `${DIM}${s}${RESET}`,
  bold: (s) => `${BOLD}${s}${RESET}`,
};

/**
 * Print the ASCII 1Claw banner with a red "1" and white "Claw".
 * @param {string} subtitle
 */
export function printBanner(subtitle) {
  const lines = [
    ['   __  ', '  ______ __                 '],
    ['  /  | ', ' / ____// /____ _ _      __ '],
    [' /_  | ', '/ /    / // __ `/| | /| / /'],
    ['  / /  ', '/ /___ / // /_/ / | |/ |/ / '],
    [' /_/   ', '\\____//_/ \\__,_/  |__/|__/  '],
  ];

  console.log('');
  for (const [onePart, clawPart] of lines) {
    console.log(`${BOLD}${RED}${onePart}${WHITE}${clawPart}${RESET}`);
  }
  console.log(`${DIM}hot-rotate: ${subtitle}${RESET}`);
  console.log('');
}

/**
 * Format current local time as HH:MM:SS.
 * @param {Date} [date]
 * @returns {string}
 */
export function formatTime(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}
