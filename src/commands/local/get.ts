import {Args} from "@oclif/core";
import {BaseCommand} from "../../base-command.js";
import {output} from "../../lib/output.js";
import {CliError} from "../../errors.js";

export default class LocalGet extends BaseCommand<typeof LocalGet> {
  static override summary = "Inspect a local schedule and its temporal adoption records";
  static override examples = ["<%= config.bin %> local get 2f6de5f1 --json"];
  static override args = {id: Args.string({required: true, description: "Schedule id or unique prefix"})};

  async run(): Promise<void> {
    this.getValidatedConfig();
    const {args} = await this.parse(LocalGet);
    const local = await import("../../local-store.js");
    const db = local.openLocalStore();
    try {
      const resolved = local.resolveLocalScheduleId(db, args.id);
      if (resolved.ambiguous) throw new CliError(`Ambiguous local schedule id: ${args.id}. Use a longer prefix.`, 2);
      if (!resolved.id) throw new CliError(`Local schedule not found: ${args.id}`, 2);
      const row = local.getLocalSchedule(db, resolved.id)!;
      output({...row, ...local.inspectLocalRecurrence(row), adoptions: local.listLocalAdoptions(db, row.id)}, this.jsonMode);
    } finally {
      db.close();
    }
  }
}
