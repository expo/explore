import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { diffDecodedFrames, diffScreenshotsInNode } from "../../dist/review/pixel-diff.js";
import { parseExploreConfig, webViewportTargets, DEFAULT_WEB_VIEWPORTS } from "../../dist/config/explore-config.js";
import { systemRegions, statusBarBandPercent, homeIndicatorBandPercent } from "../../dist/contracts/capture.js";

const { PNG } = createRequire(import.meta.url)("pngjs");

function makePng(width, height, fill = [255, 255, 255, 255], paint) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      png.data[idx] = fill[0];
      png.data[idx + 1] = fill[1];
      png.data[idx + 2] = fill[2];
      png.data[idx + 3] = fill[3];
    }
  }
  paint?.(png);
  return png;
}

test("pure-Node pixel diff matches identical frames and clusters changed regions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "explore-pixel-diff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const basePng = makePng(200, 120, [240, 240, 240, 255]);
  const samePng = makePng(200, 120, [240, 240, 240, 255]);
  const changedPng = makePng(200, 120, [240, 240, 240, 255], (png) => {
    for (let y = 10; y < 30; y += 1) {
      for (let x = 20; x < 80; x += 1) {
        const idx = (y * 200 + x) * 4;
        png.data[idx] = 20;
        png.data[idx + 1] = 60;
        png.data[idx + 2] = 220;
      }
    }
  });

  const basePath = join(dir, "base.png");
  const samePath = join(dir, "same.png");
  const changedPath = join(dir, "changed.png");
  await Promise.all([
    writeFile(basePath, PNG.sync.write(basePng)),
    writeFile(samePath, PNG.sync.write(samePng)),
    writeFile(changedPath, PNG.sync.write(changedPng)),
  ]);

  const identical = await diffScreenshotsInNode({ baselinePath: basePath, currentPath: samePath });
  assert.equal(identical.match, true);
  assert.equal(identical.differentPixels, 0);
  assert.deepEqual(identical.regions, []);

  const diff = await diffScreenshotsInNode({ baselinePath: basePath, currentPath: changedPath });
  assert.equal(diff.match, false);
  assert.equal(diff.differentPixels, 60 * 20);
  assert.equal(diff.mismatchPercentage, 5);
  assert.equal(diff.regions.length, 1);
  assert.deepEqual(diff.regions[0].rect, { x: 20, y: 10, width: 60, height: 20 });
  assert.deepEqual(diff.regions[0].normalizedRect, { x: 10, y: 8.33, width: 30, height: 16.67 });
  assert.equal(diff.regions[0].dominantChange, "darker");
  assert.equal(diff.regions[0].shape, "wide");
});

test("pure-Node pixel diff supports full-page height mismatch when allowHeightMismatch is enabled", () => {
  const shortFrame = makePng(100, 100, [255, 255, 255, 255]);
  const tallFrame = makePng(100, 150, [255, 255, 255, 255]);
  const result = diffDecodedFrames({
    baseline: shortFrame,
    current: tallFrame,
    baselinePath: "base.png",
    currentPath: "head.png",
    allowHeightMismatch: true,
  });
  assert.equal(result.match, false);
  assert.equal(result.totalPixels, 15_000);
  assert.equal(result.differentPixels, 5_000);
  assert.equal(result.regions.length, 1);
  assert.equal(result.regions[0].rect.y, 100);
  assert.equal(result.regions[0].rect.height, 50);
});

test("web config omits mobile-only fields, defaults to mobile/tablet/desktop viewports, and has zero system regions", () => {
  const config = parseExploreConfig(`
app:
  platform: web
  name: Marketing Site
web:
  framework: auto
  fullPage: false
setup:
  - action: open
    url: /login
report:
  preview:
    hosting: github-pages
    branch: gh-pages
`);
  assert.equal(config.app.platform, "web");
  assert.equal(config.capture.controller, "playwright");
  assert.equal(config.capture.launch, "off");
  assert.equal(config.report?.preview?.hosting, "github-pages");
  assert.equal(config.setup?.[0]?.action, "open");
  assert.equal(config.setup?.[0]?.url, "/login");

  const viewports = webViewportTargets(config);
  assert.deepEqual(viewports.map((v) => v.id), ["web-mobile", "web-tablet", "web-desktop"]);
  assert.equal(viewports[0].viewport.width, DEFAULT_WEB_VIEWPORTS.mobile.width);
  assert.equal(viewports[1].viewport.width, DEFAULT_WEB_VIEWPORTS.tablet.width);
  assert.equal(viewports[2].viewport.width, DEFAULT_WEB_VIEWPORTS.desktop.width);

  assert.deepEqual(systemRegions({ platform: "web" }), []);
  assert.equal(statusBarBandPercent("web"), 0);
  assert.equal(homeIndicatorBandPercent("web"), 0);
});
