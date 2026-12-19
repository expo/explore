import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter, configure } from "@zip.js/zip.js";
import { loadReport, MAX_METADATA_BYTES } from "./agent-api.js";
import { MAX_ASSET_BYTES, manifestBody, PREVIEW_ASSET } from "./preview-manifest.js";
import { publishCiReportComment, readCiReportInput, type CiReportInput } from "./artifact.js";
import { retryGitHubLookup } from "./github-lookup.js";
import { readZipDirectory, readZipEntry } from "./zip-reader.js";
import { reviewChangeCount, reviewDevice } from "./pr-comment-body.js";
import { isTargetId, warnIgnoredExpiry, type ExplorePlatform } from "../config/explore-config.js";
import type { RunTarget } from "../types.js";
import { targetParameter } from "./viewer-links.js";
import type { ArtifactReport } from "../contracts/artifact-report.js";
import { normalizePublicReviewForReading } from "../contracts/review-validation.js";
import { EXPLORATION_REPORT_KIND, type ExplorationReport } from "../contracts/standalone-report.js";
import { compareTitleMarkdown, type CompareReviewPresentation } from "../contracts/review.js";
import { CiError, toCiError } from "../shared/ci-errors.js";
import { TOOL_ROOT, packageBin } from "../shared/package-paths.js";

/**
 * `ci:deploy`: publish one token-gated Expo Hosting deployment for a packaged review.
 *
 * The deployment is the prebuilt preview export of viewer-host (routes `/p/[token]`, see viewer-host/README.md) plus
 * the report as static files under the link's token: each target's manifest at `p/<token>/targets/<target>.json` and
 * every screenshot at `p/<token>/assets/<sha256>.<ext>`. Nothing is encrypted; the 160-bit token in every path is what
 * keeps them private. The Worker serves the Viewer at `/p/<token>` and answers 404 to everything else. A deployment
 * lasts as long as Expo Hosting keeps it (it deletes deployments without an alias after 30 days on Free, 90 on paid
 * plans); Explore sets no expiry of its own. The report job already published the GitHub artifact links, so a failed
 * deployment leaves the comment on the download-and-drop flow.
 */
export type CommandRunner = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv })
  => { status: number | null; stdout: string; stderr: string };

export type PreviewReportInput = {
  /** Set by the matrix workflows; the preview then serves this report at manifest.json?platform=<platform>. */
  platform?: ExplorePlatform;
  /**
   * The capture target, set by the matrix workflows (wins over `platform`): the preview serves the report as
   * `targets/<target id>.json`, selected by manifest.json?target=<id> (?platform=<id> for a target named after its platform).
   */
  target?: RunTarget;
  inputPath: string;
  /** The `ci:report` output directory: review.json and assets/. */
  reportPath: string;
  artifactUrl: string;
};

export type PreviewDeployOptions = (PreviewReportInput | {
  /** One report per platform from the same run, deployed together behind one token. */
  reports: PreviewReportInput[];
}) & {
  environment?: NodeJS.ProcessEnv;
  transport?: typeof fetch;
  run?: CommandRunner;
  /** Pause between `eas deploy` attempts and between GitHub lookups that may succeed later; tests replace it so retries take no real time. */
  sleep?: (milliseconds: number) => Promise<void>;
  /** The preview export (client/ and server/); defaults to the one shipped in this package. */
  exportPath?: string;
  now?: () => number;
  random?: (bytes: number) => Uint8Array;
  /** Called with the URL token before it appears in any output, so CI can mask it. */
  onSecret?: (secret: string) => void;
  /** Milliseconds to keep re-checking a fresh deployment before giving up. */
  verifyTimeoutMs?: number;
};

export type PreviewDeployResult = {
  previewUrl: string;
  /** ISO instant, or null when the link does not expire. */
  expiresAt: string | null;
  deploymentId: string;
  deploymentUrl: string;
  project: string;
  owner: string;
  /** The first (or only) report's archive, as before; `reports` lists every platform's. */
  reportSha256: string;
  reportBytes: number;
  reports: Array<{ platform?: ExplorePlatform; target?: RunTarget; artifactUrl: string; reportSha256: string; reportBytes: number }>;
  headSha: string;
  /** A comparison's link is in the run summary only: callers must not print previewUrl, which is unmasked for it. */
  linkedFromRunSummary?: true;
};

export const PREVIEW_EXPORT_PATH = join(TOOL_ROOT, "dist", "hosting-preview");
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** The largest report ZIP a hosted preview serves. */
export const MAX_REPORT_BYTES = 256 * 1024 * 1024;
const ZIP_DATE = new Date("2000-01-01T00:00:00Z");
const PLATFORM_LABELS: Record<ExplorePlatform, string> = { ios: "iOS", android: "Android", web: "Web" };

/** The target of a report from before targets, or of a config without them: its platform, under the platform's name. */
export function platformTarget(platform: ExplorePlatform): RunTarget {
  return { id: platform, platform, label: PLATFORM_LABELS[platform] };
}

/** The manifest.json query that selects a target (see targetParameter): `?platform=ios` for configs without targets, as before. */
function targetQuery(target: RunTarget): string {
  const [key, value] = targetParameter(target.id);
  return `?${key}=${value}`;
}

/** A target as untrusted JSON names it (a report's review.runtime.target): its id, platform and a plain label, or undefined. */
function readTarget(value: unknown): RunTarget | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, platform, label } = value as Record<string, unknown>;
  if (!isTargetId(id) || (platform !== "ios" && platform !== "android" && platform !== "web")) return undefined;
  const shown = typeof label === "string" ? listingLabel(label) : "";
  return { id, platform, label: shown || PLATFORM_LABELS[platform] };
}

function assertTargets(targets: RunTarget[], message: string, nextAction: string): void {
  // At most 8, as a config names: the Worker refuses a longer listing.
  if (!targets.length || targets.length > 8 || targets.some(target => !isTargetId(target.id) || (target.platform !== "ios" && target.platform !== "android" && target.platform !== "web"))
    || new Set(targets.map(target => target.id)).size !== targets.length) throw previewError("PREVIEW_REPORTS_INVALID", message, nextAction);
}

function base32(bytes: Uint8Array): string {
  let bits = 0; let value = 0; let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

const defaultRun: CommandRunner = (command, args, options) => spawnSync(command, args, {
  cwd: options.cwd, env: options.env, encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024,
});

function deployError(code: string, message: string, nextAction: string, extra: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {}): CiError {
  return new CiError({ code, stage: "publication", message, nextAction, ...extra });
}

function lastLine(text: string): string {
  return text.trim().split("\n").map(line => line.trim()).filter(Boolean).at(-1) ?? "";
}

const DEPLOY_ATTEMPTS = 3;
/** eas: "This account has reached the limit of 5 aliases from the Free plan." */
const ALIAS_LIMIT = /reached the limit of \d+ aliases[^\n]*/;
const DEPLOY_RETRY_DELAYS_MS = [5_000, 15_000] as const;

/**
 * Expo Hosting serves static files with its own headers, so the screenshots and manifests cannot carry the Worker's
 * `noindex`; this keeps crawlers from fetching them. The page and API stay crawlable, so a crawler still sees their `noindex`.
 */
export const PREVIEW_ROBOTS = "User-agent: *\nDisallow: /p/*/assets/\nDisallow: /p/*/targets/\n";

/**
 * The tail of what a command printed, stderr first, without the secrets: the EXPO_TOKEN should eas ever echo it, and the
 * link's token, which every static file's path carries (eas names the file whose upload failed).
 */
function commandOutput(result: ReturnType<CommandRunner>, secrets: Array<string | undefined>): string {
  const lines = `${result.stderr}\n${result.stdout}`.split("\n").map(line => line.trimEnd()).filter(Boolean);
  let tail = lines.slice(-30).join("\n");
  for (const secret of secrets) if (secret) tail = tail.split(secret).join("***");
  return tail;
}

/** `eas whoami` has no JSON output; its account list is one `• name (Role: …)` line per account. */
export function whoamiAccounts(stdout: string): string[] {
  const accounts = stdout.split("\n").map(line => /^\s*[•*-]\s+([a-z0-9][a-z0-9_-]*)(?:\s+\(Role: [^)]*\))?\s*$/.exec(line)?.[1]).filter((name): name is string => !!name);
  if (accounts.length) return accounts;
  const single = /^\s*([a-z0-9][a-z0-9_-]*)\s*$/.exec(stdout.trim().split("\n").at(-1) ?? "")?.[1];
  return single ? [single] : [];
}

/** The dedicated preview project: `report.preview.project`, or `<repository name>-explore`. */
export function previewProjectSlug(repository: string, configured?: string): string {
  if (configured) return configured;
  const name = repository.split("/")[1]?.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") ?? "";
  const slug = `${name.slice(0, 50).replace(/-+$/, "") || "app"}-explore`;
  return slug;
}

/** Report files a sealed ZIP may carry at its root: a PR review or a standalone exploration report. */
const REPORT_FILE_NAMES = ["review.json", "exploration.json"] as const;

/** Deterministic ZIP of the report directory: review.json or exploration.json plus assets/<sha256>.png|mp4, like GitHub's artifact download. */
export async function zipReportDirectory(reportPath: string): Promise<Uint8Array> {
  configure({ useWebWorkers: false });
  const root = await realpath(resolve(reportPath));
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { await walk(path); continue; }
      if (!(await lstat(path)).isFile()) throw new Error(`Report contains a non-regular file: ${relative(root, path)}`);
      files.push(path);
    }
  }
  await walk(root);
  const names = files.map(path => relative(root, path).split(sep).join("/"));
  const reportFile = REPORT_FILE_NAMES.find(name => names.includes(name));
  if (!reportFile || names.some(name => name !== reportFile && !/^assets\/[a-f0-9]{64}\.(png|mp4)$/.test(name))) {
    throw new Error("Report directory must contain review.json (or exploration.json) and assets/<sha256>.png or .mp4 only");
  }
  const writer = new ZipWriter(new Uint8ArrayWriter(), { lastModDate: ZIP_DATE, extendedTimestamp: false, zip64: false });
  let total = 0;
  for (const [index, path] of files.entries()) {
    const bytes = new Uint8Array(await readFile(path));
    total += bytes.byteLength;
    if (total > MAX_REPORT_BYTES) throw new Error("Report exceeds the 256 MiB hosted preview limit");
    await writer.add(names[index]!, new Uint8ArrayReader(bytes), { level: names[index] === reportFile ? 6 : 0 });
  }
  return writer.close();
}

/**
 * What a report ZIP holds, from its review.json or exploration.json: where to host it and how the target switch labels it.
 * `target` is review.runtime.target, or for reports from before targets (and explorations) the platform's own target.
 */
export type ReportZipSummary = { platform: ExplorePlatform; target: RunTarget; changes?: number; device?: string }
  & ({ kind: "review"; repository: string; runId: string; base: string; head: string } | { kind: "exploration" });

/**
 * Reads a report ZIP as `zipReportDirectory` writes it (or GitHub's download of a report artifact): one report file and
 * its assets, nothing else. It uses the hosted reader (zip-reader.ts) with its limits, so a ZIP accepted here is one a
 * hosted or local Viewer link can serve, and a crafted one cannot inflate past them.
 */
export async function readReportZip(zip: Uint8Array): Promise<ReportZipSummary> {
  if (zip.byteLength > MAX_REPORT_BYTES) throw new Error("Report exceeds the 256 MiB hosted preview limit");
  const entries = readZipDirectory(zip);
  if (!entries) throw new Error("Not a ZIP archive a hosted report can read");
  const names = [...entries.keys()].filter(name => !name.endsWith("/"));
  const reportFile = REPORT_FILE_NAMES.find(name => names.includes(name));
  if (!reportFile || names.some(name => name !== reportFile && !/^assets\/[a-f0-9]{64}\.(png|mp4)$/.test(name))) {
    throw new Error("A report ZIP must contain review.json (or exploration.json) and assets/<sha256>.png or .mp4 only");
  }
  const bytes = await readZipEntry(zip, entries.get(reportFile)!, MAX_METADATA_BYTES);
  if (!bytes) throw new Error(`${reportFile} is unreadable or larger than ${MAX_METADATA_BYTES / 1024 / 1024} MiB`);
  const report = JSON.parse(new TextDecoder().decode(bytes));
  if (reportFile === "exploration.json") {
    const exploration = (report as Partial<ExplorationReport>).exploration;
    if (report?.kind !== EXPLORATION_REPORT_KIND || !exploration || (exploration.app?.platform !== "ios" && exploration.app?.platform !== "android")) {
      throw new Error("exploration.json is not an Explore exploration report");
    }
    return { kind: "exploration", platform: exploration.app.platform, target: platformTarget(exploration.app.platform), device: `${exploration.device.model} ${exploration.device.osVersion}`.trim() };
  }
  const review = (report as Partial<ArtifactReport>).review;
  const pr = review?.pullRequest;
  // Reports from before Android support carry no platform; they are all iOS.
  const platform = review?.runtime?.platform ?? "ios";
  if (report?.kind !== "explore.report" || !review || !pr || (platform !== "ios" && platform !== "android")) {
    throw new Error("review.json is not an Explore review report");
  }
  // What the CLI later hands to git and shows in a terminal: full SHAs and plain text, or the ZIP is not a report.
  const sha = (value: unknown) => typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
  const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 1000;
  if (!sha(pr.head?.sha) || !sha(pr.base?.sha) || !text(pr.head?.ref) || !text(pr.base?.ref) || !text(pr.repository) || !text(pr.title) || !text(review.runId)) {
    throw new Error("review.json does not name its repository, title and commits as a report does");
  }
  const changes = reviewChangeCount({ review: normalizePublicReviewForReading(review) });
  const device = reviewDevice({ runtime: { deviceModel: review.runtime?.device?.model ?? "", osVersion: review.runtime?.device?.osVersion ?? "",
    ...(review.runtime?.colorSchemes ? { colorSchemes: review.runtime.colorSchemes } : {}) } });
  // A target whose platform is not the report's own is not this report's target.
  const named = readTarget(review.runtime?.target);
  const target = named?.platform === platform ? named : platformTarget(platform);
  return { kind: "review", platform, target, repository: pr.repository, runId: review.runId, base: pr.base.sha, head: pr.head.sha,
    ...(changes === undefined ? {} : { changes }), ...(device ? { device } : {}) };
}

/** iv (12 bytes) || AES-256-GCM ciphertext || tag, authenticated with the preview AAD; what the Worker decrypts. */
/** Fails fast when the Viewer export that hosted reports need is not installed, so a run does not explore for minutes before learning it cannot upload. */
export async function assertHostingExport(exportPath: string = PREVIEW_EXPORT_PATH): Promise<void> {
  await assertExport(resolve(exportPath));
}

async function assertExport(exportPath: string): Promise<void> {
  for (const path of ["client/viewer/index.html", "server/_expo/routes.json"]) {
    try { if (!(await lstat(join(exportPath, path))).isFile()) throw new Error(); }
    catch { throw deployError("PREVIEW_EXPORT_MISSING", `The hosted preview export is missing ${path}`,
      "Reinstall @expo/explore; the release tarball ships dist/hosting-preview. In a checkout, run npm run build:hosting:preview."); }
  }
}

/** A report to deploy; `file` names its manifest, `targets/<file>.json`: the target id, or `report` for a single unlisted one. */
type DeployedReport = { entry: PreviewReportInput; input: CiReportInput; target?: RunTarget; zip: Uint8Array; sha256: string; file: string };

function previewError(code: string, message: string, nextAction: string): CiError { return new CiError({ code, stage: "preflight", message, nextAction }); }

/**
 * A device label for the platform switch, safe in the deployment's .env: letters, digits and a few separators only. `eas
 * deploy` reads that file with variable expansion, so a `$` (even single-quoted) would pull the deploying process's
 * environment into the label, and a `#` or a backslash would cut or corrupt the JSON around it.
 */
function listingDevice(device: string): string {
  return device.replace(/[^\p{L}\p{N} .,()+·_:/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 120);
}
/** A target's label for the switch, as safe as a device label and shorter. */
function listingLabel(label: string): string {
  return listingDevice(label).slice(0, 80).trim();
}

/** One EXPLORE_PREVIEW_REPORTS entry, keys in the order the Worker echoes them in reports.json. */
export type PreviewListingEntry = { target: string; platform: ExplorePlatform; label?: string; path: string; changes?: number; device?: string };
/** A listing entry before the deployment's token, and so its manifest's path, is known. */
type ListingTarget = Omit<PreviewListingEntry, "path">;
function listingEntry(target: RunTarget, changes?: number, device?: string): ListingTarget {
  const label = listingLabel(target.label), shown = device ? listingDevice(device) : "";
  return { target: target.id, platform: target.platform, ...(label ? { label } : {}), ...(changes === undefined ? {} : { changes }), ...(shown ? { device: shown } : {}) };
}
/** The entry with its manifest's path, where the Worker reads it from (`path` after `label`, as reports.json leaves it out). */
function listedAt(entry: ListingTarget, path: string): PreviewListingEntry {
  const { changes, device, ...head } = entry;
  return { ...head, path, ...(changes === undefined ? {} : { changes }), ...(device === undefined ? {} : { device }) };
}
/** Where a deployment serves a target's manifest. */
export function manifestPath(token: string, file: string): string {
  return `/p/${token}/targets/${file}.json`;
}

/** The worker's EXPLORE_PREVIEW_REPORTS entries without their paths, in the order the workflow lists targets. */
export function previewReportListing(reports: ReadonlyArray<Pick<DeployedReport, "input"> & { target: RunTarget }>): ListingTarget[] {
  return reports.map(report => listingEntry(report.target, reviewChangeCount(report.input.commentState), reviewDevice(report.input.commentState)));
}

export async function deployPreview(options: PreviewDeployOptions): Promise<PreviewDeployResult> {
  const environment = options.environment ?? process.env; const transport = options.transport ?? fetch;
  const run = options.run ?? defaultRun; const now = options.now ?? Date.now; const random = options.random ?? (bytes => new Uint8Array(randomBytes(bytes)));
  const entries: PreviewReportInput[] = "reports" in options ? options.reports
    : [{ inputPath: options.inputPath, reportPath: options.reportPath, artifactUrl: options.artifactUrl }];
  if (!entries.length) throw previewError("PREVIEW_REPORTS_MISSING", "There is no platform report to deploy",
    "Pass --inputs and --reports directories holding one explore-capture and one explore-review artifact per platform.");
  const multi = entries.some(entry => entry.platform !== undefined || entry.target !== undefined);
  if (multi) {
    if (entries.some(entry => !entry.platform && !entry.target)) throw previewError("PREVIEW_REPORTS_INVALID", "Each report of a multi-target preview must name its target", "Deploy one report per target of the same run.");
    assertTargets(entries.map(entry => entry.target ?? platformTarget(entry.platform!)), "Each report of a multi-target preview must name a distinct target", "Deploy one report per target of the same run.");
  }
  const inputs: Array<{ entry: PreviewReportInput; input: CiReportInput; target?: RunTarget }> = [];
  for (const entry of entries) {
    const input = await readCiReportInput(entry.inputPath);
    // A platform-named entry takes the report's own label when the report names that target.
    const named = readTarget(input.publicReview.runtime.target);
    const target = entry.target ?? (entry.platform ? (named?.id === entry.platform ? named : platformTarget(entry.platform)) : undefined);
    inputs.push({ entry, input, ...(target ? { target } : {}) });
  }
  const first = inputs[0]!.input; const review = first.publicReview; const pr = review.pullRequest;
  if (!first.preview) throw new CiError({ code: "PREVIEW_NOT_CONFIGURED", stage: "preflight",
    message: "This review did not request a hosted preview", nextAction: "Set report.preview.hosting: eas in .expo-explore/config.yaml, or remove the deploy job." });
  // `expiresAfterDays` is what a capture from before Explore stopped setting an expiry recorded.
  if (first.preview.expiresAfterIgnored || "expiresAfterDays" in first.preview) warnIgnoredExpiry("report.preview.expiresAfter", environment);
  if (!environment.EXPO_TOKEN?.trim()) throw new CiError({ code: "EXPO_TOKEN_MISSING", stage: "preflight",
    message: "EXPO_TOKEN is required to deploy a hosted preview", nextAction: "Pass the EXPO_TOKEN secret to the deploy job; it must be able to create projects in the app's Expo account." });
  if (!environment.GITHUB_TOKEN?.trim()) throw new CiError({ code: "GITHUB_TOKEN_MISSING", stage: "preflight",
    message: "GITHUB_TOKEN is required to publish the preview link", nextAction: "Pass GITHUB_TOKEN to the deploy job with Actions read and PR comment write permissions." });
  if (pr.origin === "local") throw new Error("Local reports cannot be deployed as hosted previews");
  for (const { input } of inputs.slice(1)) {
    const other = input.publicReview;
    if (!input.preview || other.pullRequest.origin !== pr.origin || other.pullRequest.repository !== pr.repository || other.pullRequest.number !== pr.number
      || other.pullRequest.head.sha !== pr.head.sha || other.pullRequest.base.sha !== pr.base.sha || other.runId !== review.runId || other.runAttempt !== review.runAttempt) {
      throw previewError("PREVIEW_REPORTS_MISMATCH", "The target reports do not come from the same review run", "Deploy only the reports this workflow run produced for the same PR head.");
    }
  }
  const exportPath = resolve(options.exportPath ?? PREVIEW_EXPORT_PATH);
  await assertExport(exportPath);

  const reports: DeployedReport[] = [];
  for (const { entry, input, target } of inputs) {
    let zip: Uint8Array;
    try { zip = await zipReportDirectory(entry.reportPath); }
    catch (error) { throw toCiError(error, { code: "REPORT_ZIP_FAILED", stage: "export",
      nextAction: "Pass the ci:report output directory downloaded from this run's explore-review artifact." }); }
    reports.push({ entry, input, ...(target ? { target } : {}), zip, sha256: createHash("sha256").update(zip).digest("hex"), file: multi && target ? target.id : "report" });
  }

  const project = previewProjectSlug(pr.repository, first.preview.project);
  const listing = multi ? previewReportListing(reports.map(report => ({ ...report, target: report.target! }))) : undefined;
  let hosted: Awaited<ReturnType<typeof deployReports>>;
  try {
    hosted = await deployReports({
    reports: reports.map(report => ({ zip: report.zip, sha256: report.sha256, file: report.file, query: multi && report.target ? targetQuery(report.target) : "" })),
    ...(listing ? { listing } : {}), project, ...(first.preview.owner ? { owner: first.preview.owner } : {}),
    ownerHint: "Set report.preview.owner in .expo-explore/config.yaml to the account that should hold the preview project.",
    projectHint: "Give EXPO_TOKEN's account permission to create projects, or set report.preview.project to an existing project it can deploy to.",
    exportPath, environment, run, transport, now, random, ...(options.sleep ? { sleep: options.sleep } : {}),
    // The runner masks secrets in job summaries too, so a masked token would reach a comparison's summary as ***.
    // Its link appears nowhere else (not in the log), as a PR's appears only in its comment, for the same readers.
    ...(options.onSecret && pr.origin !== "compare" ? { onSecret: options.onSecret } : {}),
    verifyTimeoutMs: options.verifyTimeoutMs ?? 180_000 });
  } catch (error) {
    // The report job's comment says the report is deploying; it must now offer the download-and-drop flow instead.
    if (pr.origin !== "compare") for (const report of reports) {
      try {
        await publishCiReportComment({ inputPath: report.entry.inputPath, artifactUrl: report.entry.artifactUrl, environment, transport,
          ...commentTarget(report), previewFailed: true, ...(options.sleep ? { sleep: options.sleep } : {}) });
      } catch { /* the deployment failure is the one to report */ }
    }
    throw error;
  }
  const previewUrl = hosted.previewUrl;
  // A comparison has no pull request: its link goes to the run's summary, which the same repository readers see.
  if (pr.origin === "compare") await writeCompareSummary(environment, pr, previewUrl, reports.map(report => report.input));
  {
    let headSha = pr.head.sha;
    if (pr.origin !== "compare") for (const report of reports) {
      const published = await publishCiReportComment({ inputPath: report.entry.inputPath, artifactUrl: report.entry.artifactUrl, environment, transport,
        ...commentTarget(report), preview: { url: previewUrl, expiresAt: null }, ...(options.sleep ? { sleep: options.sleep } : {}) });
      headSha = published.headSha;
    }
    return { previewUrl, expiresAt: null, deploymentId: hosted.deploymentId, deploymentUrl: hosted.deploymentUrl,
      project, owner: hosted.owner, reportSha256: reports[0]!.sha256, reportBytes: reports[0]!.zip.byteLength,
      reports: reports.map(report => ({ ...(report.entry.platform ? { platform: report.entry.platform } : {}), ...(report.target ? { target: report.target } : {}), artifactUrl: report.entry.artifactUrl,
        reportSha256: report.sha256, reportBytes: report.zip.byteLength })), headSha,
      ...(pr.origin === "compare" ? { linkedFromRunSummary: true as const } : {}) };
  }
}

/** Which comment section and artifact a report is: its target, or (single-report runs) none. */
function commentTarget(report: DeployedReport): { target?: string; platform?: ExplorePlatform } {
  if (report.target) return { target: report.target.id, platform: report.target.platform };
  return report.entry.platform ? { platform: report.entry.platform } : {};
}

/** The comparison's job summary: what was compared, the hosted link, and each target's change count. */
export function renderCompareSummary(comparison: CompareReviewPresentation, previewUrl: string, inputs: CiReportInput[]): string {
  const platforms = inputs.map(input => {
    const changes = reviewChangeCount(input.commentState);
    const device = reviewDevice(input.commentState);
    const label = readTarget(input.publicReview.runtime.target)?.label ?? (input.publicReview.runtime.platform === "android" ? "Android" : "iOS");
    return `- ${label}${device ? ` (${device})` : ""}: ${changes === undefined ? "no review" : `${changes} ${changes === 1 ? "change" : "changes"}`}`;
  });
  return [`### Explore: ${compareTitleMarkdown(comparison)}`, "",
    `[Open the report](${previewUrl}) · [${comparison.base.sha.slice(0, 8)}..${comparison.head.sha.slice(0, 8)}](${comparison.url})`, "",
    ...platforms, ""].join("\n");
}

async function writeCompareSummary(environment: NodeJS.ProcessEnv, comparison: CompareReviewPresentation, previewUrl: string, inputs: CiReportInput[]) {
  const path = environment.GITHUB_STEP_SUMMARY;
  if (!path) return;
  await appendFile(path, renderCompareSummary(comparison, previewUrl, inputs));
}

type HostedReportInput = { zip: Uint8Array; sha256: string; file: string; query: string };
export type HostedDeployment = { previewUrl: string; expiresAt: string | null; deploymentId: string; deploymentUrl: string; aliasUrl?: string;
  /** The link is the alias, which still served an earlier deployment when the wait for it ran out. */
  aliasBehind?: true; project: string; owner: string };

/** Expo Hosting alias names: lowercase slugs, as `eas deploy --alias` normalises them. */
export const HOSTING_ALIAS = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
/** The `/p/<token>` segment the Worker gates on (viewer-host PREVIEW_TOKEN). */
export const HOSTED_TOKEN = /^[a-z2-7]{32}$/;

/**
 * Each report's manifest at `p/<token>/targets/<file>.json` and every asset once at `p/<token>/assets/<sha256>.<ext>`
 * (targets that share a screenshot share its file), under the export's client directory. Every asset's bytes must hash
 * to its name. `deployment` stamps every manifest, so a check can tell this deployment from one an alias still serves.
 * Returns, per report, the manifest written and one asset to fetch back.
 */
async function writeReportFiles(client: string, token: string, reports: HostedReportInput[], deployment: string): Promise<Array<{ manifest: string; asset?: string }>> {
  await writeFile(join(client, "robots.txt"), PREVIEW_ROBOTS);
  const root = join(client, "p", token);
  await mkdir(join(root, "targets"), { recursive: true });
  await mkdir(join(root, "assets"), { recursive: true });
  // Each asset's size as written: a target that shares the file must list the same size in its manifest.
  const assets = new Map<string, number>();
  const written: Array<{ manifest: string; asset?: string }> = [];
  for (const report of reports) {
    const loaded = await loadReport(report.zip);
    if (!loaded) throw deployError("REPORT_ZIP_FAILED", "The report ZIP is not a report the hosted Viewer can open.", "Pass the report directory or ZIP that Explore wrote.");
    const manifest = manifestBody(loaded, deployment);
    await writeFile(join(root, "targets", `${report.file}.json`), manifest);
    let first: string | undefined;
    for (const [name, entry] of loaded.entries) {
      const sha = PREVIEW_ASSET.exec(name)?.[1];
      if (!sha) continue;
      first ??= name;
      const bad = () => deployError("REPORT_ZIP_FAILED", `The report's ${name} is unreadable, larger than ${MAX_ASSET_BYTES / 1024 / 1024} MiB, or does not match its name.`,
        "Capture the report again; its screenshots are named by their SHA-256.");
      if (assets.has(name)) {
        if (assets.get(name) !== entry.size) throw bad();
        continue;
      }
      const bytes = await loaded.read(name, MAX_ASSET_BYTES);
      if (!bytes || bytes.byteLength !== entry.size || createHash("sha256").update(bytes).digest("hex") !== sha) throw bad();
      await writeFile(join(root, name), bytes);
      assets.set(name, bytes.byteLength);
    }
    written.push({ manifest, ...(first ? { asset: first } : {}) });
  }
  return written;
}

/**
 * Write the report ZIPs as static files under the token, deploy the exported Viewer around them to Expo Hosting, and
 * verify what the Viewer opens. Shared by the PR preview (`ci:deploy`) and standalone reports; it knows nothing about GitHub.
 */
async function deployReports(options: {
  /** With `listing`, one entry per report in the same order. */
  reports: HostedReportInput[]; listing?: ListingTarget[]; project: string; owner?: string;
  ownerHint: string; projectHint: string; exportPath: string; environment: NodeJS.ProcessEnv; run: typeof defaultRun;
  transport: typeof fetch; now: () => number; random: (bytes: number) => Uint8Array; onSecret?: (secret: string) => void; verifyTimeoutMs: number;
  /** `eas deploy --alias`: a fixed host that always serves the newest deployment, for links that must not change between runs. */
  alias?: string;
  /** A caller-chosen `/p/<token>`; with `alias`, the hosted link is identical from one run to the next. */
  token?: string;
  /** How long the alias has to serve this deployment once the deployment does; `verifyTimeoutMs` by default. */
  aliasWaitMs?: number;
  /**
   * Link the alias even when it still serves an earlier deployment after `aliasWaitMs`, for a link whose readers are
   * told it can lag, rather than the deployment's own host.
   */
  linkBehindAlias?: boolean;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<HostedDeployment> {
  const { reports, project, environment, run, transport, now, random } = options;
  const token = options.token ?? base32(random(20));
  options.onSecret?.(token);
  const listing = options.listing?.map((entry, index) => listedAt(entry, manifestPath(token, reports[index]!.file)));
  // `eas deploy` reads the deployment's .env through @expo/env, where any variable already in its own environment wins,
  // even an empty one: an inherited EXPLORE_PREVIEW_* would replace the deployment's value and every route would 404.
  const easEnvironment = { ...Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith("EXPLORE_PREVIEW_"))),
    CI: "1", EXPO_NO_TELEMETRY: "1" };
  // Run the pinned CLI through this Node binary: the deploy job has no node on PATH for spawned shebang scripts to rely on.
  let eas: string;
  try { eas = packageBin("eas-cli", "eas"); await lstat(eas); }
  catch { throw deployError("EXPLORE_TOOLS_MISSING", "The EAS CLI that Explore pins is not installed.", "Reinstall @expo/explore with optional dependencies in the deploy job."); }
  const work = await mkdtemp(join(tmpdir(), "explore-preview-"));
  try {
    await cp(options.exportPath, join(work, "dist"), { recursive: true });
    const written = await writeReportFiles(join(work, "dist", "client"), token, reports, base32(random(10)));
    await writeFile(join(work, ".env"), [
      `EXPLORE_PREVIEW_TOKEN=${token}`,
      listing ? `EXPLORE_PREVIEW_REPORTS=${JSON.stringify(listing)}` : `EXPLORE_PREVIEW_REPORT=${manifestPath(token, reports[0]!.file)}`,
      "",
    ].join("\n"), { mode: 0o600 });

    const who = run(process.execPath, [eas, "whoami"], { cwd: work, env: easEnvironment });
    const accounts = who.status === 0 ? whoamiAccounts(who.stdout) : [];
    // On a laptop without EXPO_TOKEN the deploy uses your `eas login`, and the messages say so.
    const login = environment.EXPO_TOKEN?.trim() ? "EXPO_TOKEN" : "Your Expo Services login";
    if (!accounts.length) throw deployError("EAS_NOT_AUTHENTICATED", login === "EXPO_TOKEN" ? "The EAS CLI could not sign in with EXPO_TOKEN." : "You are not logged in to Expo Services.",
      login === "EXPO_TOKEN" ? "Use a valid EXPO_TOKEN for a robot user of the app's Expo account." : "Run eas login (or set EXPO_TOKEN), then rerun.", { details: { stderr: lastLine(who.stderr) } });
    const owner = options.owner ?? (accounts.length === 1 ? accounts[0]! : undefined);
    if (!owner || !accounts.includes(owner)) throw deployError("PREVIEW_OWNER_AMBIGUOUS",
      owner ? `${login} has no access to the Expo account ${owner}.` : `${login} can deploy to several Expo accounts: ${accounts.join(", ")}.`,
      options.ownerHint, { details: { accounts } });
    await writeFile(join(work, "package.json"), JSON.stringify({ name: project, version: "0.0.0", private: true }));
    await writeFile(join(work, "app.json"), JSON.stringify({ expo: { name: `${project}`, slug: project, owner, web: { output: "server" } } }));
    const init = run(process.execPath, [eas, "init", "--force", "--non-interactive", "--json"], { cwd: work, env: easEnvironment });
    if (init.status !== 0) throw deployError("PREVIEW_PROJECT_FAILED", `Expo Services could not create or link the preview project @${owner}/${project}: ${lastLine(init.stderr || init.stdout)}`,
      options.projectHint, { details: { project, owner } });
    const hostedOrigin = (value: string | undefined): URL | undefined => {
      const url = value ? new URL(value) : undefined;
      return url && url.protocol === "https:" && url.hostname.endsWith(".expo.app") && url.pathname === "/" ? url : undefined;
    };
    // `eas deploy` is one upload plus a few API calls; an API error on one attempt ("GraphQL request failed") is resent
    // with a pause rather than failing the job, and every attempt's output goes to the job log, since eas only prints
    // the error's detail above its last line.
    const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>(done => setTimeout(done, milliseconds)));
    let deploy!: ReturnType<CommandRunner>;
    let deployment: { url?: string; identifier?: string; aliases?: Array<{ url?: string; name?: string }> } = {};
    let deploymentUrl: URL | undefined;
    for (let attempt = 1; attempt <= DEPLOY_ATTEMPTS; attempt += 1) {
      deploy = run(process.execPath, [eas, "deploy", "--json", "--non-interactive", "--export-dir", "dist", ...(options.alias ? ["--alias", options.alias] : [])], { cwd: work, env: easEnvironment });
      deployment = {};
      try { deployment = JSON.parse(deploy.stdout.slice(deploy.stdout.indexOf("{"))) as typeof deployment; } catch { /* reported below */ }
      deploymentUrl = hostedOrigin(deployment.url);
      if (deploy.status === 0 && deploymentUrl && /^[a-z0-9]{1,32}$/.test(deployment.identifier ?? "")) break;
      // An account at its alias quota rejects every attempt the same way, and each attempt has already created a deployment.
      const aliasLimit = ALIAS_LIMIT.exec(deploy.stderr || deploy.stdout);
      if (aliasLimit) {
        throw deployError("PREVIEW_ALIAS_LIMIT", `Expo Hosting could not assign the alias ${options.alias}: ${aliasLimit[0]}`,
          `Delete the aliases of closed pull requests on @${owner}/${project} (eas deploy:alias:delete pr-<n> --non-interactive) or raise the account's plan, then rerun the deploy job.`,
          { retryable: false, details: { project, owner, alias: options.alias, output: commandOutput(deploy, [environment.EXPO_TOKEN, token]) } });
      }
      process.stderr.write(`eas deploy attempt ${attempt} of ${DEPLOY_ATTEMPTS} failed (exit ${deploy.status}):\n${commandOutput(deploy, [environment.EXPO_TOKEN, token])}\n`);
      if (attempt < DEPLOY_ATTEMPTS) await sleep(DEPLOY_RETRY_DELAYS_MS[attempt - 1] ?? DEPLOY_RETRY_DELAYS_MS.at(-1)!);
    }
    if (!deploymentUrl) {
      throw deployError("PREVIEW_DEPLOY_FAILED", `Expo Hosting deployment failed ${DEPLOY_ATTEMPTS} times: ${lastLine(deploy.stderr || deploy.stdout)}`,
        "Check the Expo Hosting status for the preview project and rerun the deploy job; the eas output of every attempt is in the job log.",
        { retryable: true, details: { project, owner, attempts: DEPLOY_ATTEMPTS, output: commandOutput(deploy, [environment.EXPO_TOKEN, token]) } });
    }
    const aliasUrl = options.alias ? hostedOrigin(deployment.aliases?.find(candidate => candidate.name === options.alias)?.url) : undefined;
    if (options.alias && !aliasUrl) {
      throw deployError("PREVIEW_DEPLOY_FAILED", `Expo Hosting deployed ${deploymentUrl.origin} but did not report the alias ${options.alias}.`,
        "Check the deployment's aliases in the Expo Hosting dashboard and rerun.", { retryable: true, details: { project, owner, alias: options.alias } });
    }
    const verify = (origin: string, alias = false) => verifyDeployment({ origin, token, transport, now, alias,
      timeoutMs: alias ? options.aliasWaitMs ?? options.verifyTimeoutMs : options.verifyTimeoutMs,
      reports: reports.map((report, index) => ({ query: report.query, ...written[index]! })),
      ...(listing ? { listing: JSON.stringify(listing.map(({ path: _path, ...rest }) => rest)) } : {}) });
    const seconds = (milliseconds: number) => `${Math.round(milliseconds / 1000)} s after eas deploy returned`;
    const served = await verify(deploymentUrl.origin);
    process.stderr.write(`Deployment ${deploymentUrl.origin} serves this run's report (${seconds(served.liveAfterMs)}).\n`);
    // The alias moves to the new deployment after the deployment itself is live — usually within seconds, but it has
    // taken longer than the whole budget (every verification failure of 2026-10-14 was the alias, with the deployment
    // serving in 1 s). The deployment is verified and immutable, so when the alias is still behind the pull request
    // links the deployment instead of failing the job; the alias catches up on its own and the next push relinks it.
    // With `linkBehindAlias` it links the alias anyway, and its readers are told the link can lag.
    let linkOrigin = deploymentUrl.origin;
    let aliasBehind = false;
    if (aliasUrl) {
      try {
        const alias = await verify(aliasUrl.origin, true);
        process.stderr.write(`Alias ${aliasUrl.origin} serves it too (${seconds(alias.liveAfterMs)}).\n`);
        linkOrigin = aliasUrl.origin;
      } catch (error) {
        if ((error as { code?: string }).code !== "PREVIEW_ALIAS_BEHIND") throw error;
        aliasBehind = Boolean(options.linkBehindAlias);
        if (aliasBehind) linkOrigin = aliasUrl.origin;
        process.stderr.write(`::warning::${(error as Error).message} ${aliasBehind
          ? `The pull request links it anyway, until it catches up, beside the deployment ${deploymentUrl.origin}.`
          : `The pull request links the deployment ${deploymentUrl.origin} instead.`}\n`);
      }
    }
    const previewUrl = `${linkOrigin}/p/${token}`;
    return { previewUrl, expiresAt: null, deploymentId: deployment.identifier!, deploymentUrl: deploymentUrl.origin,
      ...(aliasUrl ? { aliasUrl: aliasUrl.origin } : {}), ...(aliasBehind ? { aliasBehind: true as const } : {}), project, owner };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export type ExplorationDeployOptions = {
  /** The `explore:binary` report directory (exploration.json plus assets/). */
  reportPath: string;
  /** The explored app's platform, listed so the Worker does not take the report for iOS. */
  platform?: ExplorePlatform;
  project: string;
  owner?: string;
  /** Days until the hosted link stops serving the report; null never expires. */
  exportPath?: string;
  environment?: NodeJS.ProcessEnv;
  run?: typeof defaultRun;
  sleep?: (milliseconds: number) => Promise<void>;
  transport?: typeof fetch;
  now?: () => number;
  random?: (bytes: number) => Uint8Array;
  onSecret?: (secret: string) => void;
  verifyTimeoutMs?: number;
  /** Expo Hosting alias for the deployment (`eas deploy --alias`): one host per app that always serves the newest run. */
  alias?: string;
  /** A fixed `/p/<token>` (32 base32 characters); with `alias` the link never changes between runs. */
  token?: string;
};

/** Host a standalone exploration report: no pull request, no GitHub token, the same sealed ZIP and token-gated Viewer as PR previews. */
export async function deployExplorationReport(options: ExplorationDeployOptions): Promise<HostedDeployment & { reportSha256: string; reportBytes: number }> {
  const environment = options.environment ?? process.env;
  if (!environment.EXPO_TOKEN?.trim() && !environment.EXPO_SESSION_SECRET?.trim() && !environment.HOME) throw new CiError({ code: "EXPO_LOGIN_REQUIRED", stage: "preflight",
    message: "An Expo Services login is required to host the report", nextAction: "Run `eas login` or set EXPO_TOKEN, then rerun with --upload." });
  if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(options.project)) throw previewError("PREVIEW_PROJECT_INVALID", `Invalid Expo Services project slug: ${options.project}`, "Pass --project as a lowercase slug such as expo-explore.");
  if (options.alias !== undefined && !HOSTING_ALIAS.test(options.alias)) throw previewError("PREVIEW_ALIAS_INVALID", `Invalid Expo Hosting alias: ${options.alias}`, "Pass --alias as a lowercase slug such as bluesky.");
  if (options.token !== undefined && !HOSTED_TOKEN.test(options.token)) throw previewError("PREVIEW_TOKEN_INVALID", "EXPLORE_PREVIEW_TOKEN must be 32 characters of a-z and 2-7.", "Generate one with `LC_ALL=C tr -dc a-z2-7 </dev/urandom | head -c 32` and set EXPLORE_PREVIEW_TOKEN, or unset it for a random token.");
  const exportPath = resolve(options.exportPath ?? PREVIEW_EXPORT_PATH);
  await assertExport(exportPath);
  let zip: Uint8Array;
  try { zip = await zipReportDirectory(options.reportPath); }
  catch (error) { throw toCiError(error, { code: "REPORT_ZIP_FAILED", stage: "export", nextAction: "Pass the report directory explore:binary wrote." }); }
  const random = options.random ?? (bytes => new Uint8Array(randomBytes(bytes)));
  const now = options.now ?? Date.now;
  const sha256 = createHash("sha256").update(zip).digest("hex");
  const target = options.platform ? platformTarget(options.platform) : undefined;
  const file = target ? target.id : "report";
  const hosted = await deployReports({ reports: [{ zip, sha256, file, query: target ? targetQuery(target) : "" }],
    ...(target ? { listing: [listingEntry(target)] } : {}), project: options.project,
    ...(options.owner ? { owner: options.owner } : {}), ownerHint: "Pass --owner with the Expo account that should host the report.",
    projectHint: "Give this Expo Services login permission to create projects under the owner, or pass --project with an existing slug.",
    exportPath, environment, run: options.run ?? defaultRun, ...(options.sleep ? { sleep: options.sleep } : {}),
    transport: options.transport ?? fetch, now, random, ...(options.onSecret ? { onSecret: options.onSecret } : {}), verifyTimeoutMs: options.verifyTimeoutMs ?? 180_000,
    ...(options.alias ? { alias: options.alias } : {}), ...(options.token ? { token: options.token } : {}) });
  return { ...hosted, reportSha256: sha256, reportBytes: zip.byteLength };
}

export type FixturePreviewOptions = {
  /** Report ZIPs as Explore writes them, one per target (`platform` alone: the platform's target), with what the switch says of each. */
  reports: Array<{ platform: ExplorePlatform; target?: RunTarget; zipPath: string; changes?: number; device?: string }>;
  project: string;
  owner?: string;
  alias: string;
  /** The `/p/<token>` to keep; a new one is drawn when absent. */
  token?: string;
  exportPath?: string;
  environment?: NodeJS.ProcessEnv;
  run?: CommandRunner;
  sleep?: (milliseconds: number) => Promise<void>;
  transport?: typeof fetch;
  now?: () => number;
  random?: (bytes: number) => Uint8Array;
  onSecret?: (secret: string) => void;
  verifyTimeoutMs?: number;
  /** How long the alias has to serve the new deployment before the link is the alias anyway; FIXTURE_ALIAS_WAIT_MS by default. */
  aliasWaitMs?: number;
};

/**
 * How long a fixture preview waits for its alias. An edge of Expo Hosting that served an alias keeps serving the
 * deployment it named for about five minutes (307–314 s, measured 2026-10-19 redeploying back to back from one machine),
 * so a deploy whose check reaches an edge that served the alias in the last five minutes, to the previous deploy's check
 * or to a reviewer, finds it behind; otherwise it has moved within seconds. Waiting the whole verification budget for
 * that held a third of the pull requests' deploy jobs for three minutes, only to link the deployment instead. The pull
 * request's comment says when the alias is behind.
 */
export const FIXTURE_ALIAS_WAIT_MS = 20_000;

/**
 * Host fixed reports behind a fixed alias with this checkout's Viewer: the Explore repository's own pull requests
 * preview their Viewer changes on real data. No GitHub token, no expiry; each run replaces what the alias serves.
 */
export async function deployFixturePreview(options: FixturePreviewOptions): Promise<HostedDeployment> {
  const environment = options.environment ?? process.env;
  if (!environment.EXPO_TOKEN?.trim() && !environment.EXPO_SESSION_SECRET?.trim() && !environment.HOME) throw new CiError({ code: "EXPO_LOGIN_REQUIRED", stage: "preflight",
    message: "An Expo Services login is required to deploy the Viewer preview", nextAction: "Run `eas login` or set EXPO_TOKEN." });
  if (!HOSTING_ALIAS.test(options.alias)) throw previewError("PREVIEW_ALIAS_INVALID", `Invalid Expo Hosting alias: ${options.alias}`, "Pass --alias as a lowercase slug such as pr-123.");
  if (options.token !== undefined && !HOSTED_TOKEN.test(options.token)) throw previewError("PREVIEW_TOKEN_INVALID", "The preview token must be 32 characters of a-z and 2-7.", "Pass the /p/<token> segment of the previous preview link, or none for a new one.");
  assertTargets(options.reports.map(report => report.target ?? platformTarget(report.platform)), "A fixture preview needs one report per target", "Pass each target's report ZIP once.");
  const exportPath = resolve(options.exportPath ?? PREVIEW_EXPORT_PATH);
  await assertExport(exportPath);
  const random = options.random ?? (bytes => new Uint8Array(randomBytes(bytes)));
  const reports = await Promise.all(options.reports.map(async report => {
    const zip = new Uint8Array(await readFile(report.zipPath));
    const target = report.target ?? platformTarget(report.platform);
    return { ...report, target, zip, sha256: createHash("sha256").update(zip).digest("hex"), file: target.id };
  }));
  const listing = reports.map(report => listingEntry(report.target, report.changes, report.device));
  return deployReports({
    reports: reports.map(report => ({ zip: report.zip, sha256: report.sha256, file: report.file, query: targetQuery(report.target) })),
    listing, project: options.project, ...(options.owner ? { owner: options.owner } : {}),
    ownerHint: "Pass --owner with the Expo account that holds the preview project.",
    projectHint: "Give EXPO_TOKEN's account permission to create projects, or pass --project with an existing slug.",
    exportPath, environment, run: options.run ?? defaultRun, ...(options.sleep ? { sleep: options.sleep } : {}), transport: options.transport ?? fetch, now: options.now ?? Date.now, random,
    ...(options.onSecret ? { onSecret: options.onSecret } : {}), verifyTimeoutMs: options.verifyTimeoutMs ?? 180_000, alias: options.alias,
    aliasWaitMs: options.aliasWaitMs ?? FIXTURE_ALIAS_WAIT_MS, linkBehindAlias: true,
    ...(options.token ? { token: options.token } : {}) });
}

/**
 * The reports a fixture directory holds (scripts/refresh-viewer-preview-fixtures.sh writes it): its reports.json, as a
 * hosted preview's /reports.json lists them, with `<target>.zip` beside it for each entry. An entry without a target,
 * from fixtures refreshed before targets, is its platform's target with `<platform>.zip`.
 */
export function fixtureReports(listing: unknown, directory: string): FixturePreviewOptions["reports"] {
  const invalid = () => previewError("PREVIEW_REPORTS_INVALID", "The fixtures' reports.json does not list valid reports",
    "Refresh the fixtures with scripts/refresh-viewer-preview-fixtures.sh.");
  if (!Array.isArray(listing)) throw invalid();
  return listing.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) throw invalid();
    const { platform, target: id, label, changes, device } = entry as Record<string, unknown>;
    if (platform !== "ios" && platform !== "android") throw invalid();
    const target = id === undefined ? undefined : readTarget({ id, platform, label });
    if (id !== undefined && !target) throw invalid();
    return {
      platform, ...(target ? { target } : {}), zipPath: join(directory, `${target?.id ?? platform}.zip`),
      ...(typeof changes === "number" ? { changes } : {}), ...(typeof device === "string" ? { device } : {}),
    };
  });
}

/**
 * Report ZIPs on this machine behind one token (`capture:review --upload`, `report:upload`), one per target: the same
 * sealed deployment as a PR preview, from ZIPs instead of GitHub artifacts, with the local Expo Services login or EXPO_TOKEN.
 */
export async function deployLocalReports(options: {
  /** One per target; an entry without `target` is its platform's target, as before targets. */
  reports: Array<{ platform: ExplorePlatform; target?: RunTarget; zip: Uint8Array; changes?: number; device?: string }>;
  project: string; owner?: string;
  /** What to change when the owner or project is not usable; defaults name report.preview in config.yaml. */
  ownerHint?: string; projectHint?: string;
  exportPath?: string; environment?: NodeJS.ProcessEnv; run?: CommandRunner; sleep?: (milliseconds: number) => Promise<void>;
  transport?: typeof fetch; now?: () => number; random?: (bytes: number) => Uint8Array; verifyTimeoutMs?: number;
}): Promise<HostedDeployment> {
  const environment = options.environment ?? process.env;
  assertTargets(options.reports.map(report => report.target ?? platformTarget(report.platform)), "A local upload needs one report per target", "Capture each target once, then upload.");
  const exportPath = resolve(options.exportPath ?? PREVIEW_EXPORT_PATH);
  await assertExport(exportPath);
  const now = options.now ?? Date.now;
  const random = options.random ?? (bytes => new Uint8Array(randomBytes(bytes)));
  // Always listed, even alone: the Worker takes an unlisted report for iOS, so an Android one would be mislabelled.
  const reports = options.reports.map(report => {
    const target = report.target ?? platformTarget(report.platform);
    return { ...report, target, sha256: createHash("sha256").update(report.zip).digest("hex"), file: target.id };
  });
  const listing = reports.map(report => listingEntry(report.target, report.changes, report.device));
  return deployReports({
    reports: reports.map(report => ({ zip: report.zip, sha256: report.sha256, file: report.file, query: targetQuery(report.target) })),
    listing, project: options.project, ...(options.owner ? { owner: options.owner } : {}),
    ownerHint: options.ownerHint ?? "Set report.preview.owner in .expo-explore/config.yaml to the account that should hold the hosted reports.",
    projectHint: options.projectHint ?? "Make sure your Expo account can create projects, or set report.preview.project to an existing project you can deploy to.",
    exportPath, environment,
    run: options.run ?? defaultRun, ...(options.sleep ? { sleep: options.sleep } : {}), transport: options.transport ?? fetch, now, random,
    verifyTimeoutMs: options.verifyTimeoutMs ?? 180_000 });
}

/** explore-(capture|review)-<run>-<attempt>-<target id>; the id starts with a letter, so the run and attempt end unambiguously. */
const ARTIFACT_DIRECTORY = /^explore-(capture|review)-\d+-\d+-([a-z][a-z0-9-]{0,31})$/;

/**
 * The target a lone artifact holds. actions/download-artifact puts each artifact a pattern matches in a directory named
 * after it, except when the pattern matches exactly one, which it extracts into the download path itself: then only the
 * report names its target (its platform for configs without targets).
 */
async function unnamedArtifactTarget(root: string, kind: "capture" | "review"): Promise<string | undefined> {
  const file = join(root, kind === "capture" ? "report-input.json" : "review.json");
  if (!(await lstat(file).catch(() => undefined))?.isFile()) return undefined;
  const runtime = kind === "capture" ? (await readCiReportInput(file)).publicReview.runtime
    : (JSON.parse(await readFile(file, "utf8")) as Partial<ArtifactReport>).review?.runtime;
  const id = readTarget(runtime?.target)?.id ?? runtime?.platform;
  return isTargetId(id) ? id : undefined;
}

/**
 * The fan-in deploy job's inputs: actions/download-artifact puts each explore-capture-<run>-<attempt>-<target>
 * directory under --inputs and each explore-review-… directory under --reports (the target is the platform for
 * configs without targets). Pairs them by target, in the order the run's review lists its targets, and looks up each
 * report artifact's URL on the run, since matrix jobs cannot hand their artifact URLs forward. A target whose capture
 * failed uploaded no capture artifact, and one whose report job failed no report artifact: the preview serves the
 * targets that have both, and the review workflow's failure job names the others on the comment.
 */
export async function collectPlatformReports(options: { inputsPath: string; reportsPath: string; environment?: NodeJS.ProcessEnv; transport?: typeof fetch;
  /** Pause between artifact lookups that may succeed later; tests replace it so retries take no real time. */
  sleep?: (milliseconds: number) => Promise<void> }): Promise<PreviewReportInput[]> {
  const environment = options.environment ?? process.env; const transport = options.transport ?? fetch;
  const directories = async (root: string, kind: "capture" | "review") => {
    const found = new Map<string, string>();
    // A pattern that matched nothing leaves no directory behind.
    for (const name of (await readdir(root).catch(() => [] as string[])).sort()) {
      const match = ARTIFACT_DIRECTORY.exec(name);
      if (!match || match[1] !== kind || !isTargetId(match[2])) continue;
      if (found.has(match[2]!)) throw previewError("PREVIEW_REPORTS_INVALID", `Several ${kind} artifacts for ${match[2]} were downloaded`,
        "Download only this run attempt's artifacts into the --inputs and --reports directories.");
      found.set(match[2]!, join(root, name));
    }
    if (!found.size) { const id = await unnamedArtifactTarget(root, kind); if (id) found.set(id, root); }
    return found;
  };
  const inputs = await directories(options.inputsPath, "capture"); const reports = await directories(options.reportsPath, "review");
  if (!inputs.size) throw previewError("PREVIEW_REPORTS_MISSING", "No explore-capture-<run>-<attempt>-<target> artifact was downloaded",
    "Download this run's explore-capture artifacts into the --inputs directory before ci:deploy.");
  if (inputs.size > 8) throw previewError("PREVIEW_REPORTS_INVALID", `${inputs.size} capture artifacts were downloaded; a run has at most 8 targets`,
    "Download only this run attempt's artifacts into the --inputs and --reports directories.");
  const entries: PreviewReportInput[] = [];
  for (const [id, inputDirectory] of inputs) {
    const reportPath = reports.get(id);
    // In brentvatne/euxy#172 (review run 39348956443) one target's failed job kept every other target's report off the
    // PR; a target without a report is left out of the preview instead.
    if (!reportPath) { process.stderr.write(`The ${id} capture has no report artifact (its report job failed), so the preview leaves it out.\n`); continue; }
    const inputPath = join(inputDirectory, "report-input.json");
    const runtime = (await readCiReportInput(inputPath)).publicReview.runtime;
    // A report from before targets names only its platform, and its artifact is named after it.
    const named = readTarget(runtime.target);
    if (named && named.id !== id) throw previewError("PREVIEW_REPORTS_INVALID", `The ${id} capture artifact holds the report of ${named.id}`,
      "Download only this run attempt's artifacts, as the capture jobs named them.");
    const target = named ?? (id === "ios" || id === "android" ? platformTarget(id) : { id, platform: runtime.platform ?? "ios", label: id });
    entries.push({ ...(id === target.platform ? { platform: target.platform } : {}), target, inputPath, reportPath, artifactUrl: "" });
  }
  if (!entries.length) throw previewError("PREVIEW_REPORTS_INCOMPLETE", "No target's capture has a report artifact to deploy",
    "Rerun the workflow; the report jobs did not upload their explore-review artifacts.");
  // Config order, as the review lists its targets (or, before targets, its platforms); directory order otherwise.
  const listed = (await readCiReportInput(entries[0]!.inputPath)).publicReview.runtime;
  const order: string[] = listed.targets?.map(target => target.id) ?? listed.platforms ?? [];
  const rank = (entry: PreviewReportInput) => { const index = order.indexOf(entry.target!.id); return index === -1 ? order.length : index; };
  entries.sort((a, b) => rank(a) - rank(b));
  const review = (await readCiReportInput(entries[0]!.inputPath)).publicReview;
  if (review.pullRequest.origin === "local") throw new Error("Local reports cannot be deployed as hosted previews");
  const repository = review.pullRequest.repository;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^\d+$/.test(review.runId) || !/^\d+$/.test(review.runAttempt)) {
    throw previewError("REPORT_INPUT_INVALID", "The report input does not name a GitHub run", "Use the report-input.json produced by this run's capture job.");
  }
  for (const entry of entries) {
    const name = `explore-review-${review.runId}-${review.runAttempt}-${entry.target!.id}`;
    const url = `https://api.github.com/repos/${repository}/actions/runs/${review.runId}/artifacts?per_page=100&name=${encodeURIComponent(name)}`;
    // The run's artifact list can lag an upload, as the artifact lookup of a report job's publication does, so an
    // empty list, a 404, a 5xx or no answer is looked up again; a bad token or a missing permission fails at once.
    const artifact = await retryGitHubLookup(async () => {
      const response = await transport(url, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${environment.GITHUB_TOKEN ?? ""}`,
        "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(60_000) });
      const body = response.ok ? await response.json() as { artifacts?: Array<{ id?: unknown; name?: unknown; expired?: unknown }> } : undefined;
      const found = body?.artifacts?.find(candidate => candidate.name === name && candidate.expired !== true);
      if (!found || typeof found.id !== "number" || !Number.isSafeInteger(found.id) || found.id <= 0) {
        throw deployError("REPORT_ARTIFACT_MISSING", `The run has no artifact named ${name} (HTTP ${response.status}).`,
          "Rerun the workflow so every target's report job uploads its artifact before the deploy job runs.", { retryable: true, details: { status: response.status } });
      }
      return found;
    }, error => {
      const status = error instanceof CiError ? error.details?.status : undefined;
      return !(error instanceof CiError) || typeof status === "number" && (status === 200 || status === 404 || status >= 500);
    }, options.sleep);
    entry.artifactUrl = `https://github.com/${repository}/actions/runs/${review.runId}/artifacts/${artifact.id}`;
  }
  return entries;
}

/** The deployment must serve the Viewer and the exact reports at the token, and nothing anywhere else. */
async function verifyDeployment(check: { origin: string; token: string; reports: Array<{ query: string; manifest: string; asset?: string }>; listing?: string;
  transport: typeof fetch; now: () => number; timeoutMs: number; alias?: boolean }): Promise<{ liveAfterMs: number }> {
  const get = async (path: string, accept = "*/*") => {
    try {
      return await check.transport(`${check.origin}${path}`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
        headers: { accept } });
    } catch (error) {
      throw deployError("PREVIEW_VERIFY_FAILED", "The hosted preview could not be reached after deployment.",
        "Check Expo Hosting availability and rerun the deploy job.", { retryable: true, cause: error });
    }
  };
  // What the token serves differs from what was deployed: a listing or report that does not match, or undefined.
  const mismatch = async (): Promise<CiError | undefined> => {
    // What the Viewer opens: each target's manifest, exactly as written (its deployment stamp tells this deployment from
    // the one an alias still points at, even for an unchanged report), and one of its screenshots, a static file.
    for (const expected of check.reports) {
      const manifest = await get(`/p/${check.token}/manifest.json${expected.query}`);
      const body = manifest.status === 200 ? await manifest.text() : "";
      const served = expected.asset ? await get(`/p/${check.token}/${expected.asset}`) : undefined;
      const assetBytes = served?.status === 200 ? new Uint8Array(await served.arrayBuffer()) : new Uint8Array();
      const sha = expected.asset ? PREVIEW_ASSET.exec(expected.asset)?.[1] : undefined;
      if (body !== expected.manifest || (sha && createHash("sha256").update(assetBytes).digest("hex") !== sha)) {
        return deployError("PREVIEW_VERIFY_FAILED", "The hosted preview did not serve the report's manifest and screenshots, which the Viewer opens.",
          "Rerun the deploy job; if it keeps failing, inspect the deployment in the Expo Hosting dashboard.",
          { details: { status: manifest.status, ...(served ? { assetStatus: served.status } : {}), report: expected.query } });
      }
    }
    if (check.listing !== undefined) {
      const list = await get(`/p/${check.token}/reports.json`);
      const body = list.status === 200 ? await list.text() : "";
      if (list.status !== 200 || body !== check.listing) return deployError("PREVIEW_VERIFY_FAILED", "The hosted preview did not list the targets that were deployed.",
        "Rerun the deploy job; the deployment's report listing did not match.", { details: { status: list.status } });
    }
    return undefined;
  };
  const started = check.now();
  let liveAfterMs = 0;
  for (;;) {
    // A browser's request: the token page negotiates, and anything that does not ask for HTML gets the Markdown index.
    const shell = await get(`/p/${check.token}`, "text/html");
    const serving = shell.status === 200 && (shell.headers.get("content-type") ?? "").startsWith("text/html");
    // An alias with a fixed token (the example report) serves the token page from the deployment it still points at, so
    // it has moved only once it serves this deployment's listing and reports as well.
    const stale = serving && check.alias ? await mismatch() : undefined;
    if (serving && !stale) { liveAfterMs = check.now() - started; break; }
    const waitedMs = check.now() - started;
    if (waitedMs > check.timeoutMs) {
      // An alias that does not serve the token page yet still points at an earlier deployment; the deployment itself not serving is a failed deployment.
      if (check.alias) throw deployError("PREVIEW_ALIAS_BEHIND", stale
        ? `The alias ${check.origin} still serves an earlier deployment ${Math.round(waitedMs / 1000)} s after eas deploy returned.`
        : `The alias ${check.origin} still answers HTTP ${shell.status} ${Math.round(waitedMs / 1000)} s after eas deploy returned.`,
        "Nothing to do: the alias catches up on its own, and the next push verifies it again.", { retryable: true, details: { origin: check.origin, status: shell.status, waitedMs } });
      throw deployError("PREVIEW_VERIFY_FAILED", `The hosted preview did not become available (HTTP ${shell.status}).`,
        "Rerun the deploy job; if the deployment keeps failing verification, inspect it in the Expo Hosting dashboard.", { retryable: true, details: { origin: check.origin, status: shell.status, waitedMs } });
    }
    await new Promise(done => setTimeout(done, 3_000));
  }
  const api = await get(`/p/${check.token}/api/v1`);
  if (api.status !== 200 || !(api.headers.get("content-type") ?? "").startsWith("application/json")) {
    throw deployError("PREVIEW_VERIFY_FAILED", `The hosted preview did not answer the agent API (HTTP ${api.status}).`, "Rerun the deploy job; if the deployment keeps failing verification, inspect it in the Expo Hosting dashboard.", { retryable: true });
  }
  const robots = await get("/robots.txt");
  if (robots.status !== 200 || await robots.text() !== PREVIEW_ROBOTS) {
    throw deployError("PREVIEW_VERIFY_FAILED", `The hosted preview did not serve its robots.txt (HTTP ${robots.status}), which keeps crawlers away from the screenshots.`,
      "Rerun the deploy job; if it keeps failing, inspect the deployment in the Expo Hosting dashboard.", { retryable: true });
  }
  // The deployment itself serves exactly what was deployed or it failed; the alias was checked while it was polled.
  if (!check.alias) { const failure = await mismatch(); if (failure) throw failure; }
  const other = check.token.endsWith("a") ? `${check.token.slice(0, -1)}b` : `${check.token.slice(0, -1)}a`;
  // Errors name each probe by its shape: the near-miss token differs from the real one in its last character only.
  for (const [path, shape] of [["/", "/"], [`/p/${other}`, "/p/<wrong token>"], [`/p/${other}/manifest.json`, "/p/<wrong token>/manifest.json"],
    [`/p/${check.token}/viewer/index.html`, "/p/<token>/viewer/index.html"]] as const) {
    const response = await get(path);
    if (response.status !== 404) throw deployError("PREVIEW_VERIFY_FAILED", `The hosted preview answered HTTP ${response.status} without a valid token at ${shape}.`,
      "Do not share this deployment; delete it in the Expo Hosting dashboard and report the issue to Explore.", { details: { path: shape, status: response.status } });
  }
  return { liveAfterMs };
}

