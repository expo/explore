import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_ROOT } from "../shared/package-paths.js";
import type { Platform, RunTarget } from "../types.js";
import { loadReport } from "./agent-api.js";
import { zipReportDirectory } from "./preview-deploy.js";
import { manifestBody, previewAsset, PREVIEW_ASSET } from "./preview-manifest.js";
import { reportTarget } from "./saved-runs.js";
import { targetParameter } from "./viewer-links.js";

/**
 * Bundle one or more Explore reports together with the built Viewer into a self-contained static directory
 * that runs identically from any URL subpath (GitHub Pages `https://<owner>.github.io/<repo>/explore/pr-42/`,
 * a local HTTP server, or an extracted CI artifact).
 *
 * Layout:
 *   index.html               Viewer entry with relative asset URLs and `<meta name="explore-static-site" content="1">`
 *   favicon.svg              Viewer favicon
 *   assets/                  Viewer JS/CSS (with relative font/cursor URLs) + content-addressed report assets (`<sha256>.<ext>`)
 *   fonts/                   Viewer web fonts
 *   cursors/                 Viewer custom cursors
 *   manifest.json            Default (first) target's `explore.preview-manifest/1`
 *   targets/<targetId>.json  Each target's `explore.preview-manifest/1`
 *   reports.json             Target listing matching `local-report-server.ts`
 *   explore-site.json        Static site contract metadata (`expo.explore.static-site.v1`)
 *   .nojekyll                Prevents GitHub Pages / Jekyll from stripping underscored paths
 */
export const STATIC_SITE_CONTRACT = "expo.explore.static-site.v1" as const;

export type StaticSiteReportInput = {
  platform: Platform;
  target?: RunTarget;
  zip?: Uint8Array;
  directory?: string;
  changes?: number;
  device?: string;
};

export type StaticSiteListingEntry = {
  target: string;
  platform: Platform;
  label: string;
  changes?: number;
  device?: string;
};

export type StaticSiteManifest = {
  contract: typeof STATIC_SITE_CONTRACT;
  defaultTarget: string;
  targets: StaticSiteListingEntry[];
};

export type BundledStaticSite = {
  outputDirectory: string;
  defaultTarget: string;
  targets: StaticSiteListingEntry[];
  assetCount: number;
  totalBytes: number;
};

export type BundleStaticSiteOptions = {
  reports: readonly StaticSiteReportInput[];
  outputDirectory: string;
  viewerRoot?: string;
  title?: string;
};

const VIEWER_DIRECTORIES = ["assets", "fonts", "cursors"] as const;
const STATIC_SITE_META = '<meta name="explore-static-site" content="1">';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/** Rewrite root-absolute Viewer asset URLs in `index.html` to relative paths and inject the static-site meta marker. */
function rewriteViewerHtml(html: string, title?: string): string {
  let rewritten = html.replace(/(["'])\/(assets\/|fonts\/|cursors\/|favicon\.svg)/g, "$1./$2");
  if (title !== undefined && title.trim()) {
    const cleanTitle = escapeHtml(title.replace(/[\u0000-\u001f\u007f]/g, "").trim());
    if (/<title>[\s\S]*?<\/title>/i.test(rewritten)) {
      rewritten = rewritten.replace(/<title>[\s\S]*?<\/title>/i, `<title>${cleanTitle}</title>`);
    } else if (/<\/head>/i.test(rewritten)) {
      rewritten = rewritten.replace(/<\/head>/i, `    <title>${cleanTitle}</title>\n  </head>`);
    }
  }
  if (!/<meta\s+[^>]*name=["']explore-static-site["']/i.test(rewritten)) {
    if (/<\/head>/i.test(rewritten)) {
      rewritten = rewritten.replace(/<\/head>/i, `    ${STATIC_SITE_META}\n  </head>`);
    } else {
      rewritten = `${STATIC_SITE_META}\n${rewritten}`;
    }
  }
  return rewritten;
}

/** Rewrite root-absolute font/cursor URLs in `assets/*.css` to relative paths (`../fonts/`, `../cursors/`). */
function rewriteViewerCss(css: string): string {
  return css.replace(/url\(\s*(["']?)\/(fonts|cursors)\//g, "url($1../$2/");
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && rel !== ".." && !rel.startsWith(sep);
}

async function validateOutputDirectory(rawPath: string, realViewerRoot: string): Promise<string> {
  if (!rawPath || rawPath.includes("\0")) throw new Error("Static site outputDirectory must be a valid path");
  const resolved = resolve(rawPath);
  if (dirname(resolved) === resolved) throw new Error("Refusing to write static site to filesystem root");
  try {
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Static site outputDirectory must be a regular directory (not a file or symlink): ${resolved}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(resolved, { recursive: true });
  }
  const realOutput = await realpath(resolved);
  if (realOutput === realViewerRoot || isInside(realViewerRoot, realOutput) || isInside(realOutput, realViewerRoot)) {
    throw new Error("Static site outputDirectory must not overlap viewerRoot");
  }
  return realOutput;
}

async function copyViewerTree(
  realViewerRoot: string,
  sourceDir: string,
  destDir: string,
  rewriteCssFiles: boolean,
): Promise<number> {
  await mkdir(destDir, { recursive: true });
  let bytes = 0;
  const entries = (await readdir(sourceDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const srcPath = join(sourceDir, entry.name);
    const info = await lstat(srcPath);
    if (info.isSymbolicLink()) {
      const real = await realpath(srcPath);
      if (!isInside(realViewerRoot, real)) throw new Error(`Viewer asset symlink escapes viewerRoot: ${entry.name}`);
      const targetInfo = await stat(real);
      if (targetInfo.isDirectory()) {
        bytes += await copyViewerTree(realViewerRoot, real, join(destDir, entry.name), rewriteCssFiles);
        continue;
      }
      if (!targetInfo.isFile()) continue;
    } else if (info.isDirectory()) {
      bytes += await copyViewerTree(realViewerRoot, srcPath, join(destDir, entry.name), rewriteCssFiles);
      continue;
    } else if (!info.isFile()) {
      continue;
    }
    const dstPath = join(destDir, entry.name);
    if (rewriteCssFiles && extname(entry.name).toLowerCase() === ".css") {
      const rewritten = Buffer.from(rewriteViewerCss(await readFile(srcPath, "utf8")), "utf8");
      await writeFile(dstPath, rewritten);
      bytes += rewritten.byteLength;
    } else {
      await copyFile(srcPath, dstPath);
      bytes += (await stat(dstPath)).size;
    }
  }
  return bytes;
}

/**
 * Normalize a static Explore site base URL (ensuring a trailing slash) and optionally append the
 * query parameter that selects `targetId` (`?platform=<id>` for `ios`/`android`/`web`, `?target=<id>` otherwise).
 */
export function staticSiteTargetUrl(baseUrl: string, targetId?: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error("static site base URL must be an absolute URL"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /[\u0000-\u0020\u007f]/.test(baseUrl)) {
    throw new Error("static site base URL must be an HTTP URL without credentials or whitespace");
  }
  if (url.search || url.hash) throw new Error("static site base URL must not include a query or fragment");
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  if (targetId !== undefined) {
    const [key, value] = targetParameter(targetId);
    url.searchParams.set(key, value);
  }
  return url.href;
}

/** Bundle one or more reports and the built Viewer into a self-contained static Explore site directory. */
export async function bundleStaticSite(options: BundleStaticSiteOptions): Promise<BundledStaticSite> {
  if (!options.reports.length) throw new Error("There is no report to bundle into a static site");

  const viewerCandidates = options.viewerRoot
    ? [resolve(options.viewerRoot)]
    : [resolve(fileURLToPath(new URL("../viewer/", import.meta.url))), resolve(TOOL_ROOT, "dist", "viewer")];
  let viewerRoot = viewerCandidates[0]!;
  let realViewerRoot: string | undefined;
  for (const candidate of viewerCandidates) {
    try {
      const resolved = await realpath(candidate);
      const indexStat = await stat(join(resolved, "index.html"));
      if (indexStat.isFile()) {
        viewerRoot = candidate;
        realViewerRoot = resolved;
        break;
      }
    } catch { /* Try next candidate. */ }
  }
  if (!realViewerRoot) {
    throw new Error(`Built Viewer not found at ${viewerRoot} (missing index.html). Run npm run build:viewer first.`);
  }

  const outputDirectory = await validateOutputDirectory(options.outputDirectory, realViewerRoot);

  // Clean managed subdirectories so stale targets/assets never linger on re-bundle.
  for (const managed of ["assets", "fonts", "cursors", "targets"]) {
    await rm(join(outputDirectory, managed), { recursive: true, force: true });
  }
  await mkdir(join(outputDirectory, "assets"), { recursive: true });
  await mkdir(join(outputDirectory, "targets"), { recursive: true });

  let totalBytes = 0;

  // 1. Copy and rewrite Viewer index.html + static assets (assets/, fonts/, cursors/, favicon.svg).
  const rawHtml = await readFile(join(realViewerRoot, "index.html"), "utf8");
  const htmlBytes = Buffer.from(rewriteViewerHtml(rawHtml, options.title), "utf8");
  await writeFile(join(outputDirectory, "index.html"), htmlBytes);
  totalBytes += htmlBytes.byteLength;

  const faviconSrc = join(realViewerRoot, "favicon.svg");
  try {
    const faviconInfo = await lstat(faviconSrc);
    if (faviconInfo.isFile()) {
      const faviconDst = join(outputDirectory, "favicon.svg");
      await copyFile(faviconSrc, faviconDst);
      totalBytes += faviconInfo.size;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  for (const dirName of VIEWER_DIRECTORIES) {
    const srcDir = join(realViewerRoot, dirName);
    try {
      const info = await stat(srcDir);
      if (!info.isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    totalBytes += await copyViewerTree(realViewerRoot, srcDir, join(outputDirectory, dirName), dirName === "assets");
  }

  // 2. Write each target's manifest and extract deduplicated content-addressed assets.
  const listing: StaticSiteListingEntry[] = [];
  const seenTargets = new Set<string>();
  const writtenAssets = new Set<string>();

  for (const [index, report] of options.reports.entries()) {
    const target = reportTarget(report);
    targetParameter(target.id);
    if (seenTargets.has(target.id)) throw new Error(`Duplicate target id "${target.id}" in static site bundle`);
    seenTargets.add(target.id);

    let zip: Uint8Array;
    if (report.zip !== undefined) {
      zip = report.zip;
    } else if (report.directory !== undefined) {
      zip = await zipReportDirectory(report.directory);
    } else {
      throw new Error(`Report for target "${target.id}" must provide either zip or directory`);
    }

    const content = await loadReport(zip);
    if (!content) throw new Error(`Report for target "${target.id}" is not a valid Explore report`);

    const manifestText = manifestBody(content);
    const manifestBytes = Buffer.from(manifestText, "utf8");
    await writeFile(join(outputDirectory, "targets", `${target.id}.json`), manifestBytes);
    totalBytes += manifestBytes.byteLength;

    if (index === 0) {
      await writeFile(join(outputDirectory, "manifest.json"), manifestBytes);
      totalBytes += manifestBytes.byteLength;
    }

    for (const [assetPath] of content.entries) {
      const match = PREVIEW_ASSET.exec(assetPath);
      if (!match || writtenAssets.has(assetPath)) continue;
      const asset = await previewAsset(content, assetPath);
      if (!asset) throw new Error(`Missing or unreadable report asset "${assetPath}" for target "${target.id}"`);
      const actualHash = createHash("sha256").update(asset.bytes).digest("hex");
      if (actualHash !== match[1]) {
        throw new Error(`Report asset checksum mismatch for "${assetPath}" in target "${target.id}"`);
      }
      await writeFile(join(outputDirectory, assetPath), asset.bytes);
      writtenAssets.add(assetPath);
      totalBytes += asset.bytes.byteLength;
    }

    listing.push({
      target: target.id,
      platform: report.platform,
      label: target.label,
      ...(report.changes === undefined ? {} : { changes: report.changes }),
      ...(report.device ? { device: report.device } : {}),
    });
  }

  const defaultTarget = listing[0]!.target;

  // 3. Write reports.json, explore-site.json, and .nojekyll.
  const reportsJsonBytes = Buffer.from(JSON.stringify(listing), "utf8");
  await writeFile(join(outputDirectory, "reports.json"), reportsJsonBytes);
  totalBytes += reportsJsonBytes.byteLength;

  const siteMeta: StaticSiteManifest = {
    contract: STATIC_SITE_CONTRACT,
    defaultTarget,
    targets: listing,
  };
  const siteMetaBytes = Buffer.from(`${JSON.stringify(siteMeta, null, 2)}\n`, "utf8");
  await writeFile(join(outputDirectory, "explore-site.json"), siteMetaBytes);
  totalBytes += siteMetaBytes.byteLength;

  await writeFile(join(outputDirectory, ".nojekyll"), "");

  return {
    outputDirectory,
    defaultTarget,
    targets: listing,
    assetCount: writtenAssets.size,
    totalBytes,
  };
}
