// Fail before oclif discovers commands and reports the same import error for each one.
// Earlier Node 26 releases expose Temporal but cannot add years in non-ISO calendars.
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 26 || (major === 26 && minor < 5) || typeof globalThis.Temporal?.ZonedDateTime !== 'function') {
  console.error('rrulenet requires Node.js 26.5.0 or later with native Temporal enabled.')
  process.exit(1)
}
