import "../helpers/web-test-browser.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { PNG } from "pngjs";
import { assertWebGpu, webGpuLaunchArgs } from "../../dist/capture/web/webgpu.js";

test("software WebGPU renders into Chromium screenshots and cannot satisfy a hardware request", async t => {
  const browser = await chromium.launch({ headless: true, args: webGpuLaunchArgs("software") });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  // WebGPU requires a secure context. Loopback qualifies without a certificate or a running server.
  const url = "http://127.0.0.1/webgpu";
  await page.route(url, route => route.fulfill({
    contentType: "text/html",
    body: '<canvas width="96" height="96"></canvas>',
  }));
  await page.goto(url);
  await assertWebGpu(page, "software");
  await assert.rejects(assertWebGpu(page, "hardware"), { code: "WEBGPU_ADAPTER_MISMATCH" });

  await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice();
    const context = document.querySelector("canvas").getContext("webgpu");
    context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        loadOp: "clear", clearValue: [0, 0, 1, 1], storeOp: "store",
      }],
    });
    pass.end();
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const { data, width } = PNG.sync.read(await page.screenshot());
  const offset = (64 * width + 64) * 4;
  assert.deepEqual([...data.subarray(offset, offset + 4)], [0, 0, 255, 255]);

  await page.evaluate(() => Object.defineProperty(navigator, "gpu", { value: { requestAdapter: async () => null } }));
  await assert.rejects(assertWebGpu(page, "software"), { code: "WEBGPU_UNAVAILABLE" });
});
