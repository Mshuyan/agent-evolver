import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import type { EvolutionProposal, LintResult, ReviewContentBinding, VersionScorecard } from "../types.js";
import { copyDirAtomic, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import {
  compareSemverStrings,
  gitCommitAll,
  gitCreateReviewBranchFromDir,
  gitCurrentBranch,
  gitExportRefToDir,
  gitHasChanges,
  gitHasCommits,
  gitHasRemote,
  gitListSemverTags,
  gitPush,
  gitTag,
  gitTagExists,
  isGitRepo,
  runGit,
} from "../utils/git.js";
import { HARD_MAX_BYTES, HARD_MAX_CHINESE_CHARS, HARD_MAX_PRINCIPLE_CHINESE_CHARS, HARD_MAX_PRINCIPLES, lintPack } from "./lint.js";
import {
  bumpSemver,
  prependChangelogEntry,
  readManifest,
  writeManifest,
} from "./manifest.js";

import { fingerprintPackTree, fingerprintReviewBundle, reviewArtifactStem } from "./review-content.js";
export { fingerprintPackTree } from "./review-content.js";

export function assertPublishBranch(packDir: string, branch?: string): void {
  if (branch === undefined) return;
  const current = gitCurrentBranch(packDir);
  if (current !== branch) {
    throw new Error("Checked-out branch " + (current || "(detached HEAD)") + " does not match configured branch " + branch);
  }
}

export interface PublishOptions {
  autoGitCommitTag: boolean;
  autoGitPush: boolean;
  extraDenylist?: string[];
  commitMessage?: string;
  /**
   * Branch to push when autoGitPush is enabled (config.pack.branch).
   * Defaults to "main" only for backward compatibility with old callers.
   */
  branch?: string;
}

export interface PublishResult {
  version: string;
  tag: string;
  committed: boolean;
  pushed: boolean;
  lint: LintResult;
}

export function publishPackChanges(
  packDir: string,
  opts: PublishOptions
): PublishResult {
  const lint = lintPack(packDir, { extraDenylist: opts.extraDenylist });
  if (!lint.ok) {
    const details = lint.issues
      .filter((i) => i.severity === "error")
      .map((i) => `[${i.code}] ${i.file}: ${i.message}`)
      .join("\n");
    throw new Error(`Pack failed lint hard gate before publish:\n${details}`);
  }

  const manifest = readManifest(packDir);
  const tag = `v${manifest.packVersion}`;
  let committed = false;
  let pushed = false;

  if (opts.autoGitCommitTag && isGitRepo(packDir)) {
    // Idempotent release: when the version tag already exists, never create a
    // redundant commit or move the existing tag to a different commit.
    assertPublishBranch(packDir, opts.branch ?? (opts.autoGitPush && gitHasRemote(packDir) ? "main" : undefined));
    if (gitTagExists(packDir, tag)) {
      const exported = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-publish-tag-"));
      try {
        gitExportRefToDir(packDir, "refs/tags/" + tag, exported);
        const exact = { includeExecutable: true };
        if (fingerprintPackTree(exported, exact) !== fingerprintPackTree(packDir, exact)) {
          throw new Error("Refusing idempotent publish: existing tag " + tag + " differs from the live pack content");
        }
      } finally {
        fs.rmSync(exported, { recursive: true, force: true });
      }
    } else {
      if (!gitHasCommits(packDir) || gitHasChanges(packDir)) {
        gitCommitAll(
          packDir,
          opts.commitMessage ?? `chore(pack): release ${tag}`
        );
        committed = true;
      }
      gitTag(packDir, tag, `Methodology pack ${tag}`);
    }
    if (opts.autoGitPush && gitHasRemote(packDir)) {
      gitPush(packDir, opts.branch ?? "main", tag);
      pushed = true;
    }
  }

  return {
    version: manifest.packVersion,
    tag,
    committed,
    pushed,
    lint,
  };
}

export interface RollbackOptions {
  toTag?: string;
  reason: string;
  autoGitCommitTag?: boolean;
  autoGitPush?: boolean;
  extraDenylist?: string[];
  /** Allow rolling "forward" to a tag newer than the current version. */
  force?: boolean;
  /** Branch to push when autoGitPush is enabled (config.pack.branch). */
  branch?: string;
}

export interface RollbackResult {
  restoredFromTag: string;
  newVersion: string;
  newTag: string;
}

/**
 * Normalize a `--to` argument against existing tags: `1.0.0` is recognized as
 * `v1.0.0` when that tag exists (and vice versa). Unknown values are returned
 * unchanged so the caller can report a precise "does not exist" error.
 */
function normalizeRollbackTarget(toTag: string | undefined, tags: string[]): string | undefined {
  const trimmed = toTag?.trim();
  if (!trimmed) return undefined;
  if (tags.includes(trimmed)) return trimmed;
  const withV = trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
  if (tags.includes(withV)) return withV;
  const withoutV = trimmed.replace(/^v/, "");
  if (tags.includes(withoutV)) return withoutV;
  return trimmed;
}

/** Mirror every staged pack entry while preserving Git metadata. */
export function syncStagingToRepo(stagingDir: string, repoDir: string): void {
  const mirror = (source: string, dest: string) => {
    ensureDir(dest);
    const staged = new Map(fs.readdirSync(source, { withFileTypes: true }).map((entry) => [entry.name, entry]));
    for (const entry of fs.readdirSync(dest, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const chosen = staged.get(entry.name);
      if (!chosen || chosen.isDirectory() !== entry.isDirectory() || entry.isSymbolicLink()) {
        fs.rmSync(path.join(dest, entry.name), { recursive: true, force: true });
      }
    }
    for (const entry of staged.values()) {
      if (entry.name === ".git") continue;
      const from = path.join(source, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        mirror(from, to);
        if (fs.readdirSync(to).length === 0) fs.rmdirSync(to);
      } else if (entry.isSymbolicLink()) {
        fs.rmSync(to, { force: true });
        fs.symlinkSync(fs.readlinkSync(from), to);
      } else if (entry.isFile()) {
        writeFileAtomic(to, fs.readFileSync(from));
        if (process.platform !== "win32") fs.chmodSync(to, fs.statSync(from).mode & 0o777);
      } else {
        throw new Error("Unsupported staged pack entry: " + from);
      }
    }
  };
  mirror(stagingDir, repoDir);
}

/**
 * Rolls pack contents back to a previous stable semver tag while bumping a monotonic
 * patch release tag so downstream subscribers always pull forward cleanly without force-push.
 *
 * Safety contract: the working tree is NEVER dirtied before verification. The
 * target tag is exported into a temporary staging directory, version-bumped and
 * linted there; only after `lintPack(stagingDir)` passes are the staged files
 * synced back atomically, committed and tagged. On lint failure repoDir stays
 * byte-for-byte unchanged.
 */
/**
 * Strip local filesystem paths, credentials, emails, and private hosts/IPs from
 * a rollback reason before embedding it into public pack metadata/CHANGELOG.
 */
function sanitizePublicRollbackReason(reason: string): string {
  const cleaned = reason
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<redacted>")
    .replace(/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{16,})\b/gi, "<redacted>")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>")
    .replace(/\\\\[A-Za-z0-9._-]+\\[^\s"')\],;]+/g, "<path>")
    .replace(/\/mnt\/host-[a-z]\/[^\s"')\],;]*/gi, "<path>")
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+\/[^\s"')\],;]*/g, "<path>")
    .replace(/\/(?:root|opt|tmp)\/[^\s"')\],;]*/g, "<path>")
    .replace(/(?:^|[\s"'`(])[A-Za-z]:[/\\][^\s"')\],;]*/g, (m) => `${m.startsWith(" ") ? " " : ""}<path>`)
    .replace(/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g, "<ip>")
    .replace(/\b[A-Za-z0-9][A-Za-z0-9-]*\.(?:internal|local|corp|lan)\b/gi, "<host>")
    .trim();
  return cleaned || "Automated rollback";
}

export function rollbackPack(
  packDir: string,
  opts: RollbackOptions
): RollbackResult {
  if (!isGitRepo(packDir)) {
    throw new Error(`Cannot rollback: ${packDir} is not a git repository`);
  }

  if (gitHasChanges(packDir)) throw new Error("Cannot rollback a dirty pack working tree");
  if (opts.autoGitCommitTag ?? true) {
    assertPublishBranch(packDir, opts.branch ?? (opts.autoGitPush && gitHasRemote(packDir) ? "main" : undefined));
  }
  const currentManifest = readManifest(packDir);
  const currentVersion = currentManifest.packVersion;
  const tags = gitListSemverTags(packDir);
  if (tags.length === 0) {
    throw new Error("No semver tags found in methodology pack repository");
  }

  let targetTag = normalizeRollbackTarget(opts.toTag, tags);
  if (!targetTag) {
    const older = tags.filter(
      (t) => compareSemverStrings(t, `v${currentVersion}`) < 0
    );
    targetTag = older[older.length - 1];
  }
  if (!targetTag) {
    throw new Error(
      `No previous semver tag earlier than v${currentVersion} found to roll back to`
    );
  }
  if (!tags.includes(targetTag)) {
    throw new Error(`Target rollback tag "${targetTag}" does not exist`);
  }
  if (compareSemverStrings(targetTag, `v${currentVersion}`) > 0 && !opts.force) {
    throw new Error(
      `Refusing forward rollback: target ${targetTag} is newer than current v${currentVersion}. Pass force:true to override.`
    );
  }

  let newVersion = bumpSemver(currentVersion, "patch");
  while (gitTagExists(packDir, `v${newVersion}`)) {
    newVersion = bumpSemver(newVersion, "patch");
  }
  const newTag = `v${newVersion}`;
  const today = new Date().toISOString().slice(0, 10);
  const safeReason = sanitizePublicRollbackReason(opts.reason);

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-rollback-"));
  const stagingDir = path.join(stagingRoot, "pack");
  try {
    gitExportRefToDir(packDir, "refs/tags/" + targetTag, stagingDir);

    const restoredManifest = readManifest(stagingDir);

    // Update CORE.md header version to the monotonic rollback release version.
    const corePath = path.join(stagingDir, "CORE.md");
    if (fs.existsSync(corePath)) {
      const coreText = fs.readFileSync(corePath, "utf8");
      const updatedCore = coreText.replace(
        /(`CORE\.md`\s+v)\d+\.\d+\.\d+/,
        `$1${newVersion}`
      );
      writeFileAtomic(corePath, updatedCore);
    }

    restoredManifest.packVersion = newVersion;
    restoredManifest.updatedAt = new Date().toISOString();
    restoredManifest.changelogSummary = `Rollback to ${targetTag}: ${safeReason}`;
    writeManifest(stagingDir, restoredManifest);

    prependChangelogEntry(
      path.join(stagingDir, "CHANGELOG.md"),
      newVersion,
      today,
      [`Rolled back methodology content to ${targetTag}: ${safeReason}`],
      "Rollback"
    );

    const lint = lintPack(stagingDir, { extraDenylist: opts.extraDenylist });
    if (!lint.ok) {
      throw new Error(
        `Rollback artifact failed lint: ${lint.issues.map((i) => `[${i.code}] ${i.file}: ${i.message}`).join("; ")}`
      );
    }

    // Verified: now (and only now) touch repoDir.
    syncStagingToRepo(stagingDir, packDir);

    if (opts.autoGitCommitTag ?? true) {
      gitCommitAll(
        packDir,
        `revert(pack): rollback to ${targetTag} as ${newTag} (${safeReason})`
      );
      gitTag(packDir, newTag, `Rollback to ${targetTag}: ${safeReason}`);
      if (opts.autoGitPush && gitHasRemote(packDir)) {
        gitPush(packDir, opts.branch ?? "main", newTag);
      }
    }

    return {
      restoredFromTag: targetTag,
      newVersion,
      newTag,
    };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export interface GlobalReviewArtifact extends ReviewContentBinding {
  schemaVersion: 1;
  date: string;
  version: string;
  summary: string;
  repoDir: string;
  reviewBranch: string | null;
  proposal: EvolutionProposal;
  scorecard: VersionScorecard | null;
  createdAt: string;
  reviewBundleDir: string;
  reviewCommit?: string;
  publishedFingerprint?: string;
  appliedAt?: string;
  appliedVersion?: string;
}

export type PendingGlobalReview = GlobalReviewArtifact & { reviewArtifactPath: string };

export function listGlobalReviews(paths: EvolverPaths): PendingGlobalReview[] {
  if (!fs.existsSync(paths.reviewsDir)) return [];
  return fs.readdirSync(paths.reviewsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .flatMap((entry) => {
      const reviewArtifactPath = path.join(paths.reviewsDir, entry.name);
      const record = readJson<GlobalReviewArtifact | null>(reviewArtifactPath, null);
      if (!record || record.schemaVersion !== 1 || record.appliedAt ||
          !/^\d+\.\d+\.\d+$/.test(record.version) || typeof record.repoDir !== "string" ||
          typeof record.createdAt !== "string" || typeof record.date !== "string" || !record.proposal) return [];
      return [{ ...record, reviewArtifactPath }];
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || compareSemverStrings(b.version, a.version) ||
      b.reviewArtifactPath.localeCompare(a.reviewArtifactPath));
}

export interface PublishReviewArtifactOptions {
  repoDir: string;
  stagedDir: string;
  newVersion: string;
  dateStr: string;
  reviewsDir: string;
  summary: string;
  proposal: EvolutionProposal;
  scorecard?: VersionScorecard;
  baseVersion?: string;
}

export interface PublishReviewArtifactResult {
  reviewArtifactPath: string;
  reviewMarkdownPath: string;
  reviewBranch: string | null;
}

/**
 * Persist a human-review artifact (JSON + Markdown) for a staged evolution and,
 * when repoDir is a git repository with commits, stage the exact stagedDir
 * contents on a dedicated `evolve/review-<date>-v<version>` branch via a
 * disposable worktree — the main branch working tree is never touched.
 */
export function publishReviewArtifact(
  opts: PublishReviewArtifactOptions
): PublishReviewArtifactResult {
  ensureDir(opts.reviewsDir);
  const digest = fingerprintReviewBundle(opts.stagedDir);
  const base = reviewArtifactStem(opts.reviewsDir, opts.dateStr + "-v" + opts.newVersion, digest);
  const reviewArtifactPath = path.join(opts.reviewsDir, `${base}.json`);
  const reviewMarkdownPath = path.join(opts.reviewsDir, `${base}.md`);
  const reviewBranchName = "evolve/review-" + base;
  const reviewBundleDir = path.join(opts.reviewsDir, base);
  copyDirAtomic(opts.stagedDir, reviewBundleDir, { preserveSymlinks: true });
  if (fingerprintReviewBundle(reviewBundleDir) !== digest) {
    throw new Error("Review storage did not preserve the staged pack content");
  }

  const artifact: GlobalReviewArtifact = {
    schemaVersion: 1,
    date: opts.dateStr,
    version: opts.newVersion,
    summary: opts.summary,
    repoDir: opts.repoDir,
    reviewBranch: null,
    reviewBundleDir,
    contentSha256: digest,
    proposal: opts.proposal,
    scorecard: opts.scorecard ?? null,
    createdAt: new Date().toISOString(),
    baseVersion: opts.baseVersion ?? readManifest(opts.repoDir).packVersion,
    baseFingerprint: fingerprintPackTree(opts.repoDir),
  };

  let reviewBranch: string | null = null;
  if (isGitRepo(opts.repoDir) && gitHasCommits(opts.repoDir)) {
    gitCreateReviewBranchFromDir(
      opts.repoDir,
      reviewBranchName,
      opts.stagedDir,
      `review(pack): stage v${opts.newVersion} for human review (${opts.dateStr})`
    );
    reviewBranch = reviewBranchName;
    artifact.reviewBranch = reviewBranch;
    artifact.reviewCommit = runGit(["rev-parse", "--verify", "refs/heads/" + reviewBranch], { cwd: opts.repoDir });
  }

  writeFileAtomic(reviewMarkdownPath, renderReviewMarkdown({ ...opts, stagedDir: reviewBundleDir }, reviewBranchName));
  writeJsonAtomic(reviewArtifactPath, artifact);
  return {
    reviewArtifactPath,
    reviewMarkdownPath,
    reviewBranch,
  };
}

function renderReviewMarkdown(
  opts: PublishReviewArtifactOptions,
  reviewBranchName: string
): string {
  const { proposal, scorecard } = opts;
  const lines: string[] = [
    `# 方法论包演进审查单 — v${opts.newVersion}（${opts.dateStr}）`,
    "",
    `- 计划审查分支：\`${reviewBranchName}\`（仓库无提交时不创建）`,
    `- 包仓库：\`${opts.repoDir}\``,
    `- 暂存目录：\`${opts.stagedDir}\``,
    "",
    "## 提案摘要",
    "",
    opts.summary,
    "",
    proposal.analysisSummary,
    "",
    "## 变更列表",
    "",
    "### 原则变更",
    "",
  ];

  if (proposal.principleChanges.length === 0) {
    lines.push("（无）");
  } else {
    for (const ch of proposal.principleChanges) {
      lines.push(
        `- \`${ch.action}\` **${ch.id}** ${ch.title}（domain: ${ch.domain}；playbook: ${ch.playbook}${ch.demoteToSkill ? `；demoteToSkill: ${ch.demoteToSkill}` : ""}）`
      );
    }
  }
  lines.push("", "### Skill 更新", "");
  if (proposal.skillUpdates.length === 0) {
    lines.push("（无）");
  } else {
    for (const sk of proposal.skillUpdates) {
      const preview = (sk.replaceBodyMarkdown ?? sk.sectionMarkdown ?? sk.appendSectionMarkdown ?? "").trim().split("\n")[0] ?? "";
      lines.push(`- \`${sk.name}\`：${preview}`);
    }
  }
  lines.push("", "### Changelog 要点", "");
  for (const b of proposal.changelogBullets.length > 0
    ? proposal.changelogBullets
    : [proposal.analysisSummary]) {
    lines.push(`- ${b}`);
  }

  lines.push("", "## L0–L3 发现", "");
  if (proposal.l0ToL3Findings.length === 0) {
    lines.push("（无）");
  } else {
    for (const f of proposal.l0ToL3Findings) {
      lines.push(
        `- **${f.mistakeClass}**（${f.severity} → ${f.recommendedAction}）`,
        `  - L0 症状：${f.l0Symptom}`,
        `  - L1 动作错误：${f.l1ActionError}`,
        `  - L2 流程缺口：${f.l2ProcessGap}`,
        `  - L3 认知根因：${f.l3CognitiveRootCause}`
      );
    }
  }

  const sc = proposal.selfCritiquePass;
  lines.push(
    "",
    "## 自我批判",
    "",
    `- 过拟合风险：${sc.overfittingRisk}`,
    `- 副作用风险：${sc.sideEffectRisk}`,
    `- 泄露自检：${sc.leakageCheckPassed ? "通过" : "未通过"}`,
    `- 备注：${sc.notes || "（无）"}`,
    ...(sc.missing ? ["- ⚠️ 运行器未输出自我批判段（missing）"] : [])
  );

  if (scorecard) {
    lines.push(
      "",
      "## 评分卡摘要",
      "",
      `- 扫描会话/弧/事件：${scorecard.totalSessionsScanned} / ${scorecard.totalArcsScanned} / ${scorecard.totalIncidents}`,
      `- 回滚判定：${scorecard.rollbackDecision.tier}（shouldRollback=${scorecard.rollbackDecision.shouldRollback}）— ${scorecard.rollbackDecision.reason}`
    );
    for (const v of scorecard.verdicts) {
      lines.push(`- 裁决 \`${v.principleId}\`：${v.verdict}（${v.status}）— ${v.rationale}`);
    }
  }

  lines.push(
    "",
    "## 审查清单",
    "",
    "- [ ] 提案摘要与 L0–L3 根因链路已人工审阅，无过拟合单例",
    "- [ ] 每条原则卡片微结构完整（触发/动作/反模式/自检均非空）",
    `- [ ] CORE.md 未超硬上限（${HARD_MAX_CHINESE_CHARS} 中文字 / ${HARD_MAX_PRINCIPLES} 条原则 / ${HARD_MAX_BYTES} 字节 / 单卡 ${HARD_MAX_PRINCIPLE_CHINESE_CHARS} 中文字）`,
    "- [ ] 零泄露扫描通过（密钥、私有网络地址、个人路径、业务词、自定义 denylist）",
    "- [ ] probation 原则具备观察期证据与退出/降级标准",
    "- [ ] 下沉（demote）内容已完整迁入目标 Skill，无指导丢失",
    "- [ ] 副作用风险（用户纠正、过度保守、回合膨胀）可接受",
    "- [ ] 回滚目标 tag 存在且内容可通过 lint 硬门禁",
    "- [ ] 审查通过后合并审查分支并按发版流程 commit/tag/push",
    ""
  );

  return lines.join("\n");
}