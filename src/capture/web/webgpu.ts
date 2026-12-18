import type { Page } from "playwright-core";
import type { WebConfig } from "../../config/explore-config.js";
import { CiError } from "../../shared/ci-errors.js";

type WebGpuMode = NonNullable<WebConfig["webgpu"]>;

/** Headless Chromium normally disables GPU acceleration. Only opt in for explicit WebGPU captures. */
export function webGpuLaunchArgs(mode: WebGpuMode): string[] {
  if (mode === "software") {
    // Dawn needs the WebGPU opt-in to expose SwiftShader to a normal requestAdapter() call.
    return ["--enable-unsafe-webgpu", "--use-angle=swiftshader", "--use-vulkan=swiftshader",
      ...(process.platform === "linux" ? ["--enable-features=Vulkan"] : [])];
  }
  return process.platform === "linux"
    ? ["--enable-gpu", "--enable-unsafe-webgpu", "--use-angle=vulkan", "--enable-features=Vulkan"]
    : ["--enable-gpu"];
}

/** Check the adapter on the actual route. Exposure of navigator.gpu alone does not imply a usable GPU. */
export async function assertWebGpu(page: Page, mode: WebGpuMode): Promise<void> {
  const nextAction = mode === "hardware"
    ? 'Use a GPU runner with compatible Chromium drivers, or set web.webgpu to "software".'
    : "Install the matching Playwright Chromium and its runtime dependencies for SwiftShader.";
  // A paused animation clock must not prevent the adapter check from timing out.
  let timer: NodeJS.Timeout | undefined;
  let actual: WebGpuMode | undefined;
  try {
    actual = await Promise.race([
      page.evaluate(async (): Promise<WebGpuMode | undefined> => {
        type Adapter = {
          info: { isFallbackAdapter: boolean; architecture: string; description: string };
          requestDevice(): Promise<{ queue: { onSubmittedWorkDone(): Promise<void> }; destroy(): void }>;
        };
        const { gpu } = navigator as Navigator & { gpu?: { requestAdapter(): Promise<Adapter | null> } };
        const adapter = await gpu?.requestAdapter();
        if (!adapter) return undefined;
        const { isFallbackAdapter, architecture, description } = adapter.info;
        // On headless Linux an exposed adapter can still immediately lose the device.
        const device = await adapter.requestDevice();
        try { await device.queue.onSubmittedWorkDone(); }
        finally { device.destroy(); }
        if (isFallbackAdapter || /swiftshader|llvmpipe|lavapipe/i.test(`${architecture} ${description}`)) return "software";
        return isFallbackAdapter === false ? "hardware" : undefined;
      }),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 10_000); }),
    ]);
  } catch {
    // Rejected adapter requests and absent adapters share the same recovery.
  } finally {
    clearTimeout(timer);
  }
  if (!actual) throw new CiError({
    code: "WEBGPU_UNAVAILABLE", stage: "capture",
    message: `Chromium could not obtain a working WebGPU device for ${mode} rendering.`, nextAction,
  });
  if (actual !== mode) throw new CiError({
    code: "WEBGPU_ADAPTER_MISMATCH", stage: "capture",
    message: `Chromium selected a ${actual} WebGPU adapter for a ${mode} capture.`, nextAction,
  });
}
