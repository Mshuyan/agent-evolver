import fs from "node:fs";
import path from "node:path";
import { fingerprintPackTree } from "../pack/review-content.js";
import { readJsonStrict, writeJsonAtomic } from "./fs.js";

const LEDGER = "managed-targets.json";

export function managedSkillsLedgerPath(root: string): string {
  return path.join(root, LEDGER);
}

function isSkillName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

export function assertRealSkillsDirectory(dir: string): void {
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error("Not a real skills directory: " + dir);
}

/** Legacy adoption needs evidence from the old project manifest or an exact pack match. */
export function readManagedSkills(file: string, legacy: () => Iterable<string> = () => []): Set<string> {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Not a regular managed-targets ledger: " + file);
  const result = readJsonStrict<{ schemaVersion: number; skills: string[] }>(file);
  if (!result.ok) {
    if (result.missing) return new Set([...legacy()].filter(isSkillName));
    throw new Error(result.error);
  }
  if (result.value?.schemaVersion !== 1 || !Array.isArray(result.value.skills) ||
      !result.value.skills.every(isSkillName)) {
    throw new Error("Invalid managed-targets ledger: " + file);
  }
  return new Set(result.value.skills);
}

export function writeManagedSkills(file: string, names: Iterable<string>): void {
  const skills = [...new Set(names)].sort();
  if (!skills.every(isSkillName)) throw new Error("Invalid skill name for managed-targets ledger");
  writeJsonAtomic(file, { schemaVersion: 1, skills });
}

export function installedSkillMatches(source: string, dest: string): boolean {
  try {
    return Boolean(fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) &&
      fingerprintPackTree(source, { includeGit: true }) === fingerprintPackTree(dest, { includeGit: true });
  } catch {
    return false;
  }
}

/** Delete only directories previously claimed by the ledger; never follow a substituted link. */
export function removeOwnedSkill(root: string, name: string): string | null {
  if (!isSkillName(name)) throw new Error("Invalid managed skill name");
  assertRealSkillsDirectory(root);
  const dest = path.join(root, name);
  if (!fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) return null;
  fs.rmSync(dest, { recursive: true });
  return dest;
}
