#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { parseArgs, printHelp, readPackageVersion } from "./cli/args.js";
import { createCliContext, type CliContext } from "./cli/context.js";
import * as setup from "./cli/handlers/setup.js";
import * as evolution from "./cli/handlers/evolve.js";
import * as tools from "./cli/handlers/tools.js";
import { recovery } from "./cli/handlers/recovery.js";
import { credentials } from "./cli/handlers/credentials.js";
import { recordEvolutionPreflightFailure, report } from "./cli/handlers/report.js";

const cliEntryPath = fileURLToPath(import.meta.url);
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

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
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

  let context: CliContext;
  try {
    context = createCliContext(cmd, parsed, cliEntryPath);
  } catch (error) {
    if (cmd === "evolve") recordEvolutionPreflightFailure(parsed, error);
    throw error;
  }
  const handler = Object.hasOwn(handlers, cmd) ? handlers[cmd] : undefined;
  if (!handler) throw new Error(`Unknown command: ${cmd}. Run 'agent-evolver --help' for usage.`);
  await handler(context);
}

main().catch((err) => {
  process.stderr.write(`Error: ${(err as Error).message}\n`);
  process.exitCode = 1;
});
