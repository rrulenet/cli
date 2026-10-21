import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { getDbPath } from "./config.js";
import { CliError } from "./errors.js";
import { createRule, createElapsed, normalizeDateInput } from "./rrule-utils.js";
import { Recurrence, type RecurrenceJson } from "@rrulenet/recurrence";

export type LocalScheduleStatus = "active" | "paused";
export type LocalExecutionStatus = "running" | "success" | "failed" | null;

export interface LocalScheduleInput {
  name: string | null;
  rrule: string;
  timezone: string;
  dtstart: string;
  command: string;
  recurrence?: RecurrenceJson;
}

export interface LocalScheduleRow extends LocalScheduleInput {
  id: string;
  recurrence_json: string | null;
  status: LocalScheduleStatus;
  next_occurrence: string | null;
  created_at: string;
  updated_at: string;
  execution_status: LocalExecutionStatus;
  last_run_started_at: string | null;
  last_run_finished_at: string | null;
  last_run_error: string | null;
  last_success_at: string | null;
  last_failure_at: string | null;
  retry_count: number;
  next_retry_at: string | null;
}

export type TemporalAdoption = {kind: "calendar"} | {kind: "elapsed"; every: string};
export type BlockedScheduleReporter = (id: string, message: string) => void;

export interface LocalScheduleAdoption {
  id: number;
  schedule_id: string;
  adopted_at: string;
  kind: "calendar" | "elapsed";
  original_json: string;
  recurrence_json: string;
  original: LocalScheduleRow;
  recurrence: RecurrenceJson;
}

interface LocalScheduleLookup {
  id: string;
  recurrence_json: string | null;
  rrule: string;
  dtstart: string;
  timezone: string;
  command: string;
  next_occurrence: string | null;
  last_run_started_at?: string | null;
}

export interface DueLocalSchedule extends LocalScheduleLookup {
  status: LocalScheduleStatus;
}

export interface LocalRunLock {
  owner: string;
  locked_until: string;
}

export function openLocalStore(): DatabaseSync {
  const db = new DatabaseSync(getDbPath());
  if ((db.prepare("PRAGMA user_version").get() as {user_version: number}).user_version > 1) {
    db.close();
    throw new CliError("This local store requires a newer CLI", 2);
  }
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_schedules (
      id TEXT PRIMARY KEY,
      name TEXT,
      rrule TEXT NOT NULL,
      timezone TEXT NOT NULL,
      dtstart TEXT NOT NULL,
      command TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      next_occurrence TEXT,
      execution_status TEXT,
      last_run_started_at TEXT,
      last_run_finished_at TEXT,
      last_run_error TEXT,
      last_success_at TEXT,
      last_failure_at TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_locks (
      name TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      locked_until TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureColumn(db, "local_schedules", "execution_status", "TEXT");
  ensureColumn(db, "local_schedules", "last_run_started_at", "TEXT");
  ensureColumn(db, "local_schedules", "last_run_finished_at", "TEXT");
  ensureColumn(db, "local_schedules", "last_run_error", "TEXT");
  ensureColumn(db, "local_schedules", "last_success_at", "TEXT");
  ensureColumn(db, "local_schedules", "last_failure_at", "TEXT");
  ensureColumn(db, "local_schedules", "retry_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "local_schedules", "next_retry_at", "TEXT");
  migrateTemporalSchema(db);
  return db;
}

export function addLocalSchedule(db: DatabaseSync, scheduleInput: LocalScheduleInput): LocalScheduleRow {
  const { name, rrule, timezone, dtstart, command } = scheduleInput;
  let recurrence: Recurrence;
  try {
    recurrence = scheduleInput.recurrence ? Recurrence.fromJSON(scheduleInput.recurrence) : createRule(rrule, dtstart, timezone);
    if (!recurrence.first()) throw new Error('No occurrence');
  } catch {
    throw new CliError("Invalid RRule or recurrence, or no future occurrence", 2);
  }
  const canonical = JSON.stringify(recurrence.toJSON());

  const nowIso = new Date().toISOString();
  const id = randomUUID();
  readRecurrence({...scheduleInput, id, recurrence_json: canonical, next_occurrence: null});
  const next = recurrence.after(new Date(), false);
  const nextOccurrence = next ? new Date(next.epochMilliseconds).toISOString() : null;

  db.prepare(`
    INSERT INTO local_schedules (
      id, name, rrule, timezone, dtstart, command, status, next_occurrence, created_at, updated_at, recurrence_json
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
  `).run(id, name, rrule, timezone, dtstart, command, nextOccurrence, nowIso, nowIso, canonical);

  return {
    id,
    recurrence_json: canonical,
    name,
    rrule,
    timezone,
    dtstart,
    command,
    status: "active",
    next_occurrence: nextOccurrence,
    created_at: nowIso,
    updated_at: nowIso,
    execution_status: null,
    last_run_started_at: null,
    last_run_finished_at: null,
    last_run_error: null,
    last_success_at: null,
    last_failure_at: null,
    retry_count: 0,
    next_retry_at: null,
  };
}

export function listLocalSchedules(db: DatabaseSync): LocalScheduleRow[] {
  return db
    .prepare(`
      SELECT
        id,
        name,
        rrule,
        recurrence_json,
        timezone,
        dtstart,
        command,
        status,
        next_occurrence,
        created_at,
        updated_at,
        execution_status,
        last_run_started_at,
        last_run_finished_at,
        last_run_error,
        last_success_at,
        last_failure_at,
        retry_count,
        next_retry_at
      FROM local_schedules
      ORDER BY created_at DESC
    `)
    .all() as unknown as LocalScheduleRow[];
}

export function getLocalSchedule(db: DatabaseSync, id: string): LocalScheduleRow | undefined {
  return db.prepare("SELECT * FROM local_schedules WHERE id = ?").get(id) as unknown as LocalScheduleRow | undefined;
}

export function listLocalAdoptions(db: DatabaseSync, id: string): LocalScheduleAdoption[] {
  return db.prepare("SELECT * FROM local_schedule_adoptions WHERE schedule_id = ? ORDER BY id").all(id)
    .map(row => ({...row, original: JSON.parse(String(row.original_json)), recurrence: JSON.parse(String(row.recurrence_json))})) as LocalScheduleAdoption[];
}

export function updateLocalStatus(db: DatabaseSync, id: string, status: LocalScheduleStatus, adoption?: TemporalAdoption): boolean {
  // Adoption changes the definition, pending work, and its audit record together.
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = updateStatus(db, id, status, adoption);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function updateStatus(db: DatabaseSync, id: string, status: LocalScheduleStatus, adoption?: TemporalAdoption): boolean {
  const row = db
    .prepare("SELECT * FROM local_schedules WHERE id = ?")
    .get(id) as unknown as LocalScheduleRow | undefined;

  if (!row) return false;

  const nowIso = new Date().toISOString();
  if (adoption) {
    if (status !== "active" || row.recurrence_json !== null) {
      throw new CliError("Temporal adoption applies only to legacy schedules without native JSON", 2);
    }
    const lock = db.prepare("SELECT locked_until FROM runner_locks WHERE name = 'local-runner'").get() as {locked_until: string} | undefined;
    if (lock && lock.locked_until > nowIso) throw new CliError("Stop the local runner before temporal adoption", 2);
    const original = JSON.stringify(row);
    const recurrence = adoptRecurrence(row, adoption);
    row.recurrence_json = JSON.stringify(recurrence.toJSON());
    const nextOccurrence = nextFor(row, new Date(nowIso));
    db.prepare(`INSERT INTO local_schedule_adoptions
      (schedule_id, adopted_at, kind, original_json, recurrence_json) VALUES (?, ?, ?, ?, ?)`)
      .run(id, nowIso, adoption.kind, original, row.recurrence_json);
    db.prepare(`UPDATE local_schedules SET recurrence_json = ?, status = 'active', next_occurrence = ?,
      retry_count = 0, next_retry_at = NULL,
      execution_status = CASE WHEN execution_status = 'running' THEN 'failed' ELSE execution_status END,
      last_run_finished_at = CASE WHEN execution_status = 'running' THEN ? ELSE last_run_finished_at END,
      last_run_error = CASE WHEN execution_status = 'running' THEN 'Interrupted run abandoned during temporal adoption' ELSE last_run_error END,
      updated_at = ? WHERE id = ?`)
      .run(row.recurrence_json, nextOccurrence, nowIso, nowIso, id);
    return true;
  }
  const nextOccurrence = status === "active" ? nextFor(row, new Date()) : null;
  if (status === "active" && row.execution_status === "running") {
    throw new CliError("Recover the interrupted local execution with local run before resuming this schedule", 2);
  }

  const updated = db
    .prepare(`
      UPDATE local_schedules
      SET status = ?, next_occurrence = ?, updated_at = ?,
          retry_count = CASE WHEN ? = 'active' THEN 0 ELSE retry_count END,
          next_retry_at = CASE WHEN ? = 'active' THEN NULL ELSE next_retry_at END
      WHERE id = ?
    `)
    .run(status, nextOccurrence, nowIso, status, status, id);

  return updated.changes > 0;
}

export function removeLocalSchedule(db: DatabaseSync, id: string): boolean {
  const result = db.prepare("DELETE FROM local_schedules WHERE id = ?").run(id);
  return result.changes > 0;
}

export function resolveLocalScheduleId(db: DatabaseSync, idOrPrefix: string): {
  id: string | null;
  ambiguous: boolean;
} {
  const exact = db.prepare("SELECT id FROM local_schedules WHERE id = ?").get(idOrPrefix) as { id: string } | undefined;
  if (exact) {
    return { id: exact.id, ambiguous: false };
  }

  const matches = db
    .prepare("SELECT id FROM local_schedules WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2")
    .all(`${idOrPrefix}%`) as Array<{ id: string }>;

  if (matches.length === 0) return { id: null, ambiguous: false };
  if (matches.length > 1) return { id: null, ambiguous: true };
  return { id: matches[0].id, ambiguous: false };
}

export function listDueLocalSchedules(db: DatabaseSync, nowIso: string, onBlocked?: BlockedScheduleReporter): DueLocalSchedule[] {
  const rows = db
    .prepare(`
      SELECT id, recurrence_json, rrule, dtstart, timezone, command, next_occurrence, status
      FROM local_schedules
      WHERE status = 'active'
        AND next_occurrence IS NOT NULL
        AND next_occurrence <= ?
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY next_occurrence ASC, created_at ASC
    `)
    .all(nowIso, nowIso) as unknown as DueLocalSchedule[];
  return rows.filter(row => {
    try {
      readRecurrence(row);
      return true;
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      onBlocked?.(row.id, error.message);
      return false;
    }
  });
}

export function markLocalScheduleRunning(db: DatabaseSync, id: string, startedAt: string): void {
  db.prepare(`
    UPDATE local_schedules
    SET execution_status = 'running',
        last_run_started_at = ?,
        last_run_finished_at = NULL,
        last_run_error = NULL,
        updated_at = ?
    WHERE id = ?
  `).run(startedAt, startedAt, id);
}

export function completeLocalScheduleRun(
  db: DatabaseSync,
  schedule: DueLocalSchedule,
  finishedAt: string,
): void {
  const nextOccurrence = nextFor(schedule, new Date(finishedAt));

  db.prepare(`
    UPDATE local_schedules
    SET execution_status = 'success',
        next_occurrence = ?,
        last_run_finished_at = ?,
        last_run_error = NULL,
        last_success_at = ?,
        retry_count = 0,
        next_retry_at = NULL,
        updated_at = ?
    WHERE id = ?
  `).run(
    nextOccurrence,
    finishedAt,
    finishedAt,
    finishedAt,
    schedule.id,
  );
}

export function failLocalScheduleRun(
  db: DatabaseSync,
  schedule: DueLocalSchedule,
  finishedAt: string,
  errorMessage: string,
  maxRetries: number,
  backoffMs: number,
): { willRetry: boolean; retryCount: number } {
  const current = db
    .prepare("SELECT retry_count FROM local_schedules WHERE id = ?")
    .get(schedule.id) as { retry_count: number };

  const retryCount = current.retry_count + 1;
  const willRetry = retryCount <= maxRetries;
  const nextOccurrence = willRetry
    ? schedule.next_occurrence
    : nextFor(schedule, new Date(finishedAt));
  const nextRetryAt = willRetry
    ? new Date(Date.parse(finishedAt) + backoffMs * 2 ** (retryCount - 1)).toISOString()
    : null;

  db.prepare(`
    UPDATE local_schedules
    SET execution_status = 'failed',
        next_occurrence = ?,
        last_run_finished_at = ?,
        last_run_error = ?,
        last_failure_at = ?,
        retry_count = ?,
        next_retry_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    nextOccurrence,
    finishedAt,
    errorMessage,
    finishedAt,
    willRetry ? retryCount : 0,
    nextRetryAt,
    finishedAt,
    schedule.id,
  );

  return {
    willRetry,
    retryCount,
  };
}

export function recoverInterruptedRuns(db: DatabaseSync, recoveredAt: string, onBlocked?: BlockedScheduleReporter): number {
  const interrupted = db
    .prepare(`
      SELECT id, recurrence_json, rrule, dtstart, timezone, command, next_occurrence, last_run_started_at
      FROM local_schedules
      WHERE execution_status = 'running'
      ORDER BY last_run_started_at ASC, created_at ASC
    `)
    .all() as unknown as LocalScheduleLookup[];

  let recovered = 0;
  for (const schedule of interrupted) {
    const resumeFrom = schedule.next_occurrence ?? schedule.last_run_started_at ?? recoveredAt;
    let nextOccurrence: string | null;
    try {
      nextOccurrence = nextFor(schedule, new Date(resumeFrom));
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      onBlocked?.(schedule.id, error.message);
      continue;
    }

    db.prepare(`
      UPDATE local_schedules
      SET execution_status = 'failed',
          next_occurrence = ?,
          last_run_finished_at = ?,
          last_run_error = ?,
          last_failure_at = ?,
          retry_count = 0,
          next_retry_at = NULL,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextOccurrence,
      recoveredAt,
      "Runner interrupted before completion",
      recoveredAt,
      recoveredAt,
      schedule.id,
    );
    recovered += 1;
  }

  return recovered;
}

export function acquireRunnerLock(db: DatabaseSync, owner: string, lockMs: number): boolean {
  const nowIso = new Date().toISOString();
  const lockedUntil = new Date(Date.now() + lockMs).toISOString();
  db.exec("BEGIN IMMEDIATE");

  try {
    db.prepare(`
      INSERT OR IGNORE INTO runner_locks (name, owner, locked_until, updated_at)
      VALUES ('local-runner', ?, ?, ?)
    `).run(owner, lockedUntil, nowIso);

    const existing = db
      .prepare("SELECT owner, locked_until FROM runner_locks WHERE name = 'local-runner'")
      .get() as LocalRunLock | undefined;

    if (!existing) {
      db.exec("ROLLBACK");
      return false;
    }

    if (existing.locked_until <= nowIso) {
      db.prepare(`
        UPDATE runner_locks
        SET owner = ?, locked_until = ?, updated_at = ?
        WHERE name = 'local-runner' AND locked_until <= ?
      `).run(owner, lockedUntil, nowIso, nowIso);
    }

    const current = db
      .prepare("SELECT owner FROM runner_locks WHERE name = 'local-runner'")
      .get() as { owner: string };

    const acquired = current.owner === owner;
    db.exec(acquired ? "COMMIT" : "ROLLBACK");
    return acquired;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function releaseRunnerLock(db: DatabaseSync, owner: string): void {
  db.prepare("DELETE FROM runner_locks WHERE name = 'local-runner' AND owner = ?").run(owner);
}

function ensureColumn(db: DatabaseSync, tableName: string, columnName: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  if (columns.some((column) => column.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}


function readRecurrence(schedule: LocalScheduleLookup): Recurrence {
  if (!schedule.recurrence_json) {
    throw new CliError(`Legacy local schedule ${schedule.id} requires temporal adoption. Review local get ${schedule.id}, then use local resume with --adopt-calendar or --adopt-elapsed <duration>.`, 2);
  }
  try {
    const recurrence = Recurrence.fromJSON(JSON.parse(schedule.recurrence_json));
    const json = recurrence.toJSON();
    if (json.kind !== "input" || json.include.length !== 1 || json.exclude.length ||
      !("rule" in json.include[0] || "elapsed" in json.include[0])) {
      throw new Error("Local schedules require one calendar rule or elapsed cadence");
    }
    const entry = json.include[0];
    const source = "elapsed" in entry ? entry.elapsed : "rule" in entry ? entry.rule : undefined;
    if (!source?.start || normalizeDateInput(source.start, schedule.timezone) !== normalizeDateInput(schedule.dtstart, schedule.timezone) ||
      source.tzid !== schedule.timezone) throw new Error("Stored recurrence anchor or timezone differs from the schedule");
    return recurrence;
  } catch (error) {
    throw new CliError(`Invalid local recurrence ${schedule.id}: ${(error as Error).message}. Inspect local get ${schedule.id}; restore or repair the definition before resuming.`, 2);
  }
}

function nextFor(schedule: LocalScheduleLookup, after: Date): string | null {
  if (!Number.isFinite(after.getTime())) throw new CliError(`Invalid occurrence timestamp for local schedule ${schedule.id}. Inspect local get ${schedule.id}.`, 2);
  const value = readRecurrence(schedule).after(after, false);
  return value ? new Date(value.epochMilliseconds).toISOString() : null;
}

export function inspectLocalRecurrence(schedule: LocalScheduleLookup): {
  source_kind: "calendar" | "elapsed" | "legacy" | "invalid";
  recurrence: RecurrenceJson | null;
  temporal_error: string | null;
} {
  try {
    const json = readRecurrence(schedule).toJSON();
    return {source_kind: json.kind === "input" && "elapsed" in json.include[0] ? "elapsed" : "calendar", recurrence: json, temporal_error: null};
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return {source_kind: schedule.recurrence_json === null ? "legacy" : "invalid", recurrence: null, temporal_error: error.message};
  }
}

function adoptRecurrence(row: LocalScheduleRow, adoption: TemporalAdoption): Recurrence {
  try {
    normalizeDateInput(row.dtstart, row.timezone);
    const calendar = createRule(row.rrule, row.dtstart, row.timezone);
    if (adoption.kind === "calendar") return calendar;
    // A duration cannot represent BY* filters or multiple RFC sources losslessly.
    const parts = row.rrule.trim().replace(/^RRULE:/i, "").split(";");
    if (!parts.every(part => /^(?:FREQ|INTERVAL|COUNT|UNTIL)=[^;\r\n]+$/i.test(part))) {
      throw new Error("Elapsed adoption requires a simple FREQ rule with optional INTERVAL, COUNT or UNTIL; filtered rules need a separate reviewed definition");
    }
    const json = calendar.toJSON();
    const entry = json.kind === "input" && json.include.length === 1 ? json.include[0] : undefined;
    if (!entry || !("rule" in entry)) throw new Error("Expected one calendar rule");
    const elapsed = createElapsed(adoption.every, row.dtstart, row.timezone).toJSON();
    if (elapsed.kind !== "input" || !("elapsed" in elapsed.include[0])) throw new Error("Expected one elapsed cadence");
    elapsed.include[0].elapsed.count = entry.rule.count;
    elapsed.include[0].elapsed.until = entry.rule.until;
    return Recurrence.fromJSON(elapsed);
  } catch (error) {
    throw new CliError(`Cannot adopt local schedule ${row.id}: ${(error as Error).message}`, 2);
  }
}

function migrateTemporalSchema(db: DatabaseSync): void {
  const version = (db.prepare("PRAGMA user_version").get() as {user_version: number}).user_version;
  if (version > 1) throw new CliError("This local store requires a newer CLI", 2);
  if (version === 1) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    ensureColumn(db, "local_schedules", "recurrence_json", "TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS local_schedule_adoptions (
      id INTEGER PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      adopted_at TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('calendar', 'elapsed')),
      original_json TEXT NOT NULL,
      recurrence_json TEXT NOT NULL
    ); PRAGMA user_version = 1;`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
