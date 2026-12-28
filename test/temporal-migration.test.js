import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {Recurrence} from '@rrulenet/recurrence';
import {createElapsed, createRule, normalizeDateInput} from '../dist/rrule-utils.js';
import {
  openLocalStore, addLocalSchedule, getLocalSchedule, listLocalAdoptions, inspectLocalRecurrence,
  updateLocalStatus, recoverInterruptedRuns, failLocalScheduleRun, completeLocalScheduleRun,
} from '../dist/local-store.js';

const input = {name: 'Reviewed schedule', rrule: 'FREQ=HOURLY', timezone: 'Europe/Paris',
  dtstart: '2026-10-24T23:10:00.000Z', command: 'echo reviewed'};

function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'rrulenet-migration-'));
  const original = process.env.RRULENET_DATA_DIR;
  process.env.RRULENET_DATA_DIR = dir;
  const db = openLocalStore();
  try { return run(db, dir); }
  finally {
    db.close();
    if (original === undefined) delete process.env.RRULENET_DATA_DIR;
    else process.env.RRULENET_DATA_DIR = original;
    rmSync(dir, {recursive: true, force: true});
  }
}

function legacy(db, overrides = {}) {
  const row = addLocalSchedule(db, {...input, ...overrides});
  db.prepare('UPDATE local_schedules SET recurrence_json = NULL WHERE id = ?').run(row.id);
  return getLocalSchedule(db, row.id);
}

function cli(dir, args) {
  return spawnSync(process.execPath, ['./bin/run.js', ...args], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: {...process.env, RRULENET_DATA_DIR: dir, NODE_OPTIONS: '--disable-warning=ExperimentalWarning'},
  });
}

for (const [calendar, dates] of [
  ['HEBREW', ['2027-10-02', '2028-09-21', '2029-09-10']],
  ['CHINESE', ['2027-02-06', '2028-01-26', '2029-02-13']],
  ['INDIAN', ['2027-03-22', '2028-03-21', '2029-03-22']],
]) {
  test(`simulate applies the selected time across years with RSCALE=${calendar}`, () => withStore((_db, dir) => {
    const rule = `FREQ=YEARLY;RSCALE=${calendar};BYMONTH=1;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0;BYSECOND=0;COUNT=3`;
    const result = cli(dir, ['simulate', rule, '--dtstart', '20261228T112328Z', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).occurrences, dates.map(date => date + 'T09:00:00.000Z'));
  }));
}

test('CLI 0.2.0 calendar and elapsed rows resume across a fold without adoption', () => withStore(db => {
  // Persist the original definitions independently of the current serializer.
  const start = '2026-10-24T23:30:00Z';
  const tzid = 'Europe/Paris';
  const fixtures = [
    ['FREQ=HOURLY;COUNT=4', {
      temporalVersion: 2, kind: 'input', start: '2026-10-25T01:30:00+02:00[Europe/Paris]', tzid,
      include: [{rule: {freq: 'HOURLY', start, tzid, interval: 1, count: 4}}], exclude: [],
    }, '2026-10-25T02:30:00.000Z'],
    ['elapsed PT1H', {
      temporalVersion: 2, kind: 'input', start: null, tzid,
      include: [{elapsed: {start, every: 'PT3600S', tzid}}], exclude: [],
    }, '2026-10-25T01:30:00.000Z'],
  ];
  for (const [rrule, definition, expected] of fixtures) {
    const row = addLocalSchedule(db, {...input, dtstart: start});
    const json = JSON.stringify(definition);
    db.prepare('UPDATE local_schedules SET rrule = ?, recurrence_json = ? WHERE id = ?').run(rrule, json, row.id);
    const stored = getLocalSchedule(db, row.id);
    assert.equal(inspectLocalRecurrence(stored).temporal_error, null);
    completeLocalScheduleRun(db, stored, '2026-10-25T00:30:00Z');
    const updated = getLocalSchedule(db, row.id);
    assert.equal(updated.next_occurrence, expected);
    assert.equal(updated.recurrence_json, json);
    assert.deepEqual(listLocalAdoptions(db, row.id), []);
  }
}));

test('versioned additive schema migration preserves legacy rows and is repeatable', () => withStore((db) => {
  const row = legacy(db);
  db.exec('DROP TABLE local_schedule_adoptions; ALTER TABLE local_schedules DROP COLUMN recurrence_json; PRAGMA user_version = 0');
  const before = {...db.prepare('SELECT * FROM local_schedules').get()};
  const upgraded = openLocalStore();
  try {
    const {recurrence_json, ...after} = getLocalSchedule(upgraded, row.id);
    assert.equal(recurrence_json, null);
    assert.deepEqual(after, before);
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(listLocalAdoptions(upgraded, row.id), []);
    const reopened = openLocalStore();
    reopened.close();
  } finally { upgraded.close(); }
}));

test('a future local schema is refused before creating or changing tables', () => withStore(db => {
  db.exec('PRAGMA user_version = 99');
  const before = db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
  assert.throws(() => openLocalStore(), /requires a newer CLI/);
  assert.deepEqual(db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all(), before);
}));

test('calendar adoption clears obsolete retries while preserving identity and historical outcomes', () => withStore(db => {
  const row = legacy(db);
  db.prepare(`UPDATE local_schedules SET status = 'paused', execution_status = 'failed', retry_count = 3,
    next_retry_at = '2099-01-01T00:00:00.000Z', last_run_error = 'Old failure',
    last_success_at = '2026-01-01T00:00:00.000Z', last_failure_at = '2026-02-01T00:00:00.000Z' WHERE id = ?`).run(row.id);
  const original = getLocalSchedule(db, row.id);
  updateLocalStatus(db, row.id, 'active', {kind: 'calendar'});
  const adopted = getLocalSchedule(db, row.id);
  for (const key of ['id', 'dtstart', 'timezone', 'command', 'rrule', 'name', 'created_at', 'last_success_at', 'last_failure_at', 'last_run_error']) {
    assert.equal(adopted[key], original[key], key);
  }
  assert.equal(adopted.retry_count, 0);
  assert.equal(adopted.next_retry_at, null);
  assert.equal(adopted.execution_status, 'failed');
  assert.equal(adopted.status, 'active');
  assert.equal(inspectLocalRecurrence(adopted).source_kind, 'calendar');
  const [audit] = listLocalAdoptions(db, row.id);
  assert.equal(audit.kind, 'calendar');
  assert.deepEqual(audit.original, {...original});
  assert.deepEqual(audit.recurrence, JSON.parse(adopted.recurrence_json));
}));

test('elapsed adoption preserves the original instant, COUNT and UNTIL bounds without changing IDs', () => withStore(db => {
  for (const rrule of ['FREQ=HOURLY;COUNT=4', 'FREQ=HOURLY;UNTIL=20261025T021000Z']) {
    const row = legacy(db, {rrule});
    updateLocalStatus(db, row.id, 'active', {kind: 'elapsed', every: 'PT1H'});
    const adopted = getLocalSchedule(db, row.id);
    assert.equal(adopted.id, row.id);
    assert.equal(adopted.dtstart, row.dtstart);
    assert.equal(adopted.rrule, rrule);
    const json = JSON.parse(adopted.recurrence_json);
    const source = json.include[0].elapsed;
    assert.equal(source.start, '2026-10-24T23:10:00Z');
    if (rrule.includes('COUNT')) assert.equal(source.count, 4);
    else assert.equal(source.until, '2026-10-25T02:10:00Z');
    assert.deepEqual(Recurrence.fromJSON(json).take(5).map(v => v.toInstant().toString()), [
      '2026-10-24T23:10:00Z', '2026-10-25T00:10:00Z', '2026-10-25T01:10:00Z', '2026-10-25T02:10:00Z',
    ]);
    assert.equal(listLocalAdoptions(db, row.id)[0].kind, 'elapsed');
  }
}));

test('interrupted adoption records the uncertain run and does not skip the newly computed occurrence', () => withStore(db => {
  const row = legacy(db);
  db.prepare(`UPDATE local_schedules SET execution_status = 'running', last_run_started_at = ?, next_occurrence = ? WHERE id = ?`)
    .run('2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', row.id);
  assert.throws(() => updateLocalStatus(db, row.id, 'active'), /requires temporal adoption/);
  updateLocalStatus(db, row.id, 'active', {kind: 'elapsed', every: 'PT1H'});
  const adopted = getLocalSchedule(db, row.id);
  assert.equal(adopted.execution_status, 'failed');
  assert.match(adopted.last_run_error, /Interrupted run abandoned/);
  assert.equal(listLocalAdoptions(db, row.id)[0].original.execution_status, 'running');
  assert.equal(recoverInterruptedRuns(db, new Date().toISOString()), 0);
  assert.equal(getLocalSchedule(db, row.id).next_occurrence, adopted.next_occurrence);
}));

test('failed validation and failed audit writes leave the complete legacy row unchanged', () => withStore(db => {
  const row = legacy(db);
  const before = getLocalSchedule(db, row.id);
  assert.throws(() => updateLocalStatus(db, row.id, 'active', {kind: 'elapsed', every: 'P1D'}), /Cannot adopt/);
  assert.deepEqual(getLocalSchedule(db, row.id), before);
  assert.deepEqual(listLocalAdoptions(db, row.id), []);
  db.exec("CREATE TRIGGER reject_adoption BEFORE INSERT ON local_schedule_adoptions BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  assert.throws(() => updateLocalStatus(db, row.id, 'active', {kind: 'calendar'}), /audit unavailable/);
  assert.deepEqual(getLocalSchedule(db, row.id), before);
  assert.deepEqual(listLocalAdoptions(db, row.id), []);
  db.exec("DROP TRIGGER reject_adoption; CREATE TRIGGER reject_definition BEFORE UPDATE OF recurrence_json ON local_schedules BEGIN SELECT RAISE(ABORT, 'definition unavailable'); END");
  assert.throws(() => updateLocalStatus(db, row.id, 'active', {kind: 'calendar'}), /definition unavailable/);
  assert.deepEqual(getLocalSchedule(db, row.id), before);
  assert.deepEqual(listLocalAdoptions(db, row.id), []);
}));

test('adoption refuses filtered rules, live runner locks, and reinterpreting an already adopted row', () => withStore(db => {
  const filtered = legacy(db, {rrule: 'FREQ=HOURLY;BYMINUTE=10'});
  assert.throws(() => updateLocalStatus(db, filtered.id, 'active', {kind: 'elapsed', every: 'PT1H'}), /filtered rules/);
  assert.deepEqual(getLocalSchedule(db, filtered.id), filtered);
  const row = legacy(db);
  db.prepare("INSERT INTO runner_locks VALUES ('local-runner', 'runner', ?, ?)").run(new Date(Date.now() + 60000).toISOString(), new Date().toISOString());
  assert.throws(() => updateLocalStatus(db, row.id, 'active', {kind: 'calendar'}), /Stop the local runner/);
  assert.deepEqual(getLocalSchedule(db, row.id), row);
  db.exec('DELETE FROM runner_locks');
  updateLocalStatus(db, row.id, 'active', {kind: 'calendar'});
  const adopted = getLocalSchedule(db, row.id);
  assert.throws(() => updateLocalStatus(db, row.id, 'active', {kind: 'elapsed', every: 'PT1H'}), /only to legacy schedules/);
  assert.deepEqual(getLocalSchedule(db, row.id), adopted);
  assert.equal(listLocalAdoptions(db, row.id).length, 1);
}));

test('pause, resume, retries, completion and crash recovery retain the elapsed grid', () => withStore(db => {
  const recurrence = createElapsed('PT30M', input.dtstart, input.timezone).toJSON();
  const row = addLocalSchedule(db, {...input, rrule: 'elapsed PT30M', recurrence});
  failLocalScheduleRun(db, row, '2026-10-25T01:15:00.000Z', 'Earlier failure', 1, 1000);
  updateLocalStatus(db, row.id, 'paused');
  assert.equal(getLocalSchedule(db, row.id).next_occurrence, null);
  updateLocalStatus(db, row.id, 'active');
  assert.equal(getLocalSchedule(db, row.id).retry_count, 0);
  assert.equal(getLocalSchedule(db, row.id).next_retry_at, null);
  assert.equal(getLocalSchedule(db, row.id).last_run_error, 'Earlier failure');
  assert.equal(getLocalSchedule(db, row.id).recurrence_json, row.recurrence_json);
  db.prepare('UPDATE local_schedules SET next_occurrence = ? WHERE id = ?').run('2026-10-25T01:10:00.000Z', row.id);
  const due = getLocalSchedule(db, row.id);
  assert.equal(failLocalScheduleRun(db, due, '2026-10-25T01:15:00.000Z', 'failed', 1, 1000).willRetry, true);
  assert.equal(getLocalSchedule(db, row.id).next_occurrence, due.next_occurrence);
  assert.equal(failLocalScheduleRun(db, due, '2026-10-25T01:45:00.000Z', 'failed', 1, 1000).willRetry, false);
  assert.equal(getLocalSchedule(db, row.id).next_occurrence, '2026-10-25T02:10:00.000Z');
  completeLocalScheduleRun(db, due, '2026-10-25T02:15:00.000Z');
  assert.equal(getLocalSchedule(db, row.id).next_occurrence, '2026-10-25T02:40:00.000Z');
  db.prepare("UPDATE local_schedules SET execution_status = 'running' WHERE id = ?").run(row.id);
  assert.equal(recoverInterruptedRuns(db, '2026-10-25T02:45:00.000Z'), 1);
  assert.equal(getLocalSchedule(db, row.id).next_occurrence, '2026-10-25T03:10:00.000Z');
  assert.equal(getLocalSchedule(db, row.id).recurrence_json, row.recurrence_json);
}));

test('mixed-store runner executes migrated jobs and reports legacy/invalid rows once across cycles', () => withStore((db, dir) => {
  const marker = join(dir, 'executed.txt');
  const good = addLocalSchedule(db, {...input, command: `printf migrated > "${marker}"`});
  const old = legacy(db, {command: 'exit 99'});
  const invalid = addLocalSchedule(db, {...input, command: 'exit 99'});
  db.prepare('UPDATE local_schedules SET recurrence_json = ? WHERE id = ?').run('{broken', invalid.id);
  const interrupted = addLocalSchedule(db, input);
  db.exec("UPDATE local_schedules SET next_occurrence = '2000-01-01T00:00:00.000Z'");
  db.prepare("UPDATE local_schedules SET execution_status = 'running' WHERE id IN (?, ?)").run(old.id, interrupted.id);
  db.prepare('UPDATE local_schedules SET next_occurrence = ? WHERE id = ?').run(new Date(Date.now() + 3600000).toISOString(), interrupted.id);
  const result = cli(dir, ['local', 'run', '--json', '--interval-ms', '0', '--max-cycles', '2']);
  assert.equal(result.status, 1, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.recovered, 1);
  assert.equal(summary.skipped, 2);
  assert.equal(result.stderr.trim().split('\n').length, 2);
  assert.match(result.stderr, /requires temporal adoption/);
  assert.match(result.stderr, /Invalid local recurrence/);
  assert.equal(readFileSync(marker, 'utf8'), 'migrated');
  assert.equal(getLocalSchedule(db, old.id).execution_status, 'running');
  assert.equal(getLocalSchedule(db, invalid.id).execution_status, null);
  assert.equal(getLocalSchedule(db, good.id).execution_status, 'success');
}));

test('local get and lists expose native definitions, original anchors, adoption records and corrupt raw JSON', () => withStore((db, dir) => {
  const row = legacy(db);
  const before = cli(dir, ['local', 'get', row.id.slice(0, 12), '--json']);
  assert.equal(before.status, 0, before.stderr);
  assert.equal(JSON.parse(before.stdout).source_kind, 'legacy');
  const adopted = cli(dir, ['local', 'resume', row.id, '--adopt-elapsed', 'PT30M', '--json']);
  assert.equal(adopted.status, 0, adopted.stderr);
  const result = cli(dir, ['local', 'get', row.id, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.source_kind, 'elapsed');
  assert.equal(payload.dtstart, row.dtstart);
  assert.equal(payload.recurrence.include[0].elapsed.every, 'PT1800S');
  assert.equal(payload.adoptions[0].original.rrule, row.rrule);
  const listed = JSON.parse(cli(dir, ['local', 'list', '--json']).stdout)[0];
  assert.deepEqual(listed.recurrence, payload.recurrence);
  assert.equal(listed.dtstart, row.dtstart);
  assert.equal(listed.source_kind, 'elapsed');
  assert.match(cli(dir, ['local', 'list']).stdout, /elapsed PT1800S/);
  const combined = JSON.parse(cli(dir, ['list', '--origin', 'local', '--json']).stdout)[0];
  assert.deepEqual(combined.recurrence, payload.recurrence);
  db.prepare('UPDATE local_schedules SET recurrence_json = ? WHERE id = ?').run('{corrupt', row.id);
  const corrupt = JSON.parse(cli(dir, ['local', 'get', row.id, '--json']).stdout);
  assert.equal(corrupt.recurrence_json, '{corrupt');
  assert.equal(corrupt.source_kind, 'invalid');
  assert.equal(corrupt.adoptions.length, 1);
  assert.match(cli(dir, ['local', 'list']).stdout, /invalid/);
}));

test('resume flags are exclusive; invalid usage leaves the legacy definition untouched', () => withStore((db, dir) => {
  const row = legacy(db);
  const result = cli(dir, ['local', 'resume', row.id, '--adopt-calendar', '--adopt-elapsed', 'PT1H']);
  assert.equal(result.status, 2);
  assert.deepEqual(getLocalSchedule(db, row.id), row);
  assert.equal(cli(dir, ['local', 'get', 'missing']).status, 2);
}));

test('spring gap uses the previous offset, then resumes nominal time; elapsed cadence stays fixed', () => {
  const start = '2026-03-28T01:30:00Z';
  assert.deepEqual(createRule('FREQ=DAILY;COUNT=3', start, 'Europe/Paris').take(3).map(v => v.toInstant().toString()),
    ['2026-03-28T01:30:00Z', '2026-03-29T01:30:00Z', '2026-03-30T00:30:00Z']);
  assert.deepEqual(createElapsed('PT24H', start, 'Europe/Paris').take(3).map(v => v.toInstant().toString()),
    ['2026-03-28T01:30:00Z', '2026-03-29T01:30:00Z', '2026-03-30T01:30:00Z']);
  assert.deepEqual(createRule('FREQ=HOURLY;COUNT=4', '2026-03-29T00:30:00Z', 'Europe/Paris').take(4).map(v => v.toInstant().toString()),
    ['2026-03-29T00:30:00Z', '2026-03-29T01:30:00Z', '2026-03-29T02:30:00Z', '2026-03-29T03:30:00Z']);
});

test('extended local timestamps honor the requested zone and retain the millisecond boundary', () => {
  assert.equal(normalizeDateInput('2026-10-25T02:30:00.123', 'Europe/Paris'), '2026-10-25T00:30:00.123Z');
  assert.throws(() => normalizeDateInput('2026-10-25T02:30:00.123456', 'Europe/Paris'), /whole milliseconds/);
});

test('expired finite adoption does not restart a new COUNT window', () => withStore(db => {
  const row = legacy(db, {rrule: 'FREQ=HOURLY;COUNT=2', dtstart: '2000-01-01T00:00:00.000Z'});
  updateLocalStatus(db, row.id, 'active', {kind: 'elapsed', every: 'PT1H'});
  const adopted = getLocalSchedule(db, row.id);
  assert.equal(adopted.next_occurrence, null);
  assert.equal(JSON.parse(adopted.recurrence_json).include[0].elapsed.count, 2);
}));
