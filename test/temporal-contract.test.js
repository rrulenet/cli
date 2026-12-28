import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Recurrence } from '@rrulenet/recurrence';
import { createElapsed, createRule, parseISOToZonedDateTime } from '../dist/rrule-utils.js';
import { openLocalStore, addLocalSchedule, listDueLocalSchedules, updateLocalStatus, completeLocalScheduleRun } from '../dist/local-store.js';

test('the launcher reports missing native Temporal once before command discovery', () => {
  const result = spawnSync(process.execPath, [
    '--import=data:text/javascript,delete%20globalThis.Temporal', './bin/run.js', 'simulate', 'FREQ=DAILY',
  ], {cwd: new URL('..', import.meta.url), encoding: 'utf8'});
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr.trim(), /^rrulenet requires Node\.js 26\.5\.0 or later with native Temporal enabled\.$/);
});

test('native parsing preserves a second fold start while the calendar advances to the next slot', () => {
  const zone = 'Europe/Paris';
  const instant = '2026-10-25T01:30:00.123Z';
  const values = [
    parseISOToZonedDateTime('2026-10-25T02:30:00.123+01:00[Europe/Paris]', zone),
    parseISOToZonedDateTime('20261025T013000.123Z', zone),
    createElapsed('PT1H', instant, zone).first(),
  ];
  for (const value of values) {
    assert(value instanceof Temporal.ZonedDateTime);
    assert.equal(value.timeZoneId, zone);
    assert.equal(value.toInstant().toString(), instant);
  }
  // The calendar's first 02:30 precedes the requested start, so the first eligible slot is 03:30.
  const first = createRule('FREQ=HOURLY;COUNT=1', instant, zone).first();
  assert(first instanceof Temporal.ZonedDateTime);
  assert.equal(first.toString(), '2026-10-25T03:30:00.123+01:00[Europe/Paris]');
});

test('CLI calendar and elapsed helpers distinguish the autumn transition', () => {
  const start = '2026-10-24T23:30:00Z';
  const local = createRule('FREQ=HOURLY;COUNT=4', start, 'Europe/Paris');
  const elapsed = createElapsed('PT1H', start, 'Europe/Paris');
  assert.equal(local.after(new Date('2026-10-25T00:30:00Z'), false).toInstant().toString(), '2026-10-25T02:30:00Z');
  assert.equal(elapsed.after(new Date('2026-10-25T00:30:00Z'), false).toInstant().toString(), '2026-10-25T01:30:00Z');
});

test('CLI SQLite preserves elapsed JSON and advances on its original grid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rrulenet-temporal-'));
  const original = process.env.RRULENET_DATA_DIR;
  process.env.RRULENET_DATA_DIR = dir;
  const db = openLocalStore();
  try {
    const recurrence = createElapsed('PT30M', '2026-10-24T23:10:00Z', 'Europe/Paris');
    const row = addLocalSchedule(db, {name: 'Elapsed', rrule: 'elapsed PT30M', timezone: 'Europe/Paris',
      dtstart: '2026-10-24T23:10:00Z', command: 'echo test', recurrence: recurrence.toJSON()});
    const json = JSON.parse(row.recurrence_json);
    assert.equal(json.temporalVersion, 2);
    assert.equal(json.include[0].elapsed.start, '2026-10-24T23:10:00Z');
    completeLocalScheduleRun(db, row, '2026-10-25T01:45:00Z');
    assert.equal(db.prepare('SELECT next_occurrence FROM local_schedules WHERE id = ?').get(row.id).next_occurrence, '2026-10-25T02:10:00.000Z');
    assert.equal(Recurrence.fromJSON(json).after(new Date('2026-10-25T00:40:00Z'), false).toInstant().toString(), '2026-10-25T01:10:00Z');
  } finally {
    db.close();
    if (original === undefined) delete process.env.RRULENET_DATA_DIR; else process.env.RRULENET_DATA_DIR = original;
    rmSync(dir, {recursive: true, force: true});
  }
});

test('legacy local rows cannot deliver or resume before explicit calendar adoption', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rrulenet-legacy-'));
  const original = process.env.RRULENET_DATA_DIR;
  process.env.RRULENET_DATA_DIR = dir;
  const db = openLocalStore();
  try {
    const row = addLocalSchedule(db, {name: 'Legacy', rrule: 'FREQ=HOURLY', timezone: 'Europe/Paris',
      dtstart: '2026-10-24T23:30:00Z', command: 'echo must-not-run'});
    db.prepare('UPDATE local_schedules SET recurrence_json = NULL, next_occurrence = ? WHERE id = ?').run('2000-01-01T00:00:00Z', row.id);
    const blocked = [];
    assert.deepEqual(listDueLocalSchedules(db, '2099-01-01T00:00:00Z', (id, message) => blocked.push({id, message})), []);
    assert.equal(blocked[0].id, row.id);
    assert.match(blocked[0].message, /requires temporal adoption/);
    assert.throws(() => updateLocalStatus(db, row.id, 'active'), /requires temporal adoption/);
    assert.equal(updateLocalStatus(db, row.id, 'active', {kind: 'calendar'}), true);
    const json = JSON.parse(db.prepare('SELECT recurrence_json FROM local_schedules WHERE id = ?').get(row.id).recurrence_json);
    assert.equal(json.temporalVersion, 2);
    assert.equal(Recurrence.fromJSON(json).after(new Date('2026-10-25T00:30:00Z'), false).toInstant().toString(), '2026-10-25T02:30:00Z');
  } finally {
    db.close();
    if (original === undefined) delete process.env.RRULENET_DATA_DIR; else process.env.RRULENET_DATA_DIR = original;
    rmSync(dir, {recursive: true, force: true});
  }
});

test('simulate accepts an explicit elapsed duration and preserves both fold instants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rrulenet-elapsed-command-'));
  try {
    const result = spawnSync(process.execPath, ['./bin/run.js', 'simulate', '--elapsed', 'PT1H', '--timezone', 'Europe/Paris',
      '--dtstart', '2026-10-24T23:30:00Z', '--count', '4', '--json'], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8',
      env: {...process.env, RRULENET_DATA_DIR: dir, NODE_OPTIONS: '--disable-warning=ExperimentalWarning'},
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).occurrences, [
      '2026-10-24T23:30:00.000Z', '2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z', '2026-10-25T02:30:00.000Z',
    ]);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('local add persists explicit elapsed input and rejects ambiguous intentions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rrulenet-add-elapsed-'));
  const run = args => spawnSync(process.execPath, ['./bin/run.js', ...args], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: {...process.env, RRULENET_DATA_DIR: dir, NODE_OPTIONS: '--disable-warning=ExperimentalWarning'},
  });
  try {
    const result = run(['local', 'add', '--elapsed', 'PT30M', '--dtstart', '2026-10-24T23:30:00Z', '--json', '--', 'echo', 'test']);
    assert.equal(result.status, 0, result.stderr);
    const schedule = JSON.parse(result.stdout);
    assert.equal(schedule.command, 'echo test');
    assert.equal(schedule.recurrence.temporalVersion, 2);
    assert.equal(schedule.recurrence.include[0].elapsed.every, 'PT1800S');
    const ambiguous = run(['local', 'add', 'FREQ=HOURLY', '--elapsed', 'PT1H', '--', 'echo', 'test']);
    assert.equal(ambiguous.status, 2);
    assert.match(ambiguous.stderr, /either an RRule argument or --elapsed/);
    const invalid = run(['simulate', '--elapsed', 'P1D']);
    assert.equal(invalid.status, 2);
    const precise = run(['simulate', '--elapsed', 'PT1S', '--dtstart', '2026-10-24T23:30:00.123456789Z']);
    assert.equal(precise.status, 2);
    assert.match(precise.stderr, /whole milliseconds/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
