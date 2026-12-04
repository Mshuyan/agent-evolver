import { printHelp, readPackageVersion, textFlag, type ParsedFlags } from "./args.js";
import { createCliContext, type CliContext } from "./context.js";
import * as setup from "./handlers/setup.js";
import * as evolution from "./handlers/evolve.js";
import * as tools from "./handlers/tools.js";
import { recovery } from "./handlers/recovery.js";
import { credentials } from "./handlers/credentials.js";
import { recordEvolutionPreflightFailure, report } from "./handlers/report.js";
import { resolveRunTrigger } from "../utils/run-log.js";
import type { ScheduledEntryStage } from "../types.js";

const handlers: Record<string, (context: CliContext) => void | Promise<void>> = {
  init: setup.init,
  config: setup.config,
  subscribe: setup.subscribe,
  sync: setup.sync,
  recovery,
  credentials,
  scheduler: setup.scheduler,
  uninstall: setup.uninstall,
  collect: evolution.collect,
  eval: evolution.evaluate,
  evolve: evolution.evolve,
  review: evolution.review,
  inspect: evolution.inspect,
  rollback: evolution.rollback,
  lint: evolution.lint,
  logs: evolution.logs,
  audit: tools.audit,
  doctor: tools.doctor,
  project: tools.project,
  "record-mistake": tools.recordMistakeCommand,
};

export async function dispatchCli(parsed: ParsedFlags, cliEntryPath: string,
  lifecycle: { stage: (stage: ScheduledEntryStage) => void; beginLogRun: () => void }): Promise<void> {
  const { positional, flags } = parsed;
  const cmd = positional[0];

  // --version / -v takes priority over help and any subcommand.
  if (flags.version) {
    process.stdout.write(`${readPackageVersion(cliEntryPath)}\n`);
    return;
  }
  if (!cmd || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "report") {
    report(parsed);
    return;
  }

  // Validate the common flags before entering configuration I/O.
  resolveRunTrigger(flags.trigger);
  textFlag(flags, "evolver-home");
  const handler = Object.hasOwn(handlers, cmd) ? handlers[cmd] : undefined;
  if (!handler) throw new Error(`Unknown command: ${cmd}. Run 'agent-evolver --help' for usage.`);
  let context: CliContext;
  try {
    lifecycle.stage("configuration");
    context = createCliContext(cmd, parsed, cliEntryPath, lifecycle.beginLogRun);
  } catch (error) {
    if (cmd === "evolve") recordEvolutionPreflightFailure(parsed, error);
    throw error;
  }
  lifecycle.stage("arguments");
  await handler(context);
}
