# Migrate local schedules

## Upgrade from CLI 0.3.0 to 0.3.1

No database migration or schedule adoption is required. Node.js 26.5.0 or
later with native Temporal remains required.

The updated recurrence engine fixes how RSCALE rules combine selectors.
For example, a Hebrew rule with `BYMONTHDAY=1,2,3;BYDAY=TU` now selects
only Tuesdays among the first three days of the month. Upgrading leaves
stored next occurrences unchanged. Before restarting a local runner, use
`simulate` with the original start and time zone and compare the results
with `local get <id>` for affected schedules.

## Upgrade from CLI 0.2.0 to 0.3.0

Use Node.js 26.5.0 or later with native Temporal enabled, including for any
background service running the CLI. Earlier Node 26 releases lack calendar
arithmetic required by some RSCALE rules. Existing `temporalVersion: 2` calendar
and elapsed schedules remain readable without adoption or a schema change.
Local timestamps still require whole milliseconds.

With `@rrulenet/recurrence` 0.3.x, monthly and yearly Hebrew, Chinese and
Indian rules honor explicit hour, minute and second selectors. Review
affected schedules with `simulate` and compare the results with the stored
next occurrence before restarting a runner.

New cron imports align `dtstart` to a whole minute for five fields or a
whole second for six fields. Existing schedules keep their stored start.

## Adopt legacy schedules from before CLI 0.2.0

Existing rows without native JSON cannot execute or resume automatically.
Before upgrading an existing store, stop every runner and service and take a
consistent backup of the data directory, including SQLite WAL state. The first
local command may update the schema. Downgrading the package alone is not a
rollback: restore the stopped pre-upgrade store as well. `local list --json`
is a summary, not a lossless backup.

Before adoption, inspect each schedule with the new CLI:

```bash
rrulenet local list --json
rrulenet local get <id> --json
```

- Confirm `source_kind` is `legacy` and `recurrence` is `null`. An `invalid`
  native definition requires repair or restoration, not adoption.
- Review the original `rrule`, `dtstart`, `timezone`, command, finite bounds
  (`COUNT` or `UNTIL`), and any interrupted execution or pending retry.
- Choose the intended calendar clock or fixed elapsed duration explicitly.
  Compare expected occurrences around relevant DST transitions before deciding.

Choose exactly one adoption command:

```bash
rrulenet local resume <id> --adopt-calendar
# Or, for a reviewed fixed-duration intention:
rrulenet local resume <id> --adopt-elapsed PT1M
```

Adoption preserves the ID, original start, command, and historical outcomes.
It atomically records the old row and chosen definition, recomputes the next
future occurrence, and clears pending retries without replaying missed work.
An interrupted run is recorded as abandoned; recovery will not skip the newly
computed occurrence. Elapsed adoption accepts simple `FREQ` rules with optional
`INTERVAL`, `COUNT` or `UNTIL`; it preserves finite bounds and refuses filters
that a duration cannot represent. Supply the intended duration explicitly.

After adoption, inspect the same ID again:

```bash
rrulenet local get <id> --json
```

- Confirm `source_kind` is `calendar` or `elapsed` as chosen, `temporal_error`
  is `null`, and `recurrence.temporalVersion` is `2`. Check the `rule` or
  `elapsed` entry, including the selected duration and preserved finite bounds.
- Compare ID, `dtstart`, timezone, command, and historical outcomes against
  `adoptions[0].original`. Check that the adoption kind and recorded native
  definition match the chosen interpretation.
- Verify `retry_count` is `0`, `next_retry_at` is `null`, and `next_occurrence`
  is recomputed strictly after adoption time, or is `null` for an exhausted
  schedule. An interrupted legacy run is marked failed/abandoned; its original
  state remains in the adoption record.

Restart the runner only after reviewing these results. Adoption flags cannot
reinterpret an already adopted schedule. For a rehearsal, use a fresh
`RRULENET_DATA_DIR`, create fixtures with CLI 0.1.4, then switch to the new CLI
for inspection and adoption; do not reuse the old CLI on the migrated store.

Local list JSON adds `dtstart`, `source_kind`, `recurrence`, and `temporal_error`.
`source_kind` is `calendar`, `elapsed`, `legacy`, or `invalid`; use the native
definition rather than parsing the compatibility `rrule` field. `local get`
also retains the raw JSON, execution state, and adoption records, including the
original definition. These inspection commands do not replace a SQLite backup.
The schema upgrade is additive and versioned; opening an old store never
silently adopts its schedules.

The runner skips legacy or invalid due/interrupted rows, reports each once per
invocation on stderr, and continues migrated jobs. Its JSON summary counts
these rows in `skipped`, and the process exits with code 1 when any were skipped.
Ordinary resume also clears pending retries because it computes a new future
occurrence; recover interrupted migrated rows with `local run` first.
These flags apply to local schedules and simulation. Hosted definitions and
migration remain part of rrule.net's separate implementation.

See the [README](./README.md) for installation, duration notation, and everyday usage.
