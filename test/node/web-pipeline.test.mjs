import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { stringify as yamlStringify } from "yaml";
import { tsImport } from "tsx/esm/api";
import { webFixture } from "../fixtures/web-apps/manifest.mjs";

const { runExploreSetup } = await tsImport("../../src/config/setup.ts", import.meta.url);
const { installCiFiles, WEB_WORKFLOW_FILES } = await tsImport("../../src/ci/workflow-install.ts", import.meta.url);
const { readRouteEntry } = await tsImport("../../src/ci/route-entry.ts", import.meta.url);
const { runDoctor, runCaptureCheck } = await tsImport("../../src/ci/doctor.ts", import.meta.url);
const { PLAYWRIGHT_VERSION } = await tsImport("../../src/shared/playwright-version.ts", import.meta.url);
const { runLocalReview } = await tsImport("../../src/ci/local-review.ts", import.meta.url);
const { bundleStaticSite } = await tsImport("../../src/report/static-site.ts", import.meta.url);
const { publishToGitHubPages } = await tsImport("../../src/report/github-pages.ts", import.meta.url);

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
      GIT_AUTHOR_NAME: "Explore Test",
      GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "Explore Test",
      GIT_COMMITTER_EMAIL: "test@localhost",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed:\n${result.stderr}\n${result.stdout}`);
  return result.stdout.trim();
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

test("web setup, doctor, full multi-viewport local review, static Explore site, GitHub Pages deploy, and real Viewer rendering", async (t) => {
  const fixture = webFixture("static-html");
  const root = await mkdtemp(join(tmpdir(), "explore-web-pipeline-"));
  const repoDir = join(root, "repo");
  const remoteDir = join(root, "remote.git");
  const siteDir = join(root, "static-site");
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(repoDir, { recursive: true });
  await mkdir(remoteDir, { recursive: true });
  git(remoteDir, ["init", "--bare"]);
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["remote", "add", "origin", remoteDir]);

  // Base commit: plain HTML/CSS/JS with zero package.json!
  await cp(fixture.baseDir, repoDir, { recursive: true });
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "base static site"]);

  // 1. Setup & doctor for a zero-package.json web project.
  const setupResult = await runExploreSetup(
    { project: repoDir, platform: "web", scope: "all", workflows: true, nonInteractive: true },
    undefined,
    { analyzeRoutes: readRouteEntry, installWorkflows: installCiFiles },
  );
  assert.equal(setupResult.created, true);
  assert.equal(setupResult.config.app.platform, "web");
  assert.equal(setupResult.config.navigation.provider, "static-html");
  assert.deepEqual(setupResult.workflows?.written, [".github/workflows/explore-web-review.yml"]);
  assert.equal(setupResult.config.report?.preview?.hosting, "github-pages");

  // Update config with explicit static-html config matching fixture.
  await writeFile(join(repoDir, ".expo-explore/config.yaml"), yamlStringify({
    ...fixture.config,
    exploration: { scope: "all" },
    report: { preview: { hosting: "github-pages" } },
  }));
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "add web explore config and workflow"]);
  const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

  const doctorReport = await runDoctor({ project: repoDir, online: false, github: false });
  const doctorFailures = doctorReport.checks.filter((check) => check.status === "fail");
  assert.deepEqual(doctorFailures, [], `Doctor reported failures: ${JSON.stringify(doctorFailures, null, 2)}`);
  assert.equal(doctorReport.ok, true);
  assert.ok(doctorReport.checks.some((check) => check.id === "web-runtime" && check.status === "pass"));
  assert.ok(doctorReport.checks.some((check) => check.id === `workflow-${WEB_WORKFLOW_FILES[0]}` && check.status === "pass"));

  // Head commit: apply visual, responsive, and added-route changes.
  await cp(fixture.headOverlayDir, repoDir, { recursive: true, force: true });
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "update pricing, hero styles, and add about page"]);
  const headSha = git(repoDir, ["rev-parse", "HEAD"]);

  // 2. Full local review across all 3 default web viewports (mobile, tablet, desktop) x light/dark.
  const reviewResult = await runLocalReview({
    project: repoDir,
    base: baseSha,
    head: headSha,
    platform: "web",
    cache: false,
    environment: { ...process.env, EXPO_TOKEN: "" },
  });
  t.after(() => rm(reviewResult.work, { recursive: true, force: true }));

  assert.equal(reviewResult.failures.length, 0);
  assert.deepEqual(reviewResult.reports.map((report) => report.target.id), ["web-mobile", "web-tablet", "web-desktop"]);

  for (const report of reviewResult.reports) {
    assert.equal(report.platform, "web");
    const reviewJson = JSON.parse(await readFile(join(report.directory, "review.json"), "utf8"));
    const byRouteAndScheme = new Map();
    for (const surface of reviewJson.review.surfaces) {
      const route = (surface.head ?? surface.base)?.logicalPath;
      if (!route) continue;
      const scheme = surface.colorScheme ?? "light";
      byRouteAndScheme.set(`${route}::${scheme}`, surface);
    }

    for (const scheme of ["light", "dark"]) {
      for (const changedRoute of fixture.expectedChangedRoutes) {
        const surface = byRouteAndScheme.get(`${changedRoute}::${scheme}`);
        assert.ok(surface, `${report.target.id} (${scheme}) missing changed route ${changedRoute}`);
        assert.equal(surface.review?.status, "modified", `${report.target.id} (${scheme}) expected ${changedRoute} modified, got ${surface.review?.status}`);
        assert.ok((surface.visual?.regions?.length ?? 0) > 0, `${report.target.id} (${scheme}) expected diff regions on ${changedRoute}`);
      }
      for (const addedRoute of fixture.expectedAddedRoutes ?? []) {
        const surface = byRouteAndScheme.get(`${addedRoute}::${scheme}`);
        assert.ok(surface, `${report.target.id} (${scheme}) missing added route ${addedRoute}`);
        assert.equal(scheme === "light" ? surface.review?.status : (surface.review?.status ?? surface.status), "added", `${report.target.id} (${scheme}) expected ${addedRoute} added`);
      }
      for (const unchangedRoute of fixture.expectedUnchangedRoutes) {
        const surface = byRouteAndScheme.get(`${unchangedRoute}::${scheme}`);
        assert.ok(surface, `${report.target.id} (${scheme}) missing unchanged route ${unchangedRoute}`);
        assert.equal(surface.review?.status, "unchanged", `${report.target.id} (${scheme}) expected ${unchangedRoute} unchanged, got ${surface.review?.status}`);
      }
    }
    // Verify viewport metadata is recorded on review.runtime.viewport for each web target.
    assert.ok(reviewJson.review.runtime.viewport, `${report.target.id} missing review.runtime.viewport`);
    assert.ok(reviewJson.review.runtime.viewport.width > 0 && reviewJson.review.runtime.viewport.height > 0);
    // Verify accessibility facts emitted now that runtime-evidence allows playwright-browser/web.
    assert.ok(
      reviewJson.review.surfaces.some((surface) => (surface.review?.facts?.length ?? 0) > 0),
      `${report.target.id} expected accessibility facts from DOM snapshots`,
    );
  }

  // Verify doctor --capture (runCaptureCheck) works end-to-end on a web project.
  const captureCheck = await runCaptureCheck({ project: repoDir, output: join(root, "capture-check") });
  assert.equal(captureCheck.ok, true, `runCaptureCheck failed: ${JSON.stringify(captureCheck)}`);
  const capturedCount = captureCheck.routes.filter((route) => route.status === "captured").length;
  assert.ok(capturedCount >= 3, `expected >= 3 captured routes, got ${capturedCount}`);

  // 3. Bundle self-contained static Explore Viewer site and publish to bare remote gh-pages.
  const bundled = await bundleStaticSite({
    reports: reviewResult.reports.map((report) => ({
      platform: report.platform,
      target: report.target,
      directory: report.directory,
      ...(report.changes === undefined ? {} : { changes: report.changes }),
      ...(report.device ? { device: report.device } : {}),
    })),
    outputDirectory: siteDir,
    title: "Static HTML Web Review",
  });
  assert.equal(bundled.defaultTarget, "web-mobile");
  assert.deepEqual(bundled.targets.map((entry) => entry.target), ["web-mobile", "web-tablet", "web-desktop"]);
  assert.ok(bundled.assetCount >= 6);

  const published = await publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: siteDir,
    repository: "acme/static-site",
    slug: "pr-7",
  });
  assert.equal(published.url, "https://acme.github.io/static-site/explore/pr-7/");
  assert.equal(published.branch, "gh-pages");
  assert.match(git(remoteDir, ["ls-tree", "--name-only", "gh-pages", "explore/pr-7/"]), /explore-site\.json/);

  // 4. Serve the static Explore site under a GitHub Pages-style subpath and open in real Playwright Chromium!
  const served = await serveSubpath(siteDir, "/static-site/explore/pr-7");
  t.after(() => served.close());

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });

  await page.goto(served.url, { waitUntil: "networkidle" });
  const chip = page.locator(".collapsed-target");
  await chip.waitFor({ state: "visible", timeout: 15_000 });
  assert.equal(await page.locator("html").getAttribute("data-report-platform"), "web");
  // Must NOT show the ZIP dropzone!
  assert.equal(await page.locator(".report-drop-input").count(), 0);

  // Open target switcher and switch from Mobile -> Desktop -> Tablet in-place!
  await chip.click();
  const desktopMenu = page.getByRole("menu", { name: "Device" });
  await desktopMenu.waitFor({ state: "visible", timeout: 5_000 });
  await desktopMenu.getByRole("menuitemradio", { name: /Desktop/i }).or(desktopMenu.getByRole("menuitem", { name: /Desktop/i })).first().click();
  await page.waitForFunction(() => new URL(window.location.href).searchParams.get("target") === "web-desktop");

  await chip.click();
  const tabletMenu = page.getByRole("menu", { name: "Device" });
  await tabletMenu.waitFor({ state: "visible", timeout: 5_000 });
  await tabletMenu.getByRole("menuitemradio", { name: /Tablet/i }).or(tabletMenu.getByRole("menuitem", { name: /Tablet/i })).first().click();
  await page.waitForFunction(() => new URL(window.location.href).searchParams.get("target") === "web-tablet");

  // Open Screens and Compare views and verify real captured web screenshots load cleanly.
  await page.keyboard.press("s");
  await page.locator('img[data-screenshot-state="ready"]').first().waitFor({ state: "visible", timeout: 10_000 });
  await page.keyboard.press("c");
  await page.locator('.compare-section img[data-screenshot-state="ready"]').first().waitFor({ state: "visible", timeout: 10_000 });
  assert.deepEqual(errors, [], `Viewer console/page errors:\n${errors.join("\n")}`);
});

test("packaged release installs playwright-core under npm ci --omit=dev --include=optional --ignore-scripts", async (t) => {
  const pkg = JSON.parse(await readFile(resolve("package.json"), "utf8"));
  assert.equal(pkg.optionalDependencies["playwright-core"], PLAYWRIGHT_VERSION);

  const installDir = await mkdtemp(join(tmpdir(), "explore-prod-install-"));
  t.after(() => rm(installDir, { recursive: true, force: true }));
  await cp(resolve("package.json"), join(installDir, "package.json"));
  await cp(resolve("package-lock.json"), join(installDir, "package-lock.json"));

  const ci = spawnSync("npm", ["ci", "--omit=dev", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: installDir,
    encoding: "utf8",
  });
  assert.equal(ci.status, 0, `npm ci --omit=dev --include=optional failed:\n${ci.stderr}\n${ci.stdout}`);

  const cliPath = join(installDir, "node_modules", "playwright-core", "cli.js");
  assert.ok((await stat(cliPath)).isFile(), "playwright-core/cli.js must be installed in production CI tools");
  const probe = spawnSync(process.execPath, ["-e", 'import("playwright-core").then(m => { if (typeof m.chromium?.launch !== "function") process.exit(1); })'], {
    cwd: installDir,
    encoding: "utf8",
  });
  assert.equal(probe.status, 0, `import("playwright-core") failed in production install:\n${probe.stderr}`);
});
