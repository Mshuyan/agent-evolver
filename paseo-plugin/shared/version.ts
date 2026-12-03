export const pluginVersion = "0.10.1";
export const REPORTS_MIN_CORE = "0.10.0";

export function supportsReports(version: string | null | undefined): boolean {
  const compared = version ? compareSemver(version, REPORTS_MIN_CORE) : null;
  return compared === 0 || compared === 1;
}

function parseSemver(value: string) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value.trim());
  if (!match) return null;
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((id) => /^0\d+$/.test(id))) return null;
  return { core: match.slice(1, 4), pre };
}

const lexicalOrder = (a: string, b: string): -1 | 0 | 1 => a === b ? 0 : a < b ? -1 : 1;
const numericOrder = (a: string, b: string): -1 | 0 | 1 =>
  a.length === b.length ? lexicalOrder(a, b) : a.length < b.length ? -1 : 1;

export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    const order = numericOrder(left.core[i]!, right.core[i]!);
    if (order) return order;
  }
  if (!left.pre.length || !right.pre.length) return left.pre.length ? -1 : right.pre.length ? 1 : 0;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i]!;
    const y = right.pre[i]!;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    const order = xNumeric !== yNumeric ? (xNumeric ? -1 : 1) : xNumeric ? numericOrder(x, y) : lexicalOrder(x, y);
    if (order) return order;
  }
  return left.pre.length === right.pre.length ? 0 : left.pre.length < right.pre.length ? -1 : 1;
}

export function isOlderSemver(current: string | null | undefined, candidate: string | null | undefined): boolean {
  return Boolean(current && candidate && compareSemver(current, candidate) === -1);
}
