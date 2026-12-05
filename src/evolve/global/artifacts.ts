import fs from "node:fs";
import path from "node:path";
import { isPathWithinProject } from "../../collect/collector.js";
import {
  applyCoreAndManifestChanges,
  applySkillUpdate,
  bumpSemver,
  prependChangelogEntry,
  readManifest,
  writeManifest,
} from "../../pack/manifest.js";
import type { SyncNowResult } from "../../sync/syncer.js";
import type { EvolverConfig, EvolutionProposal, HardenSuggestion, LintResult, ReviewerFeedback, VersionScorecard } from "../../types.js";
import { copyTreePreservingLinks, writeFileAtomic } from "../../utils/fs.js";
import { copyTrackedWorkTree, gitHasChanges, gitResolveRepoRoot, isGitRepo } from "../../utils/git.js";

export function assertCleanPackRepo(packDir: string): void {
  if (isGitRepo(packDir) && gitHasChanges(packDir)) {
    throw new Error("Cannot publish staged changes with a dirty pack working tree or index");
  }
}

export function assertCompleteSync(result: SyncNowResult): void {
  const incomplete = result.skippedTargets.filter(({ target }) => result.incompleteTargets.includes(target));
  if (result.incompleteTargets.length) {
    throw new Error("Incomplete target sync: " + (incomplete.length
      ? incomplete.map(({ target, reason }) => target + " (" + reason + ")").join("; ")
      : result.incompleteTargets.join(", ")));
  }
}

export function assertSeparateGlobalPack(config: EvolverConfig, packDir: string): void {
  const registered = config.projects?.registered ?? [];
  if (registered.length === 0 || !fs.existsSync(packDir)) return;
  const canonicalPack = fs.realpathSync(packDir);
  const packGitRoot = gitResolveRepoRoot(canonicalPack) ?? canonicalPack;
  for (const project of registered) {
    const root = fs.existsSync(project.rootPath) ? fs.realpathSync(project.rootPath) : project.rootPath;
    const projectGitRoot = gitResolveRepoRoot(root) ?? root;
    if (isPathWithinProject(canonicalPack, root) || isPathWithinProject(root, canonicalPack) ||
        (isPathWithinProject(packGitRoot, projectGitRoot) && isPathWithinProject(projectGitRoot, packGitRoot))) {
      throw new Error("Global methodology pack overlaps a registered project repository: " + project.name);
    }
  }
}

export function stageGlobalProposal(packDir: string, stagingPack: string, date: string, proposal: EvolutionProposal): string {
  if (proposal.bumpLevel === "none" || (!proposal.principleChanges.length && !proposal.skillUpdates.length)) {
    throw new Error("Cannot stage a proposal without pack changes");
  }
  const manifest = readManifest(packDir);
  if (isGitRepo(packDir)) copyTrackedWorkTree(packDir, stagingPack);
  else copyDirExcludingGit(packDir, stagingPack);
  const nextVersion = bumpSemver(
    manifest.packVersion,
    proposal.bumpLevel
  );

  if (proposal.principleChanges.length > 0) {
    applyCoreAndManifestChanges(stagingPack, proposal.principleChanges, nextVersion);
  } else {
    const m = readManifest(stagingPack);
    m.packVersion = nextVersion;
    m.updatedAt = new Date().toISOString();
    writeManifest(stagingPack, m);
  }

  for (const sk of proposal.skillUpdates) {
    if (!/^[a-zA-Z0-9_-]+$/.test(sk.name)) throw new Error("Invalid global Skill name");
    const skFile = path.join(stagingPack, "skills", sk.name, "SKILL.md");
    if (fs.existsSync(skFile)) applySkillUpdate(skFile, sk);
  }

  const bullets =
    proposal.changelogBullets.length > 0
      ? proposal.changelogBullets
      : [proposal.analysisSummary];
  prependChangelogEntry(
    path.join(stagingPack, "CHANGELOG.md"),
    nextVersion,
    date,
    bullets,
    "Changed"
  );

  const updatedManifest = readManifest(stagingPack);
  updatedManifest.changelogSummary = bullets[0] ?? proposal.analysisSummary;
  writeManifest(stagingPack, updatedManifest);
  return nextVersion;
}

export function pubLabel(mode: "daily" | "weekly"): string {
  return mode === "weekly" ? "weekly consolidation" : "daily retro";
}

function copyDirExcludingGit(srcDir: string, destDir: string): void {
  copyTreePreservingLinks(srcDir, destDir, (source) => path.basename(source).toLowerCase() !== ".git");
}

interface RetroInfo {
  date: string;
  mode: "daily" | "weekly";
  action: string;
  scorecard: VersionScorecard;
  proposal?: EvolutionProposal;
  lint?: LintResult;
  note: string;
  runnerUsed?: string;
  usedFallback?: boolean;
  reviewerOutcome?: ReviewerFeedback | null;
  hardenSuggestions?: HardenSuggestion[];
  reviewArtifactPath?: string | null;
  reviewBranch?: string | null;
  reviewWindow?: { from: string; to: string; truncated?: boolean };
}

export function writeRetroReport(retroPath: string, info: RetroInfo): void {
  const lines: string[] = [
    `# Agent Evolution Retro (${info.date} / ${info.mode})`,
    "",
    `- **Action**: \`${info.action}\``,
    `- **Active Version**: \`${info.scorecard.activeVersion ?? "none"}\``,
    `- **Sessions / Arcs / Incidents**: ${info.scorecard.totalSessionsScanned} / ${info.scorecard.totalArcsScanned} / ${info.scorecard.totalIncidents}`,
    `- **Note**: ${info.note}`,
  ];

  if (info.reviewWindow) {
    lines.push(
      `- **Review Window**: ${info.reviewWindow.from} ~ ${info.reviewWindow.to}${info.reviewWindow.truncated ? " (capped at 30 days)" : ""}`
    );
  }
  if (info.runnerUsed) {
    lines.push(
      `- **Runner**: \`${info.runnerUsed}\` (usedFallback: ${info.usedFallback ? "yes" : "no"})`
    );
  }
  if (info.reviewerOutcome) {
    const r = info.reviewerOutcome;
    lines.push(
      `- **Reviewer**: ${r.approved ? "approved" : "rejected"}${r.blockingIssues.length > 0 ? ` — blocking: ${r.blockingIssues.join("; ")}` : ""}`
    );
    if (r.warnings.length > 0) lines.push(`  - Warnings: ${r.warnings.join("; ")}`);
    if (r.notes) lines.push(`  - Notes: ${r.notes}`);
  }
  if (info.reviewArtifactPath || info.reviewBranch) {
    lines.push(`- **Review Artifact**: ${info.reviewArtifactPath ?? "(none)"}`);
    lines.push(`- **Review Branch**: \`${info.reviewBranch ?? "(none)"}\``);
  }

  lines.push(
    "",
    "## Version Efficacy Scorecard",
    `- Reach targets: ${info.scorecard.reach.deployedTargets.join(", ") || "none"}`,
    `- Rollback decision: \`${info.scorecard.rollbackDecision.tier}\` — ${info.scorecard.rollbackDecision.reason}`
  );

  if (info.proposal) {
    lines.push("", "## Analysis Summary", info.proposal.analysisSummary);
    const sc = info.proposal.selfCritiquePass;
    lines.push(
      "",
      "## Self-Critique Pass",
      `- Overfitting risk: ${sc.overfittingRisk}`,
      `- Side-effect risk: ${sc.sideEffectRisk}`,
      `- Leakage check passed: ${sc.leakageCheckPassed ? "yes" : "no"}`,
      ...(sc.missing ? ["- ⚠️ Missing: runner omitted selfCritiquePass"] : []),
      `- Notes: ${sc.notes}`
    );
  }

  if (info.hardenSuggestions && info.hardenSuggestions.length > 0) {
    lines.push("", "## Harden Suggestions");
    for (const s of info.hardenSuggestions) {
      lines.push(
        `- [${s.mechanism}] ${s.title} (class: ${s.targetMistakeClass}${s.relatedPrincipleId ? `, principle: ${s.relatedPrincipleId}` : ""}) — ${s.description}`
      );
    }
  }

  if (info.lint && !info.lint.ok) {
    lines.push("", "## Lint Rejection Details");
    for (const issue of info.lint.issues) {
      lines.push(`- [${issue.code}] ${issue.file}: ${issue.message}`);
    }
  }

  writeFileAtomic(retroPath, `${lines.join("\n")}\n`);
}
