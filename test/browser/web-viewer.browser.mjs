import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, expect as playwrightExpect } from "@playwright/test";
import { PNG } from "pngjs";
import { createBrowserVite } from "../helpers/browser-vite.mjs";

const expect = playwrightExpect.configure({ timeout: 15_000 });

// A static Explore site published under a GitHub Pages subpath: index.html says what it is, and its reports sit beside it.
const SITE = "/explore/pr-42/";
const TARGETS = [
  { id: "web-mobile", label: "Mobile", width: 390, height: 844, color: [220, 60, 60] },
  { id: "web-tablet", label: "Tablet", width: 768, height: 1024, color: [60, 160, 60] },
  { id: "web-desktop", label: "Desktop (1440×900)", width: 1440, height: 900, color: [60, 90, 220] },
];
const runTargets = TARGETS.map(({ id, label }) => ({ id, platform: "web", label }));

/** A page of the viewport's size; the head side draws a colored card where the diff region says it changed. */
function screenshot(width, height, color, card) {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inCard = card && x >= card.x && x < card.x + card.width && y >= card.y && y < card.y + card.height;
      image.data.set(inCard ? [...color, 255] : [248, 248, 250, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(image);
}

/** One target's manifest (the `explore.preview-manifest/1` a static site serves) and the assets it names. */
function siteTarget(target, tallerSide) {
  const { width, height } = target;
  const baseHeight = tallerSide === "before" ? height * 2 : height;
  const headHeight = tallerSide === "after" ? height * 2 : height;
  const canvasHeight = Math.max(baseHeight, headHeight);
  const card = { x: Math.round(width * 0.1), y: Math.round(height * 0.2), width: Math.round(width * 0.5), height: Math.round(height * 0.2) };
  const files = new Map();
  const asset = bytes => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.set(`assets/${sha256}.png`, bytes);
    return sha256;
  };
  const base = asset(screenshot(width, baseHeight, target.color));
  const head = asset(screenshot(width, headHeight, target.color, card));
  const settings = asset(screenshot(width, height, [120, 120, 120], { x: 0, y: 0, width, height: Math.round(height * 0.1) }));
  const baseSha = "a".repeat(40), headSha = "b".repeat(40), timestamp = "2026-12-01T00:00:00.000Z";
  const pullRequest = { repositoryId: "1", repository: "expo/web-fixture", number: 42, title: "Redesign the home card",
    url: "https://github.com/expo/web-fixture/pull/42", base: { ref: "main", sha: baseSha }, head: { ref: "feature/card", sha: headSha } };
  const image = (side, sha256) => ({ url: `https://artifact.expo-explore.invalid/${sha256}.png`, sha256, width,
    height: sha256 === base ? baseHeight : sha256 === head ? headHeight : height, capturedAt: timestamp, sourceCommit: pullRequest[side].sha, buildId: `web-${side}` });
  const route = (id, path) => ({ id, route: path, routeFile: `app/${id}.tsx`, sourceFiles: [], variant: "default", kind: "screen",
    provider: "expo-router", path, logicalPath: `app/${id}.tsx` });
  const captured = { status: "captured", attempts: 1, landing: "verified" };
  const normalizedRect = { x: (card.x * 100) / width, y: (card.y * 100) / canvasHeight, width: (card.width * 100) / width, height: (card.height * 100) / canvasHeight };
  const review = {
    contract: "explore.review", mode: "all", createdAt: timestamp, runId: "777", runAttempt: "1", pullRequest,
    runtime: { projectId: "web-project", buildId: "web-head", gitCommit: headSha, appName: "Web Fixture", platform: "web", platforms: ["web"],
      controller: "playwright", viewport: { width, height }, target: runTargets.find(entry => entry.id === target.id), targets: runTargets },
    surfaces: [
      { id: "home", status: "modified", base: route("home", "/"), head: route("home", "/"), baseOutcome: captured, headOutcome: captured,
        baseImage: image("base", base), headImage: image("head", head),
        visual: { verdict: "modified", reason: "repeated-cross-build-delta", mismatchPercentage: 10, threshold: 0.1, tool: "pixel-diff",
          regions: [{ rect: card, normalizedRect, differentPixels: card.width * card.height, shareOfDiffPercentage: 100, dominantChange: "color", location: "top-left" }] },
        review: { status: "modified", description: "The home card changed color", facts: [
          { category: "visual", templateId: "visual.changed", bullet: "The home card is new" }] } },
      { id: "settings", status: "unchanged", base: route("settings", "/settings"), head: route("settings", "/settings"),
        baseOutcome: captured, headOutcome: captured, baseImage: image("base", settings), headImage: image("head", settings) },
    ],
  };
  const report = { kind: "explore.report", review, assets: [...files.keys()].map(path => ({ sha256: path.slice(7, 71), path })) };
  const entries = Object.fromEntries([...files].map(([path, bytes]) => [path, bytes.length]));
  const manifest = JSON.stringify({ format: "explore.preview-manifest/1", file: "review.json", entries, report });
  return { manifest, files };
}

/** Serve the Viewer's sources as the static site's index.html under SITE, with the site's files beside it. */
async function openSite(t, { viewport = { width: 1600, height: 1000 }, search = "", tallerSide } = {}) {
  const site = new Map();
  const reports = TARGETS.map((target, changes) => ({ target: target.id, platform: "web", label: target.label, changes, device: `${target.width}×${target.height}` }));
  site.set("reports.json", JSON.stringify(reports));
  for (const target of TARGETS) {
    const { manifest, files } = siteTarget(target, target.id === "web-desktop" ? tallerSide : undefined);
    site.set(`targets/${target.id}.json`, manifest);
    if (target.id === "web-desktop") site.set("manifest.json", manifest);
    for (const [path, bytes] of files) site.set(path, bytes);
  }
  const requests = [];
  const vite = await createBrowserVite(t, {
    configFile: false, root: fileURLToPath(new URL("../../viewer", import.meta.url)), logLevel: "error", esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0 },
    plugins: [{ name: "static-site-fixture", configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url, "http://localhost");
        if (!url.pathname.startsWith(SITE)) return next();
        const path = url.pathname.slice(SITE.length);
        requests.push(path);
        if (path === "" || path === "index.html") {
          response.setHeader("content-type", "text/html");
          return response.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="explore-static-site" content="1"></head>
            <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`);
        }
        const body = site.get(path);
        if (body === undefined) { response.statusCode = 404; return response.end("Not found"); }
        response.setHeader("content-type", path.endsWith(".png") ? "image/png" : "application/json");
        return response.end(body);
      });
    } }],
  });
  await vite.listen();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  await page.goto(`${origin}${SITE}${search}`);
  return { page, errors, origin, requests };
}

/** The width and height of the shown Compare frame (Split's After, or the single Flip/Swipe frame). */
async function frameBox(page, selector) {
  const box = await page.locator(selector).first().boundingBox();
  assert.ok(box, `${selector} has a box`);
  return box;
}

test("a static Explore site under a subpath opens its default report without the ZIP dropzone", { timeout: 90_000 }, async t => {
  const { page, errors, requests } = await openSite(t);
  await expect(page.locator(".collapsed-app-identity strong")).toContainText("Web Fixture");
  await expect(page.locator(".report-drop-input")).toHaveCount(0);
  await expect(page.getByText("No report open")).toHaveCount(0);
  // The default report is the site's manifest.json, read beside the page, never from the root.
  assert.ok(requests.includes("manifest.json"), `requests: ${requests.join(", ")}`);
  await expect(page.locator("html")).toHaveAttribute("data-report-platform", "web");

  // Map: one card per screen.
  await expect(page.locator(".map-canvas .react-flow__node-screen")).toHaveCount(2);
  // The target chip names the desktop viewport with its device icon.
  const chip = page.locator(".collapsed-target");
  await expect(chip).toHaveText("Desktop");
  await expect(chip).toHaveAccessibleName(/Desktop \(1440×900\)/);
  await expect(chip.locator('svg[data-viewport="desktop"]')).toHaveCount(1);

  // Screens.
  await page.keyboard.press("s");
  await expect(page).toHaveURL(/#\/screens/);
  await expect(page.locator('img[data-screenshot-state="ready"]').first()).toBeVisible();
  // A desktop capture is landscape: its frame gets a browser window's corners.
  await expect(page.locator('img[data-screenshot-orientation="landscape"]').first()).toBeAttached();

  // Compare.
  await page.keyboard.press("c");
  await expect(page.locator(".compare-section")).toBeVisible();
  await expect(page.locator(".compare-section img[data-screenshot-state=\"ready\"]").first()).toBeVisible();
  // Once the report is up, the site's other viewports are fetched from beside the page, so a switch needs no download.
  await expect.poll(() => requests.filter(path => /^targets\/web-(mobile|tablet)\.json$/.test(path)).sort()).toEqual(["targets/web-mobile.json", "targets/web-tablet.json"]);
  assert.ok(requests.includes("reports.json"));
  assert.deepEqual(errors, []);
});

test("the target switch moves between Desktop, Tablet and Mobile in place and updates the link", { timeout: 90_000 }, async t => {
  const { page, errors } = await openSite(t);
  const chip = page.locator(".collapsed-target");
  await expect(chip).toContainText("Desktop");
  await page.keyboard.press("s");
  await expect(page).toHaveURL(/#\/screens/);
  const loaded = async width => {
    await expect.poll(() => page.locator('img[data-screenshot-state="ready"]').evaluateAll(images => images.map(image => image.naturalWidth)))
      .toContain(width);
  };
  await loaded(1440);
  // Mark the document: a page load would drop it.
  await page.evaluate(() => { window.sameDocument = true; });
  for (const [label, id, width, icon] of [["Tablet", "web-tablet", 768, "tablet"], ["Mobile", "web-mobile", 390, "mobile"], ["Desktop", "web-desktop", 1440, "desktop"]]) {
    await chip.click();
    const menu = page.getByRole("menu", { name: "Device" });
    await expect(menu).toBeVisible();
    // Each row names its viewport with an icon and the size the site lists.
    await expect(menu.locator('svg[data-viewport]')).toHaveCount(3);
    for (const [index, target] of TARGETS.entries()) {
      const row = menu.getByRole("menuitemradio", { name: new RegExp(target.width + "×" + target.height) });
      await expect(row.locator(".menu-row-description")).toHaveText(["0 changes", "1 change", "2 changes"][index]);
      assert.deepEqual((await row.innerText()).match(/\d+×\d+/g), [`${target.width}×${target.height}`]);
    }
    await menu.getByRole("menuitemradio", { name: new RegExp(label) }).or(menu.getByRole("menuitem", { name: new RegExp(label) })).first().click();
    await expect(page).toHaveURL(new RegExp(`[?&]target=${id}(&|#|$)`));
    await expect(chip).toContainText(label);
    await expect(chip.locator(`svg[data-viewport="${icon}"]`)).toHaveCount(1);
    await loaded(width);
  }
  assert.equal(await page.evaluate(() => window.sameDocument), true);
  await page.waitForTimeout(300);
  assert.deepEqual(errors, []);
});

test("switching web targets refits the phone map and keeps the native card header at fit and 100%", { timeout: 90_000 }, async t => {
  const viewport = { width: 390, height: 844 };
  const { page, errors } = await openSite(t, { viewport, search: "?target=web-mobile" });
  const chip = page.locator(".collapsed-target");
  const cards = page.locator(".map-canvas .react-flow__node-screen");
  const modified = cards.locator(".screen-node.diff-modified");
  const checkHeader = async () => {
    // The native Map centres the route above the chip, which straddles the screenshot's top edge.
    const { route, badge, image } = await modified.evaluate(node => {
      const text = document.createRange();
      text.selectNodeContents(node.querySelector(".screen-node-title"));
      return {
        route: text.getBoundingClientRect().toJSON(),
        badge: node.querySelector(".diff-label").getBoundingClientRect().toJSON(),
        image: node.querySelector("img").getBoundingClientRect().toJSON(),
      };
    });
    const center = box => box.left + box.width / 2;
    assert.ok(Math.abs(center(route) - center(image)) < 1, "route centred over screenshot");
    assert.ok(Math.abs(center(badge) - center(image)) < 1, "Modified centred over screenshot");
    assert.ok(Math.abs(badge.top + badge.height / 2 - image.top) < 1, "Modified straddles screenshot border");
    assert.ok(route.bottom < badge.top, "route clears Modified");
  };
  const checkFit = async width => {
    // Wait for both the destination images and the end of the layout transition before measuring.
    await expect.poll(() => cards.locator('img[data-screenshot-state="ready"]').evaluateAll(images => images.map(image => image.naturalWidth)))
      .toEqual([width, width]);
    await expect(page.locator(".map-canvas")).not.toHaveClass(/canvas-(?:camera-initializing|projection-animating|relayout-)/);
    const header = await frameBox(page, ".left-panel.collapsed");
    const tabs = await frameBox(page, ".phone-tab-bar");
    const boxes = await cards.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    assert.equal(boxes.length, 2);
    for (const box of boxes) {
      assert.ok(box.left >= 0 && box.right <= viewport.width, `horizontal bounds ${box.left}–${box.right}`);
      assert.ok(box.top >= header.y + header.height && box.bottom <= tabs.y, `vertical bounds ${box.top}–${box.bottom}`);
    }
    await checkHeader();
    await page.keyboard.press("Shift+Digit0");
    await expect.poll(() => modified.evaluate(node => node.getBoundingClientRect().width / node.offsetWidth)).toBeCloseTo(1, 4);
    await checkHeader();
  };
  await checkFit(390);
  for (const [label, width] of [["Desktop", 1440], ["Mobile", 390], ["Tablet", 768]]) {
    await chip.click();
    await page.getByRole("menuitemradio", { name: new RegExp(label) }).click();
    await expect(chip).toContainText(label);
    await expect(page).toHaveURL(/#\/map$/);
    await checkFit(width);
  }
  assert.deepEqual(errors, []);
});

test("Flip and Swipe give a wide desktop screenshot the whole width, Split half of it", { timeout: 90_000 }, async t => {
  const { page, errors } = await openSite(t, { search: "?target=web-desktop" });
  await expect(page.locator(".collapsed-target")).toContainText("Desktop");
  await page.keyboard.press("c");
  await expect(page.locator(".compare-section")).toBeVisible();
  await page.keyboard.press("1");
  await expect(page.locator(".compare-stage.mode-split")).toBeVisible();
  await expect(page.locator(".compare-stage.mode-split .compare-frame").first()).toBeVisible();
  const split = await frameBox(page, ".compare-stage.mode-split .compare-frame");
  await page.keyboard.press("3");
  await expect(page.locator(".compare-stage.mode-flip .compare-flip-frame")).toBeVisible();
  const flip = await frameBox(page, ".compare-stage.mode-flip .compare-flip-frame");
  await page.keyboard.press("2");
  await expect(page.locator(".compare-stage.mode-swipe .visual-swipe")).toBeVisible();
  const swipe = await frameBox(page, ".compare-stage.mode-swipe .visual-swipe");
  // 16:10 in a 1600×1000 window: Split's two frames share the width; one frame is held by the height, well past half.
  assert.ok(flip.width > split.width * 1.3, `flip ${flip.width} vs split ${split.width}`);
  assert.ok(swipe.width > split.width * 1.3, `swipe ${swipe.width} vs split ${swipe.width}`);
  // Nothing is stretched: each frame keeps the screenshot's 1.6 aspect.
  for (const box of [split, flip, swipe]) assert.ok(Math.abs(box.width / box.height - 1.6) < 0.05, `aspect ${box.width}/${box.height}`);
  // A browser window's corners, not a phone's.
  const radius = await page.locator(".compare-stage.mode-swipe .visual-swipe").evaluate(element => parseFloat(getComputedStyle(element).borderTopLeftRadius));
  assert.ok(radius <= 6, `radius ${radius}`);
  await page.waitForTimeout(300);
  assert.deepEqual(errors, []);
});

for (const tallerSide of ["before", "after"]) {
  test(`web comparisons align both images and outlines when ${tallerSide} is taller`, { timeout: 90_000 }, async t => {
    const { page, errors } = await openSite(t, { tallerSide });
    await expect(page.locator(".collapsed-target")).toContainText("Desktop");
    await page.keyboard.press("c");
    await expect(page.locator(".compare-section")).toBeVisible();
    for (const [key, mode] of [["1", "split"], ["2", "swipe"], ["3", "flip"]]) {
      await page.keyboard.press(key);
      const stage = page.locator(`.compare-stage.mode-${mode}`);
      await expect(stage).toBeVisible();
      const images = stage.locator('img[data-screenshot-state="ready"]');
      await expect(images).toHaveCount(2);
      const measurements = await images.evaluateAll(nodes => nodes.map(img => {
        const box = img.getBoundingClientRect();
        const { objectFit, objectPosition } = getComputedStyle(img);
        const width = Math.min(box.width, box.height * img.naturalWidth / img.naturalHeight);
        return { width, height: box.height, objectFit, objectPosition };
      }));
      assert.ok(Math.abs(measurements[0].width - measurements[1].width) < 1, mode);
      for (const image of measurements) {
        assert.equal(image.objectFit, "contain");
        assert.equal(image.objectPosition, "50% 0%");
        assert.ok(Math.abs(image.height - image.width * 1800 / 1440) < 2, mode);
      }
      // The changed card starts at y=180 on the 1800px canvas. The outline adds a little padding.
      const outline = stage.locator(".visual-change-outline").first();
      await expect(outline).toBeAttached();
      const top = await outline.evaluate(node => parseFloat(node.style.top));
      assert.ok(top >= 9 && top <= 10, `${mode} outline starts at ${top}%`);
    }
    assert.deepEqual(errors, []);
  });
}
