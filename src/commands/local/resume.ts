import {Args, Flags} from "@oclif/core";
import {BaseCommand} from "../../base-command.js";
import {output} from "../../lib/output.js";
import {CliError} from "../../errors.js";
import type {TemporalAdoption} from "../../local-store.js";

export default class LocalResume extends BaseCommand<typeof LocalResume> {
  static override summary = "Resume a local schedule";
  static override examples = [
    "<%= config.bin %> local resume 2f6de5f1-6b29-4f18-88fb-68ac7c4b3e31",
    "<%= config.bin %> local resume 2f6de5f1 --adopt-calendar",
    "<%= config.bin %> local resume 2f6de5f1 --adopt-elapsed PT1M",
  ];

  static override flags = {
    "adopt-calendar": Flags.boolean({description: "Explicitly adopt calendar semantics for a reviewed legacy definition", exclusive: ["adopt-elapsed"]}),
    "adopt-elapsed": Flags.string({description: "Adopt a fixed duration for a reviewed simple legacy rule, preserving its anchor and bounds", exclusive: ["adopt-calendar"]}),
  };

  static override args = {
    id: Args.string({required: true, description: "Schedule id"}),
  };

  async run(): Promise<void> {
    this.getValidatedConfig();
    const {args, flags} = await this.parse(LocalResume);
    const local = await import("../../local-store.js");
    const db = local.openLocalStore();
    const resolved = local.resolveLocalScheduleId(db, args.id);
    if (resolved.ambiguous) throw new CliError(`Ambiguous local schedule id: ${args.id}. Use a longer prefix.`, 2);
    if (!resolved.id) throw new CliError(`Local schedule not found: ${args.id}`, 2);
    const adoption: TemporalAdoption | undefined = flags["adopt-calendar"] ? {kind: "calendar"}
      : flags["adopt-elapsed"] ? {kind: "elapsed", every: flags["adopt-elapsed"]} : undefined;
    const ok = local.updateLocalStatus(db, resolved.id, "active", adoption);
    if (!ok) throw new CliError(`Local schedule not found: ${args.id}`, 2);
    output({id: resolved.id, status: "active"}, this.jsonMode);
  }
}
