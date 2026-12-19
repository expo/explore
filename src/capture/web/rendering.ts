import type { Page } from "playwright-core";
import { CiError } from "../../shared/ci-errors.js";

const NETWORK_IDLE_TIMEOUT_MS = 1_500;
const FONTS_READY_TIMEOUT_MS = 2_000;
const POST_PAINT_SETTLE_MS = 100;

type AnimationWindow = Window & {
  __exploreFrame?: { paint(): Promise<void>; seek(time: number): Promise<void> };
  GPUQueue?: { prototype: WebGpuQueue };
};

type WebGpuQueue = { submit(commands: unknown): void; onSubmittedWorkDone(): Promise<void> };

/** Installed after setup and before navigation. Each new document gets its own frame queue and time origin.
 * Leave real timers, I/O and the compositor running so that assets can load and the page can signal readiness.
 */
export async function installAnimationClock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const nativeFrame = window.requestAnimationFrame.bind(window);
    const paint = () => new Promise<void>(resolve => nativeFrame(() => nativeFrame(() => resolve())));
    const callbacks = new Map<number, FrameRequestCallback>();
    const initial = new Set<number>();
    const started = new WeakSet<FrameRequestCallback>();
    let nextId = 0;
    let now = 0;
    let drawing = false;
    let seeking = false;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    window.requestAnimationFrame = callback => {
      callbacks.set(++nextId, callback);
      // A newly loaded scene needs its own first draw even if the shell has already painted.
      if (!seeking && !drawing && !started.has(callback)) initial.add(nextId);
      return nextId;
    };
    window.cancelAnimationFrame = id => { callbacks.delete(id); initial.delete(id); };

    function draw(ids: Iterable<number>) {
      // Requests from inside a callback run on the next frame. Cancellation still applies within a frame.
      drawing = true;
      try {
        for (const id of [...ids]) {
          const callback = callbacks.get(id);
          if (!callback) continue;
          callbacks.delete(id);
          initial.delete(id);
          if (!seeking) started.add(callback);
          callback.call(window, now);
        }
      } finally {
        drawing = false;
      }
    }

    // Yield a browser task so all microtasks from the frame can enqueue their next callbacks.
    // A callback's own promise may depend on a future frame and cannot safely be awaited.
    const channel = new MessageChannel();
    const nextTask = () => new Promise<void>(resolve => {
      channel.port1.onmessage = () => resolve();
      channel.port2.postMessage(null);
    });
    // A GPU loop may be waiting on its queue while a different loop already has callbacks.
    // Synchronize only the queues used by this frame, even if other callbacks are ready.
    const submitted = new Set<WebGpuQueue>();
    const queue = (window as AnimationWindow).GPUQueue?.prototype;
    if (queue) {
      const submit = queue.submit;
      queue.submit = function (commands) {
        submit.call(this, commands);
        submitted.add(this);
      };
    }
    async function renderFrame(ids: Iterable<number>) {
      pinAnimations();
      draw(ids);
      await nextTask();
      if (submitted.size) {
        await finishGpuWork();
        await nextTask();
      }
      // Animations created by a callback start at this frame's time.
      pinAnimations();
    }
    async function finishGpuWork() {
      const work = [...submitted].map(queue => queue.onSubmittedWorkDone());
      submitted.clear();
      let timeout: number | undefined;
      try {
        await Promise.race([
          Promise.all(work),
          new Promise<never>((_, reject) => {
            timeout = window.setTimeout(() => reject(new Error("Timed out waiting for WebGPU frame completion.")), 10_000);
          }),
        ]);
      } finally {
        window.clearTimeout(timeout);
      }
    }

    // A zero rate freezes real time without turning a running animation into an authored pause.
    const clocks = new WeakMap<Animation, { rate: number; last: number }>();
    function pinAnimations() {
      for (const animation of document.getAnimations()) {
        if (animation.timeline !== document.timeline) continue;
        let clock = clocks.get(animation);
        if (!clock) {
          clock = { rate: animation.playbackRate, last: now };
          clocks.set(animation, clock);
          if (animation.playState === "running" && (animation instanceof CSSAnimation || animation instanceof CSSTransition)) {
            animation.currentTime = 0;
          }
        }
        if (animation.playbackRate !== 0) {
          clock.rate = animation.playbackRate;
          animation.playbackRate = 0;
        }
        if (animation.playState === "running" && typeof animation.currentTime === "number" && now !== clock.last) {
          animation.currentTime += (now - clock.last) * clock.rate;
        }
        clock.last = now;
      }
    }

    // Catch short CSS and Web Animations before they finish during network/asset loading.
    function hold() {
      if (seeking) return;
      pinAnimations();
      nativeFrame(hold);
      if (initial.size && document.readyState === "complete") draw(initial);
    }
    nativeFrame(hold);

    (window as AnimationWindow).__exploreFrame = {
      paint,
      async seek(time) {
        seeking = true;
        await renderFrame(initial);
        // Advance frame-count based loops as well as elapsed-time animations at a fixed 60 Hz.
        const frames = Math.ceil(time * 60 / 1000);
        for (let i = 1; i <= frames; i++) {
          if (!callbacks.size) break;
          now = Math.min(time, i * 1000 / 60);
          await renderFrame(callbacks.keys());
        }
        now = time;
        pinAnimations();
        await paint();
        pinAnimations();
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
