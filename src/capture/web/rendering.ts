import type { Page } from "playwright-core";
import { CiError } from "../../shared/ci-errors.js";

const NETWORK_IDLE_TIMEOUT_MS = 1_500;
const FONTS_READY_TIMEOUT_MS = 2_000;
const POST_PAINT_SETTLE_MS = 100;

type AnimationWindow = Window & {
  __exploreFrame?: { paint(): Promise<void>; seek(time: number): Promise<void> };
};

/** Installed after setup and before navigation. Each new document gets its own frame queue and time origin.
 * Leave real timers, I/O and the compositor running so that assets can load and the page can signal readiness.
 */
export async function installAnimationClock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const nativeFrame = window.requestAnimationFrame.bind(window);
    const paint = () => new Promise<void>(resolve => nativeFrame(() => nativeFrame(() => resolve())));
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 0;
    let now = 0;
    let hasInitialFrame = false;
    let seeking = false;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    window.requestAnimationFrame = callback => {
      callbacks.set(++nextId, callback);
      return nextId;
    };
    window.cancelAnimationFrame = id => { callbacks.delete(id); };

    function step(time: number) {
      now = time;
      // Requests from inside a callback run on the next frame. Cancellation still applies within a frame.
      for (const id of [...callbacks.keys()]) {
        const callback = callbacks.get(id);
        if (!callback) continue;
        callbacks.delete(id);
        callback.call(window, time);
      }
    }

    function pinAnimations(time: number) {
      for (const animation of document.getAnimations()) {
        if (animation.timeline !== document.timeline) continue;
        animation.pause();
        animation.currentTime = time;
      }
    }

    // Catch short CSS and Web Animations before they finish during network/asset loading.
    function hold() {
      if (seeking) return;
      pinAnimations(0);
      nativeFrame(hold);
      // A scene can set its ready marker in its first rendered frame. Draw it exactly once.
      if (!hasInitialFrame && callbacks.size && document.readyState === "complete") {
        hasInitialFrame = true;
        step(0);
      }
    }
    nativeFrame(hold);

    (window as AnimationWindow).__exploreFrame = {
      paint,
      async seek(time) {
        seeking = true;
        if (!hasInitialFrame) step(0);
        // Advance frame-count based loops as well as elapsed-time animations at a fixed 60 Hz.
        const frames = Math.ceil(time * 60 / 1000);
        for (let i = 1; i <= frames; i++) {
          await Promise.resolve();
          if (!callbacks.size) break;
          step(Math.min(time, i * 1000 / 60));
          if (i % 60 === 0) await paint();
        }
        now = time;
        pinAnimations(time);
        await paint();
        pinAnimations(time);
      },
    };
  });
}

export async function waitForPageSettled(page: Page, fixedTime: boolean): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => undefined);
  await page.evaluate(async ({ fontTimeoutMs, fixedTime }) => {
    if (document.fonts?.ready) {
      await Promise.race([
        document.fonts.ready.catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, fontTimeoutMs)),
      ]);
    }
    if (fixedTime) return (window as AnimationWindow).__exploreFrame?.paint();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, { fontTimeoutMs: FONTS_READY_TIMEOUT_MS, fixedTime }).catch(() => undefined);
  await page.waitForTimeout(POST_PAINT_SETTLE_MS);
}

export async function seekAnimationFrame(page: Page, time: number): Promise<void> {
  await page.evaluate(async time => {
    const clock = (window as AnimationWindow).__exploreFrame;
    if (!clock) throw new Error("The web animation clock is missing from this document.");
    await clock.seek(time);
  }, time);
}

/** Use wall-clock polling even when the app's animation callbacks are paused. */
export async function waitForWebReady(page: Page, selector: string, seconds: number): Promise<void> {
  try {
    const ready = await page.waitForFunction(css => [...document.querySelectorAll(css)].some(node => {
      const { width, height } = node.getBoundingClientRect();
      return width > 0 && height > 0 && getComputedStyle(node).visibility === "visible";
    }), selector, { polling: 50, timeout: seconds * 1000 });
    await ready.dispose();
  } catch (error) {
    const timeout = error instanceof Error && error.name === "TimeoutError";
    throw new CiError({
      code: timeout ? "WEB_READY_TIMEOUT" : "WEB_READY_SELECTOR_INVALID",
      stage: "capture",
      message: timeout ? `No visible element matched web.readySelector within ${seconds}s.` : "Could not evaluate web.readySelector.",
      nextAction: "Set web.readySelector to a valid CSS selector visible on every captured route, or adjust capture.readinessSeconds.",
      retryable: timeout, cause: error,
    });
  }
}
