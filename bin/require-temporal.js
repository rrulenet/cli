// Fail before oclif discovers commands and reports the same import error for each one.
if (typeof globalThis.Temporal?.ZonedDateTime !== 'function') {
  console.error('rrulenet requires Node.js 26 or later with native Temporal enabled.')
  process.exit(1)
}
