import fs from "node:fs";
import path from "node:path";
import { isValidDateString } from "../utils/time.js";

export const REPORT_RETENTION_DAYS = 30;
export const DAY_MS = 86_400_000;

export function parseRetroName(name: string): { date: string; mode?: "daily" | "weekly" } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:-(daily|weekly))?\.md$/.exec(name);
  if (!match || !isValidDateString(match[1]!)) return;
  const mode = match[2] as "daily" | "weekly" | undefined;
  return { date: match[1]!, ...(mode ? { mode } : {}) };
}

export function pruneRetros(dir: string, today: string, owningHome?: string): void {
  if (!isValidDateString(today)) return;
  const cutoff = new Date(Date.parse(today + "T00:00:00Z") - REPORT_RETENTION_DAYS * DAY_MS).toISOString().slice(0, 10);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    if (owningHome !== undefined) {
      const relative = path.relative(owningHome, dir);
      if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ||
          path.relative(path.join(fs.realpathSync(owningHome), relative), fs.realpathSync(dir)) !== "") return;
    }
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      const retro = parseRetroName(file.name);
      if (file.isFile() && retro && retro.date < cutoff) fs.unlinkSync(path.join(dir, file.name));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
