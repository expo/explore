import "../helpers/web-test-browser.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";

import { parseExploreConfig, resolveTargetConfig, webViewportTargets } from "../../dist/config/explore-config.js";
import { detectWebFramework, prepareWebApp, webAppEnvironment } from "../../dist/capture/web/build.js";
import { runWebCapture } from "../../dist/capture/web/execute.js";
import { startCommandWebServer, startStaticWebServer } from "../../dist/capture/web/server.js";
import { runWebSetupActions } from "../../dist/capture/web/snapshot.js";
import { ExploreStore, validateMap } from "../../dist/map/store.js";
import { prepareCaptureReview, readCaptureBundle } from "../../dist/review/capture-review.js";
import { assertPublicReview } from "../../dist/contracts/review-validation.js";
import { assessPublicEvidence, readExportedMap } from "../../dist/review/evidence-assessment.js";
import { diffScreenshotsInNode } from "../../dist/review/pixel-diff.js";
import { parseRuntimeExecutionContext, runtimeEvidenceInputFromMap } from "../../dist/review/runtime-adapter.js";

const { PNG } = createRequire(import.meta.url)("pngjs");
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCHEMA_PATH = join(REPO_ROOT, "schema", "screen-map.v1.schema.json");
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

function makeSolidPng(width, height, rgba) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      png.data[idx] = rgba[0];
      png.data[idx + 1] = rgba[1];
      png.data[idx + 2] = rgba[2];
      png.data[idx + 3] = rgba[3];
    }
  }
  return PNG.sync.write(png);
}

/** Raw HTTP request preserving unnormalized `..` segments in request-target. */
function rawHttpGet(port, rawPath) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: rawPath, method: "GET" },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolveReq({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

async function createMultiPageWebApp(root, variant) {
  const isHead = variant === "head";
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "favicon.png"), makeSolidPng(32, 32, [37, 99, 235, 255]));
  await writeFile(
    join(root, "styles.css"),
    `
:root {
  --bg: #ffffff;
  --fg: #0f172a;
  --card: #f1f5f9;
  --accent: #2563eb;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f172a;
    --fg: #f8fafc;
    --card: #1e293b;
    --accent: #60a5fa;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--fg);
  padding: 24px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 16px;
}
@media (max-width: 600px) {
  .grid { grid-template-columns: 1fr; }
  .desktop-only { display: none; }
}
.card {
  background: var(--card);
  padding: 20px;
  border-radius: 12px;
}
.cta {
  display: inline-block;
  margin-top: 16px;
  padding: 12px 24px;
  background: ${isHead ? "#dc2626" : "var(--accent)"};
  color: #ffffff;
  border: 0;
  border-radius: 8px;
  font-size: 16px;
}
.promo-banner {
  background: #16a34a;
  color: #ffffff;
  padding: 14px 18px;
  border-radius: 8px;
  margin-bottom: 16px;
  font-weight: 700;
}
`,
  );

  await writeFile(
    join(root, "index.html"),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Explore Web Demo</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <header>
    <nav aria-label="Primary">
      <a href="/">Home</a>
      <a href="/pricing.html">Pricing</a>
      <a href="/docs/">Docs</a>
    </nav>
  </header>
  <main>
    <h1 data-testid="hero-heading">Welcome to Explore Web</h1>
    <p class="desktop-only">Expanded desktop layout preview.</p>
    <div class="grid">
      <section class="card"><h2>Fast</h2><p>Headless multi-viewport capture.</p></section>
      <section class="card"><h2>Accurate</h2><p>Pixel and DOM diffs.</p></section>
      <section class="card"><h2>Portable</h2><p>Zero native simulators.</p></section>
    </div>
  </main>
</body>
</html>
`,
  );

  await writeFile(
    join(root, "pricing.html"),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Pricing</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <main>
    ${isHead ? `<div class="promo-banner" data-testid="promo-banner">Spring Launch: 40% Off Annual Plans</div>` : ""}
    <h1 data-testid="pricing-title">${isHead ? "Simple Transparent Pricing" : "Pricing Plans"}</h1>
    <p data-testid="price-copy">${isHead ? "$19 per month" : "$29 per month"}</p>
    <button type="button" class="cta" data-testid="buy-cta">${isHead ? "Claim Discount" : "Start Free Trial"}</button>
  </main>
</body>
</html>
`,
  );

  await writeFile(
    join(root, "docs", "index.html"),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Documentation</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <main>
    <h1 data-testid="docs-heading">Documentation</h1>
    <p>Deterministic guide that stays identical across revisions.</p>
  </main>
</body>
</html>
`,
  );
}

test("startStaticWebServer serves files, resolves directory indexes, blocks path traversal and escaping symlinks, and supports SPA fallback", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "explore-web-static-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const siteDir = join(work, "site");
  const outsideFile = join(work, "secret.txt");
  await mkdir(join(siteDir, "docs"), { recursive: true });
  await writeFile(outsideFile, "TOP_SECRET_OUTSIDE_ROOT");
  await writeFile(join(siteDir, "index.html"), "<!doctype html><h1>Home</h1>");
  await writeFile(join(siteDir, "app.js"), "console.log('ok');");
  await writeFile(join(siteDir, "docs", "index.html"), "<!doctype html><h1>Docs Index</h1>");
  await symlink(outsideFile, join(siteDir, "escape-link.txt"));

  const server = await startStaticWebServer({ root: siteDir, spaFallback: false });
  t.after(() => server.close());

  const homeRes = await fetch(`${server.origin}/`);
  assert.equal(homeRes.status, 200);
  assert.match(homeRes.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(await homeRes.text(), /Home/);

  const jsRes = await fetch(`${server.origin}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type") ?? "", /^text\/javascript/);

  const docsDirRes = await fetch(`${server.origin}/docs/`);
  assert.equal(docsDirRes.status, 200);
  assert.match(await docsDirRes.text(), /Docs Index/);

  const docsNoSlashRes = await fetch(`${server.origin}/docs`);
  assert.equal(docsNoSlashRes.status, 200);
  assert.match(await docsNoSlashRes.text(), /Docs Index/);

  // Traversal attempts (raw `..` and URL-encoded `%2e%2e`) must be blocked.
  const rawTraversal = await rawHttpGet(server.port, "/../secret.txt");
  assert.ok([403, 404].includes(rawTraversal.status), `expected 403/404, got ${rawTraversal.status}`);
  assert.equal(rawTraversal.body.includes("TOP_SECRET"), false);

  const encodedTraversal = await rawHttpGet(server.port, "/%2e%2e/secret.txt");
  assert.equal(encodedTraversal.status, 403);
  assert.equal(encodedTraversal.body.includes("TOP_SECRET"), false);

  const nestedTraversal = await rawHttpGet(server.port, "/docs/../../etc/passwd");
  assert.equal(nestedTraversal.status, 403);

  // Symlink pointing outside root must be rejected.
  const symlinkRes = await rawHttpGet(server.port, "/escape-link.txt");
  assert.equal(symlinkRes.status, 403);
  assert.equal(symlinkRes.body.includes("TOP_SECRET"), false);

  // Unknown route without SPA fallback returns 404.
  const missingRes = await fetch(`${server.origin}/client/route`);
  assert.equal(missingRes.status, 404);

  // With SPA fallback enabled, extensionless unknown paths serve index.html while missing assets still 404.
  const spaServer = await startStaticWebServer({ root: siteDir, spaFallback: true });
  t.after(() => spaServer.close());

  const spaRoute = await fetch(`${spaServer.origin}/client/route`);
  assert.equal(spaRoute.status, 200);
  assert.match(await spaRoute.text(), /Home/);

  const missingAsset = await fetch(`${spaServer.origin}/missing-chunk.js`);
  assert.equal(missingAsset.status, 404);
});

test("detectWebFramework and startCommandWebServer handle frameworks, PORT injection, and credential stripping", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "explore-web-detect-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  // 1. Plain static HTML in public/
  const publicStatic = join(work, "public-static");
  await mkdir(join(publicStatic, "public"), { recursive: true });
  await writeFile(join(publicStatic, "public", "index.html"), "<h1>Public</h1>");
  const detectedPublic = await detectWebFramework(publicStatic);
  assert.equal(detectedPublic.framework, "static-html");
  assert.equal(detectedPublic.staticDir, "public");
  assert.equal(detectedPublic.buildCommand, undefined);

  // 2. Next.js static export vs server
  const nextStatic = join(work, "next-static");
  await mkdir(nextStatic, { recursive: true });
  await writeFile(join(nextStatic, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0" } }));
  await writeFile(join(nextStatic, "next.config.mjs"), "export default { output: 'export' };\n");
  const detectedNextStatic = await detectWebFramework(nextStatic);
  assert.equal(detectedNextStatic.framework, "nextjs");
  assert.equal(detectedNextStatic.nextStaticExport, true);
  assert.equal(detectedNextStatic.staticDir, "out");

  const nextServer = join(work, "next-server");
  await mkdir(nextServer, { recursive: true });
  await writeFile(join(nextServer, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0" } }));
  const detectedNextServer = await detectWebFramework(nextServer);
  assert.equal(detectedNextServer.framework, "nextjs");
  assert.equal(detectedNextServer.nextStaticExport, false);
  assert.match(detectedNextServer.startCommand ?? "", /-H 127\.0\.0\.1 -p \$PORT/);

  // 3. Expo Web
  const expoDir = join(work, "expo-web");
  await mkdir(expoDir, { recursive: true });
  await writeFile(join(expoDir, "package.json"), JSON.stringify({ dependencies: { expo: "52.0.0" } }));
  const detectedExpo = await detectWebFramework(expoDir);
  assert.equal(detectedExpo.framework, "expo-web");
  assert.equal(detectedExpo.spaFallback, true);
  assert.match(detectedExpo.buildCommand ?? "", /expo export --platform web/);

  // 4. Vite + React Router
  const viteDir = join(work, "vite-router");
  await mkdir(viteDir, { recursive: true });
  await writeFile(
    join(viteDir, "package.json"),
    JSON.stringify({
      dependencies: { "react-router-dom": "7.0.0" },
      devDependencies: { vite: "6.0.0" },
      scripts: { build: "vite build" },
    }),
  );
  const detectedVite = await detectWebFramework(viteDir);
  assert.equal(detectedVite.framework, "react-router");
  assert.equal(detectedVite.buildCommand, "npm run build");
  assert.equal(detectedVite.staticDir, "dist");
  assert.equal(detectedVite.spaFallback, true);

  // 5. Credential stripping in webAppEnvironment
  const env = webAppEnvironment(
    {
      PATH: process.env.PATH,
      EXPO_TOKEN: "expo-secret",
      GITHUB_TOKEN: "ghp_secret1234567890",
      OPENAI_API_KEY: "sk-secret1234567890",
      ANTHROPIC_API_KEY: "sk-ant-secret1234567890",
    },
    { PUBLIC_APP_MODE: "preview" },
  );
  assert.equal(env.EXPO_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.PUBLIC_APP_MODE, "preview");
  assert.equal(env.CI, "true");
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.NEXT_TELEMETRY_DISABLED, "1");

  // 6. startCommandWebServer injects $PORT & HOST=127.0.0.1 and shuts down cleanly
  const serverScript = join(work, "mini-server.mjs");
  await writeFile(
    serverScript,
    `
import http from "node:http";
const port = Number(process.argv[2] || process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, host, port }));
    return;
  }
  res.writeHead(404).end();
});
srv.listen(port, host);
`,
  );
  const cmdServer = await startCommandWebServer({
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)} $PORT`,
    cwd: work,
    env,
    readyPath: "/health",
    timeoutMs: 15_000,
  });
  try {
    const res = await fetch(`${cmdServer.origin}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.host, "127.0.0.1");
    assert.equal(body.port, cmdServer.port);
  } finally {
    await cmdServer.close();
  }
});

test("runWebCapture captures all 3 default viewports x light/dark, passes every contract validator, and detects real base-vs-head visual & DOM changes", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "explore-web-e2e-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const baseAppDir = join(work, "app-base");
  const headAppDir = join(work, "app-head");
  await createMultiPageWebApp(baseAppDir, "base");
  await createMultiPageWebApp(headAppDir, "head");

  const config = parseExploreConfig(`
app:
  platform: web
  name: Explore Web Demo
web:
  framework: static-html
  staticDir: "."
  fullPage: true
capture:
  appearance: auto
`);

  const surfaces = [
    { id: "home", pattern: "/", link: "/", title: "Home", routeFile: "index.html" },
    { id: "pricing", pattern: "/pricing.html", link: "/pricing.html", title: "Pricing", routeFile: "pricing.html" },
    { id: "docs", pattern: "/docs/", link: "/docs/", title: "Documentation", routeFile: "docs/index.html" },
  ];

  const baseOut = join(work, "out-base");
  const headOut = join(work, "out-head");

  const baseCapture = await runWebCapture({
    project: baseAppDir,
    commit: BASE_SHA,
    config,
    surfaces,
    outputDirectory: baseOut,
    side: "base",
  });

  const headCapture = await runWebCapture({
    project: headAppDir,
    commit: HEAD_SHA,
    config,
    surfaces,
    outputDirectory: headOut,
    side: "head",
  });

  assert.equal(baseCapture.browser, "chromium");
  assert.ok(baseCapture.browserVersion.length > 0);
  assert.deepEqual(
    baseCapture.targets.map((entry) => entry.target.id),
    ["web-mobile", "web-tablet", "web-desktop"],
  );
  assert.deepEqual(
    headCapture.targets.map((entry) => entry.target.id),
    ["web-mobile", "web-tablet", "web-desktop"],
  );

  // Load Ajv directly against schema/screen-map.v1.schema.json.
  const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat("date-time", {
    type: "string",
    validate: (value) => Number.isFinite(Date.parse(value)),
  });
  const validateSchema = ajv.compile(schema);

  const expectedPixelWidths = {
    "web-mobile": 390 * 2,
    "web-tablet": 768 * 2,
    "web-desktop": 1440 * 1,
  };

  for (const captureResult of [baseCapture, headCapture]) {
    for (const targetResult of captureResult.targets) {
      const dir = targetResult.outputDirectory;
      assert.equal(targetResult.runStatus, "complete");

      // 1. readCaptureBundle contract validation
      const bundle = await readCaptureBundle(dir);
      assert.equal(bundle.platform, "web");
      assert.equal(bundle.controller, "playwright");
      assert.equal(bundle.runtimeProfile?.colorSchemes, "light,dark");
      assert.equal(bundle.appIcon?.path, "app-icon.png");

      // All 3 surfaces x 2 color schemes (light primary + dark secondary).
      for (const surface of surfaces) {
        const lightImg = bundle.images[surface.id];
        const darkImg = bundle.images[`${surface.id}@dark`];
        assert.ok(lightImg, `missing light screenshot for ${targetResult.target.id}/${surface.id}`);
        assert.ok(darkImg, `missing dark screenshot for ${targetResult.target.id}/${surface.id}`);
        assert.equal(lightImg.width, expectedPixelWidths[targetResult.target.id]);
        assert.equal(darkImg.width, expectedPixelWidths[targetResult.target.id]);
        // prefers-color-scheme: dark CSS genuinely changes rendered pixels!
        assert.notEqual(lightImg.sha256, darkImg.sha256, "light and dark screenshots must differ");
      }

      // 2. parseRuntimeExecutionContext validation
      const executionJson = JSON.parse(await readFile(join(dir, "execution.json"), "utf8"));
      const execution = parseRuntimeExecutionContext(executionJson);
      assert.equal(execution.provider, "playwright-browser");
      assert.equal(execution.controller, "playwright");
      assert.equal(execution.platform, "web");
      assert.equal(execution.viewport?.width, targetResult.target.viewport.width);
      assert.equal(execution.viewport?.height, targetResult.target.viewport.height);

      // 3. validateMap + readExportedMap + direct Ajv screen-map.v1.schema.json validation
      const exportedMap = await readExportedMap(dir, { checkArtifacts: true });
      const store = new ExploreStore(dir);
      const mapErrors = await validateMap(exportedMap, store, { checkArtifacts: true });
      assert.deepEqual(mapErrors, []);
      assert.equal(validateSchema(exportedMap), true, JSON.stringify(validateSchema.errors));

      // 4. Root Application node in saved accessibility snapshot matches viewport bounds
      const pricingObs = exportedMap.observations.find((obs) => obs.screenId === "pricing");
      assert.ok(pricingObs?.accessibilityArtifactId);
      const a11yArtifact = exportedMap.artifacts.find((art) => art.id === pricingObs.accessibilityArtifactId);
      assert.ok(a11yArtifact);
      const rawA11y = JSON.parse(await readFile(join(dir, a11yArtifact.path), "utf8"));
      assert.equal(rawA11y.data.nodes[0].type, "Application");
      assert.deepEqual(rawA11y.data.nodes[0].rect, {
        x: 0,
        y: 0,
        width: targetResult.target.viewport.width,
        height: targetResult.target.viewport.height,
      });

      // 5. runtimeEvidenceInputFromMap validates the map + execution alignment
      const evidenceInput = runtimeEvidenceInputFromMap({
        side: bundle.side,
        map: exportedMap,
        screenId: "pricing",
        representativeObservationId: pricingObs.id,
        sampleObservationIds: [pricingObs.id],
        expectedSampleCount: 1,
        profile: "web",
        execution,
      });
      assert.equal(evidenceInput.runtime.environment.provider, "playwright-browser");
      assert.equal(evidenceInput.runtime.environment.platform, "web");
    }
  }

  // Compare base vs head via assessPublicEvidence + diffScreenshotsInNode on desktop target.
  const baseDesktopDir = baseCapture.targets.find((item) => item.target.id === "web-desktop").outputDirectory;
  const headDesktopDir = headCapture.targets.find((item) => item.target.id === "web-desktop").outputDirectory;

  const [baseBundle, headBundle, baseMap, headMap] = await Promise.all([
    readCaptureBundle(baseDesktopDir),
    readCaptureBundle(headDesktopDir),
    readExportedMap(baseDesktopDir, { checkArtifacts: true }),
    readExportedMap(headDesktopDir, { checkArtifacts: true }),
  ]);
  const baseExecution = parseRuntimeExecutionContext(JSON.parse(await readFile(join(baseDesktopDir, "execution.json"), "utf8")));
  const headExecution = parseRuntimeExecutionContext(JSON.parse(await readFile(join(headDesktopDir, "execution.json"), "utf8")));

  const makeRoute = (id, route, routeFile) => ({
    id,
    kind: "screen",
    route,
    routeFile,
    sourceFiles: [routeFile, "styles.css"],
    variant: "default",
    path: route,
    provider: "static-html",
    logicalPath: id,
  });

  const plan = {
    contract: "explore.plan",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    mode: "all",
    conservative: false,
    unresolved: [],
    diagnostics: { base: [], head: [] },
    surfaces: [
      {
        id: "home",
        status: "unchanged",
        baseSurface: makeRoute("home", "/", "index.html"),
        headSurface: makeRoute("home", "/", "index.html"),
        reasons: [],
        baseCapture: true,
        headCapture: true,
      },
      {
        id: "pricing",
        status: "modified",
        baseSurface: makeRoute("pricing", "/pricing.html", "pricing.html"),
        headSurface: makeRoute("pricing", "/pricing.html", "pricing.html"),
        reasons: ["Source changed: pricing.html"],
        baseCapture: true,
        headCapture: true,
      },
      {
        id: "docs",
        status: "unchanged",
        baseSurface: makeRoute("docs", "/docs", "docs/index.html"),
        headSurface: makeRoute("docs", "/docs", "docs/index.html"),
        reasons: [],
        baseCapture: true,
        headCapture: true,
      },
    ],
    inventorySurfaceIds: ["home", "pricing", "docs"],
    baseCaptureSurfaceIds: ["home", "pricing", "docs"],
    headCaptureSurfaceIds: ["home", "pricing", "docs"],
  };

  const assessment = await assessPublicEvidence({
    platform: "web",
    plan,
    base: { directory: baseDesktopDir, bundle: baseBundle, map: baseMap, execution: baseExecution },
    head: { directory: headDesktopDir, bundle: headBundle, map: headMap, execution: headExecution },
    profile: "web",
  });

  assert.equal(assessment.summary.visual?.tool, "explore-pixel-diff");
  assert.equal(assessment.surfaces.pricing?.visual?.verdict, "modified");
  assert.ok((assessment.surfaces.pricing?.visual?.mismatchPercentage ?? 0) > 0);
  assert.ok((assessment.surfaces.pricing?.visual?.regions?.length ?? 0) > 0);
  assert.equal(assessment.surfaces.pricing?.review?.status, "modified");

  assert.equal(assessment.surfaces["pricing@dark"]?.visual?.verdict, "modified");
  assert.equal(assessment.surfaces["pricing@dark"]?.review?.status, "modified");

  assert.equal(assessment.surfaces.docs?.visual?.verdict, "unchanged");
  assert.equal(assessment.surfaces.docs?.review?.status, "unchanged");
  assert.equal(assessment.surfaces["docs@dark"]?.visual?.verdict, "unchanged");

  // Confirm diffScreenshotsInNode directly detects the pricing change region.
  const directDiff = await diffScreenshotsInNode({
    baselinePath: join(baseDesktopDir, baseBundle.images.pricing.path),
    currentPath: join(headDesktopDir, headBundle.images.pricing.path),
    allowHeightMismatch: true,
  });
  assert.equal(directDiff.match, false);
  assert.ok(directDiff.regions.length >= 1);

  // Confirm DOM/accessibility snapshots capture the exact heading/CTA/banner change on pricing and stability on docs.
  const basePricingObs = baseMap.observations.find((obs) => obs.screenId === "pricing");
  const headPricingObs = headMap.observations.find((obs) => obs.screenId === "pricing");
  assert.ok(basePricingObs && headPricingObs);
  assert.notEqual(basePricingObs.fingerprints.accessibility, headPricingObs.fingerprints.accessibility);
  assert.equal(
    basePricingObs.elements.find((el) => el.identifier === "pricing-title")?.label,
    "Pricing Plans",
  );
  assert.equal(
    headPricingObs.elements.find((el) => el.identifier === "pricing-title")?.label,
    "Simple Transparent Pricing",
  );
  assert.equal(
    basePricingObs.elements.find((el) => el.identifier === "promo-banner"),
    undefined,
  );
  assert.equal(
    headPricingObs.elements.find((el) => el.identifier === "promo-banner")?.label,
    "Spring Launch: 40% Off Annual Plans",
  );

  // Verify responsive CSS media query (@media (max-width: 600px)) hid desktop-only text on mobile only.
  const baseMobileMap = await readExportedMap(
    baseCapture.targets.find((item) => item.target.id === "web-mobile").outputDirectory,
    { checkArtifacts: true },
  );
  const mobileHomeObs = baseMobileMap.observations.find((obs) => obs.screenId === "home");
  const desktopHomeObs = baseMap.observations.find((obs) => obs.screenId === "home");
  assert.equal(
    mobileHomeObs?.elements.some((el) => el.label.includes("Expanded desktop layout preview")),
    false,
  );
  assert.equal(
    desktopHomeObs?.elements.some((el) => el.label.includes("Expanded desktop layout preview")),
    true,
  );

  const baseDocsObs = baseMap.observations.find((obs) => obs.screenId === "docs");
  const headDocsObs = headMap.observations.find((obs) => obs.screenId === "docs");
  assert.equal(baseDocsObs?.fingerprints.accessibility, headDocsObs?.fingerprints.accessibility);

  // Confirm prepareCaptureReview + assertPublicReview accept the exported web bundles end-to-end.
  const preparedReview = await prepareCaptureReview({
    plan,
    pullRequest: {
      origin: "local",
      repository: "expo/web-demo",
      runId: "web-capture-test",
      title: "Web capture test",
      base: { ref: "main", sha: BASE_SHA },
      head: { ref: "feat/pricing", sha: HEAD_SHA },
    },
    baseDirectory: baseDesktopDir,
    headDirectory: headDesktopDir,
    runId: "web-capture-test",
    runAttempt: "1",
    assertCurrentHead: async () => {},
    assessments: assessment.surfaces,
    target: { id: "web-desktop", platform: "web", label: "Desktop (1440×900)" },
    targets: [
      { id: "web-mobile", platform: "web", label: "Mobile (390×844)" },
      { id: "web-tablet", platform: "web", label: "Tablet (768×1024)" },
      { id: "web-desktop", platform: "web", label: "Desktop (1440×900)" },
    ],
  });
  assertPublicReview(preparedReview.review);
  assert.equal(preparedReview.review.runtime.platform, "web");
  assert.equal(preparedReview.review.runtime.controller, "playwright");
  assert.deepEqual(preparedReview.review.runtime.systemRegions, []);
  assert.ok(preparedReview.review.runtime.appIcon);
});

test("runWebCapture rejects HTTP and client-side redirects but verifies normalized route URLs", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "explore-web-redirect-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const server = http.createServer((req, res) => {
    if (req.url === "/account") {
      return res.writeHead(302, { Location: "/sign-in?token=private-redirect-value" }).end();
    }
    if (req.url === "/users/42?tab=recent%20posts") {
      return res.writeHead(301, { Location: "/users/42/?tab=recent+posts#top" }).end();
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/settings") {
      return res.end(`<h1>Sign In</h1><script>
        requestAnimationFrame(() => history.replaceState(null, "", "/sign-in"));
      </script>`);
    }
    if (req.url === "/tabs?view=account") {
      // Change the route during DOM snapshot collection, after the initial landing check.
      return res.end(`<h1>Sign In</h1><script>
        document.querySelector("h1").getBoundingClientRect = function () {
          history.replaceState(null, "", "?view=sign-in");
          return Element.prototype.getBoundingClientRect.call(this);
        };
      </script>`);
    }
    if (req.url === "/users/42/?tab=recent+posts") return res.end("<h1>Recent Posts</h1>");
    if (req.url?.startsWith("/sign-in?")) return res.end("<h1>Sign In</h1>");
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const config = parseExploreConfig(`
app:
  platform: web
web:
  viewports:
    desktop:
      width: 1024
      height: 768
capture:
  appearance: light
`);
  const result = await runWebCapture({
    project: work,
    origin: `http://127.0.0.1:${server.address().port}`,
    commit: HEAD_SHA,
    config,
    surfaces: [
      { id: "account", pattern: "/account", link: "/account" },
      { id: "settings", pattern: "/settings", link: "/settings" },
      { id: "tabs", pattern: "/tabs", link: "/tabs?view=account" },
      { id: "user", pattern: "/users/:id", link: "/users/:id?tab=recent%20posts", params: { id: "42" } },
    ],
    outputDirectory: join(work, "out"),
    samplesPerSurface: 1,
  });

  const [target] = result.targets;
  const bundle = await readCaptureBundle(target.outputDirectory);
  const map = await readExportedMap(target.outputDirectory, { checkArtifacts: true });
  assert.equal(target.runStatus, "partial");
  for (const id of ["account", "settings", "tabs"]) {
    assert.equal(bundle.outcomes[id].status, "failed");
    assert.equal(bundle.outcomes[id].landing, "unverified");
    assert.equal(bundle.outcomes[id].error?.code, "ROUTE_LANDING_MISMATCH");
  }
  assert.doesNotMatch(JSON.stringify(bundle), /private-redirect-value/);
  assert.equal(bundle.outcomes.user.landing, "verified");
  assert.deepEqual(Object.keys(bundle.images), ["user"]);
  assert.deepEqual(map.observations.map((obs) => obs.screenId), ["user"]);
});

test("runWebCapture executes setup actions (open, fill with secret, tap, wait, ready) and isolates failed routes cleanly", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "explore-web-setup-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const appDir = join(work, "auth-app");
  await mkdir(appDir, { recursive: true });
  await writeFile(
    join(appDir, "login.html"),
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Sign In</title></head>
<body>
  <main>
    <h1>Sign In</h1>
    <label for="email-input">Email</label>
    <input id="email-input" data-testid="email-input" type="email" />
    <button type="button" id="sign-in-btn">Sign In</button>
    <p id="status-msg"></p>
  </main>
  <script>
    document.getElementById("sign-in-btn").addEventListener("click", () => {
      const value = document.getElementById("email-input").value;
      localStorage.setItem("demo_user", value);
      document.getElementById("status-msg").textContent = "Signed In Ready";
    });
  </script>
</body>
</html>
`,
  );
  await writeFile(
    join(appDir, "dashboard.html"),
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Dashboard</title></head>
<body>
  <main>
    <h1 data-testid="dash-heading">Dashboard</h1>
    <p data-testid="auth-banner">Guest Mode</p>
  </main>
  <script>
    const user = localStorage.getItem("demo_user");
    if (user) {
      document.querySelector('[data-testid="auth-banner"]').textContent = "Authenticated Session Active";
    }
  </script>
</body>
</html>
`,
  );
  await writeFile(
    join(appDir, "crash.html"),
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Crash</title></head>
<body>
  <h1>Broken Route</h1>
  <script>throw new Error("Simulated render crash");</script>
</body>
</html>
`,
  );

  const config = parseExploreConfig(`
app:
  platform: web
  name: Auth Web Demo
web:
  framework: static-html
  staticDir: "."
  viewports:
    desktop:
      width: 1280
      height: 720
      deviceScaleFactor: 1
capture:
  appearance:
    - light
setup:
  - action: open
    url: /login.html
  - action: fill
    identifier: email-input
    text: "{{secret:DEMO_USER_EMAIL}}"
  - action: tap
    label: Sign In
    ready:
      label: Signed In Ready
  - action: wait
    milliseconds: 50
`);

  const outDir = join(work, "out");
  const result = await runWebCapture({
    project: appDir,
    commit: HEAD_SHA,
    config,
    surfaces: [
      { id: "dashboard", pattern: "/dashboard.html", link: "/dashboard.html", title: "Dashboard" },
      { id: "missing", pattern: "/does-not-exist.html", link: "/does-not-exist.html", title: "Missing" },
      { id: "crash", pattern: "/crash.html", link: "/crash.html", title: "Crash" },
    ],
    outputDirectory: outDir,
    environment: { ...process.env, DEMO_USER_EMAIL: "tester@example.com" },
    samplesPerSurface: 2,
  });

  assert.equal(result.targets.length, 1);
  const desktop = result.targets[0];
  assert.equal(desktop.runStatus, "partial");

  const bundle = await readCaptureBundle(desktop.outputDirectory);
  assert.equal(bundle.outcomes.dashboard.status, "captured");
  assert.equal(bundle.outcomes.dashboard.landing, "verified");
  assert.equal(bundle.outcomes.missing.status, "failed");
  assert.equal(bundle.outcomes.missing.error?.code, "WEB_HTTP_ERROR");
  assert.equal(bundle.outcomes.crash.status, "failed");
  assert.equal(bundle.outcomes.crash.error?.code, "WEB_PAGE_ERROR");

  // Dashboard saw the localStorage session established by setup actions.
  const map = await readExportedMap(desktop.outputDirectory, { checkArtifacts: true });
  const dashObs = map.observations.find((obs) => obs.screenId === "dashboard");
  assert.equal(
    dashObs?.elements.find((el) => el.identifier === "auth-banner")?.label,
    "Authenticated Session Active",
  );

  // Verify runWebSetupActions rejects cross-origin open URLs.
  const fakePage = /** @type {any} */ ({ goto: async () => { throw new Error("should not navigate"); } });
  await assert.rejects(
    runWebSetupActions(fakePage, "http://127.0.0.1:4321", [{ action: "open", url: "https://example.com/phish" }]),
    /local application origin/i,
  );
  // Sanity check hash helper imported cleanly.
  assert.equal(createHash("sha256").update("ok").digest("hex").length, 64);
});

test("prepareWebApp blocks escaping symlink staticDir, webViewportTargets preserves explicit target IDs, and protocol-relative links stay on loopback", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "explore-web-security-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  // 1. Escaping symlink for web.staticDir must fail with WEB_STATIC_DIR_INVALID.
  const outsideDir = join(work, "outside-secret");
  const appDir = join(work, "app");
  await mkdir(outsideDir, { recursive: true });
  await mkdir(appDir, { recursive: true });
  await writeFile(join(outsideDir, "index.html"), "<h1>Secret</h1>");
  await symlink(outsideDir, join(appDir, "dist"));

  const symlinkConfig = parseExploreConfig(`
app:
  platform: web
web:
  framework: static-html
  staticDir: dist
`);
  await assert.rejects(
    prepareWebApp({ project: appDir, web: symlinkConfig.web, workDir: join(work, "work"), environment: process.env }),
    (error) => error?.code === "WEB_STATIC_DIR_INVALID",
  );

  // 2. Explicit named web targets preserve their exact IDs without web- prefix corruption or 32-char overflow.
  const longId = "marketing-landing-desktop-wide";
  assert.equal(longId.length, 30);
  const multiTargetConfig = parseExploreConfig(`
app:
  platform: web
targets:
  desktop:
    platform: web
    viewport:
      width: 1440
      height: 900
  ${longId}:
    platform: web
    viewport:
      width: 1920
      height: 1080
`);
  const resolvedDesktop = resolveTargetConfig(multiTargetConfig, { target: "desktop" });
  const resolvedLong = resolveTargetConfig(multiTargetConfig, { target: longId });
  assert.deepEqual(webViewportTargets(resolvedDesktop).map((entry) => entry.id), ["desktop"]);
  assert.deepEqual(webViewportTargets(resolvedLong).map((entry) => entry.id), [longId]);

  // 3. Protocol-relative route link `//evil.example/x` is normalized onto local loopback and never leaves 127.0.0.1.
  const safeApp = join(work, "safe-app");
  await mkdir(safeApp, { recursive: true });
  await writeFile(join(safeApp, "index.html"), "<!doctype html><h1>Safe</h1>");
  const safeConfig = parseExploreConfig(`
app:
  platform: web
web:
  framework: static-html
  staticDir: "."
  viewports:
    desktop:
      width: 1024
      height: 768
capture:
  appearance:
    - light
`);
  const result = await runWebCapture({
    project: safeApp,
    commit: HEAD_SHA,
    config: safeConfig,
    surfaces: [
      { id: "home", pattern: "/", link: "/", title: "Home" },
      { id: "proto-rel", pattern: "//evil.example/leak", link: "//evil.example/leak", title: "ProtoRel" },
    ],
    outputDirectory: join(work, "proto-out"),
    samplesPerSurface: 1,
  });
  const bundle = await readCaptureBundle(result.targets[0].outputDirectory);
  assert.equal(bundle.outcomes.home.status, "captured");
  // The normalized loopback path /evil.example/leak returns 404 from local static server (WEB_HTTP_ERROR),
  // proving Playwright never navigated to https://evil.example.
  assert.equal(bundle.outcomes["proto-rel"].status, "failed");
  assert.equal(bundle.outcomes["proto-rel"].error?.code, "WEB_HTTP_ERROR");
});
