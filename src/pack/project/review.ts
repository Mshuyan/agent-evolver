import fs from "node:fs";
import path from "node:path";
import { markCandidatesPromoted } from "../../evolve/candidates.js";
import { resolveProjectRepoPaths, type ProjectPrivatePaths } from "../../paths.js";
import type { EvolutionProposal, FailedSource, ProjectEvolutionEntry, ReviewContentBinding, VersionScorecard } from "../../types.js";
import { copyDirAtomic, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../../utils/fs.js";
import { compareSemverStrings, parseSemverTuple } from "../../utils/git.js";
import { fingerprintReviewBundle, reviewArtifactStem, sha256, verifyReviewContent } from "../review-content.js";
import { lintProjectPack } from "./lint.js";
import { createInitialProjectManifest, extractProjectBlockBody, readProjectManifest } from "./manifest.js";
import { fingerprintProjectSkillTree, syncProjectArtifacts } from "./sync.js";

export function fingerprintProjectPack(project: ProjectEvolutionEntry): { version: string; fingerprint: string } {
  const paths = resolveProjectRepoPaths(project.rootPath);
  const fileDigest = (file: string) => fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
  const manifest = fs.existsSync(paths.manifestFile) ? readProjectManifest(paths.manifestFile) : createInitialProjectManifest(project);
  const charter = fs.existsSync(paths.agentsMdFile) ? extractProjectBlockBody(fs.readFileSync(paths.agentsMdFile, "utf8")) : "";
  const skills = [...manifest.skills].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .map((skill) => [skill.name, fingerprintProjectSkillTree(project.rootPath, skill)]);
  return {
    version: manifest.packVersion,
    fingerprint: sha256(JSON.stringify([fileDigest(paths.manifestFile), charter, fileDigest(paths.claudeProjectRulesFile), skills])),
  };
}

export interface ProjectReviewRecord extends ReviewContentBinding {
  projectId: string;
  projectName: string;
  rootPath: string;
  newVersion: string;
  date: string;
  summary: string;
  reviewBundleDir: string;
  proposal: EvolutionProposal;
  scorecard: VersionScorecard | null;
  createdAt: string;
  failedSources?: FailedSource[];
}

export function saveProjectReviewArtifact(opts: {
  project: ProjectEvolutionEntry;
  privatePaths: ProjectPrivatePaths;
  stagedDir: string;
  newVersion: string;
  dateStr: string;
  summary: string;
  proposal: EvolutionProposal;
  scorecard?: VersionScorecard;
  failedSources?: FailedSource[];
}): {
  reviewArtifactPath: string;
  reviewMarkdownPath: string;
  reviewBundleDir: string;
} {
  ensureDir(opts.privatePaths.reviewsDir);
  const contentSha256 = fingerprintReviewBundle(opts.stagedDir);
  const base = fingerprintProjectPack(opts.project);
  const slug = reviewArtifactStem(opts.privatePaths.reviewsDir, opts.dateStr + "-v" + opts.newVersion, contentSha256);
  const reviewArtifactPath = path.join(opts.privatePaths.reviewsDir, `${slug}.json`);
  const reviewMarkdownPath = path.join(opts.privatePaths.reviewsDir, `${slug}.md`);
  const reviewBundleDir = path.join(opts.privatePaths.reviewsDir, slug);

  copyDirAtomic(opts.stagedDir, reviewBundleDir, { preserveSymlinks: true });
  if (fingerprintReviewBundle(reviewBundleDir) !== contentSha256) throw new Error("Review storage did not preserve the staged project content");
  const record: ProjectReviewRecord = {
    contentSha256,
    baseVersion: base.version,
    baseFingerprint: base.fingerprint,
    projectId: opts.project.id,
    projectName: opts.project.name,
    rootPath: opts.project.rootPath,
    newVersion: opts.newVersion,
    date: opts.dateStr,
    summary: opts.summary,
    reviewBundleDir,
    proposal: opts.proposal,
    scorecard: opts.scorecard ?? null,
    ...(opts.failedSources?.length ? { failedSources: opts.failedSources } : {}),
    createdAt: new Date().toISOString(),
  };

  const mdLines = [
    `# Project Evolution Review: ${opts.project.name} (v${opts.newVersion} / ${opts.dateStr})`,
    "",
    `- **Project ID**: \`${opts.project.id}\``,
    `- **Root**: \`${opts.project.rootPath}\``,
    `- **Summary**: ${opts.summary}`,
    ...(opts.failedSources?.length ? ["- **Incomplete collection**: " +
      opts.failedSources.map(({ source, error }) => source + " (" + error + ")").join(", ")] : []),
    `- **Bundle**: \`${reviewBundleDir}\``,
    "",
    "## Proposed Principle Changes",
    ...(opts.proposal.principleChanges.length === 0
      ? ["- None"]
      : opts.proposal.principleChanges.map(
          (c) => `- \`${c.action}\` **${c.id}** ${c.title} (playbook: \`${c.playbook}\`)`
        )),
    "",
    "## Apply Command",
    `Run \`agent-evolver project apply "${opts.project.rootPath}"\` after reviewing.`,
    "",
  ];
  writeFileAtomic(reviewMarkdownPath, mdLines.join("\n"));
  writeJsonAtomic(reviewArtifactPath, record);

  return { reviewArtifactPath, reviewMarkdownPath, reviewBundleDir };
}

export function applyProjectReviewArtifact(
  project: ProjectEvolutionEntry,
  privatePaths: ProjectPrivatePaths,
  reviewPathOrDir?: string,
  opts?: { extraDenylist?: string[]; expectedDigest?: string }
): { version: string; reviewJsonPath: string; updatedFiles: string[] } {
  if (!fs.existsSync(privatePaths.reviewsDir) && !reviewPathOrDir) {
    throw new Error(`No pending review artifacts found for project ${project.name}`);
  }

  let reviewJsonPath: string;
  if (reviewPathOrDir) {
    const resolved = path.resolve(reviewPathOrDir);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      reviewJsonPath = `${resolved}.json`;
    } else {
      reviewJsonPath = resolved;
    }
  } else {
    const jsonFiles = fs
      .readdirSync(privatePaths.reviewsDir)
      .filter((n) => n.endsWith(".json"))
      .sort();
    if (jsonFiles.length === 0) {
      throw new Error(`No pending review JSON artifacts found in ${privatePaths.reviewsDir}`);
    }
    reviewJsonPath = path.join(privatePaths.reviewsDir, jsonFiles[jsonFiles.length - 1]!);
  }

  const record = readJson<ProjectReviewRecord | null>(reviewJsonPath, null);
  const bundle = reviewJsonPath.slice(0, -".json".length);
  if (!record || record.projectId !== project.id || record.reviewBundleDir !== bundle ||
      !fs.existsSync(bundle) || !fs.lstatSync(bundle).isDirectory()) {
    throw new Error("Invalid review artifact or wrong project: " + reviewJsonPath);
  }
  verifyReviewContent(record, bundle, opts?.expectedDigest);
  const base = fingerprintProjectPack(project);
  if (base.version !== record.baseVersion || base.fingerprint !== record.baseFingerprint) {
    throw new Error("Project review is stale: live project pack differs from the reviewed base");
  }
  if (!parseSemverTuple(record.newVersion) || compareSemverStrings(record.newVersion, base.version) <= 0) {
    throw new Error("Review version is not newer than the live project pack: " + record.newVersion);
  }
  const staged = readProjectManifest(path.join(bundle, "manifest.json"));
  if (staged.projectId !== project.id || staged.packVersion !== record.newVersion) {
    throw new Error("Review bundle project or version does not match: " + reviewJsonPath);
  }
  const lint = lintProjectPack(bundle, { extraDenylist: opts?.extraDenylist, layout: "staged" });
  if (!lint.ok) {
    throw new Error(
      `Review bundle failed lint check: ${lint.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")}`
    );
  }

  const repo = resolveProjectRepoPaths(project.rootPath);
  const previous = fs.existsSync(repo.manifestFile) ? readProjectManifest(repo.manifestFile).principles : [];
  const previousStatus = new Map(previous.map(({ id, status }) => [id, status]));
  const promoted = staged.principles.filter(({ id, status }) =>
    !previousStatus.has(id) || (status === "active" && previousStatus.get(id) === "probation"))
    .map(({ targetMistakeClass }) => targetMistakeClass);
  const synced = syncProjectArtifacts(
    project,
    privatePaths,
    bundle,
    record.newVersion
  );
  markCandidatesPromoted(privatePaths.candidatesFile, promoted);
  return {
    version: synced.version,
    reviewJsonPath,
    updatedFiles: synced.updatedFiles,
  };
}
