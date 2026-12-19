import type { Platform, RunTarget, ViewportSpec } from "../types.js";
import { parseUnattributedSetting, type UnattributedSetting } from "../capture/unattributed.js";
import { parseAppearance, type AppearanceSetting } from "../capture/appearance.js";
import { parseLaunchSetting, type LaunchSetting } from "../capture/launch-capture.js";
import { parseRouteResetSetting, type RouteResetSetting } from "../capture/route-reset.js";
import { readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
import { isAlias, parseDocument, visit } from "yaml";
import { CiError } from "../shared/ci-errors.js";
import { isCredentialQueryKey } from "../contracts/source-validation.js";
import { SOURCE_ROUTE_PROVIDERS, type SourceRouteProvider } from "../contracts/source-route.js";
import { explorationSecretNames } from "./exploration-inputs.js";

export const DEFAULT_EXPLORE_CONFIG_PATH = ".expo-explore/config.yaml";

export type CaptureSetupSelector =
  | { label: string; identifier?: never }
  | { identifier: string; label?: never };

export type CaptureSetupReady = CaptureSetupSelector & { enabled?: boolean };

/** UI operations provide inputs; the source plan still owns the route inventory. */
export type CaptureSetupAction = (
  | { action: "open"; url: string }
  | ({ action: "tap" } & CaptureSetupSelector)
  | ({ action: "fill"; text: string } & CaptureSetupSelector)
  | { action: "type"; text: string }
  | { action: "scroll"; direction: "up" | "down" | "left" | "right" | "top" | "bottom" }
  | { action: "wait"; milliseconds: number }
) & {
  ready?: CaptureSetupReady;
  /** A route named as in the source plan; revisions whose inventory lacks it skip the action. */
  requiresRoute?: string;
};

export type ExploreSetupAction = CaptureSetupAction;

export type ExplorePlatform = Platform;
export const EXPLORE_PLATFORMS: readonly ExplorePlatform[] = ["ios", "android", "web"];
export const DEFAULT_ANDROID_DEVICE = "pixel_7";
export const DEFAULT_WEB_DEVICE = "Web";
export const WEB_BROWSERS = ["chromium", "webkit", "firefox"] as const;
export type WebBrowser = typeof WEB_BROWSERS[number];
export const WEB_FRAMEWORKS = ["auto", "static-html", "expo-web", "vite", "nextjs", "react-router", "custom"] as const;
export type WebFramework = typeof WEB_FRAMEWORKS[number];

export type WebViewportConfig = ViewportSpec & {
  hasTouch?: boolean;
  label?: string;
};

/** Default responsive viewports captured together in one headless Playwright web run. */
export const DEFAULT_WEB_VIEWPORTS: Record<string, WebViewportConfig> = {
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true, label: "Mobile (390×844)" },
  tablet: { width: 768, height: 1024, deviceScaleFactor: 2, isMobile: true, hasTouch: true, label: "Tablet (768×1024)" },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false, label: "Desktop (1440×900)" },
};

export type WebConfig = {
  framework?: WebFramework;
  browser?: WebBrowser;
  build?: string;
  start?: string;
  staticDir?: string;
  readyPath?: string;
  /** CSS selector that signals a route has finished rendering. */
  readySelector?: string;
  /** Capture animation time in milliseconds. Zero selects the initial frame. */
  animationTimeMs?: number;
  /** Require a WebGPU adapter in Chromium. Omit to keep the browser defaults. */
  webgpu?: "software" | "hardware";
  routes?: string[];
  viewports?: Record<string, WebViewportConfig>;
  fullPage?: boolean;
  /** Reuse verified default-branch captures in GitHub web reviews. Off unless explicitly enabled. */
  baselineCache?: boolean;
  env?: Record<string, string>;
};

export type NavigationProviderSetting = "auto" | SourceRouteProvider;
export const NAVIGATION_PROVIDERS: readonly NavigationProviderSetting[] = ["auto", ...SOURCE_ROUTE_PROVIDERS];

/**
 * One platform's capture target. `platforms.ios` fields default to the flat `app`/`device` fields;
 * `platforms.android` needs its own package and Expo Build profile (an `android.buildType: apk` profile);
 * `platforms.web` runs headless in Playwright with no native bundleId or Expo Build profile.
 */
/** The poses a foldable device can be captured in (`fold` in agent-device and Argent). */
export const DEVICE_POSES = ["closed", "half-open", "open"] as const;
export type DevicePose = typeof DEVICE_POSES[number];

export type PlatformConfig = { device?: string; bundleId?: string; easProfile?: string; browser?: WebBrowser; viewport?: WebViewportConfig };

/**
 * One named capture target (`targets.<id>`): a platform's device, optionally in a pose, captured as its own report.
 * Several may share a platform, such as a phone and a foldable, or one foldable closed and open.
 */
export type TargetConfig = { platform: ExplorePlatform; device?: string; pose?: DevicePose; bundleId?: string; easProfile?: string; label?: string;
  /** Web target viewport and browser overrides. */
  viewport?: WebViewportConfig; browser?: WebBrowser;
  /** This target's device controller and simulator, over `capture.controller` and `capture.simulator`. */
  controller?: "agent-device" | "argent" | "playwright"; simulator?: "eas" | "local" };

/**
 * A target id names directories, report files, CI artifacts and URL parameters, so it is short and plain. `base` and
 * `head` name a review's own directories.
 */
export const TARGET_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_TARGET_IDS = new Set(["base", "head", "report"]);

export function isTargetId(value: unknown): value is string {
  return typeof value === "string" && TARGET_ID_PATTERN.test(value) && !RESERVED_TARGET_IDS.has(value) && !value.startsWith("install-");
}

/** Source discovery never consumes a user-authored screen inventory. */
export type ExploreConfig = {
  mode: "deterministic" | "agent";
  app: { name?: string; platform: ExplorePlatform; bundleId: string; easProfile: string; scheme?: string };
  navigation: { provider: NavigationProviderSetting; entry?: string };
  /**
   * `pose` folds a foldable (iPhone Duo) before capture: closed lights the outer display, open the inner one.
   * Absent leaves the device as it starts (closed). It applies to the primary platform's device.
   */
  device: { name: string; pose?: DevicePose };
  /** Web capture settings: framework, browser, build/serve commands, and responsive viewports. */
  web?: WebConfig;
  /**
   * Each platform Explore captures, in CI as one matrix job each. Absent: the single platform the
   * flat fields describe. Capture code never reads this map; resolvePlatformConfig flattens it.
   */
  platforms?: Partial<Record<ExplorePlatform, PlatformConfig>>;
  /**
   * Named capture targets, each captured and reported on its own, in this order. Instead of `platforms`, which is the
   * same as one target per platform, named after it. Capture code never reads this map; resolveTargetConfig flattens it.
   */
  targets?: Record<string, TargetConfig>;
  /** Set on a config resolved for one target: the target it captures. */
  target?: RunTarget;
  /** `exclude` names routes, as `requiresRoute` does, that stay in the map but are never captured. */
  exploration: { scope: "changes" | "all"; exclude?: string[] };
  capture: { maxMinutes: number; maxActions: number;
    /**
     * The most Expo Simulators sessions one review may run at once, across its targets and sides; absent:
     * DEFAULT_MAX_SESSIONS (5). Below the number of targets, that many target jobs run at once, one session each.
     */
    maxSessions?: number;
    /**
     * How many minutes a review waits for the default branch's baseline run of its base commit, still capturing when
     * the review starts, before it captures the base itself; 0 never waits. Absent: DEFAULT_BASELINE_WAIT_MINUTES (15).
     */
    baselineWaitMinutes?: number;
    /** Where the route observer is bundled into the app, when the config chooses; captureRepack gives the default. */
    repack?: "eas" | "local"; appearance: AppearanceSetting; launch: LaunchSetting; reset: RouteResetSetting; unattributed: UnattributedSetting; readinessSeconds?: number;
    /** The device controller; absent means agent-device (or playwright on web), so mobile configs keep their cache recipes. */
    controller?: "argent" | "playwright";
    /** Where the app runs: Expo Simulators when absent, or `local`, a simulator Explore creates on this Mac for the run. */
    simulator?: "local" };
  parameters?: Record<string, Record<string, string>>;
  setup?: ExploreSetupAction[];
  agent?: { provider: "openai" | "anthropic"; model: string; instructions?: string };
  /** Hosted previews: Expo Hosting, GitHub Pages, or self-contained static bundle. */
  report?: { preview?: { hosting: "eas" | "github-pages" | "static"; /** `expiresAfter` was set; it no longer applies (see IGNORED_EXPIRY). */ expiresAfterIgnored?: true; owner?: string; project?: string; branch?: string; pathPrefix?: string };
    /** `map`: the PR comment draws a Mermaid map of the changed screens and the screens that lead to them. Off by default. */
    comment?: { map: boolean } };
  /**
   * `trustedAuthors`: GitHub logins (e.g. `devin-ai-integration[bot]`) whose same-repository pull
   * requests the review workflow captures although they lack write access. The workflow reads this
   * from the default branch, so a pull request cannot add its own author.
   */
  ci?: { trustedAuthors?: string[] };
};

/**
 * What `report.preview.expiresAfter` and `--expires-in` say now that Explore sets no expiry: a hosted preview lasts as long
 * as its Expo Hosting deployment. Both are still accepted, so configs and copied workflows keep working.
 */
export const IGNORED_EXPIRY = "no longer applies: a hosted preview lasts as long as its Expo Hosting deployment, which Expo Services deletes after 30 days on Free and 90 on paid plans unless an alias points at it. Delete the deployment (eas deploy:delete) to remove it sooner.";

/** Says once, on stderr (a warning annotation in GitHub Actions), that an expiry setting is ignored. */
export function warnIgnoredExpiry(setting: string, environment: NodeJS.ProcessEnv = process.env): void {
  process.stderr.write(`${environment.GITHUB_ACTIONS === "true" ? "::warning::" : ""}${setting} ${IGNORED_EXPIRY}\n`);
}

const MAX_CONFIG_BYTES = 64 * 1024;
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f]/;
const RESERVED_SCHEMES = new Set(["http", "https", "file", "data", "javascript", "about", "blob"]);

function fail(message: string, field = "config", nextAction?: string): never {
  throw new CiError({
    code: "CONFIG_INVALID", stage: "preflight",
    message: `Invalid ${DEFAULT_EXPLORE_CONFIG_PATH}: ${message}`,
    nextAction: nextAction ?? `Correct ${field} in ${DEFAULT_EXPLORE_CONFIG_PATH} and rerun Explore.`,
    details: { file: DEFAULT_EXPLORE_CONFIG_PATH, field },
  });
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be a mapping`, label);
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown, label: string): Record<string, unknown> {
  return value === undefined ? {} : record(value, label);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label} contains unsupported field ${key}`, `${label}.${key}`,
      `Remove ${label === "config" ? key : `${label}.${key}`} from ${DEFAULT_EXPLORE_CONFIG_PATH}. Use source discovery and the current configuration fields.`);
  }
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string") fail(`${label} must be a string`, label);
  const result = value.trim();
  if (!result || result.length > maximum || UNSAFE_CHARACTERS.test(result)) {
    fail(`${label} must contain 1–${maximum} characters without control characters`, label);
  }
  return result;
}

function optionalText(value: unknown, label: string, maximum: number): string | undefined {
  return value === undefined ? undefined : text(value, label, maximum);
}

function repoPath(value: unknown, label: string): string {
  const result = text(value, label, 256);
  if (isAbsolute(result) || /^[A-Za-z]:/.test(result) || result.includes("\\")
    || result.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    fail(`${label} must be a relative repository path`, label);
  }
  return result;
}

function literal<T extends string>(value: unknown, allowed: readonly T[], label: string, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) fail(`${label} must be one of ${allowed.join(", ")}`, label);
  return value as T;
}

function positiveInteger(value: unknown, label: string, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) fail(`${label} must be a positive integer`, label);
  return value;
}

function boundedInteger(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) fail(`${label} must be a whole number from ${minimum} to ${maximum}`, label);
  return value;
}

function customScheme(value: unknown, label: string): string {
  const result = text(value, label, 128).toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*$/.test(result) || RESERVED_SCHEMES.has(result)) {
    fail(`${label} must be an app custom scheme without ://`, label);
  }
  return result;
}

function setupActions(value: unknown, scheme?: string, allowWebPaths = false): ExploreSetupAction[] {
  if (!Array.isArray(value) || value.length > 100) fail("setup must be an array with at most 100 actions", "setup");
  return value.map((entry, index) => {
    const label = `setup[${index}]`;
    const action = record(entry, label);
    const selector = (value: Record<string, unknown>, label: string): CaptureSetupSelector => {
      if ((value.label === undefined) === (value.identifier === undefined)) fail(`${label} requires exactly one label or identifier`, label);
      return value.label === undefined ? { identifier: text(value.identifier, `${label}.identifier`, 256) }
        : { label: text(value.label, `${label}.label`, 256) };
    };
    let ready: CaptureSetupReady | undefined;
    if (action.ready !== undefined) {
      const condition = record(action.ready, `${label}.ready`);
      exactKeys(condition, ["label", "identifier", "enabled"], `${label}.ready`);
      if (condition.enabled !== undefined && typeof condition.enabled !== "boolean") fail(`${label}.ready.enabled must be a boolean`, `${label}.ready.enabled`);
      ready = { ...selector(condition, `${label}.ready`), ...(condition.enabled === undefined ? {} : { enabled: condition.enabled }) };
    }
    let requiresRoute: string | undefined;
    if (action.requiresRoute !== undefined) {
      requiresRoute = text(action.requiresRoute, `${label}.requiresRoute`, 512);
      if (/\s/.test(requiresRoute)) fail(`${label}.requiresRoute must be a route id, route, logical path, or link path without spaces`, `${label}.requiresRoute`);
    }
    const checkpoint = { ...(ready ? { ready } : {}), ...(requiresRoute ? { requiresRoute } : {}) };
    switch (action.action) {
      case "open": {
        exactKeys(action, ["action", "url", "ready", "requiresRoute"], label);
        const url = text(action.url, `${label}.url`, 2048);
        if (allowWebPaths && url.startsWith("/") && !url.startsWith("//")) {
          return { action: "open", url, ...checkpoint };
        }
        let parsed: URL;
        try { parsed = new URL(url); } catch { return fail(`${label}.url must be an absolute app URL${allowWebPaths ? " or relative web path starting with /" : ""}`, `${label}.url`); }
        const protocol = parsed.protocol.slice(0, -1).toLowerCase();
        customScheme(protocol, `${label}.url`);
        if (parsed.username || parsed.password || scheme !== undefined && protocol !== scheme) {
          fail(`${label}.url must use the app's custom scheme without credentials`, `${label}.url`);
        }
        return { action: "open", url, ...checkpoint };
      }
      case "tap":
        exactKeys(action, ["action", "label", "identifier", "ready", "requiresRoute"], label);
        return { action: "tap", ...selector(action, label), ...checkpoint };
      case "fill":
        exactKeys(action, ["action", "label", "identifier", "text", "ready", "requiresRoute"], label);
        if (typeof action.text === "string") explorationSecretNames(action.text);
        return { action: "fill", ...selector(action, label), text: text(action.text, `${label}.text`, 4096), ...checkpoint };
      case "type":
        exactKeys(action, ["action", "text", "ready", "requiresRoute"], label);
        if (typeof action.text === "string") explorationSecretNames(action.text);
        return { action: "type", text: text(action.text, `${label}.text`, 4096), ...checkpoint };
      case "scroll":
        exactKeys(action, ["action", "direction", "ready", "requiresRoute"], label);
        return { action: "scroll", direction: literal(action.direction, ["up", "down", "left", "right", "top", "bottom"] as const, `${label}.direction`), ...checkpoint };
      case "wait": {
        exactKeys(action, ["action", "milliseconds", "ready", "requiresRoute"], label);
        const milliseconds = positiveInteger(action.milliseconds, `${label}.milliseconds`);
        if (milliseconds > 30_000) fail(`${label}.milliseconds must not exceed 30000`, `${label}.milliseconds`);
        return { action: "wait", milliseconds, ...checkpoint };
      }
      default: return fail(`${label}.action must be one of open, tap, fill, type, scroll, wait`, `${label}.action`);
    }
  });
}

function excludedRoutes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 500) fail("exploration.exclude must be a list of at most 500 routes", "exploration.exclude");
  const routes = value.map((route, index) => text(route, `exploration.exclude[${index}]`, 512));
  if (new Set(routes).size !== routes.length) fail("exploration.exclude lists a route twice", "exploration.exclude");
  return routes;
}

function parameters(value: unknown): Record<string, Record<string, string>> {
  const mapping = record(value, "parameters");
  return Object.fromEntries(Object.keys(mapping).sort().map((route) => {
    text(route, "parameters route key", 512);
    const params = record(mapping[route], `parameters.${route}`);
    return [route, Object.fromEntries(Object.keys(params).sort().map((key) => {
      const label = `parameters.${route} parameter name`;
      text(key, label, 128);
      // Parameters travel in the app link, so a name must work as a link query key.
      if (/\s/.test(key)) fail(`${label} must not contain whitespace`, label);
      if (isCredentialQueryKey(key)) fail(`${label} ${key} is credential-like; app links must not carry credentials`, label);
      return [key, text(params[key], `parameters.${route}.${key}`, 2048)];
    }))];
  }));
}

function viewportConfig(value: unknown, label: string): WebViewportConfig {
  const entry = record(value, label);
  exactKeys(entry, ["width", "height", "deviceScaleFactor", "isMobile", "hasTouch", "label"], label);
  const width = boundedInteger(entry.width, `${label}.width`, 160, 7680);
  const height = boundedInteger(entry.height, `${label}.height`, 160, 7680);
  let deviceScaleFactor: number | undefined;
  if (entry.deviceScaleFactor !== undefined) {
    if (typeof entry.deviceScaleFactor !== "number" || !Number.isFinite(entry.deviceScaleFactor) || entry.deviceScaleFactor <= 0 || entry.deviceScaleFactor > 4) {
      fail(`${label}.deviceScaleFactor must be a number between 0 and 4`, `${label}.deviceScaleFactor`);
    }
    deviceScaleFactor = entry.deviceScaleFactor;
  }
  if (entry.isMobile !== undefined && typeof entry.isMobile !== "boolean") fail(`${label}.isMobile must be a boolean`, `${label}.isMobile`);
  if (entry.hasTouch !== undefined && typeof entry.hasTouch !== "boolean") fail(`${label}.hasTouch must be a boolean`, `${label}.hasTouch`);
  const viewportLabel = optionalText(entry.label, `${label}.label`, 64);
  return {
    width,
    height,
    ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
    ...(entry.isMobile !== undefined ? { isMobile: entry.isMobile } : {}),
    ...(entry.hasTouch !== undefined ? { hasTouch: entry.hasTouch } : {}),
    ...(viewportLabel !== undefined ? { label: viewportLabel } : {}),
  };
}

function webConfig(value: unknown): WebConfig | undefined {
  if (value === undefined) return undefined;
  const input = record(value, "web");
  exactKeys(input, ["framework", "browser", "build", "start", "staticDir", "readyPath", "readySelector", "animationTimeMs",
    "webgpu", "routes", "viewports", "fullPage", "baselineCache", "env"], "web");
  const framework = input.framework === undefined ? undefined : literal(input.framework, WEB_FRAMEWORKS, "web.framework");
  const browser = input.browser === undefined ? undefined : literal(input.browser, WEB_BROWSERS, "web.browser");
  const build = optionalText(input.build, "web.build", 512);
  const start = optionalText(input.start, "web.start", 512);
  const staticDir = input.staticDir === undefined ? undefined
    : (text(input.staticDir, "web.staticDir", 256) === "." ? "." : repoPath(input.staticDir, "web.staticDir"));
  const readyPath = optionalText(input.readyPath, "web.readyPath", 512);
  if (readyPath !== undefined && !readyPath.startsWith("/")) fail("web.readyPath must start with /", "web.readyPath");
  const readySelector = optionalText(input.readySelector, "web.readySelector", 512);
  const animationTimeMs = input.animationTimeMs === undefined ? undefined : boundedInteger(input.animationTimeMs, "web.animationTimeMs", 0, 60_000);
  const webgpu = input.webgpu === undefined ? undefined : literal(input.webgpu, ["software", "hardware"] as const, "web.webgpu");
  let routes: string[] | undefined;
  if (input.routes !== undefined) {
    if (!Array.isArray(input.routes) || input.routes.length > 500) fail("web.routes must be a list of at most 500 routes", "web.routes");
    routes = input.routes.map((route, index) => {
      const value = text(route, `web.routes[${index}]`, 512);
      if (!value.startsWith("/") || value.startsWith("//")) fail(`web.routes[${index}] must start with /`, `web.routes[${index}]`);
      return value;
    });
  }
  let viewports: Record<string, WebViewportConfig> | undefined;
  if (input.viewports !== undefined) {
    const mapping = record(input.viewports, "web.viewports");
    const ids = Object.keys(mapping);
    if (!ids.length || ids.length > 8) fail("web.viewports must define between 1 and 8 viewports", "web.viewports");
    viewports = {};
    for (const id of ids) {
      if (!/^[a-z][a-z0-9-]{0,20}$/.test(id)) fail(`web.viewports.${id} must be lowercase letters, digits, and dashes`, `web.viewports.${id}`);
      viewports[id] = viewportConfig(mapping[id], `web.viewports.${id}`);
    }
  }
  if (input.baselineCache !== undefined && typeof input.baselineCache !== "boolean") fail("web.baselineCache must be a boolean", "web.baselineCache");
  if (input.fullPage !== undefined && typeof input.fullPage !== "boolean") fail("web.fullPage must be a boolean", "web.fullPage");
  let env: Record<string, string> | undefined;
  if (input.env !== undefined) {
    const mapping = record(input.env, "web.env");
    env = {};
    for (const key of Object.keys(mapping).sort()) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) fail(`web.env.${key} is not a valid environment variable name`, `web.env.${key}`);
      if (/(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)/i.test(key)) {
        fail(`web.env.${key} looks like a secret; pass secrets via environment variables instead of config.yaml`, `web.env.${key}`);
      }
      env[key] = text(mapping[key], `web.env.${key}`, 2048);
    }
  }
  return {
    ...(framework !== undefined ? { framework } : {}),
    ...(browser !== undefined ? { browser } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(start !== undefined ? { start } : {}),
    ...(staticDir !== undefined ? { staticDir } : {}),
    ...(readyPath !== undefined ? { readyPath } : {}),
    ...(readySelector !== undefined ? { readySelector } : {}),
    ...(animationTimeMs !== undefined ? { animationTimeMs } : {}),
    ...(webgpu !== undefined ? { webgpu } : {}),
    ...(routes !== undefined ? { routes } : {}),
    ...(viewports !== undefined ? { viewports } : {}),
    ...(input.baselineCache !== undefined ? { baselineCache: input.baselineCache } : {}),
    ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

/** Validate and normalize plain data; credential validation is a separate execution gate. */
export function validateExploreConfig(value: unknown): ExploreConfig {
  const root = record(value, "config");
  exactKeys(root, ["mode", "app", "navigation", "device", "web", "platforms", "targets", "exploration", "capture", "parameters", "setup", "agent", "report", "ci"], "config");
  const app = record(root.app, "app");
  exactKeys(app, ["name", "platform", "bundleId", "easProfile", "scheme"], "app");
  const platform = literal(app.platform, EXPLORE_PLATFORMS, "app.platform", "ios");
  const isWebPrimary = platform === "web";
  const device = root.device === undefined && isWebPrimary ? { name: DEFAULT_WEB_DEVICE } : record(root.device, "device");
  exactKeys(device, ["name", "pose"], "device");
  const pose = device.pose === undefined ? undefined : literal(device.pose, DEVICE_POSES, "device.pose", "closed");
  const navigation = optionalRecord(root.navigation, "navigation");
  exactKeys(navigation, ["provider", "entry"], "navigation");
  const exploration = optionalRecord(root.exploration, "exploration");
  exactKeys(exploration, ["scope", "exclude"], "exploration");
  const capture = optionalRecord(root.capture, "capture");
  exactKeys(capture, ["maxMinutes", "maxActions", "maxSessions", "baselineWaitMinutes", "repack", "appearance", "launch", "reset", "unattributed", "readinessSeconds", "controller", "simulator"], "capture");
  const controller = literal(capture.controller, ["agent-device", "argent", "playwright"] as const, "capture.controller", isWebPrimary ? "playwright" : "agent-device");
  const simulator = literal(capture.simulator, ["eas", "local"] as const, "capture.simulator", "eas");
  const mode = literal(root.mode, ["deterministic", "agent"] as const, "mode", "deterministic");
  const name = optionalText(app.name, "app.name", 128);
  const scheme = app.scheme === undefined ? undefined : customScheme(app.scheme, "app.scheme");
  const bundleId = isWebPrimary && app.bundleId === undefined ? "web.local" : applicationId(app.bundleId, "app.bundleId");
  const easProfile = isWebPrimary && app.easProfile === undefined ? "web" : profileName(app.easProfile, "app.easProfile");
  const web = webConfig(root.web);
  const platforms = platformsConfig(root.platforms, platform);
  const targets = targetsConfig(root.targets, platform);
  if (platforms && targets) fail("Use targets or platforms, not both", "targets", "Move each platforms entry into targets, with its platform.");
  const hasWeb = isWebPrimary || Boolean(platforms?.web) || Boolean(targets && Object.values(targets).some(target => target.platform === "web"));
  let agent: ExploreConfig["agent"];
  if (root.agent !== undefined || mode === "agent") {
    const input = record(root.agent, "agent");
    exactKeys(input, ["provider", "model", "instructions"], "agent");
    agent = {
      provider: literal(input.provider, ["openai", "anthropic"] as const, "agent.provider"),
      model: text(input.model, "agent.model", 128),
      ...(input.instructions === undefined ? {} : { instructions: repoPath(input.instructions, "agent.instructions") }),
    };
    if (mode === "agent" && !agent.instructions) fail("agent.instructions is required in agent mode", "agent.instructions",
      "Use the explore-setup skill to write app-specific instructions and set agent.instructions to their repository-relative path.");
  }
  const report = reportConfig(root.report);
  const ci = ciConfig(root.ci);
  const launch = capture.launch === undefined && isWebPrimary ? "off" : parseLaunchSetting(capture.launch, "capture.launch");
  return {
    mode,
    app: {
      ...(name === undefined ? {} : { name }),
      platform, bundleId, easProfile,
      ...(scheme === undefined ? {} : { scheme }),
    },
    navigation: {
      provider: literal(navigation.provider, NAVIGATION_PROVIDERS, "navigation.provider", "auto"),
      ...(navigation.entry === undefined ? {} : { entry: repoPath(navigation.entry, "navigation.entry") }),
    },
    device: { name: device.name === undefined && isWebPrimary ? DEFAULT_WEB_DEVICE : text(device.name, "device.name", 128), ...(pose === undefined ? {} : { pose }) },
    ...(web === undefined ? {} : { web }),
    ...(platforms === undefined ? {} : { platforms }),
    ...(targets === undefined ? {} : { targets }),
    exploration: {
      scope: literal(exploration.scope, ["changes", "all"] as const, "exploration.scope", "changes"),
      ...(exploration.exclude === undefined ? {} : { exclude: excludedRoutes(exploration.exclude) }),
    },
    capture: {
      maxMinutes: positiveInteger(capture.maxMinutes, "capture.maxMinutes", 30),
      maxActions: positiveInteger(capture.maxActions, "capture.maxActions", 500),
      ...(capture.maxSessions === undefined ? {} : { maxSessions: positiveInteger(capture.maxSessions, "capture.maxSessions", 2) }),
      ...(capture.baselineWaitMinutes === undefined ? {} : { baselineWaitMinutes: boundedInteger(capture.baselineWaitMinutes, "capture.baselineWaitMinutes", 0, 60) }),
      ...(capture.repack === undefined ? {} : { repack: literal(capture.repack, ["eas", "local"] as const, "capture.repack") }),
      appearance: parseAppearance(capture.appearance, "capture.appearance"),
      launch,
      reset: parseRouteResetSetting(capture.reset, "capture.reset"),
      unattributed: parseUnattributedSetting(capture.unattributed, "capture.unattributed"),
      ...(capture.readinessSeconds !== undefined ? { readinessSeconds: positiveInteger(capture.readinessSeconds, "capture.readinessSeconds") } : {}),
      ...(controller === "argent" || controller === "playwright" ? { controller } : {}),
      ...(simulator === "local" ? { simulator } : {}),
    },
    ...(root.parameters === undefined ? {} : { parameters: parameters(root.parameters) }),
    ...(root.setup === undefined ? {} : { setup: setupActions(root.setup, scheme, hasWeb) }),
    ...(agent === undefined ? {} : { agent }),
    ...(report === undefined ? {} : { report }),
    ...(ci === undefined ? {} : { ci }),
  };
}

function applicationId(value: unknown, label: string): string {
  const result = text(value, label, 255);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(result) || !result.includes(".")) fail(`${label} must be a reverse-DNS identifier`, label);
  return result;
}

function profileName(value: unknown, label: string): string {
  const result = text(value, label, 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(result)) fail(`${label} must be an eas.json profile name`, label);
  return result;
}

function platformsConfig(value: unknown, primary: ExplorePlatform): ExploreConfig["platforms"] {
  if (value === undefined) return undefined;
  const mapping = record(value, "platforms");
  exactKeys(mapping, EXPLORE_PLATFORMS, "platforms");
  const entries = EXPLORE_PLATFORMS.filter(platform => mapping[platform] !== undefined);
  if (!entries.length) fail("platforms must list ios, android, web, or any combination", "platforms");
  const result: NonNullable<ExploreConfig["platforms"]> = {};
  for (const platform of entries) {
    const label = `platforms.${platform}`;
    const entry = mapping[platform] === null ? {} : record(mapping[platform], label);
    exactKeys(entry, ["device", "bundleId", "easProfile", "browser", "viewport"], label);
    const device = optionalText(entry.device, `${label}.device`, 128);
    const bundleId = entry.bundleId === undefined ? undefined : applicationId(entry.bundleId, `${label}.bundleId`);
    const easProfile = entry.easProfile === undefined ? undefined : profileName(entry.easProfile, `${label}.easProfile`);
    const browser = entry.browser === undefined ? undefined : literal(entry.browser, WEB_BROWSERS, `${label}.browser`);
    const viewport = entry.viewport === undefined ? undefined : viewportConfig(entry.viewport, `${label}.viewport`);
    if (platform !== primary && platform !== "web" && (bundleId === undefined || easProfile === undefined)) {
      fail(`${label} needs bundleId and easProfile`, label,
        `Set ${label}.bundleId to the app's ${platform === "android" ? "android.package" : "ios.bundleIdentifier"} and ${label}.easProfile to an eas.json profile that builds a ${platform === "android" ? "signed APK (android.buildType: apk)" : "simulator app (ios.simulator: true)"}.`);
    }
    result[platform] = {
      ...(device === undefined ? {} : { device }),
      ...(bundleId === undefined ? {} : { bundleId }),
      ...(easProfile === undefined ? {} : { easProfile }),
      ...(browser === undefined ? {} : { browser }),
      ...(viewport === undefined ? {} : { viewport }),
    };
  }
  return result;
}

function targetsConfig(value: unknown, primary: ExplorePlatform): ExploreConfig["targets"] {
  if (value === undefined) return undefined;
  const mapping = record(value, "targets");
  const ids = Object.keys(mapping);
  if (!ids.length) fail("targets must name at least one target", "targets");
  if (ids.length > 8) fail("targets can name at most 8 targets", "targets");
  const result: NonNullable<ExploreConfig["targets"]> = {};
  for (const id of ids) {
    const label = `targets.${id}`;
    if (!isTargetId(id)) fail(`${label}: a target id is lowercase letters, digits and dashes, starts with a letter, and is not base, head or report`, label);
    const entry = record(mapping[id], label);
    exactKeys(entry, ["platform", "device", "pose", "bundleId", "easProfile", "label", "viewport", "browser", "controller", "simulator"], label);
    const platform = literal(entry.platform, EXPLORE_PLATFORMS, `${label}.platform`);
    const device = optionalText(entry.device, `${label}.device`, 128);
    const pose = entry.pose === undefined ? undefined : literal(entry.pose, DEVICE_POSES, `${label}.pose`);
    const bundleId = entry.bundleId === undefined ? undefined : applicationId(entry.bundleId, `${label}.bundleId`);
    const easProfile = entry.easProfile === undefined ? undefined : profileName(entry.easProfile, `${label}.easProfile`);
    const name = optionalText(entry.label, `${label}.label`, 64);
    const viewport = entry.viewport === undefined ? undefined : viewportConfig(entry.viewport, `${label}.viewport`);
    const browser = entry.browser === undefined ? undefined : literal(entry.browser, WEB_BROWSERS, `${label}.browser`);
    const controller = entry.controller === undefined ? undefined : literal(entry.controller, ["agent-device", "argent", "playwright"] as const, `${label}.controller`);
    const simulator = entry.simulator === undefined ? undefined : literal(entry.simulator, ["eas", "local"] as const, `${label}.simulator`);
    if (platform !== primary && platform !== "web" && (bundleId === undefined || easProfile === undefined)) {
      fail(`${label} needs bundleId and easProfile`, label,
        `Set ${label}.bundleId to the app's ${platform === "android" ? "android.package" : "ios.bundleIdentifier"} and ${label}.easProfile to an eas.json profile that builds a ${platform === "android" ? "signed APK (android.buildType: apk)" : "simulator app (ios.simulator: true)"}.`);
    }
    result[id] = { platform, ...(device === undefined ? {} : { device }), ...(pose === undefined ? {} : { pose }), ...(bundleId === undefined ? {} : { bundleId }),
      ...(easProfile === undefined ? {} : { easProfile }), ...(name === undefined ? {} : { label: name }),
      ...(viewport === undefined ? {} : { viewport }), ...(browser === undefined ? {} : { browser }),
      ...(controller === undefined ? {} : { controller }), ...(simulator === undefined ? {} : { simulator }) };
  }
  return result;
}

/** The platforms a configuration captures, iOS first; the flat fields alone describe one. */
export function configPlatforms(config: ExploreConfig): ExplorePlatform[] {
  if (config.targets) return EXPLORE_PLATFORMS.filter(platform => Object.values(config.targets!).some(target => target.platform === platform));
  return config.platforms ? EXPLORE_PLATFORMS.filter(platform => config.platforms![platform] !== undefined) : [config.app.platform];
}

const PLATFORM_LABELS: Record<ExplorePlatform, string> = { ios: "iOS", android: "Android", web: "Web" };

/** Resolved responsive viewport targets captured in one headless Playwright web job. */
export type ResolvedWebViewportTarget = {
  id: string;
  key: string;
  platform: "web";
  label: string;
  viewport: WebViewportConfig;
  browser: WebBrowser;
};

/**
 * Every responsive viewport a web run captures together (mobile, tablet, desktop by default).
 * Each produces its own standard target report (`web-mobile`, `web-tablet`, `web-desktop`) inside one CI job.
 */
export function webViewportTargets(config: ExploreConfig): ResolvedWebViewportTarget[] {
  const browser = config.web?.browser ?? "chromium";
  // Check the effective browser after platforms.web and named targets have applied their overrides.
  if (config.web?.webgpu && browser !== "chromium") {
    fail(`web.webgpu requires Chromium, but ${config.target?.id ?? "web"} uses ${browser}`, "web.webgpu",
      "Set the web target's browser to chromium or remove web.webgpu.");
  }
  const viewports = config.web?.viewports ?? DEFAULT_WEB_VIEWPORTS;
  const entries = Object.entries(viewports);
  const explicitTarget = config.target && config.target.id !== "web" ? config.target : undefined;
  return entries.map(([key, viewport]) => {
    const id = explicitTarget
      ? (entries.length === 1 ? explicitTarget.id : `${explicitTarget.id.slice(0, Math.max(1, 31 - key.length))}-${key}`)
      : `web-${key}`;
    const label = explicitTarget && entries.length === 1
      ? explicitTarget.label
      : (viewport.label ?? `${key[0]!.toUpperCase()}${key.slice(1)} (${viewport.width}×${viewport.height})`);
    return { id, key, platform: "web" as const, label, viewport, browser };
  });
}

/** The web workflow builds each revision once for all named targets and their viewports. */
export function configuredWebViewports(config: ExploreConfig): ResolvedWebViewportTarget[] {
  const targets = configTargets(config).filter(target => target.platform === "web")
    .flatMap(target => webViewportTargets(resolveTargetConfig(config, { target: target.id })));
  if (new Set(targets.map(target => target.id)).size !== targets.length) {
    fail("Web targets expand to duplicate viewport IDs", "targets", "Give each web target a distinct, shorter id.");
  }
  if (targets.length > 8) {
    fail(`Web targets expand to ${targets.length} viewports, but a report supports at most 8`, "targets",
      "Reduce web.viewports or set a single viewport on individual web targets.");
  }
  return targets;
}

/** The targets a configuration captures, in order: its `targets`, else one per platform, named after it. */
export function configTargets(config: ExploreConfig): RunTarget[] {
  if (!config.targets) return configPlatforms(config).map(platform => ({ id: platform, platform, label: PLATFORM_LABELS[platform] }));
  return Object.entries(config.targets).map(([id, target]) => ({ id, platform: target.platform,
    label: target.label ?? (target.platform === "web"
      ? (target.viewport?.label ?? (target.viewport ? `Web (${target.viewport.width}×${target.viewport.height})` : target.device ?? DEFAULT_WEB_DEVICE))
      : `${target.device ?? (target.platform === config.app.platform ? config.device.name : DEFAULT_ANDROID_DEVICE)}${target.pose ? ` (${target.pose})` : ""}`) }));
}

/** The targets with a device pose (foldables): they take the sessions `capture.maxSessions` does not divide evenly. */
export function posedTargets(config: ExploreConfig): string[] {
  return Object.entries(config.targets ?? {}).filter(([, target]) => target.pose).map(([id]) => id);
}

/**
 * The flat configuration capture consumes for one target, with `target` naming it. `--target` names one; `--platform`
 * names the target of that platform, when only one has it; with neither, the config must have a single target.
 */
export function resolveTargetConfig(config: ExploreConfig, selection: { target?: string | undefined; platform?: ExplorePlatform | undefined } = {}): ExploreConfig {
  const targets = configTargets(config);
  if (!config.targets) {
    if (selection.target !== undefined && !targets.some(target => target.id === selection.target)) throw targetNotConfigured(selection.target, targets);
    const resolved = resolvePlatformConfig(config, (selection.target as ExplorePlatform | undefined) ?? selection.platform);
    return { ...resolved, target: targets.find(target => target.platform === resolved.app.platform)! };
  }
  let chosen: RunTarget | undefined;
  if (selection.target !== undefined) {
    chosen = targets.find(target => target.id === selection.target);
    if (!chosen) throw targetNotConfigured(selection.target, targets);
  } else {
    const candidates = selection.platform ? targets.filter(target => target.platform === selection.platform) : targets;
    if (candidates.length !== 1) throw new CiError({ code: candidates.length ? "TARGET_REQUIRED" : "PLATFORM_NOT_CONFIGURED", stage: "preflight",
      message: candidates.length ? `${DEFAULT_EXPLORE_CONFIG_PATH} lists ${candidates.map(target => target.id).join(", ")}; pass --target to select one.`
        : `${DEFAULT_EXPLORE_CONFIG_PATH} has no ${selection.platform} target.`,
      nextAction: "Run expo-explore setup --workflows to install the matrix workflows, which pass --target per job." });
    chosen = candidates[0]!;
  }
  const entry = config.targets[chosen.id]!;
  const primary = entry.platform === config.app.platform;
  const { targets: _targets, platforms: _platforms, ...rest } = config;
  void _targets; void _platforms;
  // A target's own controller and simulator; agent-device and Expo Simulators are the defaults, which leave the config as it was.
  const { controller: _controller, simulator: _simulator, ...capture } = config.capture;
  void _controller; void _simulator;
  const controller = entry.controller ?? (entry.platform === "web" ? "playwright" : config.capture.controller ?? "agent-device");
  const simulator = entry.simulator ?? config.capture.simulator ?? "eas";
  return { ...rest, target: chosen,
    capture: { ...capture, ...(controller === "argent" || controller === "playwright" ? { controller } : {}), ...(simulator === "local" ? { simulator } : {}),
      ...(entry.platform === "web" ? { launch: "off" as const } : {}) },
    app: { ...config.app, platform: entry.platform, bundleId: entry.bundleId ?? (entry.platform === "web" ? "web.local" : config.app.bundleId),
      easProfile: entry.easProfile ?? (entry.platform === "web" ? "web" : config.app.easProfile) },
    ...(entry.platform === "web" ? { web: { ...config.web, ...(entry.browser ? { browser: entry.browser } : {}),
      ...(entry.viewport ? { viewports: { default: entry.viewport } } : {}) } } : {}),
    device: { name: entry.device ?? (entry.platform === "web" ? chosen.label : primary ? config.device.name : DEFAULT_ANDROID_DEVICE),
      // A target's own pose; else the top-level one, which belongs to the primary platform's device.
      ...(entry.pose ? { pose: entry.pose } : primary && !entry.device && config.device.pose ? { pose: config.device.pose } : {}) } };
}

function targetNotConfigured(id: string, targets: RunTarget[]): CiError {
  return new CiError({ code: "TARGET_NOT_CONFIGURED", stage: "preflight", message: `${DEFAULT_EXPLORE_CONFIG_PATH} has no target ${id}.`,
    nextAction: `Capture one of: ${targets.map(target => target.id).join(", ")}.` });
}

/**
 * The flat configuration capture consumes for one platform: `app.platform`, `app.bundleId`,
 * `app.easProfile`, and `device.name` describe that platform; everything else is shared.
 */
export function resolvePlatformConfig(config: ExploreConfig, platform: ExplorePlatform | undefined): ExploreConfig {
  if (config.targets) return resolveTargetConfig(config, { platform });
  const platforms = configPlatforms(config);
  if (platform === undefined) {
    if (platforms.length > 1) throw new CiError({ code: "PLATFORM_REQUIRED", stage: "preflight",
      message: `${DEFAULT_EXPLORE_CONFIG_PATH} lists ${platforms.join(" and ")}; pass --platform to select one.`,
      nextAction: "Run expo-explore setup --workflows to install the matrix workflows, which pass --platform per job." });
    platform = platforms[0]!;
  }
  if (!platforms.includes(platform)) throw new CiError({ code: "PLATFORM_NOT_CONFIGURED", stage: "preflight",
    message: `${DEFAULT_EXPLORE_CONFIG_PATH} does not configure ${platform}.`,
    nextAction: `Add platforms.${platform} to ${DEFAULT_EXPLORE_CONFIG_PATH} or capture one of: ${platforms.join(", ")}.` });
  const entry = config.platforms?.[platform] ?? {};
  const primary = platform === config.app.platform;
  const { platforms: _platforms, ...rest } = config;
  void _platforms;
  return { ...rest,
    app: { ...config.app, platform,
      bundleId: entry.bundleId ?? (platform === "web" ? "web.local" : primary ? config.app.bundleId : fail(`platforms.${platform}.bundleId is required`)),
      easProfile: entry.easProfile ?? (platform === "web" ? "web" : primary ? config.app.easProfile : fail(`platforms.${platform}.easProfile is required`)) },
    ...(platform === "web" ? {
      capture: { ...config.capture, controller: "playwright" as const, launch: "off" as const },
      web: { ...config.web, ...(entry.browser ? { browser: entry.browser } : {}),
        ...(entry.viewport ? { viewports: { default: entry.viewport } } : {}) },
    } : {}),
    device: { name: entry.device ?? (platform === "web" ? DEFAULT_WEB_DEVICE : primary ? config.device.name : platform === "android" ? DEFAULT_ANDROID_DEVICE : config.device.name),
      // A pose belongs to the primary platform's device; the other platform's device starts as it is.
      ...(primary && config.device.pose ? { pose: config.device.pose } : {}) } };
}

/**
 * One run's choices over the reviewed config, from the workflow that started it: a release comparison can capture
 * every screen (`scope: all`). `expiresIn` (`--expires-in`) is accepted from workflows written before Explore stopped
 * setting an expiry, and changes nothing.
 */
export function withRunOverrides(config: ExploreConfig, overrides: { scope?: string | undefined; expiresIn?: string | undefined; controller?: string | undefined; simulator?: string | undefined; repack?: string | undefined }): ExploreConfig {
  let result = config;
  if (overrides.repack !== undefined) {
    if (overrides.repack !== "eas" && overrides.repack !== "local") fail("--repack must be eas or local", "--repack");
    result = { ...result, capture: { ...result.capture, repack: overrides.repack } };
  }
  if (overrides.controller !== undefined) {
    if (overrides.controller !== "agent-device" && overrides.controller !== "argent" && overrides.controller !== "playwright") {
      fail("--controller must be agent-device, argent, or playwright", "--controller");
    }
    const { controller: _previous, ...capture } = result.capture;
    result = { ...result, capture: { ...capture, ...(overrides.controller === "argent" || overrides.controller === "playwright" ? { controller: overrides.controller } : {}) } };
  }
  if (overrides.simulator !== undefined) {
    if (overrides.simulator !== "eas" && overrides.simulator !== "local") fail("--simulator must be eas or local", "--simulator");
    const { simulator: _previous, ...capture } = result.capture;
    result = { ...result, capture: { ...capture, ...(overrides.simulator === "local" ? { simulator: "local" as const } : {}) } };
  }
  if (overrides.scope !== undefined) {
    if (overrides.scope !== "changes" && overrides.scope !== "all") fail("--scope must be changes or all", "--scope");
    result = { ...result, exploration: { ...result.exploration, scope: overrides.scope } };
  }
  return result;
}

/**
 * Where a capture repacks the app with the route observer: the config's choice, else on this machine when the app runs on
 * a local simulator (which already needs Xcode or the Android SDK), and in a hosted Expo Workflows job otherwise.
 */
export function captureRepack(config: ExploreConfig): "eas" | "local" {
  return config.capture.repack ?? (config.capture.simulator === "local" ? "local" : "eas");
}

/**
 * The targets, in config order, whose captures repack the same app as `selected` on Expo Services: one platform, Expo Build profile and
 * bundle id. Their matrix jobs make one hosted repack per commit between them, led by the first (RepackShare); a target
 * no other one shares an app with gets just itself.
 */
export function hostedRepackPeers(config: ExploreConfig, selected: ExploreConfig, overrides: Parameters<typeof withRunOverrides>[1] = {}): string[] {
  if (selected.app.platform === "web" || captureRepack(selected) !== "eas" || !selected.target) return [];
  const sameApp = (other: ExploreConfig) => other.app.platform === selected.app.platform && other.app.easProfile === selected.app.easProfile
    && other.app.bundleId === selected.app.bundleId && captureRepack(other) === "eas";
  return configTargets(config).filter(target => target.id === selected.target!.id || sameApp(withRunOverrides(resolveTargetConfig(config, { target: target.id }), overrides)))
    .map(target => target.id);
}

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\[bot\])?$/;
export const TRUSTED_AUTHORS_MAX = 20;

function ciConfig(value: unknown): ExploreConfig["ci"] {
  if (value === undefined) return undefined;
  const ci = record(value, "ci");
  exactKeys(ci, ["trustedAuthors"], "ci");
  if (ci.trustedAuthors === undefined) return {};
  return { trustedAuthors: trustedAuthorList(ci.trustedAuthors) };
}

function trustedAuthorList(value: unknown): string[] {
  if (!Array.isArray(value)) fail("ci.trustedAuthors must be a list of GitHub logins", "ci.trustedAuthors");
  if (value.length > TRUSTED_AUTHORS_MAX) {
    fail(`ci.trustedAuthors lists at most ${TRUSTED_AUTHORS_MAX} logins`, "ci.trustedAuthors");
  }
  const trustedAuthors = value.map((entry, index) => {
    const login = text(entry, `ci.trustedAuthors[${index}]`, 64);
    if (!GITHUB_LOGIN.test(login)) {
      fail(`ci.trustedAuthors[${index}] must be a GitHub login such as devin-ai-integration[bot]`, `ci.trustedAuthors[${index}]`);
    }
    return login;
  });
  if (new Set(trustedAuthors.map(login => login.toLowerCase())).size !== trustedAuthors.length) {
    fail("ci.trustedAuthors lists a login twice", "ci.trustedAuthors");
  }
  return trustedAuthors;
}

function reportConfig(value: unknown): ExploreConfig["report"] {
  if (value === undefined) return undefined;
  const report = record(value, "report");
  exactKeys(report, ["preview", "comment"], "report");
  const comment = commentConfig(report.comment);
  const preview = previewConfig(report.preview);
  return { ...(preview ? { preview } : {}), ...(comment ? { comment } : {}) };
}

function commentConfig(value: unknown): NonNullable<ExploreConfig["report"]>["comment"] {
  if (value === undefined) return undefined;
  const comment = record(value, "report.comment");
  exactKeys(comment, ["map"], "report.comment");
  if (typeof comment.map !== "boolean") fail("report.comment.map must be true or false", "report.comment.map");
  return { map: comment.map };
}

function previewConfig(value: unknown): NonNullable<ExploreConfig["report"]>["preview"] {
  if (value === undefined) return undefined;
  const preview = record(value, "report.preview");
  exactKeys(preview, ["hosting", "expiresAfter", "owner", "project", "branch", "pathPrefix"], "report.preview");
  const hosting = literal(preview.hosting, ["eas", "github-pages", "static"] as const, "report.preview.hosting");
  const owner = optionalText(preview.owner, "report.preview.owner", 64);
  if (owner !== undefined && !/^[a-z0-9][a-z0-9_-]*$/.test(owner)) {
    fail("report.preview.owner must be an Expo account name, as shown by eas whoami", "report.preview.owner");
  }
  const project = optionalText(preview.project, "report.preview.project", 64);
  if (project !== undefined && !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(project)) {
    fail("report.preview.project must be a lowercase Expo Services project slug", "report.preview.project");
  }
  const branch = optionalText(preview.branch, "report.preview.branch", 64);
  if (branch !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.endsWith(".lock")
    || /^(main|master)$/i.test(branch))) {
    fail("report.preview.branch must be a valid non-default Git branch name (for example gh-pages)", "report.preview.branch");
  }
  const pathPrefix = optionalText(preview.pathPrefix, "report.preview.pathPrefix", 128);
  if (pathPrefix !== undefined && (pathPrefix.startsWith("/") || pathPrefix.includes("..") || !/^[A-Za-z0-9._/-]+$/.test(pathPrefix))) {
    fail("report.preview.pathPrefix must be a safe relative path prefix", "report.preview.pathPrefix");
  }
  return {
    hosting,
    // Accepted from configs written before Explore stopped setting an expiry; the commands that host say it is ignored.
    ...(preview.expiresAfter === undefined ? {} : { expiresAfterIgnored: true as const }),
    ...(owner === undefined ? {} : { owner }),
    ...(project === undefined ? {} : { project }),
    ...(branch === undefined ? {} : { branch }),
    ...(pathPrefix === undefined ? {} : { pathPrefix }),
  };
}

/**
 * ci.trustedAuthors alone, from a config the rest of which may be incomplete or from another release: the review
 * workflow's trust check reads only this list from the default branch, and other keys, under ci: too, are ignored.
 */
export function parseTrustedAuthors(source: string): string[] {
  const value = plainDocument(source);
  const ci = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).ci : undefined;
  const list = ci && typeof ci === "object" && !Array.isArray(ci) ? (ci as Record<string, unknown>).trustedAuthors : undefined;
  return list === undefined ? [] : trustedAuthorList(list);
}

/** Parse YAML as plain data: no anchors, aliases, merge keys, or custom tags. */
export function parseExploreConfig(source: string): ExploreConfig {
  return validateExploreConfig(plainDocument(source));
}

function plainDocument(source: string): unknown {
  if (Buffer.byteLength(source) > MAX_CONFIG_BYTES) fail("file is too large");
  const document = parseDocument(source, { uniqueKeys: true, merge: false, schema: "core" });
  if (document.errors.length > 0) fail(document.errors[0]!.message.split("\n")[0]!);
  visit(document, (_key, node) => {
    if (isAlias(node) || node && typeof node === "object" && "anchor" in node && node.anchor) fail("anchors and aliases are not allowed");
    if (node && typeof node === "object" && "tag" in node && typeof node.tag === "string" && !node.tag.startsWith("tag:yaml.org,2002:")) {
      fail("custom tags are not allowed");
    }
  });
  return document.toJS();
}

/** Credential gate for active agent execution; never call during static planning. */
export function assertExecutionMode(config: ExploreConfig, env: NodeJS.ProcessEnv = process.env): void {
  if (config.mode === "deterministic") return;
  if (!config.agent) fail("agent must be configured when mode is agent", "agent");
  const secret = config.agent.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  if (!env[secret]?.trim()) {
    throw new CiError({
      code: "AGENT_API_KEY_MISSING", stage: "preflight",
      message: `Agent mode requires ${secret}.`,
      nextAction: `Add ${secret} to GitHub Actions secrets and pass it to the Explore job.`,
      details: { provider: config.agent.provider, secretName: secret },
    });
  }
}

function contained(root: string, target: string): boolean {
  return target !== root && target.startsWith(`${root}${sep}`);
}

/** Read one bounded, repository-contained instruction document for both revisions. */
export async function readExploreInstructions(project: string, config: ExploreConfig): Promise<{ text: string; sha256: string } | undefined> {
  if (config.mode !== "agent") return undefined;
  const path = config.agent?.instructions;
  if (!path) fail("agent.instructions is required in agent mode", "agent.instructions");
  const root = await realpath(project);
  const file = await realpath(resolve(root, path));
  if (!contained(root, file)) fail("agent.instructions escapes the project", "agent.instructions");
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) fail("agent.instructions must be a file of at most 64 KiB", "agent.instructions");
  const source = await readFile(file, "utf8");
  if (!source.trim() || source.includes("\0")) fail("agent.instructions must contain nonempty text", "agent.instructions");
  explorationSecretNames(source);
  return { text: source, sha256: createHash("sha256").update(source).digest("hex") };
}

/** Read only inside the project, including the real targets of symbolic links. */
export async function readExploreConfig(project: string, path = DEFAULT_EXPLORE_CONFIG_PATH): Promise<ExploreConfig> {
  const root = resolve(project);
  const target = resolve(root, path);
  if (!contained(root, target)) fail("config path escapes the project", "config path");
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
    if (!contained(realRoot, realTarget)) fail("config path escapes the project through a symbolic link", "config path");
    const info = await stat(realTarget);
    if (!info.isFile()) fail("config path must point to a file", "config path");
    if (info.size > MAX_CONFIG_BYTES) fail("file is too large");
    const config = parseExploreConfig(await readFile(realTarget, "utf8"));
    await readExploreInstructions(realRoot, config);
    return config;
  } catch (error) {
    if (error instanceof CiError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    const missingFile = code === "ENOENT" ? (error as NodeJS.ErrnoException).path : undefined;
    throw new CiError({
      code: "CONFIG_READ_FAILED", stage: "preflight",
      message: missingFile
        ? `${missingFile.endsWith(path) ? `Explore configuration ${path}` : `Referenced file ${missingFile}`} does not exist.`
        : `Cannot read Explore configuration or its referenced instructions: ${code ?? "read failed"}.`,
      nextAction: missingFile?.endsWith(path)
        ? "Run expo-explore setup to create it, or ask your coding agent to set up Explore with the explore-setup skill."
        : `Ensure ${path} and any agent.instructions file exist inside the repository and are readable.`,
      details: { file: path, ...(code === undefined ? {} : { filesystemCode: code }) }, cause: error,
    });
  }
}
