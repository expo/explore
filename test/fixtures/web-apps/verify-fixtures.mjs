#!/usr/bin/env node
// Builds, serves, and renders the base and head variant of every web fixture in headless Chromium.
//
// Usage: node test/fixtures/web-apps/verify-fixtures.mjs [--only id,id] [--work-dir dir] [--keep-servers]
//
// Work happens outside the repository (default: $TMPDIR/explore-web-fixtures) so node_modules and build
// output never appear in `git status`. Each variant directory keeps its node_modules between runs and
// reinstalls only when package.json changes.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { WEB_FIXTURES } from "./manifest.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const VIEWPORTS = {
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false },
};
const SCHEMES = ["light", "dark"];
const PRESERVED = new Set(["node_modules", "package-lock.json"]);

const args = parseArgs(process.argv.slice(2));
const workRoot = path.resolve(args["work-dir"] ?? process.env.EXPLORE_WEB_FIXTURE_WORK ?? path.join(os.tmpdir(), "explore-web-fixtures"));
const only = args.only ? new Set(String(args.only).split(",")) : null;
const fixtures = WEB_FIXTURES.filter(fixture => !only || only.has(fixture.id));
if (!fixtures.length) fail(`No fixtures match --only ${args.only}`);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, "");
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return out;
}

function fail(message) {
  console.error(`verify-fixtures: ${message}`);
  process.exit(1);
}

function log(scope, message) {
  console.log(`[${scope}] ${message}`);
}

function run(command, cwd, { env = {}, logFile } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("close", async code => {
      if (logFile) await fs.writeFile(logFile, output);
      if (code === 0) resolve(output);
      else reject(new Error(`\`${command}\` failed in ${cwd} with exit ${code}\n${output.split("\n").slice(-40).join("\n")}`));
    });
  });
}

const BUILD_ENV = { CI: "1", NEXT_TELEMETRY_DISABLED: "1", EXPO_NO_TELEMETRY: "1", EXPO_NO_DOCTOR: "1", NODE_ENV: "production" };

async function prepareVariant(fixture, variant) {
  const dir = path.join(workRoot, fixture.id, variant);
  await fs.mkdir(dir, { recursive: true });
  for (const entry of await fs.readdir(dir)) {
    if (!PRESERVED.has(entry)) await fs.rm(path.join(dir, entry), { recursive: true, force: true });
  }
  await fs.cp(fixture.baseDir, dir, { recursive: true });
  if (variant === "head") await fs.cp(fixture.headOverlayDir, dir, { recursive: true, force: true });
  if (fixture.hasPackageJson) {
    const pkg = await fs.readFile(path.join(dir, "package.json"));
    const hash = createHash("sha256").update(pkg).digest("hex");
    const stamp = path.join(dir, "node_modules", ".explore-fixture-stamp");
    const current = await fs.readFile(stamp, "utf8").catch(() => "");
    if (current !== hash) {
      log(`${fixture.id}:${variant}`, "npm install");
      await run("npm install --no-audit --no-fund --loglevel=error", dir, { env: { NODE_ENV: "development" }, logFile: path.join(workRoot, `${fixture.id}-${variant}-install.log`) });
      await fs.writeFile(stamp, hash);
    }
  }
  if (fixture.buildCommand) {
    const started = Date.now();
    await run(fixture.buildCommand, dir, { env: BUILD_ENV, logFile: path.join(workRoot, `${fixture.id}-${variant}-build.log`) });
    log(`${fixture.id}:${variant}`, `built in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  return dir;
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2", ".map": "application/json",
};

async function serveStatic(root, spaFallback) {
  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    let file = path.join(root, pathname);
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    let stat = await fs.stat(file).catch(() => null);
    if (stat?.isDirectory()) { file = path.join(file, "index.html"); stat = await fs.stat(file).catch(() => null); }
    if (!stat && !path.extname(pathname)) {
      const html = `${file}.html`;
      if (existsSync(html)) { file = html; stat = await fs.stat(file); }
    }
    if (!stat && spaFallback && !path.extname(pathname)) { file = path.join(root, "index.html"); stat = await fs.stat(file).catch(() => null); }
    if (!stat) { res.writeHead(404, { "content-type": "text/plain" }).end("Not found"); return; }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function serveNext(dir, scope) {
  const port = await freePort();
  const child = spawn("npx", ["next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: dir, env: { ...process.env, ...BUILD_ENV }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`[${scope}] next start exited early\n${output}`);
    const ok = await fetch(url).then(res => res.status < 500, () => false);
    if (ok) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return {
    url,
    close: async () => {
      try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGTERM"); } catch { /* already gone */ }
      await new Promise(resolve => (child.exitCode !== null ? resolve() : child.once("close", resolve)));
    },
  };
}

async function serveVariant(fixture, dir, scope) {
  if (fixture.serve.kind === "next") return serveNext(dir, scope);
  return serveStatic(path.join(dir, fixture.serve.outDir), fixture.serve.spaFallback);
}

async function loadPlaywright() {
  const require = createRequire(path.join(REPO_ROOT, "package.json"));
  for (const name of ["playwright", "playwright-core"]) {
    try { return require(name); } catch { /* try next */ }
  }
  const versionSource = await fs.readFile(path.join(REPO_ROOT, "src/shared/playwright-version.ts"), "utf8");
  const version = versionSource.match(/PLAYWRIGHT_VERSION = "([^"]+)"/)?.[1] ?? "latest";
  const toolsDir = path.join(workRoot, "_tools");
  await fs.mkdir(toolsDir, { recursive: true });
  const toolsRequire = createRequire(path.join(toolsDir, "package.json"));
  try { return toolsRequire("playwright-core"); } catch { /* install below */ }
  log("tools", `installing playwright-core@${version}`);
  await fs.writeFile(path.join(toolsDir, "package.json"), JSON.stringify({ private: true }));
  await run(`npm install --no-audit --no-fund --loglevel=error playwright-core@${version}`, toolsDir);
  return toolsRequire("playwright-core");
}

async function launchChromium(playwright) {
  try {
    return await playwright.chromium.launch({ headless: true });
  } catch (error) {
    if (!/Executable doesn't exist|playwright install/i.test(String(error))) throw error;
    log("tools", "installing Chromium for Playwright");
    const cli = createRequire(path.join(REPO_ROOT, "package.json"));
    const pkgDir = path.dirname(cli.resolve("playwright-core/package.json", { paths: [REPO_ROOT, path.join(workRoot, "_tools")] }));
    await run(`node ${JSON.stringify(path.join(pkgDir, "cli.js"))} install chromium`, workRoot);
    return playwright.chromium.launch({ headless: true });
  }
}

function routeExists(route, variant) {
  return (route.variants ?? "both") === "both" || route.variants === variant;
}

async function renderRoute(browser, baseUrl, route, variant, viewportId, scheme) {
  const viewport = VIEWPORTS[viewportId];
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1, isMobile: viewport.isMobile, hasTouch: viewport.hasTouch, colorScheme: scheme, reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", error => pageErrors.push(String(error?.stack ?? error)));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  try {
    const response = await page.goto(`${baseUrl}${route.url}`, { waitUntil: "networkidle", timeout: 45_000 });
    const status = response?.status() ?? 0;
    const heading = variant === "head" && route.headHeading ? route.headHeading : route.heading;
    const headingVisible = await page.getByRole("heading", { name: heading, exact: true }).first()
      .waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
    const text = (await page.locator("body").innerText()).trim();
    await page.evaluate(() => document.fonts?.ready);
    const screenshot = await page.screenshot({ animations: "disabled", caret: "hide" });
    return { status, headingVisible, heading, textLength: text.length, screenshot, pageErrors, consoleErrors };
  } finally {
    await context.close();
  }
}

async function verifyFixture(browser, fixture, dirs) {
  const scope = fixture.id;
  const failures = [];
  const shots = new Map();
  const checks = { pages: 0, darkModeRoutes: 0, changedVerified: 0, unchangedVerified: 0, addedVerified: 0, consoleErrors: 0 };
  for (const variant of ["base", "head"]) {
    const server = await serveVariant(fixture, dirs[variant], `${scope}:${variant}`);
    try {
      for (const route of fixture.expectedRoutes) {
        if (!routeExists(route, variant)) {
          const res = await fetch(`${server.url}${route.url}`);
          if (fixture.serve.kind === "static" && !fixture.serve.spaFallback && res.status !== 404) {
            failures.push(`${variant} ${route.url}: expected 404 before the route is added, got ${res.status}`);
          }
          continue;
        }
        for (const viewportId of Object.keys(VIEWPORTS)) {
          for (const scheme of SCHEMES) {
            const label = `${variant} ${route.url} ${viewportId}/${scheme}`;
            const result = await renderRoute(browser, server.url, route, variant, viewportId, scheme);
            checks.pages += 1;
            checks.consoleErrors += result.consoleErrors.length;
            if (result.status !== 200) failures.push(`${label}: HTTP ${result.status}`);
            if (!result.headingVisible) failures.push(`${label}: heading "${result.heading}" not visible`);
            if (result.textLength === 0) failures.push(`${label}: empty body text`);
            for (const error of result.pageErrors) failures.push(`${label}: pageerror ${error.split("\n")[0]}`);
            for (const error of result.consoleErrors) log(scope, `console error (${label}): ${error.slice(0, 200)}`);
            shots.set(`${variant}|${route.route}|${viewportId}|${scheme}`, result.screenshot);
          }
        }
      }
    } finally {
      await server.close();
    }
  }
  const same = (a, b) => a && b && Buffer.compare(a, b) === 0;
  for (const route of fixture.expectedRoutes) {
    for (const variant of ["base", "head"]) {
      if (!routeExists(route, variant)) continue;
      for (const viewportId of Object.keys(VIEWPORTS)) {
        const light = shots.get(`${variant}|${route.route}|${viewportId}|light`);
        const dark = shots.get(`${variant}|${route.route}|${viewportId}|dark`);
        if (same(light, dark)) failures.push(`${variant} ${route.url} ${viewportId}: light and dark renders are identical`);
      }
    }
    checks.darkModeRoutes += 1;
  }
  for (const routeName of fixture.expectedChangedRoutes) {
    for (const viewportId of Object.keys(VIEWPORTS)) {
      for (const scheme of SCHEMES) {
        const base = shots.get(`base|${routeName}|${viewportId}|${scheme}`);
        const head = shots.get(`head|${routeName}|${viewportId}|${scheme}`);
        if (!base || !head) failures.push(`${routeName} ${viewportId}/${scheme}: missing render for changed route`);
        else if (same(base, head)) failures.push(`${routeName} ${viewportId}/${scheme}: expected a visual change, renders are identical`);
        else checks.changedVerified += 1;
      }
    }
  }
  for (const routeName of fixture.expectedUnchangedRoutes) {
    for (const viewportId of Object.keys(VIEWPORTS)) {
      for (const scheme of SCHEMES) {
        const base = shots.get(`base|${routeName}|${viewportId}|${scheme}`);
        const head = shots.get(`head|${routeName}|${viewportId}|${scheme}`);
        if (!base || !head) failures.push(`${routeName} ${viewportId}/${scheme}: missing render for unchanged route`);
        else if (!same(base, head)) failures.push(`${routeName} ${viewportId}/${scheme}: expected identical renders, pixels differ`);
        else checks.unchangedVerified += 1;
      }
    }
  }
  for (const routeName of fixture.expectedAddedRoutes ?? []) {
    if (shots.has(`head|${routeName}|desktop|light`) && !shots.has(`base|${routeName}|desktop|light`)) checks.addedVerified += 1;
    else failures.push(`${routeName}: expected the route only in head`);
  }
  if (args["save-shots"]) {
    const shotDir = path.join(workRoot, "_shots", fixture.id);
    await fs.mkdir(shotDir, { recursive: true });
    for (const [key, buffer] of shots) await fs.writeFile(path.join(shotDir, `${key.replace(/[|/[\]:]+/g, "_")}.png`), buffer);
  }
  return { id: fixture.id, ok: failures.length === 0, checks, failures };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

async function main() {
  await fs.mkdir(workRoot, { recursive: true });
  log("setup", `work dir ${workRoot}`);
  const started = Date.now();
  const jobs = fixtures.flatMap(fixture => ["base", "head"].map(variant => ({ fixture, variant })));
  const built = await mapLimit(jobs, Number(args.concurrency ?? 4), async ({ fixture, variant }) => {
    try { return { fixture, variant, dir: await prepareVariant(fixture, variant) }; }
    catch (error) { return { fixture, variant, error }; }
  });
  const playwright = await loadPlaywright();
  const browser = await launchChromium(playwright);
  const summaries = [];
  try {
    summaries.push(...await mapLimit(fixtures, 3, async fixture => {
      const variants = built.filter(job => job.fixture === fixture);
      const broken = variants.filter(job => job.error);
      if (broken.length) return { id: fixture.id, ok: false, checks: {}, failures: broken.map(job => `${job.variant} build: ${job.error.message}`) };
      const dirs = Object.fromEntries(variants.map(job => [job.variant, job.dir]));
      try { return await verifyFixture(browser, fixture, dirs); }
      catch (error) { return { id: fixture.id, ok: false, checks: {}, failures: [String(error?.stack ?? error)] }; }
    }));
  } finally {
    await browser.close();
  }
  console.log("\n=== Web fixture verification ===");
  for (const summary of summaries) {
    console.log(`${summary.ok ? "PASS" : "FAIL"} ${summary.id} ${JSON.stringify(summary.checks)}`);
    for (const failure of summary.failures) console.log(`  - ${failure}`);
  }
  console.log(`Finished in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (args.json) await fs.writeFile(String(args.json), `${JSON.stringify(summaries, null, 2)}\n`);
  process.exit(summaries.every(summary => summary.ok) ? 0 : 1);
}

await main();
