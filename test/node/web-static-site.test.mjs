import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { parse } from "yaml";
import { exportCiReport, writeCiReportInput } from "../../dist/report/artifact.js";
import { zipReportDirectory } from "../../dist/report/preview-deploy.js";
import { PREVIEW_MANIFEST_FORMAT, reportFromManifest } from "../../dist/report/preview-manifest.js";
import { bundleStaticSite, STATIC_SITE_CONTRACT, staticSiteTargetUrl } from "../../dist/report/static-site.js";
import { assertPagesRun, buildPagesRevision, githubPagesBaseUrl, publishToGitHubPages, removeFromGitHubPages } from "../../dist/report/github-pages.js";
import { previewLinks, staticSiteLinks, viewerLinks } from "../../dist/report/viewer-links.js";
import { renderWorkflow, WEB_WORKFLOW_FILES, workflowIssues } from "../../dist/ci/workflow-install.js";
import { parseExploreConfig } from "../../dist/config/explore-config.js";
import { readCommentRecords } from "../../dist/report/pr-comment-record.js";
import { platformSectionMerge, renderPublicComment } from "../../dist/report/pr-comment-body.js";

const VIEWER_ROOT = resolve("dist/viewer");

function makePng(width, height, rgba) {
  const image = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) {
    image.data.set(rgba, i * 4);
  }
  return PNG.sync.write(image);
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function createExportedWebReport(root, { target, basePng, headPng, targets }) {
  const dir = join(root, `capture-${target.id}`);
  const exportDir = join(root, `export-${target.id}`);
  await mkdir(dir, { recursive: true });

  const baseSha = sha256Hex(basePng);
  const headSha = sha256Hex(headPng);
  const basePath = join(dir, `${baseSha}.png`);
  const headPath = join(dir, `${headSha}.png`);
  await writeFile(basePath, basePng);
  if (headSha !== baseSha) await writeFile(headPath, headPng);

  const baseCommit = "a".repeat(40);
  const headCommit = "b".repeat(40);
  const timestamp = "2026-12-10T00:00:00.000Z";
  const pullRequest = {
    repositoryId: "42",
    repository: "acme/web-app",
    number: 42,
    title: "Update web hero layout",
    url: "https://github.com/acme/web-app/pull/42",
    base: { ref: "main", sha: baseCommit },
    head: { ref: "feat/hero", sha: headCommit },
  };
  const route = {
    id: "home",
    route: "/",
    routeFile: "src/pages/index.tsx",
    sourceFiles: [],
    variant: "default",
    kind: "screen",
    provider: "expo-router",
    path: "/",
    logicalPath: "src/pages/index.tsx",
  };
  const captured = { status: "captured", attempts: 1, landing: "verified" };
  const makeImage = (side, sha, bytes) => {
    const parsed = PNG.sync.read(bytes);
    return {
      url: `https://artifact.expo-explore.invalid/${sha}.png`,
      sha256: sha,
      width: parsed.width,
      height: parsed.height,
      capturedAt: timestamp,
      sourceCommit: pullRequest[side].sha,
      buildId: `web-${side}`,
    };
  };

  const changed = baseSha !== headSha;
  const publicReview = {
    contract: "explore.review",
    mode: "all",
    createdAt: timestamp,
    runId: "9001",
    runAttempt: "1",
    pullRequest,
    runtime: {
      projectId: "web-project",
      buildId: "web-head",
      gitCommit: headCommit,
      appName: "Acme Web",
      platform: "web",
      platforms: ["web"],
      controller: "playwright",
      target,
      targets,
    },
    surfaces: [
      {
        id: "home",
        status: changed ? "modified" : "unchanged",
        base: route,
        head: route,
        baseOutcome: captured,
        headOutcome: captured,
        baseImage: makeImage("base", baseSha, basePng),
        headImage: makeImage("head", headSha, headPng),
        ...(changed
          ? {
            visual: {
              verdict: "modified",
              reason: "repeated-cross-build-delta",
              mismatchPercentage: 12.5,
              threshold: 0.1,
              tool: "pixel-diff",
            },
            review: {
              status: "modified",
              description: "Hero card color changed",
              facts: [{ category: "visual", templateId: "visual.changed", bullet: "Hero background updated" }],
            },
          }
          : {
            review: { status: "unchanged", description: "No visible difference" },
          }),
      },
    ],
  };

  const assets = baseSha === headSha
    ? [{ sha256: baseSha, path: basePath }]
    : [{ sha256: baseSha, path: basePath }, { sha256: headSha, path: headPath }];

  const inputPath = join(dir, "report-input.json");
  await writeCiReportInput({
    inputPath,
    publicReview,
    assets,
    preview: { hosting: "github-pages", branch: "gh-pages", pathPrefix: "explore" },
    commentState: {
      phase: "ready",
      pullRequest,
      mode: "all",
      executionMode: "deterministic",
      configPath: ".expo-explore/config.yaml",
      startedAt: 1,
      updatedAt: 2,
      artifactOnly: true,
      target,
      links: viewerLinks({
        repository: pullRequest.repository,
        headSha: pullRequest.head.sha,
        runId: "9001",
        runAttempt: "1",
        configPath: ".expo-explore/config.yaml",
        target: target.id,
      }),
    },
  });

  await exportCiReport({ inputPath, outputPath: exportDir });
  const zip = await zipReportDirectory(exportDir);
  return { exportDir, zip, baseSha, headSha };
}

function git(cwd, ...args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}\n${result.stdout}`);
  return result.stdout.trim();
}

test("bundleStaticSite builds a self-contained subpath-safe static site with deduplicated assets", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "explore-static-site-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const targets = [
    { id: "web-mobile", platform: "web", label: "Mobile (390×844)" },
    { id: "web-desktop", platform: "web", label: "Desktop (1440×900)" },
  ];

  // Shared base image across both targets to verify cross-target SHA-256 deduplication.
  const sharedBase = makePng(16, 16, [240, 240, 245, 255]);
  const mobileHead = makePng(16, 16, [220, 60, 60, 255]);
  const desktopHead = makePng(32, 20, [60, 90, 220, 255]);

  const mobile = await createExportedWebReport(root, { target: targets[0], basePng: sharedBase, headPng: mobileHead, targets });
  const desktop = await createExportedWebReport(root, { target: targets[1], basePng: sharedBase, headPng: desktopHead, targets });

  const siteDir = join(root, "site");
  const bundled = await bundleStaticSite({
    viewerRoot: VIEWER_ROOT,
    outputDirectory: siteDir,
    title: "Acme Web <PR #42>",
    reports: [
      { platform: "web", target: targets[0], zip: mobile.zip, changes: 1, device: "390×844" },
      // Exercise directory input conversion via zipReportDirectory alongside zip input.
      { platform: "web", target: targets[1], directory: desktop.exportDir, changes: 1, device: "1440×900" },
    ],
  });

  assert.equal(bundled.outputDirectory, await realpath(siteDir));
  assert.equal(bundled.defaultTarget, "web-mobile");
  assert.equal(bundled.assetCount, 3, "4 references across 2 targets deduplicate to 3 unique PNGs");
  assert.ok(bundled.totalBytes > 0);
  assert.deepEqual(bundled.targets, [
    { target: "web-mobile", platform: "web", label: "Mobile (390×844)", changes: 1, device: "390×844" },
    { target: "web-desktop", platform: "web", label: "Desktop (1440×900)", changes: 1, device: "1440×900" },
  ]);

  // Verify index.html meta marker, title escaping, and zero root-absolute asset URLs.
  const html = await readFile(join(siteDir, "index.html"), "utf8");
  assert.ok(html.includes('<meta name="explore-static-site" content="1">'));
  assert.ok(html.includes("<title>Acme Web &lt;PR #42&gt;</title>"));
  assert.doesNotMatch(html, /["']\/(assets|fonts|cursors)\//);
  assert.doesNotMatch(html, /["']\/favicon\.svg["']/);
  assert.match(html, /["']\.\/assets\/index-[^"']+\.js["']/);
  assert.match(html, /["']\.\/assets\/index-[^"']+\.css["']/);
  assert.match(html, /["']\.\/favicon\.svg["']/);

  // Verify CSS files rewrite root-absolute font/cursor URLs to ../fonts/ and ../cursors/.
  const assetFiles = await readdir(join(siteDir, "assets"));
  const cssFiles = assetFiles.filter(name => name.endsWith(".css"));
  assert.ok(cssFiles.length > 0, "Viewer CSS bundle copied");
  for (const cssFile of cssFiles) {
    const css = await readFile(join(siteDir, "assets", cssFile), "utf8");
    assert.doesNotMatch(css, /url\(\s*["']?\/fonts\//);
    assert.doesNotMatch(css, /url\(\s*["']?\/cursors\//);
    assert.match(css, /url\(\s*["']?\.\.\/fonts\//);
    assert.match(css, /url\(\s*["']?\.\.\/cursors\//);
  }

  // Verify copied Viewer static assets and .nojekyll.
  assert.equal(await readFile(join(siteDir, ".nojekyll"), "utf8"), "");
  assert.ok((await stat(join(siteDir, "favicon.svg"))).isFile());
  assert.ok((await readdir(join(siteDir, "fonts"))).length > 0);
  assert.ok((await readdir(join(siteDir, "cursors"))).length > 0);

  // Verify reports.json and explore-site.json.
  const reportsJson = JSON.parse(await readFile(join(siteDir, "reports.json"), "utf8"));
  assert.deepEqual(reportsJson, bundled.targets);
  const siteMeta = JSON.parse(await readFile(join(siteDir, "explore-site.json"), "utf8"));
  assert.deepEqual(siteMeta, {
    contract: STATIC_SITE_CONTRACT,
    defaultTarget: "web-mobile",
    targets: bundled.targets,
  });

  // Verify manifest.json matches default target and both target manifests parse with reportFromManifest.
  const defaultManifestBytes = await readFile(join(siteDir, "manifest.json"));
  const mobileManifestBytes = await readFile(join(siteDir, "targets", "web-mobile.json"));
  const desktopManifestBytes = await readFile(join(siteDir, "targets", "web-desktop.json"));
  assert.deepEqual(defaultManifestBytes, mobileManifestBytes);

  for (const [label, manifestBytes, expectedShas] of [
    ["web-mobile", mobileManifestBytes, [mobile.baseSha, mobile.headSha]],
    ["web-desktop", desktopManifestBytes, [desktop.baseSha, desktop.headSha]],
  ]) {
    const parsed = JSON.parse(manifestBytes.toString("utf8"));
    assert.equal(parsed.format, PREVIEW_MANIFEST_FORMAT, label);
    assert.equal(parsed.file, "review.json", label);
    const loaded = reportFromManifest(new Uint8Array(manifestBytes), async path => new Uint8Array(await readFile(join(siteDir, path))));
    assert.ok(loaded, `${label} manifest should parse with reportFromManifest`);
    for (const sha of expectedShas) {
      const assetPath = `assets/${sha}.png`;
      assert.ok(loaded.entries.has(assetPath), `${label} lists ${assetPath}`);
      const onDisk = await readFile(join(siteDir, assetPath));
      assert.equal(sha256Hex(onDisk), sha, `${assetPath} content matches SHA-256`);
    }
  }

  // Error handling checks.
  await assert.rejects(() => bundleStaticSite({ viewerRoot: VIEWER_ROOT, outputDirectory: join(root, "empty"), reports: [] }), /no report/i);
  await assert.rejects(() => bundleStaticSite({
    viewerRoot: VIEWER_ROOT,
    outputDirectory: join(root, "dup"),
    reports: [
      { platform: "web", target: targets[0], zip: mobile.zip },
      { platform: "web", target: targets[0], zip: mobile.zip },
    ],
  }), /Duplicate target id/);

  const symlinkDest = join(root, "symlink-site");
  await symlink(siteDir, symlinkDest);
  await assert.rejects(() => bundleStaticSite({
    viewerRoot: VIEWER_ROOT,
    outputDirectory: symlinkDest,
    reports: [{ platform: "web", target: targets[0], zip: mobile.zip }],
  }), /regular directory/i);
});

test("staticSiteTargetUrl normalizes trailing slash and appends target or platform parameter", () => {
  assert.equal(staticSiteTargetUrl("https://acme.github.io/web-app/explore/pr-42"), "https://acme.github.io/web-app/explore/pr-42/");
  assert.equal(staticSiteTargetUrl("https://acme.github.io/web-app/explore/pr-42/"), "https://acme.github.io/web-app/explore/pr-42/");
  assert.equal(staticSiteTargetUrl("https://acme.github.io/web-app/explore/pr-42", "web-desktop"), "https://acme.github.io/web-app/explore/pr-42/?target=web-desktop");
  assert.equal(staticSiteTargetUrl("https://acme.github.io/web-app/explore/pr-42/", "web"), "https://acme.github.io/web-app/explore/pr-42/?platform=web");
  assert.throws(() => staticSiteTargetUrl("ftp://acme.github.io/repo"), /HTTP URL/);
  assert.throws(() => staticSiteTargetUrl("https://user:pass@acme.github.io/repo"), /HTTP URL/);
  assert.throws(() => staticSiteTargetUrl("https://acme.github.io/repo?x=1"), /query or fragment/);
  assert.throws(() => staticSiteTargetUrl("https://acme.github.io/repo/", "Bad Target"), /target id/);
});

test("githubPagesBaseUrl handles project and user/org pages repos and rejects unsafe inputs", () => {
  assert.equal(githubPagesBaseUrl("acme/web-app", "explore", "pr-42"), "https://acme.github.io/web-app/explore/pr-42/");
  assert.equal(githubPagesBaseUrl("Acme/acme.github.io", "explore", "pr-42"), "https://acme.github.io/explore/pr-42/");
  assert.equal(githubPagesBaseUrl("acme/web-app", "ci/explore", "pr-42"), "https://acme.github.io/web-app/ci/explore/pr-42/");
  assert.equal(githubPagesBaseUrl("acme/web-app", "", "pr-42"), "https://acme.github.io/web-app/pr-42/");

  for (const [repo, prefix, slug] of [
    ["not-a-repo", "explore", "pr-42"],
    ["../evil/repo", "explore", "pr-42"],
    ["acme/web-app", "/explore", "pr-42"],
    ["acme/web-app", "../escape", "pr-42"],
    ["acme/web-app", "explore", "../escape"],
    ["acme/web-app", "explore", "pr 42"],
    ["acme/web-app", "explore\n", "pr-42"],
  ]) {
    assert.throws(() => githubPagesBaseUrl(repo, prefix, slug), `${repo} / ${prefix} / ${slug}`);
  }
});

test("publishToGitHubPages and removeFromGitHubPages operate end-to-end against a bare remote without touching caller checkout", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "explore-gh-pages-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bareDir = join(root, "remote.git");
  const repoDir = join(root, "checkout");
  await mkdir(bareDir);
  git(bareDir, "init", "-q", "--bare", "-b", "main");

  git(root, "clone", "-q", bareDir, repoDir);
  git(repoDir, "config", "user.name", "Developer");
  git(repoDir, "config", "user.email", "dev@example.com");
  await writeFile(join(repoDir, "README.md"), "# Web App\n");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-q", "-m", "initial commit");
  git(repoDir, "push", "-q", "-u", "origin", "main");

  // Add an uncommitted local file in caller's checkout to prove publish never touches it.
  await writeFile(join(repoDir, "local-wip.txt"), "do not touch\n");

  const site42 = join(root, "site-pr-42");
  await mkdir(join(site42, "assets"), { recursive: true });
  await writeFile(join(site42, "index.html"), "<!doctype html><html><body>PR 42 v1</body></html>");
  await writeFile(join(site42, "assets", "old.txt"), "v1");

  // 1. First publish creates orphan gh-pages branch with root .nojekyll and explore/pr-42/.
  const first = await publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: site42,
    repository: "acme/web-app",
    slug: "pr-42",
  });
  assert.equal(first.url, "https://acme.github.io/web-app/explore/pr-42/");
  assert.equal(first.branch, "gh-pages");
  assert.equal(first.path, "explore/pr-42");
  assert.match(first.commit, /^[0-9a-f]{40}$/);

  // Verify caller's checkout is completely untouched.
  assert.equal(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(await readFile(join(repoDir, "local-wip.txt"), "utf8"), "do not touch\n");

  // Verify remote branch commit metadata and files.
  assert.equal(git(bareDir, "log", "-1", "--format=%an <%ae>|%s", "gh-pages"), "Expo Explore <explore@localhost>|chore(explore): publish report pr-42");
  const filesFirst = git(bareDir, "ls-tree", "-r", "--name-only", "gh-pages").split("\n").sort();
  assert.deepEqual(filesFirst, [".nojekyll", "explore/pr-42/assets/old.txt", "explore/pr-42/index.html"]);

  // 2. Second PR publishes alongside the first without clobbering it.
  const site43 = join(root, "site-pr-43");
  await mkdir(site43, { recursive: true });
  await writeFile(join(site43, "index.html"), "<!doctype html><html><body>PR 43</body></html>");
  await publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: site43,
    repository: "acme/web-app",
    slug: "pr-43",
  });
  const filesBoth = git(bareDir, "ls-tree", "-r", "--name-only", "gh-pages").split("\n").sort();
  assert.deepEqual(filesBoth, [".nojekyll", "explore/pr-42/assets/old.txt", "explore/pr-42/index.html", "explore/pr-43/index.html"]);

  // 3. Re-publishing pr-42 replaces its directory cleanly (stale old.txt removed).
  await rm(join(site42, "assets", "old.txt"));
  await writeFile(join(site42, "index.html"), "<!doctype html><html><body>PR 42 v2</body></html>");
  await publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: site42,
    repository: "acme/web-app",
    slug: "pr-42",
  });
  assert.equal(git(bareDir, "show", "gh-pages:explore/pr-42/index.html"), "<!doctype html><html><body>PR 42 v2</body></html>");
  assert.deepEqual(
    git(bareDir, "ls-tree", "-r", "--name-only", "gh-pages").split("\n").sort(),
    [".nojekyll", "explore/pr-42/index.html", "explore/pr-43/index.html"],
  );

  // 4. dryRun does not push to remote.
  const headBeforeDryRun = git(bareDir, "rev-parse", "gh-pages");
  const drySite = join(root, "site-pr-99");
  await mkdir(drySite, { recursive: true });
  await writeFile(join(drySite, "index.html"), "dry");
  const dryResult = await publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: drySite,
    repository: "acme/web-app",
    slug: "pr-99",
    dryRun: true,
  });
  assert.match(dryResult.commit, /^[0-9a-f]{40}$/);
  assert.equal(git(bareDir, "rev-parse", "gh-pages"), headBeforeDryRun);

  // 5. Escaping symlink inside siteDirectory is refused.
  const outsideSecret = join(root, "secret.txt");
  await writeFile(outsideSecret, "top-secret");
  const badSite = join(root, "bad-site");
  await mkdir(badSite, { recursive: true });
  await symlink(outsideSecret, join(badSite, "leak.txt"));
  await assert.rejects(() => publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: badSite,
    repository: "acme/web-app",
    slug: "pr-bad",
  }), /escaping siteDirectory/);

  // 6. removeFromGitHubPages removes pr-42, keeps pr-43, and returns false on missing slug/branch.
  assert.equal(await removeFromGitHubPages({ repositoryDir: repoDir, slug: "pr-42" }), true);
  assert.deepEqual(
    git(bareDir, "ls-tree", "-r", "--name-only", "gh-pages").split("\n").sort(),
    [".nojekyll", "explore/pr-43/index.html"],
  );
  assert.equal(await removeFromGitHubPages({ repositoryDir: repoDir, slug: "pr-42" }), false);
  assert.equal(await removeFromGitHubPages({ repositoryDir: repoDir, branch: "nonexistent", slug: "pr-43" }), false);
});

test("viewerLinks, staticSiteLinks, and previewLinks support GitHub Pages URLs with target selection", () => {
  const pagesUrl = "https://org.github.io/repo/explore/pr-42/";
  const links = viewerLinks({
    repository: "org/repo",
    headSha: "c".repeat(40),
    runId: "12345",
    runAttempt: "1",
    configPath: ".expo-explore/config.yaml",
    target: "web-desktop",
    previewUrl: pagesUrl,
  });
  assert.equal(links.viewer, null);
  assert.equal(links.download, null);
  assert.ok(links.preview);
  assert.equal(links.preview.expiresAt, null);
  assert.equal(links.preview.open, "https://org.github.io/repo/explore/pr-42/?target=web-desktop");
  assert.equal(links.preview.focus("modified"), "https://org.github.io/repo/explore/pr-42/?target=web-desktop&focus=modified&inspect=diff");
  assert.equal(links.preview.surface("home"), "https://org.github.io/repo/explore/pr-42/?target=web-desktop&view=compare&screen=home");
  assert.throws(() => links.preview.surface("bad surface"), /route id/);

  // Missing trailing slash is normalized cleanly by staticSiteLinks and viewerLinks.
  const normalized = staticSiteLinks("https://org.github.io/repo/explore/pr-42", "web-desktop");
  assert.equal(normalized.open, "https://org.github.io/repo/explore/pr-42/?target=web-desktop");
  assert.equal(staticSiteLinks("https://org.github.io/repo/explore/pr-42/", "web").open, "https://org.github.io/repo/explore/pr-42/?platform=web");
  assert.equal(previewLinks(pagesUrl, null, "web-desktop").open, "https://org.github.io/repo/explore/pr-42/?target=web-desktop");
});

test("renderWorkflow supports lockfile-free web repos and package managers on explore-web-review.yml", async () => {
  assert.deepEqual(WEB_WORKFLOW_FILES, ["explore-web-review.yml"]);
  const template = await readFile(resolve("templates/explore-web-review.yml"), "utf8");

  const noLockfileLayout = { projectDir: ".", installDir: ".", manager: undefined, secretNames: [] };
  const renderedNoLock = renderWorkflow(template, noLockfileLayout);
  assert.doesNotMatch(renderedNoLock, /npm ci --ignore-scripts --prefix/);
  assert.deepEqual(workflowIssues("explore-web-review.yml", renderedNoLock, noLockfileLayout), []);

  // Verify every shell step in the rendered lockfile-free workflow passes bash -n.
  const parsed = parse(renderedNoLock);
  for (const job of Object.values(parsed.jobs)) {
    for (const step of job.steps) {
      if (!step.run) continue;
      const check = spawnSync("bash", ["-n"], { input: step.run, encoding: "utf8" });
      assert.equal(check.status, 0, `${step.name}: ${check.stderr}`);
    }
  }

  // Verify pnpm and bun rendering on the web workflow too, including a setup secret named PULL_REQUEST.
  const pnpmLayout = { projectDir: "apps/web", installDir: ".", manager: "pnpm", secretNames: ["TEST_TOKEN", "PULL_REQUEST"] };
  const renderedPnpm = renderWorkflow(template, pnpmLayout);
  assert.match(renderedPnpm, /pnpm install --frozen-lockfile --ignore-scripts/);
  assert.match(renderedPnpm, /TEST_TOKEN: \$\{\{ secrets\.TEST_TOKEN \}\}/);
  assert.match(renderedPnpm, /PULL_REQUEST: \$\{\{ secrets\.PULL_REQUEST \}\}/);
  const parsedPnpm = parse(renderedPnpm);
  assert.equal(parsedPnpm.jobs.capture.steps.find(step => step.id === "capture").env.PULL_REQUEST, "${{ secrets.PULL_REQUEST }}");
  assert.equal(parsedPnpm.jobs.capture.steps.find(step => step.name === "Write resolved pull request metadata").env.PULL_REQUEST, "${{ needs.resolve.outputs.pr }}");
  assert.deepEqual(workflowIssues("explore-web-review.yml", renderedPnpm, pnpmLayout), []);
});

test("GitHub Pages publishing rejects default branches, supports offline dryRun, and PR comment records preserve web platform", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "explore-pages-guard-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, "no-remote-repo");
  const siteDir = join(root, "site");
  await mkdir(repoDir, { recursive: true });
  await mkdir(siteDir, { recursive: true });
  git(repoDir, "init", "-q", "-b", "main");
  git(repoDir, "config", "user.name", "Developer");
  git(repoDir, "config", "user.email", "dev@example.com");
  await writeFile(join(repoDir, "index.html"), "<h1>Hi</h1>");
  git(repoDir, "add", "index.html");
  git(repoDir, "commit", "-q", "-m", "init");
  await writeFile(join(siteDir, "index.html"), "<!doctype html><html><body>Site</body></html>");

  // 1. Default branches main/master are rejected by both config parser and publishToGitHubPages.
  for (const forbidden of ["main", "master", "MAIN"]) {
    assert.throws(() => parseExploreConfig(`
app:
  platform: web
report:
  preview:
    hosting: github-pages
    branch: ${forbidden}
`), /non-default Git branch/i);
    await assert.rejects(() => publishToGitHubPages({
      repositoryDir: repoDir,
      siteDirectory: siteDir,
      repository: "acme/web-app",
      branch: forbidden,
      slug: "pr-1",
    }), /Invalid GitHub Pages branch name|default branch/i);
  }

  // 2. Offline dryRun works cleanly with zero remotes configured (never calls git ls-remote/fetch).
  const dry = await publishToGitHubPages({
    repositoryDir: repoDir,
    siteDirectory: siteDir,
    repository: "acme/web-app",
    slug: "pr-offline",
    dryRun: true,
  });
  assert.equal(dry.branch, "gh-pages");
  assert.match(dry.commit, /^[0-9a-f]{40}$/);
  assert.equal(dry.url, "https://acme.github.io/web-app/explore/pr-offline/");

  // 3. PR comment records preserve platform: "web" when rendered, parsed back, and merged across viewport targets.
  const mobileTarget = { id: "web-mobile", platform: "web", label: "Mobile (390×844)" };
  const desktopTarget = { id: "web-desktop", platform: "web", label: "Desktop (1440×900)" };
  const targets = [mobileTarget, desktopTarget];
  const baseState = {
    pullRequest: {
      origin: "pull-request",
      repository: "acme/web-app",
      repositoryId: "123",
      number: 42,
      title: "Web PR",
      url: "https://github.com/acme/web-app/pull/42",
      base: { ref: "main", sha: "b".repeat(40) },
      head: { ref: "feat/web", sha: "a".repeat(40) },
    },
    mode: "all",
    executionMode: "deterministic",
    runId: "12345",
    runAttempt: "1",
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    phase: "ready",
    configPath: ".expo-explore/config.yaml",
    build: { platform: "web", profile: "web", bundleId: "web.local" },
    targets,
    links: viewerLinks({
      repository: "acme/web-app",
      headSha: "a".repeat(40),
      runId: "12345",
      runAttempt: "1",
      configPath: ".expo-explore/config.yaml",
      target: "web-mobile",
      previewUrl: "https://acme.github.io/web-app/explore/pr-42/",
    }),
  };
  const mobileState = { ...baseState, target: mobileTarget };
  const firstComment = renderPublicComment(mobileState, undefined, "web-mobile");
  const firstRecords = readCommentRecords(firstComment);
  assert.equal(firstRecords.current["web-mobile"]?.platform, "web");

  const desktopState = {
    ...baseState,
    target: desktopTarget,
    links: viewerLinks({
      repository: "acme/web-app",
      headSha: "a".repeat(40),
      runId: "12345",
      runAttempt: "1",
      configPath: ".expo-explore/config.yaml",
      target: "web-desktop",
      previewUrl: "https://acme.github.io/web-app/explore/pr-42/",
    }),
  };
  const mergedComment = platformSectionMerge(desktopState, "web-desktop").merge(firstComment);
  const mergedRecords = readCommentRecords(mergedComment);
  assert.equal(mergedRecords.current["web-mobile"]?.platform, "web");
  assert.equal(mergedRecords.current["web-desktop"]?.platform, "web");
  assert.match(mergedComment, /Mobile \\\(390×844\\\)/);
  assert.match(mergedComment, /Desktop \\\(1440×900\\\)/);
});

test("Pages publication binds every viewport to the resolved PR and current workflow attempt", () => {
  const env = {
    GITHUB_REPOSITORY: "acme/site", GITHUB_REPOSITORY_ID: "10", PR_NUMBER: "23",
    EXPLORE_HEAD_SHA: "b".repeat(40), EXPLORE_BASE_SHA: "a".repeat(40),
    GITHUB_RUN_ID: "901", GITHUB_RUN_ATTEMPT: "2",
  };
  const review = {
    runId: "901", runAttempt: "2",
    pullRequest: { repository: "acme/site", repositoryId: "10", number: 23, head: { sha: env.EXPLORE_HEAD_SHA }, base: { sha: env.EXPLORE_BASE_SHA } },
  };
  assertPagesRun([review], "pr-23", env);
  for (const key of Object.keys(env)) {
    assert.throws(() => assertPagesRun([review], "pr-23", { ...env, [key]: "different" }), { code: "REPORT_RUN_MISMATCH" });
  }
  const other = { ...review, pullRequest: { ...review.pullRequest, number: 24 } };
  assert.throws(() => assertPagesRun([review, other], "pr-23", env), { code: "REPORT_RUN_MISMATCH" });
  assert.throws(() => assertPagesRun([review], "pr-24", env), { code: "REPORT_RUN_MISMATCH" });
});

test("Pages explicitly builds the pushed revision and finds it in build history even after newer builds", async () => {
  const calls = [];
  const responses = [
    { status: "queued" },
    [{ status: "built", commit: "old" }],
    [{ status: "building", commit: "new" }, { status: "built", commit: "old" }],
    [{ status: "built", commit: "new" }, { status: "built", commit: "old" }],
  ];
  const transport = async (url, options) => {
    calls.push([options.method, url]);
    assert.equal(options.redirect, "error");
    return Response.json(responses.shift());
  };
  await buildPagesRevision("acme/web", "new", "test", transport, async () => {});
  assert.deepEqual(calls[0], ["POST", "https://api.github.com/repos/acme/web/pages/builds"]);
  assert.equal(calls.length, 4);
  for (const call of calls.slice(1)) assert.deepEqual(call, ["GET", "https://api.github.com/repos/acme/web/pages/builds?per_page=30"]);

  // A newer build on the Pages branch does not hide our already-built commit.
  const newerResponses = [
    { status: "queued" },
    [{ status: "building", commit: "newer" }, { status: "built", commit: "new" }, { status: "built", commit: "old" }],
  ];
  await buildPagesRevision("acme/web", "new", "test", async () => Response.json(newerResponses.shift()), async () => {});

  await assert.rejects(buildPagesRevision("acme/web", "new", "test", async () => new Response(null, { status: 403 })), /403/);
  await assert.rejects(
    buildPagesRevision("acme/web", "new", "test", async (_url, options) => Response.json(options.method === "POST" ? { status: "queued" } : [{ status: "errored", commit: "new" }])),
    /failed to build/,
  );
  await assert.rejects(
    buildPagesRevision("acme/web", "new", "test", async (_url, options) => Response.json(options.method === "POST" ? { status: "queued" } : [{ status: "built", commit: "old" }]), async () => {}),
    /did not confirm/,
  );
});
