import fs from "node:fs";
import path from "node:path";

export interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/** `--flag=false` / `--flag=0` mean boolean false ( likewise true/1 ). */
function parseFlagValue(raw: string): string | boolean {
  if (raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  return raw;
}

export function inspectInvocation(argv: string[]): ParsedFlags & { argumentError?: Error } {
  let argumentError: Error | undefined;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const projectBooleans = new Set(["claude-rules", "skills", "keep-config", "remove-private", "keep-default-scope"]);
  const freeText = new Set(["summary", "context", "reason", "patch", "set", "name", "digest", "evolver-home"]);
  const textOptions = new Set([...freeText, "backend", "command", "limit", "review", "status", "trigger",
    "scope", "mode", "project", "publish-mode", "to", "revert", "expect-head", "expect-preview", "expect-source", "branch", "confirm", "role-choice",
    "severity", "principle", "session-id", "source",
    "since", "date", "runner", "set-runner", "set-fallback", "set-reviewer", "sources", "targets", "pack", "id"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      const key = eq === -1 ? body : body.slice(0, eq);
      // --no-<flag> is an explicit boolean false for <flag>.
      if (key.startsWith("no-") && key.length > 3) {
        flags[key.slice(3)] = false;
        continue;
      }
      if (eq !== -1) {
        const value = body.slice(eq + 1);
        flags[key] = textOptions.has(key) ? value : parseFlagValue(value);
      } else {
        const next = argv[i + 1];
        if (key === "dry-run" || (positional[0] === "project" && projectBooleans.has(key))) {
          if (next !== undefined && /^(true|false|0|1)$/.test(next)) {
            flags[key] = parseFlagValue(next);
            i++;
          } else {
            flags[key] = true;
          }
        } else if (textOptions.has(key)) {
          if (next === undefined || next.startsWith("--") ||
              (next.startsWith("-") && !freeText.has(key) && !(key === "limit" && /^-\d+$/.test(next)))) {
            argumentError ??= new Error("--" + key + " requires a value");
            continue;
          }
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, argumentError };
}

export function readPackageVersion(cliEntryPath: string): string {
  try {
    const pkgPath = path.resolve(path.dirname(cliEntryPath), "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version.length > 0
      ? pkg.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
