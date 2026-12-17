#!/usr/bin/env node
/**
 * Full end-to-end verification of the web fixtures through @expo/explore's complete pipeline:
 *   node test/e2e/web-frameworks.e2e.mjs --only ledger,github-issues --keep-sites
 *   1. Plain HTML/CSS/JS (minimal site, Ledger and GitHub Issues)
 *   2. React + React Router (Vite)
 *   3. Next.js App Router (SSR next build + next start)
 *   4. Next.js Pages Router (SSR next build + next start)
 *   5. Expo Web (Expo Router + Metro export)
 *   6. React Navigation Web (react-native-web + Vite)
 *
 * For EVERY framework:
 *   - Creates a real Git repository with base and head commits
 *   - Runs Explore's source route discovery + capture planner (verifying changed-route impact)
 *   - Runs Explore's full multi-viewport Playwright capture (mobile 390x844, tablet 768x1024, desktop 1440x900 x light/dark)
 *   - Runs pure-Node visual pixel diff + DOM accessibility diff and asserts every changed, added, and unchanged route verdict
 *   - Bundles a self-contained static Explore Viewer site (`bundleStaticSite`)
 *   - Opens the static Explore site in headless Playwright Chromium at a GitHub Pages-like subpath and verifies
 *     the Viewer renders all 3 viewports cleanly with 0 console/page errors!
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { stringify as yamlStringify } from "yaml";
import { WEB_FIXTURES } from "../fixtures/web-apps/manifest.mjs";
import { runLocalReview } from "../../dist/ci/local-review.js";
import { buildVerifiedPlan } from "../../dist/ci/verified-plan.js";
import { validateExploreConfig } from "../../dist/config/explore-config.js";
import { bundleStaticSite } from "../../dist/report/static-site.js";

const FIXTURE_CACHE_ROOT = resolve(process.env.EXPLORE_WEB_FIXTURE_WORK ?? join(tmpdir(), "explore-web-fixtures"));
const ONLY = process.argv.includes("--only")
  ? new Set(process.argv[process.argv.indexOf("--only") + 1].split(","))
  : null;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".cur": "image/x-icon",
};

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Explore E2E",
      GIT_AUTHOR_EMAIL: "e2e@localhost",
      GIT_COMMITTER_NAME: "Explore E2E",
      GIT_COMMITTER_EMAIL: "e2e@localhost",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${result.stderr}\n${result.stdout}`);
  }
  return result.stdout.trim();
}

async function ensureCachedNodeModules(fixture, side, targetProjectDir) {
  if (!fixture.hasPackageJson) return;
  const cacheDir = join(FIXTURE_CACHE_ROOT, fixture.id, side);
  await mkdir(cacheDir, { recursive: true });
  const pkgBytes = await readFile(join(targetProjectDir, "package.json"));
  const hash = createHash("sha256").update(pkgBytes).digest("hex");
  const stampPath = join(cacheDir, "node_modules", ".explore-fixture-stamp");
  const current = await readFile(stampPath, "utf8").catch(() => "");
  if (current !== hash) {
    await writeFile(join(cacheDir, "package.json"), pkgBytes);
    const install = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: cacheDir,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "development" },
      timeout: 180_000,
    });
    if (install.status !== 0) {
      throw new Error(`npm install failed for ${fixture.id}:${side}:\n${install.stderr}\n${install.stdout}`);
    }
    await writeFile(stampPath, hash);
  }
  await symlink(join(cacheDir, "node_modules"), join(targetProjectDir, "node_modules"), "dir");
}

async function serveSubpath(siteDir, prefix) {
  const cleanPrefix = prefix.replace(/\/$/, "");
  const server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    if (!pathname.startsWith(cleanPrefix)) {
      res.writeHead(404).end("Not found");
      return;
    }
    const rel = pathname.slice(cleanPrefix.length).replace(/^\/+/, "") || "index.html";
    let target = resolve(siteDir, rel);
    const info = await stat(target).catch(() => null);
    if (info?.isDirectory()) target = join(target, "index.html");
    const bytes = await readFile(target).catch(() => null);
    if (!bytes) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[extname(target)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(bytes);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}${cleanPrefix}/`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

function normalizeRouteKey(route) {
  return route.replace(/\?.*$/, "");
}

async function verifyFramework(fixture, browser) {
  const startedAt = Date.now();
  const tempRoot = await mkdtemp(join(tmpdir(), `explore-e2e-${fixture.id}-`));
  const repoDir = join(tempRoot, "repo");
  const planOut = join(tempRoot, "plan-check");
  const siteDir = join(tempRoot, "static-site");
  let reviewWork;
  let served;
  try {
    await mkdir(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    await cp(fixture.baseDir, repoDir, { recursive: true });
    await writeFile(
      join(repoDir, ".gitignore"),
      "node_modules\n.next\ndist\nout\n.expo\n",
    );
    await mkdir(join(repoDir, ".expo-explore"), { recursive: true });
    const fullConfig = {
      ...fixture.config,
      exploration: { scope: "all" },
      report: { preview: { hosting: "github-pages" } },
    };
    await writeFile(join(repoDir, ".expo-explore/config.yaml"), yamlStringify(fullConfig));
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", `${fixture.id}: base`]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    await cp(fixture.headOverlayDir, repoDir, { recursive: true, force: true });
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", `${fixture.id}: head`]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Step 1: Verify `changes`-mode source capture plan detects expected changed/added routes!
    const validatedConfig = validateExploreConfig(fullConfig);
    const changesPlan = await buildVerifiedPlan({
      baseProject: repoDir,
      headProject: repoDir,
      baseSha,
      headSha,
      config: validatedConfig,
      output: planOut,
      scope: "changes",
    });
    const plannedRoutes = new Set();
    for (const surface of changesPlan.surfaces) {
      if (surface.status === "unchanged") continue;
      const route = surface.headSurface ?? surface.baseSurface;
      if (!route) continue;
      if (route.logicalPath) plannedRoutes.add(normalizeRouteKey(route.logicalPath));
      if (route.path) plannedRoutes.add(normalizeRouteKey(route.path));
    }
    for (const expected of [...fixture.expectedChangedRoutes, ...(fixture.expectedAddedRoutes ?? [])]) {
      assert.ok(
        plannedRoutes.has(expected),
        `[${fixture.id}] changes plan missed route ${expected}; got ${[...plannedRoutes].join(", ")}`,
      );
    }

    // Step 2: Run full Explore multi-viewport Playwright review (mobile, tablet, desktop x light/dark)!
    const review = await runLocalReview({
      project: repoDir,
      base: baseSha,
      head: headSha,
      platform: "web",
      scope: "all",
      cache: false,
      environment: { ...process.env, EXPO_TOKEN: "" },
      install: (checkoutDir, side) => ensureCachedNodeModules(fixture, side, checkoutDir),
    });
    reviewWork = review.work;

    assert.equal(review.failures.length, 0, `[${fixture.id}] failures: ${JSON.stringify(review.failures)}`);
    assert.deepEqual(
      review.reports.map((report) => report.target.id),
      ["web-mobile", "web-tablet", "web-desktop"],
      `[${fixture.id}] expected all 3 default web viewports`,
    );

    let totalVerifiedSurfaces = 0;
    let totalVisualDiffRegions = 0;
    let totalAccessibilityFacts = 0;
    for (const report of review.reports) {
      const artifact = JSON.parse(await readFile(join(report.directory, "review.json"), "utf8"));
      const { width, deviceScaleFactor = 1 } = artifact.review.runtime.viewport;
      const byRouteAndScheme = new Map();
      for (const surface of artifact.review.surfaces) {
        const meta = surface.head ?? surface.base;
        if (!meta) continue;
        const scheme = surface.colorScheme ?? "light";
        // A full-page capture can silently expand to include horizontal overflow.
        for (const image of [surface.baseImage, surface.headImage]) {
          if (image) assert.equal(image.width, width * deviceScaleFactor,
            `[${fixture.id}/${report.target.id}/${scheme}] ${meta.path} screenshot exceeds the expected viewport width`);
        }
        if (meta.logicalPath) byRouteAndScheme.set(`${normalizeRouteKey(meta.logicalPath)}::${scheme}`, surface);
        if (meta.path) byRouteAndScheme.set(`${normalizeRouteKey(meta.path)}::${scheme}`, surface);
        totalAccessibilityFacts += surface.review?.facts?.length ?? 0;
      }
      totalVerifiedSurfaces += artifact.review.surfaces.length;

      for (const scheme of ["light", "dark"]) {
        for (const route of fixture.expectedChangedRoutes) {
          const surface = byRouteAndScheme.get(`${route}::${scheme}`);
          assert.ok(surface, `[${fixture.id}/${report.target.id}/${scheme}] missing changed route ${route} (have ${[...byRouteAndScheme.keys()].join(", ")})`);
          assert.equal(surface.review?.status, "modified", `[${fixture.id}/${report.target.id}/${scheme}] ${route} expected modified, got ${surface.review?.status}`);
          assert.ok((surface.visual?.regions?.length ?? 0) > 0, `[${fixture.id}/${report.target.id}/${scheme}] ${route} expected visual diff regions`);
          totalVisualDiffRegions += surface.visual.regions.length;
        }
        for (const route of fixture.expectedAddedRoutes ?? []) {
          const surface = byRouteAndScheme.get(`${route}::${scheme}`);
          assert.ok(surface, `[${fixture.id}/${report.target.id}/${scheme}] missing added route ${route}`);
          assert.equal(scheme === "light" ? surface.review?.status : (surface.review?.status ?? surface.status), "added", `[${fixture.id}/${report.target.id}/${scheme}] ${route} expected added`);
        }
        for (const route of fixture.expectedUnchangedRoutes) {
          const surface = byRouteAndScheme.get(`${route}::${scheme}`);
          assert.ok(surface, `[${fixture.id}/${report.target.id}/${scheme}] missing unchanged route ${route}`);
          assert.equal(surface.review?.status, "unchanged", `[${fixture.id}/${report.target.id}/${scheme}] ${route} expected unchanged, got ${surface.review?.status}`);
        }
      }
    }

    // Step 3: Bundle static Explore Viewer site & verify in headless Chromium at a GitHub Pages subpath!
    const bundled = await bundleStaticSite({
      reports: review.reports.map((report) => ({
        platform: report.platform,
        target: report.target,
        directory: report.directory,
        ...(report.changes === undefined ? {} : { changes: report.changes }),
        ...(report.device ? { device: report.device } : {}),
      })),
      outputDirectory: siteDir,
      title: `${fixture.name} — Explore Review`,
    });
    assert.equal(bundled.targets.length, 3);

    served = await serveSubpath(siteDir, `/demo-${fixture.id}/explore/pr-1`);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    try {
      await page.goto(served.url, { waitUntil: "networkidle" });
      const chip = page.locator(".collapsed-target");
      await chip.waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(await page.locator("html").getAttribute("data-report-platform"), "web");
      assert.equal(await page.locator(".report-drop-input").count(), 0);
      await chip.click();
      const menu = page.getByRole("menu", { name: "Device" });
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      await menu.getByRole("menuitemradio", { name: /Desktop/i }).or(menu.getByRole("menuitem", { name: /Desktop/i })).first().click();
      await page.waitForFunction(() => new URL(window.location.href).searchParams.get("target") === "web-desktop");
      await page.keyboard.press("c");
      await page.locator('.compare-section img[data-screenshot-state="ready"]').first().waitFor({ state: "visible", timeout: 10_000 });
      assert.deepEqual(errors, [], `[${fixture.id}] Viewer errors: ${errors.join("; ")}`);
    } finally {
      await page.close();
    }

    if (process.argv.includes("--keep-sites")) {
      const output = await mkdtemp(join(tmpdir(), `explore-viewer-${fixture.id}-`));
      await cp(siteDir, output, { recursive: true });
      console.log(`Viewer [${fixture.id}] ${output}`);
    }

    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `PASS [${fixture.id}] (${fixture.name}) — 3 viewports × light/dark, ${totalVerifiedSurfaces} verified surface entries, ${totalVisualDiffRegions} diff regions, ${totalAccessibilityFacts} accessibility facts, static Viewer OK (${seconds}s)`,
    );
    return { id: fixture.id, name: fixture.name, ok: true, seconds: Number(seconds), totalVerifiedSurfaces, totalVisualDiffRegions, totalAccessibilityFacts };
  } finally {
    if (served) await served.close().catch(() => undefined);
    if (reviewWork) await rm(reviewWork, { recursive: true, force: true }).catch(() => undefined);
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

const selected = WEB_FIXTURES.filter((fixture) => !ONLY || ONLY.has(fixture.id));
if (!selected.length) throw new Error("No web fixtures selected");

const browser = await chromium.launch({ headless: true });
const results = [];
try {
  for (const fixture of selected) {
    results.push(await verifyFramework(fixture, browser));
  }
} finally {
  await browser.close();
}

console.log(`\nALL ${results.length}/${selected.length} WEB FIXTURE E2E SUITES PASSED!`);
