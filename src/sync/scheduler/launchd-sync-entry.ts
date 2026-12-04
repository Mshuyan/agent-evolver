import { spawn } from "node:child_process";

// The sync CLI may reload the launchd registration that started it. Keep it
// outside the job's process group so `launchctl unload` cannot interrupt that
// transaction between unload and load. No extra launchd job is registered.
const child = spawn(process.execPath, process.argv.slice(2), {
  detached: true,
  windowsHide: true,
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, AGENT_EVOLVER_LAUNCHD_SYNC_ISOLATED: "1" },
});
child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code) => { process.exitCode = code ?? 1; });
