import {Args, Flags} from "@oclif/core";
import {BaseCommand} from "../../base-command.js";
import {output} from "../../lib/output.js";
import {CliError} from "../../errors.js";
import {createElapsed, normalizeDateInput} from "../../rrule-utils.js";

export default class LocalAdd extends BaseCommand<typeof LocalAdd> {
  static override summary = "Add a local schedule";
  static override strict = false;
  static override examples = [
    '<%= config.bin %> local add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0" -- echo "sync"',
    '<%= config.bin %> local add --elapsed PT30M --dtstart 2026-10-24T23:30:00Z -- echo "sync"',
    '<%= config.bin %> local add "FREQ=WEEKLY;BYDAY=MO;BYHOUR=18;BYMINUTE=0;BYSECOND=0" --timezone Europe/Paris --dtstart 2026-04-06T16:00:00.000Z --name "Monday deploy" -- ./deploy.sh',
  ];

  static override args = {
    rrule: Args.string({required: false, description: "RRule expression"}),
  };

  static override flags = {
    elapsed: Flags.string({description: "Fixed elapsed duration, for example PT30M; excludes the RRule argument"}),
    timezone: Flags.string({default: "UTC", description: "IANA timezone"}),
    dtstart: Flags.string({description: "Start datetime. Defaults to now."}),
    name: Flags.string({description: "Schedule name"}),
  };

  async run(): Promise<void> {
    this.getValidatedConfig();
    const commandStart = this.argv.indexOf('--');
    const {args, flags} = await this.parse(LocalAdd, commandStart < 0 ? this.argv : this.argv.slice(0, commandStart));
    if (Boolean(args.rrule) === Boolean(flags.elapsed)) throw new CliError('Provide either an RRule argument or --elapsed duration', 2);
    const local = await import("../../local-store.js");
    const db = local.openLocalStore();

    const raw = process.argv.slice(2);
    const separatorIdx = raw.indexOf("--");
    const command = separatorIdx >= 0 ? raw.slice(separatorIdx + 1).join(" ").trim() : "";
    if (!command) throw new CliError("Missing command after '--' for local add", 2);

    const dtstart = normalizeDateInput(flags.dtstart ?? new Date().toISOString(), flags.timezone);

    const schedule = local.addLocalSchedule(db, {
      name: flags.name ?? null,
      rrule: args.rrule ?? `elapsed ${flags.elapsed}`,
      recurrence: flags.elapsed ? createElapsed(flags.elapsed, dtstart, flags.timezone).toJSON() : undefined,
      timezone: flags.timezone,
      dtstart,
      command,
    });

    const { recurrence_json, ...row } = schedule;
    output({ ...row, ...local.inspectLocalRecurrence(schedule) }, this.jsonMode);
  }
}
