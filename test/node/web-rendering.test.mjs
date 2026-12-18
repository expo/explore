import "../helpers/web-test-browser.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { runWebCapture } from "../../dist/capture/web/execute.js";
import { validateExploreConfig } from "../../dist/config/explore-config.js";

async function fixture(t, pages) {
  const root = await mkdtemp(join(tmpdir(), "explore-rendering-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "app");
  await mkdir(project);
  const surfaces = [];
  for (const [id, html] of Object.entries(pages)) {
    const link = `/${id}.html`;
    await writeFile(join(project, `${id}.html`), `<!doctype html><style>body{margin:0}</style>${html}`);
    surfaces.push({ id, link, pattern: link });
  }
  return async (web, side = "head") => {
    const config = validateExploreConfig({
      app: { platform: "web" },
      web: { framework: "static-html", staticDir: ".", viewports: { desktop: { width: 320, height: 240 } }, ...web },
      capture: { appearance: "light", readinessSeconds: 2 },
    });
    const { targets: [target] } = await runWebCapture({
      project, config, surfaces, side, commit: (side === "head" ? "a" : "b").repeat(40),
      outputDirectory: join(root, `${side}-${web.animationTimeMs ?? "ready"}`),
    });
    return target;
  };
}

async function pixels(target, id) {
  const { bundle, outputDirectory } = target;
  assert.equal(bundle.outcomes[id].status, "captured", bundle.outcomes[id].reason);
  const bytes = await readFile(join(outputDirectory, bundle.images[id].path));
  const { data, width } = PNG.sync.read(bytes);
  return (x, y) => data.toString("hex", (y * width + x) * 4, (y * width + x) * 4 + 3);
}

test("web.readySelector waits for a visible render signal and isolates a timeout to its route", async t => {
  const capture = await fixture(t, {
    loading: '<main hidden data-ready>Not ready</main>',
    report: `<main hidden data-ready style="width:100px;height:100px;background:lime"></main>
      <script>
        // Render after the normal network-idle and paint checks would have finished.
        setTimeout(() => { document.querySelector("main").hidden = false; }, 1200);
      </script>`,
  });
  const target = await capture({ readySelector: "main[data-ready]" });
  assert.equal(target.bundle.outcomes.loading.error?.code, "WEB_READY_TIMEOUT");
  assert.equal(target.bundle.images.loading, undefined);
  assert.deepEqual(target.map.observations.map(entry => entry.screenId), ["report"]);
  assert.equal((await pixels(target, "report"))(50, 50), "00ff00");
});

const scene = `
  <style>
    canvas { display:block }
    .bar { width:24px; height:24px; background:lime }
    @keyframes slide { from { transform:translateX(0) } to { transform:translateX(200px) } }
    #css { animation: slide 1000ms linear infinite }
  </style>
  <canvas width="320" height="48"></canvas>
  <div id="css" class="bar"></div>
  <div id="waapi" class="bar"></div>
  <script>
    const ctx = document.querySelector("canvas").getContext("2d");
    function paint(timestamp) {
      ctx.clearRect(0, 0, 320, 48);
      ctx.fillStyle = "lime";
      ctx.fillRect(timestamp / 5, 0, 24, 24);
      ctx.fillRect(performance.now() / 5, 24, 24, 24);
      requestAnimationFrame(paint);
    }
    requestAnimationFrame(paint);
    document.querySelector("#waapi").animate(
      [{ transform: "translateX(0)" }, { transform: "translateX(200px)" }],
      { duration: 1000, fill: "forwards" }
    );
  </script>`;

test("web.animationTimeMs pins JS, CSS and Web Animations for each route and revision, including frame zero", async t => {
  const capture = await fixture(t, { first: scene, second: scene });
  const initial = await capture({ animationTimeMs: 0 });
  const base = await capture({ animationTimeMs: 500 }, "base");
  const head = await capture({ animationTimeMs: 500 });
  for (const id of ["first", "second"]) {
    const start = await pixels(initial, id);
    const halfway = await pixels(base, id);
    for (const [name, y] of [["rAF timestamp", 12], ["performance.now", 36], ["CSS", 60], ["WAAPI", 84]]) {
      assert.equal(start(12, y), "00ff00", `${id}: ${name} at 0 ms`);
      assert.equal(halfway(112, y), "00ff00", `${id}: ${name} at 500 ms`);
      assert.equal(halfway(12, y), "ffffff", `${id}: ${name} moved off the initial frame`);
    }
    assert.equal(head.bundle.images[id].sha256, base.bundle.images[id].sha256);
  }
});

test("a WebGPU scene can signal readiness from frame zero and draw at the requested time", async t => {
  const capture = await fixture(t, {
    scene: `<canvas width="160" height="120"></canvas>
    <script type="module">
      const canvas = document.querySelector("canvas");
      const gpu = canvas.getContext("webgpu");
      const adapter = await navigator.gpu.requestAdapter();
      const device = await adapter.requestDevice();
      gpu.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
      function draw(t) {
        const commands = device.createCommandEncoder();
        const pass = commands.beginRenderPass({ colorAttachments: [{
          view: gpu.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store",
          clearValue: t === 333 ? [0,0,1,1] : [1,0,0,1],
        }] });
        pass.end();
        device.queue.submit([commands.finish()]);
        if (t === 0) canvas.dataset.ready = "true";
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    </script>`,
  });
  const target = await capture({ webgpu: "software", readySelector: 'canvas[data-ready="true"]', animationTimeMs: 333 });
  assert.equal((await pixels(target, "scene"))(80, 60), "0000ff");
});

test("invalid CSS produces a selector diagnostic without publishing a loading image", async t => {
  const capture = await fixture(t, { scene: "<main>Loading</main>" });
  const { bundle } = await capture({ readySelector: "main[" });
  assert.equal(bundle.outcomes.scene.error?.code, "WEB_READY_SELECTOR_INVALID");
  assert.equal(bundle.images.scene, undefined);
});
