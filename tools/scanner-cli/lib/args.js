// Minimal, dependency-free CLI flag parser. Works identically on Windows
// PowerShell, cmd.exe, and POSIX shells since it only depends on argv
// tokens already split by the shell — no shell-specific quoting rules.
//
// Supports:
//   --flag value   -> { flag: "value" }
//   --flag         -> { flag: true }        (no next token, or next token is itself a flag)

'use strict';

function parseArgs(argv) {
  const result = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;

    const key = token.slice(2);
    const next = argv[i + 1];

    if (next === undefined || next.startsWith('--')) {
      result[key] = true;
    } else {
      result[key] = next;
      i += 1;
    }
  }

  return result;
}

function parseBooleanFlag(value, defaultValue) {
  if (value === undefined) return defaultValue;
  if (value === true) return true;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return true;
}

module.exports = { parseArgs, parseBooleanFlag };
