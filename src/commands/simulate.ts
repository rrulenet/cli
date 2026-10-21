import { Args, Flags } from "@oclif/core";
import { BaseCommand } from "../base-command.js";
import { CliError } from "../errors.js";
import { outputOccurrences } from "../lib/output.js";
import { createElapsed, computeOccurrences, isValidRRule, normalizeDateInput } from "../rrule-utils.js";

export default class Simulate extends BaseCommand<typeof Simulate> {
  static override summary = "Simulate a calendar rule or elapsed cadence";

  static override examples = [
    '<%= config.bin %> simulate "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0" --count 5',
    '<%= config.bin %> simulate --elapsed PT30M --dtstart 2026-10-24T23:30:00Z --timezone Europe/Paris --count 6',
    '<%= config.bin %> simulate "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=18;BYMINUTE=30;BYSECOND=0" --dtstart 20260401T120000 --timezone Europe/Paris --count 6 --json',
  ];

  static override args = {
    rrule: Args.string({ required: false, description: "RRule expression" }),
  };

  static override flags = {
    elapsed: Flags.string({ description: "Fixed elapsed duration, for example PT30M" }),
    dtstart: Flags.string({ description: "Start datetime. Defaults to now." }),
    timezone: Flags.string({ default: "UTC", description: "IANA timezone" }),
    count: Flags.integer({ default: 10, description: "Number of occurrences to return" }),
  };

  async run(): Promise<void> {
    this.getValidatedConfig();
    const { args, flags } = await this.parse(Simulate);
    if (Boolean(args.rrule) === Boolean(flags.elapsed)) throw new CliError('Provide either an RRule argument or --elapsed duration', 2);

    if (flags.count < 1 || flags.count > 100) {
      throw new CliError("Invalid count. Use a value between 1 and 100.", 2);
    }

    const dtstart = normalizeDateInput(flags.dtstart ?? new Date().toISOString(), flags.timezone);

    if (!flags.elapsed && !isValidRRule(args.rrule!, dtstart, flags.timezone)) {
      throw new CliError("Invalid RRule or no future occurrence", 2);
    }

    const occurrences = flags.elapsed
      ? createElapsed(flags.elapsed, dtstart, flags.timezone).take(flags.count).map(value => new Date(value.epochMilliseconds).toISOString())
      : computeOccurrences(args.rrule!, dtstart, flags.timezone, flags.count);
    outputOccurrences(
      {
        occurrences,
        count: occurrences.length,
        timezone: flags.timezone,
      },
      this.jsonMode,
    );
  }
}
