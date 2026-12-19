import "../helpers/web-test-browser.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { stringify as yamlStringify } from "yaml";
import { tsImport } from "tsx/esm/api";
import { webFixture } from "../fixtures/web-apps/manifest.mjs";

const { runExploreSetup } = await tsImport("../../src/config/setup.ts", import.meta.url);
const { configuredWebViewports, parseExploreConfig } = await tsImport("../../src/config/explore-config.ts", import.meta.url);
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
  assert.equal(setupResult.config.web.baselineCache, false);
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

test("web CI captures a PR without comment credentials and rejects another PR before publication", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "explore-web-pr-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "base"), head = join(root, "head"), output = join(root, "review");
  await mkdir(join(base, ".expo-explore"), { recursive: true });
  git(base, ["init", "-b", "main"]);
  await writeFile(join(base, ".expo-explore/config.yaml"), yamlStringify({
    ...webFixture("static-html").config, exploration: { scope: "all" },
    targets: {
      phone: { platform: "web", viewport: { width: 390, height: 844 } },
      wide: { platform: "web", viewport: { width: 1440, height: 900 } },
    },
  }));
  await writeFile(join(base, "index.html"), "<h1>Before</h1>");
  git(base, ["add", "."]);
  git(base, ["commit", "-m", "base"]);
  git(root, ["clone", base, head]);
  await writeFile(join(head, "index.html"), "<h1>After</h1>");
  git(head, ["commit", "-am", "head"]);
  const pr = {
    repositoryId: "42", repository: "acme/web", number: 23, title: "Change the heading",
    url: "https://github.com/acme/web/pull/23",
    base: { ref: "main", sha: git(base, ["rev-parse", "HEAD"]) },
    head: { ref: "feature", sha: git(head, ["rev-parse", "HEAD"]) },
  };
  const file = join(root, "pr.json");
  await writeFile(file, JSON.stringify(pr));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    RUNNER_TEMP: root, GITHUB_RUN_ID: "901", GITHUB_RUN_ATTEMPT: "1", GITHUB_REPOSITORY: pr.repository, GITHUB_REPOSITORY_ID: "42" };
  const capture = spawnSync(process.execPath, ["dist/cli.js", "capture:review", "--platform", "web", "--base-project", base,
    "--head-project", head, "--pull-request", file, "--output", output], { env, encoding: "utf8", timeout: 90000 });
  assert.equal(capture.status, 0, capture.stderr + capture.stdout);
  for (const [id, width] of [["phone", 390], ["wide", 1440]]) {
    const target = join(output, "targets", id);
    const execution = JSON.parse(await readFile(join(target, "head-export", "execution.json"), "utf8"));
    assert.equal(execution.viewport.width, width);
    const { publicReview } = JSON.parse(await readFile(join(target, "report-input.json"), "utf8"));
    assert.deepEqual(publicReview.runtime.targets.map(entry => entry.id), ["phone", "wide"]);
  }
  const publish = spawnSync(process.execPath, ["dist/cli.js", "ci:deploy-pages", "--repo", base, "--site", root, "--inputs", output,
    "--slug", "pr-24"], { env: { ...env, PR_NUMBER: "24", EXPLORE_HEAD_SHA: pr.head.sha, EXPLORE_BASE_SHA: pr.base.sha },
    encoding: "utf8", timeout: 10000 });
  assert.notEqual(publish.status, 0);
  assert.match(publish.stderr + publish.stdout, /REPORT_RUN_MISMATCH/);

  // Exercise the complete publish command with a local bare remote and simulated GitHub API.
  const remote = join(root, "pages.git"), site = join(root, "site");
  git(root, ["init", "--bare", remote]);
  git(base, ["remote", "add", "origin", remote]);
  const bundle = spawnSync(process.execPath, ["dist/cli.js", "ci:bundle-site", "--inputs", output, "--output", site],
    { env, encoding: "utf8", timeout: 15000 });
  assert.equal(bundle.status, 0, bundle.stderr + bundle.stdout);
  const mock = join(root, "github.mjs");
  await writeFile(mock, String.raw`
    import { execFileSync } from "node:child_process";
    import { appendFileSync } from "node:fs";
    globalThis.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      const method = options.method ?? "GET";
      appendFileSync(process.env.REQUESTS, method + " " + path + "\n");
      if (path.endsWith("/pulls/23")) return Response.json({
        state: "open", head: { repo: { full_name: "acme/web" }, ref: "feature", sha: process.env.EXPLORE_HEAD_SHA },
        base: { sha: process.env.EXPLORE_BASE_SHA },
      });
      if (path.endsWith("/pages/builds") && method === "POST") return Response.json({ status: "queued" });
      if (path.endsWith("/pages/builds") && method === "GET") return Response.json([
        { status: "building", commit: "0".repeat(40) },
        { status: "built", commit: execFileSync("git", ["-C", process.env.REMOTE, "rev-parse", "gh-pages"], { encoding: "utf8" }).trim() },
      ]);
      if (path.endsWith("/issues/23/comments")) return Response.json(method === "GET" ? [] : { id: 1 });
      throw new Error("Unexpected API path " + path);
    };
  `);
  const requests = join(root, "requests");
  const deploy = spawnSync(process.execPath, ["--import", mock, "dist/cli.js", "ci:deploy-pages",
    "--repo", base, "--site", site, "--inputs", output, "--slug", "pr-23"], {
    env: { ...env, PR_NUMBER: "23", EXPLORE_HEAD_SHA: pr.head.sha, EXPLORE_BASE_SHA: pr.base.sha,
      GITHUB_TOKEN: "test-only", REQUESTS: requests, REMOTE: remote },
    encoding: "utf8", timeout: 30000,
  });
  assert.equal(deploy.status, 0, deploy.stderr + deploy.stdout);
  const calls = await readFile(requests, "utf8");
  assert.deepEqual(calls.trim().split("\n").slice(0, 6), [
    "GET /repos/acme/web/pulls/23",
    "POST /repos/acme/web/pages/builds",
    "GET /repos/acme/web/pages/builds",
    "GET /repos/acme/web/pulls/23",
    "GET /repos/acme/web/issues/23/comments",
    "POST /repos/acme/web/issues/23/comments",
  ]);
});

test("web workflow installs each configured browser once, including target overrides", async t => {
  const project = await mkdtemp(join(tmpdir(), "explore-browser-config-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".expo-explore"));
  const list = async options => {
    await writeFile(join(project, ".expo-explore/config.yaml"), yamlStringify({ app: { platform: "web" }, ...options }));
    const result = spawnSync(process.execPath, ["dist/cli.js", "config:targets", "--project", project], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).webBrowsers;
  };
  assert.deepEqual(await list({}), ["chromium"]);
  assert.deepEqual(await list({ platforms: { web: { browser: "webkit" } } }), ["webkit"]);
  assert.deepEqual(await list({ web: { browser: "firefox" }, targets: {
    first: { platform: "web" }, second: { platform: "web", browser: "webkit" }, third: { platform: "web" },
  } }), ["firefox", "webkit"]);
});

test("grouped web capture checks the expanded target limit before launching a browser", () => {
  const targets = {
    chrome: { platform: "web" }, fox: { platform: "web", browser: "firefox" },
    safari: { platform: "web", browser: "webkit" },
  };
  const config = parseExploreConfig(yamlStringify({ app: { platform: "web" }, targets }));
  assert.throws(() => configuredWebViewports(config), /9.*at most 8/);
  const viewport = { width: 800, height: 600 };
  const eight = parseExploreConfig(yamlStringify({ app: { platform: "web" }, targets: {
    ...targets, safari: { ...targets.safari, viewport }, tablet: { platform: "web", viewport: { width: 768, height: 1024 } },
  } }));
  assert.equal(configuredWebViewports(eight).length, 8);
});

test("web viewport collisions do not prevent listing the native matrix", async t => {
  const project = await mkdtemp(join(tmpdir(), "explore-target-list-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".expo-explore"));
  const yaml = yamlStringify({ app: { platform: "web" }, targets: {
    phone: { platform: "ios", bundleId: "com.example.app", easProfile: "preview" },
    chrome: { platform: "web" },
    "chrome-mobile": { platform: "web", viewport: { width: 390, height: 844 } },
  } });
  await writeFile(join(project, ".expo-explore/config.yaml"), yaml);
  assert.throws(() => configuredWebViewports(parseExploreConfig(yaml)), /duplicate viewport IDs/);
  const result = spawnSync(process.execPath, ["dist/cli.js", "config:targets", "--project", project], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).targets.map(target => target.id), ["phone", "chrome", "chrome-mobile"]);
});

test("local web review keeps lockfile-free checkouts clean and skips builds for documentation changes", async t => {
  const project = await mkdtemp(join(tmpdir(), "explore-local-web-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  git(project, ["init", "-b", "main"]);
  await mkdir(join(project, ".expo-explore"));
  await writeFile(join(project, ".expo-explore/config.yaml"), yamlStringify({
    ...webFixture("static-html").config, web: { viewports: { desktop: { width: 800, height: 600 } } },
  }));
  await writeFile(join(project, ".gitignore"), "node_modules/\n");
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "plain", private: true }));
  await writeFile(join(project, "index.html"), "<h1>Before</h1>");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "base"]);
  const review = async () => {
    const result = await runLocalReview({ project, platform: "web", cache: false, base: "HEAD~1", head: "HEAD",
      environment: { ...process.env, npm_config_offline: "true", npm_config_package_lock: "true" } });
    t.after(() => rm(result.work, { recursive: true, force: true }));
    assert.equal(result.reports.length, 1);
    return JSON.parse(await readFile(join(result.reports[0].directory, "review.json"), "utf8")).review;
  };
  await writeFile(join(project, "index.html"), "<h1>After</h1>");
  git(project, ["commit", "-am", "heading"]);
  assert.ok((await review()).surfaces.some(row => row.headImage && row.baseImage));

  // The build is intentionally unusable. A docs-only edit must skip it and keep the route inventory.
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "plain", devDependencies: { vite: "*" },
    scripts: { build: "node -e 'process.exit(1)'" } }));
  git(project, ["commit", "-am", "add build step"]);
  await writeFile(join(project, "README.md"), "# Docs");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "docs"]);
  const unchanged = await review();
  assert.ok(unchanged.surfaces.length > 0);
  assert.ok(unchanged.surfaces.every(row => !row.headImage && !row.baseImage));
});

test("web baseline reuses selected frames across targets and recaptures misses", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "explore-web-baseline-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "base"), head = join(root, "head"), cache = join(root, "baseline", "baseline-export");
  const config = {
    app: { platform: "web" }, navigation: { provider: "static-html" },
    web: { framework: "static-html", staticDir: ".", baselineCache: true },
    targets: {
      phone: { platform: "web", viewport: { width: 390, height: 844 } },
      wide: { platform: "web", viewport: { width: 1440, height: 900 } },
    },
  };
  const configPath = ".expo-explore/config.yaml";
  await mkdir(join(base, ".expo-explore"), { recursive: true });
  git(base, ["init", "-b", "main"]);
  await writeFile(join(base, configPath), yamlStringify(config));
  await writeFile(join(base, "index.html"), "<h1>Before</h1>");
  await writeFile(join(base, "other.html"), "<h1>Unrelated page</h1>");
  git(base, ["add", "."]);
  git(base, ["commit", "-m", "base"]);
  git(root, ["clone", base, head]);
  await writeFile(join(head, "index.html"), "<h1>After</h1>");
  git(head, ["commit", "-am", "head"]);
  const sha = git(base, ["rev-parse", "HEAD"]);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    RUNNER_TEMP: root, GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_REPOSITORY: "acme/web", GITHUB_REPOSITORY_ID: "42" };
  function cli(args, extra = {}) {
    const run = spawnSync(process.execPath, ["dist/cli.js", ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 90000 });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    return run.stderr;
  }
  const read = async (...path) => JSON.parse(await readFile(join(...path), "utf8"));
  cli(["capture:baseline", "--platform", "web", "--project", base, "--sha", sha, "--output", join(root, "baseline")],
    { GITHUB_OUTPUT: join(root, "outputs") });
  assert.match(await readFile(join(root, "outputs"), "utf8"), /cached=true/);
  const file = join(root, "pr.json");
  async function review(name, expectedHits) {
    const output = join(root, name);
    await writeFile(file, JSON.stringify({ repositoryId: "42", repository: "acme/web", number: 23, title: "Heading",
      url: "https://github.com/acme/web/pull/23", base: { ref: "main", sha },
      head: { ref: "feature", sha: git(head, ["rev-parse", "HEAD"]) } }));
    const log = cli(["capture:review", "--platform", "web", "--base-project", base, "--head-project", head,
      "--pull-request", file, "--output", output], { EXPLORE_WEB_BASELINE: cache });
    assert.equal((await read(output, "execution.json")).capture.baseFromCache, expectedHits.length > 0, log);
    assert.equal(log.match(/building and starting web application/g)?.length, expectedHits.length === 2 ? 1 : 2, log);
    for (const id of ["phone", "wide"]) {
      const dir = join(output, "targets", id, "base-export");
      const bundle = await read(dir, "bundle.json");
      const baseline = await read(cache, id, "bundle.json");
      assert.equal(bundle.side, "base");
      assert.equal(bundle.selectedSurfaceIds.length, 1);
      assert.equal(Object.keys(bundle.images).length, 2);
      assert.equal((await read(dir, "screen-map.json")).screens.length, 2);
      for (const [key, frame] of Object.entries(bundle.images)) {
        assert.equal(frame.width, config.targets[id].viewport.width);
        assert.equal(frame.sha256 === baseline.images[key].sha256, frame.width === baseline.images[key].width);
        assert.equal(frame.capturedAt === baseline.images[key].capturedAt, expectedHits.includes(id), log);
      }
    }
  }
  await review("hit", ["phone", "wide"]);
  await writeFile(join(cache, "phone", "cache-metadata.json"), "invalid");
  await review("partial", ["wide"]);
  config.targets.wide.viewport.width = 1280;
  await writeFile(join(head, configPath), yamlStringify(config));
  git(head, ["commit", "-am", "resize"]);
  await review("changed-viewport", []);
  config.targets.wide.viewport.width = 1440;
  config.web.animationTimeMs = 0;
  await writeFile(join(head, configPath), yamlStringify(config));
  git(head, ["commit", "-am", "pin the initial frame"]);
  await review("changed-animation-time", []);
  delete config.web.animationTimeMs;
  config.web.baselineCache = false;
  await writeFile(join(head, configPath), yamlStringify(config));
  git(head, ["commit", "-am", "disable"]);
  await review("disabled", []);
});
