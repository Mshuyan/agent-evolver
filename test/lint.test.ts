import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { lintPack } from "../dist/pack/lint.js";

const REAL_PACK_DIR = path.resolve(import.meta.dirname, "../../methodology-pack");

// ---------------------------------------------------------------------------
// Portable pack source: use the real ../../methodology-pack when present,
// otherwise fall back to a self-built minimal legal pack fixture so the suite
// also runs outside the monorepo layout.
// ---------------------------------------------------------------------------

function buildMinimalPack(dest: string): void {
  fs.mkdirSync(path.join(dest, "skills", "methodology-diagnosis"), { recursive: true });
  fs.mkdirSync(path.join(dest, "skills", "methodology-verification"), { recursive: true });
  const core = [
    "# 工程智能体通用方法论宪章 (`CORE.md` v1.0.0)",
    "",
    "> 适用范围：所有编码与任务型智能体（常驻核心规则）。",
    "",
    "## 核心认知原则",
    "",
    "### P-DIAG-01 先核实当前事实与根因，再动手修改",
    "- **触发**：准备修 Bug 或改配置前。",
    "- **动作**：先读当前源码与运行证据，区分根因类型。",
    "- **反模式**：凭记忆或单条报错臆测原因后直接改代码。",
    "- **自检**：动手前是否看到第一手证据？",
    "",
    "### P-VERF-01 真实门禁绑定当前内容",
    "- **触发**：修改后准备声明完成前。",
    "- **动作**：最后一次修改后运行真实验证并核对终态。",
    "- **反模式**：复用旧成功记录冒充当前验收。",
    "- **自检**：最终改动后是否有零退出码实测？",
    "",
  ].join("\n");
  const manifest = {
    schemaVersion: 1,
    packVersion: "1.0.0",
    updatedAt: "2026-12-01T00:00:00Z",
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    principles: [
      {
        id: "P-DIAG-01",
        title: "先核实当前事实与根因，再动手修改",
        domain: "diagnosis",
        status: "active",
        introducedIn: "1.0.0",
        lastTouchedIn: "1.0.0",
        targetMistakeClass: "premature-patching-without-evidence",
        playbook: "methodology-diagnosis",
      },
      {
        id: "P-VERF-01",
        title: "真实门禁绑定当前内容",
        domain: "verification",
        status: "active",
        introducedIn: "1.0.0",
        lastTouchedIn: "1.0.0",
        targetMistakeClass: "unverified-or-stale-completion-claims",
        playbook: "methodology-verification",
      },
    ],
    skills: [
      {
        name: "methodology-diagnosis",
        path: "skills/methodology-diagnosis/SKILL.md",
        description:
          "Use when investigating failures and locating current-source evidence before designing unified fixes.",
      },
      {
        name: "methodology-verification",
        path: "skills/methodology-verification/SKILL.md",
        description:
          "Use when running verification gates and preparing honest completion reports after changes.",
      },
    ],
    changelogSummary: "v1.0.0: minimal legal fixture pack for portable tests.",
  };
  const skillMd = (name: string, description: string): string =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nGeneric playbook body for portable tests.\n`;
  fs.writeFileSync(path.join(dest, "CORE.md"), core, "utf8");
  fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(
    path.join(dest, "CHANGELOG.md"),
    "# Changelog\n\n## [1.0.0] - 2026-12-01\n\n### Added\n- Minimal legal fixture pack for portable tests.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dest, "skills", "methodology-diagnosis", "SKILL.md"),
    skillMd("methodology-diagnosis", manifest.skills[0]!.description),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dest, "skills", "methodology-verification", "SKILL.md"),
    skillMd("methodology-verification", manifest.skills[1]!.description),
    "utf8"
  );
}

let fixtureRoot: string | null = null;

function packSourceDir(): string {
  if (fs.existsSync(path.join(REAL_PACK_DIR, "manifest.json"))) return REAL_PACK_DIR;
  if (!fixtureRoot) {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-lint-fixture-"));
    buildMinimalPack(path.join(fixtureRoot, "pack"));
  }
  return path.join(fixtureRoot, "pack");
}

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function copyPackToTemp(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-lint-test-"));
  const dest = path.join(tmp, "pack");
  fs.cpSync(packSourceDir(), dest, {
    recursive: true,
    filter: (src) => path.basename(src) !== ".git",
  });
  return dest;
}

function readPackManifest(pack: string): {
  principles: Array<{ id: string; title: string; [k: string]: unknown }>;
  skills: Array<{ name: string; path: string; [k: string]: unknown }>;
  coreBudget?: Record<string, number>;
  [k: string]: unknown;
} {
  return JSON.parse(fs.readFileSync(path.join(pack, "manifest.json"), "utf8"));
}

/** Replace the body of the first principle card, keeping its heading line. */
function replaceFirstCardBody(pack: string, newBody: string): string {
  const corePath = path.join(pack, "CORE.md");
  const text = fs.readFileSync(corePath, "utf8");
  const firstId = readPackManifest(pack).principles[0]!.id;
  const headingRe = new RegExp(`^### ${firstId}[^\\n]*\\n`, "m");
  const m = headingRe.exec(text);
  assert.ok(m, `first card heading for ${firstId} not found`);
  const start = m.index;
  const afterHeading = start + m[0].length;
  const rest = text.slice(afterHeading);
  const next = rest.search(/^### /m);
  const end = next === -1 ? text.length : afterHeading + next;
  fs.writeFileSync(corePath, text.slice(0, afterHeading) + newBody + text.slice(end), "utf8");
  return firstId;
}

// ---------------------------------------------------------------------------
// Baseline legality
// ---------------------------------------------------------------------------

test("methodology pack (real when present, minimal fixture otherwise) passes lintPack hard gate", () => {
  const source = packSourceDir();
  const res = lintPack(source);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
  const expected = readPackManifest(source);
  assert.equal(res.stats.principleCount, expected.principles.length);
  assert.equal(res.stats.skillCount, expected.skills.length);
  if (source === REAL_PACK_DIR) {
    assert.equal(res.stats.principleCount, 12);
    assert.equal(res.stats.skillCount, 4);
  }
  assert.ok(res.stats.chineseChars <= 2200);
  assert.ok(res.stats.coreBytes <= 12000);
});

// ---------------------------------------------------------------------------
// Budgets: global, per-principle, and non-bypassable hard ceilings
// ---------------------------------------------------------------------------

test("lintPack catches CORE.md Chinese budget overflow", () => {
  const pack = copyPackToTemp();
  try {
    const corePath = path.join(pack, "CORE.md");
    const extra = "\n" + "测试汉字预算超限".repeat(300) + "\n";
    fs.appendFileSync(corePath, extra, "utf8");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(
      res.issues.some((i) => i.code === "CORE_CHINESE_BUDGET_EXCEEDED"),
      JSON.stringify(res.issues)
    );
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack blocks manifest.coreBudget attempts to raise limits above the hard ceilings", () => {
  const pack = copyPackToTemp();
  try {
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = readPackManifest(pack);
    manifest.coreBudget = { maxChineseChars: 5000, maxPrinciples: 99, maxBytes: 999999 };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    const ceiling = res.issues.filter((i) => i.code === "BUDGET_CEILING_EXCEEDED");
    assert.equal(ceiling.length, 3, JSON.stringify(res.issues));
    assert.ok(ceiling.every((i) => i.file === "manifest.json"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack allows stricter manifest budgets and rejects invalid budget values", () => {
  const pack = copyPackToTemp();
  try {
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = readPackManifest(pack);
    // Tightening is legal: no ceiling error, but the content now exceeds it.
    manifest.coreBudget = { maxChineseChars: 50, maxPrinciples: 15, maxBytes: 12000 };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const tightened = lintPack(pack);
    assert.equal(tightened.ok, false);
    assert.equal(tightened.issues.some((i) => i.code === "BUDGET_CEILING_EXCEEDED"), false);
    assert.ok(tightened.issues.some((i) => i.code === "CORE_CHINESE_BUDGET_EXCEEDED"));
    // Negative budgets are invalid.
    manifest.coreBudget = { maxChineseChars: -5, maxPrinciples: 15, maxBytes: 12000 };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const invalid = lintPack(pack);
    assert.equal(invalid.ok, false);
    assert.ok(invalid.issues.some((i) => i.code === "INVALID_CORE_BUDGET"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack catches a single principle body exceeding the 140-Chinese-char hard budget", () => {
  const pack = copyPackToTemp();
  try {
    const firstId = replaceFirstCardBody(
      pack,
      [
        "- **触发**：准备修改前。",
        "- **动作**：先核实证据。",
        "- **反模式**：臆测根因。",
        "- **自检**：是否看到第一手证据？",
        "",
        "冗余正文".repeat(40), // 160 Chinese chars of body padding > 140 hard limit
        "",
      ].join("\n")
    );
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    const issue = res.issues.find((i) => i.code === "PRINCIPLE_CHINESE_BUDGET_EXCEEDED");
    assert.ok(issue, JSON.stringify(res.issues));
    assert.ok(issue!.message.includes(firstId));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Card micro-structure: forgery via code fences and empty fields
// ---------------------------------------------------------------------------

test("lintPack rejects forged micro-card fields hidden inside a fenced code block", () => {
  const pack = copyPackToTemp();
  try {
    const firstId = replaceFirstCardBody(
      pack,
      "```text\n- **触发**：伪造\n- **动作**：伪造\n- **反模式**：伪造\n- **自检**：伪造\n```\n\n"
    );
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    const missing = res.issues.filter((i) => i.code === "CORE_MISSING_CARD_FIELD");
    assert.equal(missing.length, 4, JSON.stringify(res.issues));
    assert.ok(missing.every((i) => i.message.includes(firstId)));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack rejects an unclosed code fence swallowing the card fields", () => {
  const pack = copyPackToTemp();
  try {
    replaceFirstCardBody(
      pack,
      "```text\n- **触发**：伪造\n- **动作**：伪造\n- **反模式**：伪造\n- **自检**：伪造\n"
    );
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === "CORE_MISSING_CARD_FIELD"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack rejects empty micro-card field content after the colon", () => {
  const pack = copyPackToTemp();
  try {
    const corePath = path.join(pack, "CORE.md");
    const text = fs.readFileSync(corePath, "utf8");
    const mutated = text.replace(/- \*\*自检\*\*：[^\n]*/, "- **自检**：");
    assert.notEqual(mutated, text);
    fs.writeFileSync(corePath, mutated, "utf8");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(
      res.issues.some((i) => i.code === "CORE_EMPTY_CARD_FIELD"),
      JSON.stringify(res.issues)
    );
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack catches missing required micro-card fields in CORE.md", () => {
  const pack = copyPackToTemp();
  try {
    const corePath = path.join(pack, "CORE.md");
    const updated = fs
      .readFileSync(corePath, "utf8")
      .replace("- **自检**：", "- **检查**：");
    fs.writeFileSync(corePath, updated, "utf8");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === "CORE_MISSING_CARD_FIELD"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Identity: CORE <-> manifest consistency and duplicate IDs
// ---------------------------------------------------------------------------

test("lintPack catches mismatched principle IDs between CORE.md and manifest.json", () => {
  const pack = copyPackToTemp();
  try {
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = readPackManifest(pack);
    manifest.principles[0]!.id = "P-FAKE-99";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === "PRINCIPLE_ID_MISMATCH"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack catches duplicate principle IDs inside CORE.md", () => {
  const pack = copyPackToTemp();
  try {
    const corePath = path.join(pack, "CORE.md");
    const text = fs.readFileSync(corePath, "utf8");
    const firstId = readPackManifest(pack).principles[0]!.id;
    const headingRe = new RegExp(`^### ${firstId}[^\\n]*\\n`, "m");
    const m = headingRe.exec(text)!;
    const afterHeading = m.index + m[0].length;
    const rest = text.slice(afterHeading);
    const next = rest.search(/^### /m);
    const card = text.slice(m.index, next === -1 ? text.length : afterHeading + next);
    fs.writeFileSync(corePath, `${text.trimEnd()}\n\n${card.trimEnd()}\n`, "utf8");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    const dup = res.issues.find((i) => i.code === "CORE_DUPLICATE_PRINCIPLE_ID");
    assert.ok(dup, JSON.stringify(res.issues));
    assert.ok(dup!.message.includes(firstId));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack catches duplicate principle IDs inside manifest.json", () => {
  const pack = copyPackToTemp();
  try {
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = readPackManifest(pack);
    manifest.principles.push({ ...manifest.principles[0]! });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    const dup = res.issues.find((i) => i.code === "MANIFEST_DUPLICATE_PRINCIPLE_ID");
    assert.ok(dup, JSON.stringify(res.issues));
    assert.ok(dup!.message.includes(manifest.principles[0]!.id));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Skills: frontmatter, path escape, symlink escape
// ---------------------------------------------------------------------------

test("lintPack rejects extra YAML frontmatter keys in SKILL.md", () => {
  const pack = copyPackToTemp();
  try {
    const skPath = path.join(pack, "skills/methodology-diagnosis/SKILL.md");
    const text = fs.readFileSync(skPath, "utf8");
    const mutated = text.replace(
      "name: methodology-diagnosis\n",
      "name: methodology-diagnosis\nversion: 1.0.0\n"
    );
    fs.writeFileSync(skPath, mutated, "utf8");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(
      res.issues.some((i) => i.code === "INVALID_SKILL_FRONTMATTER_KEYS"),
      JSON.stringify(res.issues)
    );
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack rejects skill paths escaping the pack directory", () => {
  const pack = copyPackToTemp();
  try {
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = readPackManifest(pack);
    manifest.skills[0]!.path = "../outside/SKILL.md";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(
      res.issues.some((i) => i.code === "SKILL_PATH_ESCAPE"),
      JSON.stringify(res.issues)
    );
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack rejects a skill directory symlink pointing outside the pack", () => {
  const pack = copyPackToTemp();
  try {
    const outside = path.join(path.dirname(pack), "outside-skill");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, "SKILL.md"),
      "---\nname: methodology-diagnosis\ndescription: Outside skill content that must never be reachable.\n---\n\nbody\n",
      "utf8"
    );
    const linkPath = path.join(pack, "skills", "methodology-diagnosis");
    fs.rmSync(linkPath, { recursive: true, force: true });
    fs.symlinkSync(outside, linkPath, "dir");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(
      res.issues.some((i) => i.code === "SKILL_SYMLINK_ESCAPE"),
      JSON.stringify(res.issues)
    );
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack rejects a SKILL.md file symlink pointing outside the pack", () => {
  const pack = copyPackToTemp();
  try {
    const target = path.join(path.dirname(pack), "outside-SKILL.md");
    fs.writeFileSync(
      target,
      "---\nname: methodology-diagnosis\ndescription: Outside skill content that must never be reachable.\n---\n\nbody\n",
      "utf8"
    );
    const skillFile = path.join(pack, "skills", "methodology-diagnosis", "SKILL.md");
    fs.rmSync(skillFile, { force: true });
    fs.symlinkSync(target, skillFile, "file");
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    assert.ok(
      res.issues.some((i) => i.code === "SKILL_SYMLINK_ESCAPE"),
      JSON.stringify(res.issues)
    );
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Zero-leakage scan
// ---------------------------------------------------------------------------

test("lintPack catches secret, personal path, forbidden stack term, and custom denylist leakage", () => {
  const pack = copyPackToTemp();
  try {
    fs.appendFileSync(
      path.join(pack, "skills/methodology-verification/SKILL.md"),
      "\nSecret sk-test1234567890abcdef and /home/alice/work and docker and custom-corp-secret\n",
      "utf8"
    );
    const res = lintPack(pack, { extraDenylist: ["custom-corp-secret"] });
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === "LEAK_API_KEY"));
    assert.ok(res.issues.some((i) => i.code === "LEAK_PERSONAL_PATH"));
    assert.ok(
      res.issues.some((i) => i.code === "LEAK_FORBIDDEN_TERM"),
      JSON.stringify(res.issues)
    );
    assert.ok(res.issues.some((i) => i.code === "LEAK_CUSTOM_DENYLIST"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack catches custom Chinese identifier denylist substrings and regexes", () => {
  const pack = copyPackToTemp();
  try {
    fs.appendFileSync(
      path.join(pack, "skills/methodology-verification/SKILL.md"),
      "\n内部标识：内部代号甲 与 内部主机乙 以及 acme-secret\n",
      "utf8"
    );
    const res = lintPack(pack, {
      extraDenylist: ["内部代号甲", "内部主机乙", "/\\bacme-secret\\b/i"],
    });
    assert.equal(res.ok, false);
    const custom = res.issues.filter((i) => i.code === "LEAK_CUSTOM_DENYLIST");
    assert.ok(custom.length >= 3, JSON.stringify(res.issues));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});

test("lintPack catches private IPs, internal domains, system paths, and UNC leakage", () => {
  const pack = copyPackToTemp();
  try {
    fs.appendFileSync(
      path.join(pack, "skills/methodology-verification/SKILL.md"),
      "\nLeak check: 10.1.2.3 192.168.1.1 172.16.0.1 fd00::1 fe80::1 fd00:0:0:0:0:0:0:1 fe80:0:0:0:0:0:0:1 ::1 " +
        "db.prod.internal printer.local /root/secret /opt/app /tmp/cache \\\\server\\share\n",
      "utf8"
    );
    const res = lintPack(pack);
    assert.equal(res.ok, false);
    const p2 = copyPackToTemp();
    try {
      fs.appendFileSync(path.join(p2, "skills/methodology-verification/SKILL.md"), "\nCompressed ULA: fd00::1 fe80::1\n", "utf8");
      const ipv6Compressed = lintPack(p2);
      assert.equal(ipv6Compressed.ok, false);
      assert.ok(ipv6Compressed.issues.some((i) => i.code === "LEAK_PRIVATE_IP"));
    } finally {
      fs.rmSync(path.dirname(p2), { recursive: true, force: true });
    }
    assert.ok(
      res.issues.some((i) => i.code === "LEAK_PRIVATE_IP"),
      JSON.stringify(res.issues)
    );
    assert.ok(res.issues.some((i) => i.code === "LEAK_INTERNAL_DOMAIN"));
    assert.ok(res.issues.some((i) => i.code === "LEAK_SYSTEM_PATH"));
    assert.ok(res.issues.some((i) => i.code === "LEAK_UNC_PATH"));
  } finally {
    fs.rmSync(path.dirname(pack), { recursive: true, force: true });
  }
});
