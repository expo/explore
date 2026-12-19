import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  webViewportTargets,
  type CaptureSetupAction,
  type ExploreConfig,
  type ResolvedWebViewportTarget,
  type WebBrowser,
  type WebConfig,
} from "../../config/explore-config.js";
import { createExplorationInputs } from "../../config/exploration-inputs.js";
import type { CaptureBundle, CaptureOutcome } from "../../contracts/capture.js";
import type { NavigationGraph } from "../../contracts/navigation-graph.js";
import { ExploreStore, recordObservation, slug, validateMap } from "../../map/store.js";
import { CiError, environmentSecrets, redactSecrets, serializeCiError, toCiError } from "../../shared/ci-errors.js";
import { PLAYWRIGHT_VERSION } from "../../shared/playwright-version.js";
import { assertDecodedPng } from "../../shared/png-evidence.js";
import { silentProgress, type Progress } from "../../shared/progress.js";
import { createTimings } from "../../shared/timings.js";
import { CONTRACT, type ExploreMap, type RunStatus, type RunTarget, type ViewportSpec } from "../../types.js";
import { restoreFrames } from "../restore-frames.js";
import { loadCachedAppIcon, storeAppIcon } from "../app-icon.js";
import { mergeSchemeOutcomes, routeIdOfScreen, schemeScreenId, type ColorScheme } from "../appearance.js";
import { parseControllerOutput } from "../controller-output.js";
import { assertNoCaptureHealthIssues, captureHealthIssues, partitionCaptureHealthIssues } from "../health.js";
import { defaultReadinessSeconds } from "../readiness.js";
import { assertWebGpu, webGpuLaunchArgs } from "./webgpu.js";
import { installAnimationClock, seekAnimationFrame, waitForWebReady, waitForPageSettled } from "./rendering.js";
import { prepareWebApp, type PreparedWebApp } from "./build.js";
import { loadWebIcon, webIconToBundlePng } from "./icon.js";
import { collectWebSnapshot, runWebSetupActions, serializeWebSnapshot, type WebSnapshotNode } from "./snapshot.js";

export type WebCaptureSurface = {
  id: string;
  routeNames?: readonly string[];
  pattern: string;
  link: string;
  title?: string;
  dynamic?: boolean;
  params?: Record<string, string>;
  routeFile?: string;
};

/** Verified, selected routes for a single viewport. The current head established the browser version. */
export type WebBaseline = {
  directory: string;
  bundle: CaptureBundle;
  map: ExploreMap;
  execution: WebRuntimeExecution;
};

export type WebCaptureOptions = {
  baselines?: ReadonlyMap<string, WebBaseline>;
  project: string;
  commit: string;
  config: ExploreConfig;
  surfaces: readonly WebCaptureSurface[];
  viewportTargets?: readonly ResolvedWebViewportTarget[];
  outputDirectory: string;
  outputDirectoryForTarget?: (targetId: string) => string;
  origin?: string;
  colorSchemes?: readonly ColorScheme[];
  environment?: NodeJS.ProcessEnv;
  samplesPerSurface?: number;
  sourceNavigation?: NavigationGraph;
  side?: "base" | "head";
  buildId?: string;
  projectId?: string;
  name?: string;
  timingsPath?: string;
  progress?: Progress;
  signal?: AbortSignal;
};

export type WebRuntimeExecution = {
  provider: "playwright-browser";
  controller: "playwright";
  controllerPackageVersion: typeof PLAYWRIGHT_VERSION;
  platform: "web";
  deviceModel: string;
  osVersion: string;
  browser: string;
  viewport: ViewportSpec;
  locale: string;
  orientation: "portrait" | "landscape";
  colorScheme: "light" | "dark" | "system";
  colorSchemes?: ColorScheme[];
  sessionLifecycle: "stopped";
};

export type WebViewportCaptureResult = {
  target: ResolvedWebViewportTarget;
  outputDirectory: string;
  bundle: CaptureBundle;
  map: ExploreMap;
  execution: WebRuntimeExecution;
  runStatus: RunStatus;
};

export type WebCaptureTimings = {
  totalMs: number;
  prepareMs: number;
  browserLaunchMs: number;
  targets: Record<string, {
    totalMs: number;
    schemes: Record<string, {
      setupMs: number;
      surfaces: Record<string, number>;
    }>;
  }>;
};

export type WebCaptureResult = {
  targets: WebViewportCaptureResult[];
  timings: WebCaptureTimings;
  /** The first viewport. Each target records its own engine and version in execution. */
  browser: WebBrowser;
  browserVersion: string;
};

const NAVIGATION_TIMEOUT_MS = 30_000;
const BETWEEN_SAMPLE_SETTLE_MS = 50;
const DEFAULT_SAMPLES_PER_SURFACE = 3;

function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolveColorSchemesForWeb(config: ExploreConfig, explicit?: readonly ColorScheme[]): ColorScheme[] {
  if (explicit && explicit.length > 0) return [...new Set(explicit)];
  const appearance = config.capture.appearance as unknown;
  if (appearance === "auto" || appearance === "both" || appearance === undefined) {
    return ["light", "dark"];
  }
  if (Array.isArray(appearance)) {
    const valid = appearance.filter((item): item is ColorScheme => item === "light" || item === "dark");
    return valid.length > 0 ? [...new Set(valid)] : ["light", "dark"];
  }
  if (appearance === "light" || appearance === "dark") return [appearance];
  return ["light", "dark"];
}

function resolveSurfaceLink(surface: WebCaptureSurface): { link: string; missingParams: boolean } {
  let link = surface.link.trim();
  if (surface.params) {
    for (const [key, value] of Object.entries(surface.params)) {
      const encoded = encodeURIComponent(value);
      link = link
        .replace(new RegExp(`\\[${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`, "g"), encoded)
        .replace(new RegExp(`:${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|\\?|$)`, "g"), encoded);
    }
  }
  const hasUnresolvedDynamic = /\[[^\]]+\]|:[A-Za-z_][A-Za-z0-9_]*/.test(link.split("?", 1)[0] ?? "");
  const missingParams = Boolean(surface.dynamic && hasUnresolvedDynamic) || hasUnresolvedDynamic;
  // Normalize leading slashes so protocol-relative URLs (//evil.example/path) can never escape loopback origin.
  link = `/${link.replace(/^\/+/, "")}`;
  return { link, missingParams };
}

function canonicalRouteForSurface(surface: WebCaptureSurface, resolvedLink: string): string {
  const candidate = surface.pattern.startsWith("/") ? surface.pattern : resolvedLink;
  const withoutHash = candidate.split("#", 1)[0] ?? "/";
  const [rawPath = "/", query] = withoutHash.split("?", 2);
  const normalizedPath = rawPath.startsWith("/") && !rawPath.startsWith("//")
    ? rawPath
    : `/${rawPath.replace(/^\/+/, "")}`;
  const trimmedPath = normalizedPath.length > 1 ? normalizedPath.replace(/\/+$/, "") : normalizedPath;
  const finalPath = trimmedPath || "/";
  return query ? `${finalPath}?${query}` : finalPath;
}

function assertWebLanding(page: Page, expected: URL): void {
  // The response from goto cannot tell us where a client-side router ultimately landed.
  const actual = new URL(page.url());
  const path = (url: URL) => url.pathname.replace(/\/+$/, "") || "/";
  const queryMatches = [...new Set(expected.searchParams.keys())].every((key) =>
    JSON.stringify(actual.searchParams.getAll(key)) === JSON.stringify(expected.searchParams.getAll(key)),
  );
  if (actual.origin === expected.origin && path(actual) === path(expected)
    && queryMatches && (!expected.hash || actual.hash === expected.hash)) return;

  throw new CiError({
    code: "ROUTE_LANDING_MISMATCH",
    stage: "capture",
    message: `The browser landed on a different route than ${expected.pathname}.`,
    nextAction: "Check redirects and complete any required sign-in or other setup before capturing this route.",
    retryable: true,
  });
}

function selectStableSample(samples: readonly Buffer[]): Buffer {
  if (samples.length === 0) throw new Error("No screenshot samples were captured");
  if (samples.length === 1) return samples[0]!;
  // Prefer the final frame when the last two consecutive captures match byte-for-byte.
  const last = samples.at(-1)!;
  const previous = samples.at(-2)!;
  if (last.equals(previous)) return last;
  // Otherwise prefer any frame reproduced at least twice (majority vote).
  const counts = new Map<string, { count: number; bytes: Buffer }>();
  for (const sample of samples) {
    const digest = sha256Hex(sample);
    const entry = counts.get(digest);
    if (entry) entry.count += 1;
    else counts.set(digest, { count: 1, bytes: sample });
  }
  let best: { count: number; bytes: Buffer } | undefined;
  for (const entry of counts.values()) {
    if (!best || entry.count >= best.count) best = entry;
  }
  return best && best.count > 1 ? best.bytes : last;
}

export function filterApplicableSetup(
  setup: readonly CaptureSetupAction[] | undefined,
  surfaces: readonly WebCaptureSurface[],
): CaptureSetupAction[] {
  if (!setup?.length) return [];
  const known = new Set<string>();
  for (const surface of surfaces) {
    known.add(surface.id);
    for (const name of surface.routeNames ?? []) known.add(name);
    known.add(surface.pattern);
    known.add(surface.link);
    known.add(surface.link.split("?", 1)[0]!);
  }
  return setup.filter((action) => action.requiresRoute === undefined || known.has(action.requiresRoute));
}

function navigationGraphMatchesScreens(graph: NavigationGraph, map: ExploreMap): boolean {
  const screenIds = new Set(map.screens.map((screen) => screen.id));
  for (const edge of graph.edges) {
    if (!screenIds.has(edge.from) || !screenIds.has(edge.to)) return false;
  }
  for (const modalId of graph.modalSurfaceIds) {
    if (!screenIds.has(modalId)) return false;
  }
  return true;
}

function toViewportSpec(target: ResolvedWebViewportTarget): ViewportSpec {
  return {
    width: target.viewport.width,
    height: target.viewport.height,
    ...(target.viewport.deviceScaleFactor !== undefined ? { deviceScaleFactor: target.viewport.deviceScaleFactor } : {}),
    ...(target.viewport.isMobile !== undefined ? { isMobile: target.viewport.isMobile } : {}),
  };
}

function newWebExploreMap(options: {
  buildId: string;
  name: string;
  commit: string;
  bundleId: string;
  target: RunTarget;
  allTargets: readonly RunTarget[];
  execution: WebRuntimeExecution;
  maxScreens: number;
  maxActions: number;
  maxDurationMinutes: number;
}): ExploreMap {
  const timestamp = new Date().toISOString();
  return {
    contract: CONTRACT,
    revision: 0,
    run: {
      id: options.buildId,
      name: options.name,
      platform: "web",
      target: { ...options.target },
      ...(options.allTargets.length > 1 ? { targets: options.allTargets.map((t) => ({ ...t })) } : {}),
      controller: "playwright",
      bundleId: options.bundleId,
      status: "draft",
      createdAt: timestamp,
      updatedAt: timestamp,
      build: {
        id: options.buildId,
        version: options.commit.slice(0, 8),
        gitCommit: options.commit,
        source: "web",
      },
      environment: {
        deviceModel: options.execution.deviceModel,
        osVersion: options.execution.osVersion,
        browser: options.execution.browser,
        viewport: { ...options.execution.viewport },
        locale: options.execution.locale,
        orientation: options.execution.orientation,
        colorScheme: options.execution.colorScheme,
        ...(options.execution.colorSchemes ? { colorSchemes: [...options.execution.colorSchemes] } : {}),
      },
      limits: {
        maxScreens: options.maxScreens,
        maxActions: options.maxActions,
        maxDurationMinutes: options.maxDurationMinutes,
      },
    },
    artifacts: [],
    screens: [],
    variants: [],
    observations: [],
    elements: [],
    actionAttempts: [],
    transitions: [],
    journeys: [],
    frontier: [],
    gaps: [],
  };
}

async function launchPlaywrightBrowser(browserName: WebBrowser, webgpu: WebConfig["webgpu"]): Promise<Browser> {
  let playwright: typeof import("playwright-core");
  try {
    playwright = await import("playwright-core");
  } catch (error) {
    throw new CiError({
      code: "PLAYWRIGHT_UNAVAILABLE",
      stage: "preflight",
      message: `playwright-core@${PLAYWRIGHT_VERSION} is not installed.`,
      nextAction: `Install playwright-core@${PLAYWRIGHT_VERSION} and its browser binary (npx playwright install ${browserName}).`,
      cause: error,
    });
  }
  const browserType = playwright[browserName];
  if (!browserType) {
    throw new CiError({
      code: "WEB_BROWSER_UNSUPPORTED",
      stage: "preflight",
      message: `Unsupported Playwright browser: ${browserName}`,
      nextAction: "Set web.browser to chromium, firefox, or webkit in .expo-explore/config.yaml.",
    });
  }
  try {
    return await browserType.launch({ headless: true, ...(webgpu ? { args: webGpuLaunchArgs(webgpu) } : {}) });
  } catch (error) {
    throw new CiError({
      code: "PLAYWRIGHT_BROWSER_LAUNCH_FAILED",
      stage: "capture",
      message: `Could not launch headless Playwright ${browserName}: ${error instanceof Error ? error.message : String(error)}`,
      nextAction: `Install the Playwright ${browserName} browser binary (npx playwright install ${browserName}) and rerun Explore.`,
      cause: error,
    });
  }
}

function redactSnapshotNodes(nodes: readonly WebSnapshotNode[], redact: (text: string) => string): WebSnapshotNode[] {
  return nodes.map((node) => ({
    ...node,
    label: redact(node.label),
    ...(node.identifier !== undefined ? { identifier: redact(node.identifier) } : {}),
    ...(node.value !== undefined ? { value: redact(node.value) } : {}),
  }));
}

/**
 * Multi-viewport headless Playwright web capture engine.
 * Builds and serves the web app ONCE on 127.0.0.1 loopback, reuses one headless browser per engine,
 * and captures all configured viewports × color schemes in isolated `BrowserContext`s,
 * exporting a validated Explore `CaptureBundle` + `ExploreMap` + `execution.json` per viewport target.
 */
export async function runWebCapture(options: WebCaptureOptions): Promise<WebCaptureResult> {
  const startedAt = Date.now();
  if (!/^[a-f0-9]{40}$/.test(options.commit)) {
    throw new CiError({
      code: "CAPTURE_COMMIT_INVALID",
      stage: "preflight",
      message: "commit must be a 40-character lowercase Git SHA.",
      nextAction: "Pass the full 40-character lowercase commit SHA to runWebCapture.",
    });
  }

  const projectDir = await realpath(resolve(options.project));
  const viewportTargets = options.viewportTargets ?? webViewportTargets(options.config);
  if (viewportTargets.length === 0) {
    throw new CiError({
      code: "CONFIG_INVALID",
      stage: "preflight",
      message: "At least one web viewport target must be configured.",
      nextAction: "Configure web.viewports or use the default mobile/tablet/desktop viewports.",
    });
  }

  const { animationTimeMs, readySelector, webgpu } = options.config.web ?? {};
  const readinessSeconds = options.config.capture.readinessSeconds ?? defaultReadinessSeconds("web");
  if (webgpu && viewportTargets.some(target => target.browser !== "chromium")) {
    throw new CiError({ code: "CONFIG_INVALID", stage: "configuration", message: "web.webgpu requires Chromium.",
      nextAction: "Use Chromium for every web target or remove web.webgpu." });
  }
  const schemes = resolveColorSchemesForWeb(options.config, options.colorSchemes);
  const remaining = new Map(viewportTargets.map(target => {
    const reused = options.baselines?.get(target.id)?.bundle.images;
    return [target.id, options.surfaces.filter(surface => !reused || !Object.hasOwn(reused, surface.id))] as const;
  }));
  const active = [...remaining.values()].some(surfaces => surfaces.length > 0);
  const side = options.side ?? "head";
  const environment = options.environment ?? process.env;
  const samplesPerSurface = Math.max(1, Math.floor(options.samplesPerSurface ?? DEFAULT_SAMPLES_PER_SURFACE));
  const fullPage = options.config.web?.fullPage ?? true;
  const appName = options.name?.trim() || options.config.app.name?.trim() || basename(projectDir) || "Web App";
  const buildId = options.buildId?.trim() || `web:${options.commit.slice(0, 12)}`;
  const projectId = options.projectId?.trim() || `web:${slug(appName)}`;
  const profile = options.config.app.easProfile?.trim() || "web";
  const bundleId = options.config.app.bundleId?.trim() || "web.local";
  const say = options.progress ?? silentProgress;

  const selectedIds = options.surfaces.map((surface) => surface.id);
  if (new Set(selectedIds).size !== selectedIds.length) {
    throw new CiError({
      code: "CAPTURE_SELECTION_DUPLICATE",
      stage: "preflight",
      message: "Web capture surfaces contain duplicate IDs.",
      nextAction: "Ensure every surface passed to runWebCapture has a unique id.",
    });
  }

  const applicableSetup = active ? filterApplicableSetup(options.config.setup, options.surfaces) : [];
  const explorationInputs = createExplorationInputs({
    ...(applicableSetup.length ? { setup: applicableSetup } : {}),
    environment,
  });
  const setupSecretMap = Object.fromEntries(
    explorationInputs.names.map((name) => [name, environment[name]!]),
  );
  const allSecrets = [...new Set([...environmentSecrets(environment), ...explorationInputs.values])];
  const redact = (text: string) => redactSecrets(explorationInputs.redact(text), allSecrets);

  const timingRecorder = createTimings({
    path: options.timingsPath,
    labels: { side },
    secrets: allSecrets,
  });

  const allRunTargets: RunTarget[] = viewportTargets.map((target) => ({
    id: target.id,
    platform: "web",
    label: target.label,
  }));

  const timings: WebCaptureTimings = {
    totalMs: 0,
    prepareMs: 0,
    browserLaunchMs: 0,
    targets: {},
  };

  const workDir = await mkdtemp(join(tmpdir(), "expo-explore-web-work-"));
  let preparedApp: PreparedWebApp | undefined;
  const browsers = new Map<WebBrowser, Browser>();

  try {
    options.signal?.throwIfAborted();
    // Even an empty selection exports a bundle for each viewport so the report retains its route inventory.
    let origin = options.origin ? new URL(options.origin).origin : undefined;
    if (active && !origin) {
      const prepareStart = Date.now();
      say("building and starting web application");
      preparedApp = await timingRecorder.measure("configuration", () =>
        prepareWebApp({
          project: projectDir,
          ...(options.config.web ? { web: options.config.web } : {}),
          environment,
          workDir,
        }),
      );
      timings.prepareMs = Date.now() - prepareStart;
      origin = preparedApp.origin;
    }

    let iconAttempted = false;
    let appIconPng: Buffer | undefined;

    const results: WebViewportCaptureResult[] = [];

    for (const target of viewportTargets) {
      options.signal?.throwIfAborted();
      const baseline = options.baselines?.get(target.id);
      const surfaces = remaining.get(target.id)!;
      const browserName = target.browser;
      let browser = browsers.get(browserName);
      if (surfaces.length && !browser) {
        const launchStart = Date.now();
        say(`launching headless Playwright ${browserName}`);
        browser = await timingRecorder.measure("session-start", () => launchPlaywrightBrowser(browserName, webgpu));
        browsers.set(browserName, browser);
        timings.browserLaunchMs += Date.now() - launchStart;
      }
      const browserVersion = browser?.version() ?? "not-launched";
      const targetStart = Date.now();
      const targetTimings: WebCaptureTimings["targets"][string] = {
        totalMs: 0,
        schemes: {},
      };
      timings.targets[target.id] = targetTimings;

      const viewportSpec = toViewportSpec(target);
      const orientation: "portrait" | "landscape" =
        viewportSpec.width > viewportSpec.height ? "landscape" : "portrait";
      const execution: WebRuntimeExecution = baseline?.execution ?? {
        provider: "playwright-browser",
        controller: "playwright",
        controllerPackageVersion: PLAYWRIGHT_VERSION,
        platform: "web",
        deviceModel: target.label,
        osVersion: `${browserName} ${browserVersion}`,
        browser: `${browserName}/${browserVersion}`,
        viewport: viewportSpec,
        locale: "en-US",
        orientation,
        colorScheme: schemes[0]!,
        ...(schemes.length > 1 ? { colorSchemes: [...schemes] } : {}),
        sessionLifecycle: "stopped",
      };

      const targetOutDir = resolve(
        options.outputDirectoryForTarget
          ? options.outputDirectoryForTarget(target.id)
          : join(options.outputDirectory, target.id),
      );
      const mapWorkDir = await mkdtemp(join(tmpdir(), `expo-explore-web-map-${target.id}-`));
      const store = new ExploreStore(mapWorkDir);
      const map = newWebExploreMap({
        buildId,
        name: appName,
        commit: options.commit,
        bundleId,
        target: { id: target.id, platform: "web", label: target.label },
        allTargets: allRunTargets,
        execution,
        maxScreens: Math.max(100, options.surfaces.length * schemes.length),
        maxActions: options.config.capture.maxActions,
        maxDurationMinutes: options.config.capture.maxMinutes,
      });

      const passOutcomes: Array<Record<string, CaptureOutcome>> = [];
      const sessionFailures: NonNullable<CaptureBundle["sessionFailures"]> = [];

      try {
        if (baseline) {
          await restoreFrames(map, mapWorkDir, baseline.map, baseline.directory, baseline.bundle.images);
          appIconPng ??= await loadCachedAppIcon(baseline.directory, baseline.bundle.appIcon);
          say(`${target.id}: reused ${baseline.bundle.selectedSurfaceIds.length} route(s) from the web baseline`);
        }
        await store.initialize(map, false);

        for (const [schemeIndex, scheme] of schemes.entries()) {
          options.signal?.throwIfAborted();
          if (!surfaces.length || !browser || !origin) break;
          const isPrimary = schemeIndex === 0;
          const schemeTimings = { setupMs: 0, surfaces: {} as Record<string, number> };
          targetTimings.schemes[scheme] = schemeTimings;
          const schemeOutcomes: Record<string, CaptureOutcome> = {};
          passOutcomes.push(schemeOutcomes);

          say(`${target.id} (${scheme}): capturing ${surfaces.length} surface(s)`);

          let context: BrowserContext | undefined;
          try {
            context = await browser.newContext({
              viewport: { width: target.viewport.width, height: target.viewport.height },
              deviceScaleFactor: target.viewport.deviceScaleFactor ?? 1,
              hasTouch: target.viewport.hasTouch ?? Boolean(target.viewport.isMobile),
              colorScheme: scheme,
              reducedMotion: animationTimeMs === undefined ? "reduce" : "no-preference",
              locale: "en-US",
              timezoneId: "UTC",
              ...(browserName !== "firefox" ? { isMobile: target.viewport.isMobile ?? false } : {}),
            });
            await context.addInitScript("if (typeof globalThis.__name !== 'function') { globalThis.__name = function(fn) { return fn; }; }");
            const page = await context.newPage();

            if (applicableSetup.length > 0) {
              const setupStart = Date.now();
              try {
                await runWebSetupActions(page, origin, applicableSetup, setupSecretMap);
                schemeTimings.setupMs = Date.now() - setupStart;
              } catch (setupError) {
                schemeTimings.setupMs = Date.now() - setupStart;
                const serialized = serializeCiError(
                  toCiError(setupError, {
                    code: "WEB_SETUP_FAILED",
                    stage: "setup",
                    nextAction: "Inspect the web setup actions in .expo-explore/config.yaml and rerun Explore.",
                  }),
                  { secrets: allSecrets },
                );
                if (!isPrimary) sessionFailures.push({ scheme, error: serialized });
                for (const surface of surfaces) {
                  schemeOutcomes[surface.id] = {
                    status: "failed",
                    attempts: 1,
                    landing: "unverified",
                    reason: serialized.message,
                    error: serialized,
                  };
                }
                continue;
              }
            }

            if (animationTimeMs !== undefined) await installAnimationClock(page);
            for (const surface of surfaces) {
              options.signal?.throwIfAborted();
              const surfaceStart = Date.now();
              const { link, missingParams } = resolveSurfaceLink(surface);
              if (missingParams) {
                schemeOutcomes[surface.id] = {
                  status: "missing-params",
                  attempts: 0,
                  landing: "unverified",
                  reason: "Dynamic route parameters could not be resolved from source and config.parameters.",
                };
                schemeTimings.surfaces[surface.id] = Date.now() - surfaceStart;
                continue;
              }

              const targetUrl = new URL(link, origin);
              const pageErrors: string[] = [];
              const onPageError = (err: Error) => {
                pageErrors.push(redact(err.message || String(err)));
              };
              page.on("pageerror", onPageError);

              const tempCaptureDir = await mkdtemp(join(mapWorkDir, ".capture-"));
              try {
                const response = await page.goto(targetUrl.href, {
                  waitUntil: "load",
                  timeout: NAVIGATION_TIMEOUT_MS,
                });
                await waitForPageSettled(page, animationTimeMs !== undefined);

                if (response && response.status() >= 400) {
                  throw new CiError({
                    code: "WEB_HTTP_ERROR",
                    stage: "capture",
                    message: `Route ${link} responded with HTTP ${response.status()}.`,
                    nextAction: "Verify the route path exists in the web build and returns an HTTP 2xx/3xx status.",
                    retryable: response.status() >= 500,
                    details: { status: response.status(), link },
                  });
                }
                assertWebLanding(page, targetUrl);
                if (webgpu) await assertWebGpu(page, webgpu);
                if (readySelector && !pageErrors.length) await waitForWebReady(page, readySelector, readinessSeconds);
                if (animationTimeMs !== undefined && !pageErrors.length) await seekAnimationFrame(page, animationTimeMs);
                if (pageErrors.length > 0) {
                  throw new CiError({
                    code: "WEB_PAGE_ERROR",
                    stage: "capture",
                    message: `Uncaught page error on ${link}: ${pageErrors[0]}`,
                    nextAction: "Fix the runtime JavaScript error on this route and rerun Explore.",
                    details: { link, errorCount: pageErrors.length },
                  });
                }

                assertWebLanding(page, targetUrl);
                const samples: Buffer[] = [];
                for (let sampleIndex = 0; sampleIndex < samplesPerSurface; sampleIndex += 1) {
                  if (sampleIndex > 0) await page.waitForTimeout(BETWEEN_SAMPLE_SETTLE_MS);
                  const shot = await page.screenshot({
                    type: "png",
                    animations: animationTimeMs === undefined ? "disabled" : "allow",
                    fullPage,
                  });
                  assertWebLanding(page, targetUrl);
                  assertDecodedPng(shot, `Web capture screenshot (${target.id} ${surface.id})`);
                  samples.push(shot);
                }
                const selectedPng = selectStableSample(samples);

                const rawSnapshot = await collectWebSnapshot(page, viewportSpec);
                explorationInputs.assertSafeSnapshot(rawSnapshot.nodes);
                const safeSnapshot = {
                  ...rawSnapshot,
                  nodes: redactSnapshotNodes(rawSnapshot.nodes, redact),
                };
                if (JSON.stringify(safeSnapshot.nodes) !== JSON.stringify(rawSnapshot.nodes)) {
                  throw new CiError({
                    code: "CAPTURE_SENSITIVE_INPUT",
                    stage: "capture",
                    message: "A sensitive input is visible on the captured web page.",
                    nextAction: "Submit or clear the sensitive input before capturing this route.",
                  });
                }

                if (!iconAttempted) {
                  iconAttempted = true;
                  const loadedIcon = await loadWebIcon(page, origin, projectDir);
                  if (loadedIcon) {
                    appIconPng = await webIconToBundlePng(browser, loadedIcon);
                  }
                }

                const serializedSnapshot = serializeWebSnapshot(safeSnapshot);
                const screenshotPath = join(tempCaptureDir, "screen.png");
                const accessibilityPath = join(tempCaptureDir, "accessibility.json");
                await writeFile(screenshotPath, selectedPng, { flag: "wx", mode: 0o600 });
                await writeFile(accessibilityPath, serializedSnapshot, { flag: "wx", mode: 0o600 });

                const parsed = parseControllerOutput("playwright", serializedSnapshot);
                const screenId = schemeScreenId(surface.id, isPrimary ? undefined : scheme);
                const title = surface.title?.trim() || surface.pattern || link || surface.id;
                const canonicalRoute = canonicalRouteForSurface(surface, link);

                assertWebLanding(page, targetUrl);
                const transaction = structuredClone(map);
                const recorded = await recordObservation({
                  store,
                  map: transaction,
                  title,
                  screenId,
                  ...(schemes.length > 1 ? { colorScheme: scheme } : {}),
                  route: canonicalRoute,
                  start: transaction.screens.length === 0,
                  depth: 0,
                  screenshotPath,
                  snapshotPath: accessibilityPath,
                  snapshotText: serializedSnapshot,
                  elements: parsed.elements,
                  parseWarnings: parsed.warnings,
                  surfaceScope: "app",
                });
                transaction.frontier = [];
                await store.write(transaction, recorded.preparedArtifacts);
                Object.assign(map, transaction);

                schemeOutcomes[surface.id] = {
                  status: "captured",
                  attempts: 1,
                  landing: "verified",
                  screenshotSha256: sha256Hex(selectedPng),
                };
              } catch (surfaceError) {
                const failure = toCiError(surfaceError, {
                  code: "WEB_ROUTE_CAPTURE_FAILED",
                  stage: "capture",
                  retryable: true,
                  nextAction: "Inspect the web route error and verify the route renders cleanly in headless Playwright.",
                });
                const serialized = serializeCiError(failure, { secrets: allSecrets });
                schemeOutcomes[surface.id] = {
                  status: "failed",
                  attempts: 1,
                  landing: "unverified",
                  reason: serialized.message,
                  error: serialized,
                };
              } finally {
                page.off("pageerror", onPageError);
                await rm(tempCaptureDir, { recursive: true, force: true });
                schemeTimings.surfaces[surface.id] = Date.now() - surfaceStart;
              }
            }
          } finally {
            await context?.close().catch(() => undefined);
          }
        }

        const outcomes = { ...baseline?.bundle.outcomes, ...mergeSchemeOutcomes(passOutcomes, schemes) };
        if (options.sourceNavigation && navigationGraphMatchesScreens(options.sourceNavigation, map)) {
          map.sourceNavigation = structuredClone(options.sourceNavigation);
        }

        const hasUnverifiedSurface =
          selectedIds.some((id) => outcomes[id]?.status !== "captured" || outcomes[id]?.landing !== "verified")
          || Object.values(outcomes).some((outcome) => outcome.status !== "captured" || outcome.landing !== "verified");
        const incomplete =
          hasUnverifiedSurface
          || map.gaps.some((gap) => gap.status === "open")
          || sessionFailures.length > 0
          || map.screens.length === 0;

        map.run.status = incomplete ? "partial" : "complete";
        if (options.surfaces.length === 0) {
          map.run.stopReason = "No source targets require capture.";
        } else if (sessionFailures.length > 0) {
          map.run.stopReason = sessionFailures
            .map((failure) => `The ${failure.scheme} pass failed (${failure.error.code}): ${failure.error.message.replace(/\.+$/, "")}.`)
            .join(" ");
        } else if (incomplete) {
          map.run.stopReason = "Some web targets could not be captured; see bundle outcomes.";
        } else {
          delete map.run.stopReason;
        }
        map.run.completedAt = new Date().toISOString();

        await store.write(map);
        const validationErrors = await validateMap(map, store);
        if (validationErrors.length > 0) {
          throw new Error(`Captured web map failed validation: ${validationErrors.join("; ")}`);
        }

        await mkdir(dirname(targetOutDir), { recursive: true });
        await store.exportTo(targetOutDir, map);

        const selectedSet = new Set(selectedIds);
        const images: CaptureBundle["images"] = {};
        for (const observation of map.observations) {
          const { routeId, scheme: obsScheme } = routeIdOfScreen(observation.screenId);
          const owner = (obsScheme && outcomes[observation.screenId]) || outcomes[routeId];
          if (!selectedSet.has(routeId) || owner?.status !== "captured") continue;
          const artifact = map.artifacts.find((entry) => entry.id === observation.screenshotArtifactId);
          if (!artifact) continue;
          const png = await readFile(join(targetOutDir, artifact.path));
          assertDecodedPng(png, "Exported web capture image");
          const digest = sha256Hex(png);
          const expectedSha256 = obsScheme ? artifact.sha256 : outcomes[routeId]?.screenshotSha256;
          if (digest !== expectedSha256) {
            throw new Error(`Exported web screenshot digest mismatch for ${observation.screenId}`);
          }
          images[observation.screenId] = {
            path: artifact.path,
            sha256: artifact.sha256,
            width: png.readUInt32BE(16),
            height: png.readUInt32BE(20),
            capturedAt: observation.capturedAt,
            sourceCommit: options.commit,
            buildId: baseline?.bundle.images[observation.screenId]?.buildId ?? buildId,
          };
        }

        const storedIcon = appIconPng ? await storeAppIcon(targetOutDir, appIconPng) : undefined;
        const bundle: CaptureBundle = {
          contract: "explore.bundle",
          side,
          gitCommit: options.commit,
          easBuildId: buildId,
          easProjectId: projectId,
          platform: "web",
          completedAt: map.run.completedAt,
          appName,
          controller: "playwright",
          ...(storedIcon ? { appIcon: storedIcon } : {}),
          profile,
          selectedSurfaceIds: [...selectedIds],
          runtimeProfile: {
            deviceModel: execution.deviceModel,
            osVersion: execution.osVersion,
            locale: execution.locale,
            orientation: execution.orientation,
            colorScheme: execution.colorScheme,
            ...(execution.colorSchemes ? { colorSchemes: execution.colorSchemes.join(",") } : {}),
          },
          images,
          outcomes,
          procedure: {
            reset: "none",
            readinessSeconds,
          },
          ...(sessionFailures.length > 0 ? { sessionFailures } : {}),
        };

        assertNoCaptureHealthIssues(
          partitionCaptureHealthIssues(captureHealthIssues(bundle, selectedIds)).integrity,
        );

        await writeFile(join(targetOutDir, "bundle.json"), `${JSON.stringify(bundle, null, 2)}\n`, { flag: "wx" });
        await writeFile(join(targetOutDir, "execution.json"), `${JSON.stringify(execution, null, 2)}\n`, { flag: "wx" });

        targetTimings.totalMs = Date.now() - targetStart;
        results.push({
          target,
          outputDirectory: targetOutDir,
          bundle,
          map,
          execution,
          runStatus: options.surfaces.length === 0 ? "complete" : map.run.status,
        });
      } finally {
        await rm(mapWorkDir, { recursive: true, force: true });
      }
    }

    timings.totalMs = Date.now() - startedAt;
    return {
      targets: results,
      timings,
      browser: viewportTargets[0]!.browser,
      browserVersion: browsers.get(viewportTargets[0]!.browser)?.version() ?? "not-launched",
    };
  } finally {
    await Promise.all([...browsers.values()].map(browser => browser.close().catch(() => undefined)));
    await preparedApp?.dispose().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true });
  }
}
