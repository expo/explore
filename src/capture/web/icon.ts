import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { Browser, Page } from "playwright-core";
import { APP_ICON_SOURCE_LIMIT, shrinkAppIcon } from "../app-icon.js";
import { isWithin } from "../fs-safety.js";

export type WebIconExt = ".png" | ".svg" | ".ico";
export type WebIcon = { bytes: Buffer; ext: WebIconExt };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_SIGNATURE = Buffer.from([0x00, 0x00, 0x01, 0x00]);
const ICON_FETCH_TIMEOUT_MS = 3_000;

const LOCAL_ICON_CANDIDATES = [
  "public/favicon.png",
  "public/apple-touch-icon.png",
  "favicon.png",
  "app/icon.png",
  "assets/icon.png",
  "assets/favicon.png",
  "public/favicon.svg",
  "favicon.svg",
  "public/favicon.ico",
  "favicon.ico",
  "app/favicon.ico",
] as const;

const SERVER_ICON_FALLBACKS = [
  "/favicon.png",
  "/apple-touch-icon.png",
  "/favicon.svg",
  "/favicon.ico",
] as const;

function detectIconExt(bytes: Buffer, hint?: string): WebIconExt | undefined {
  if (bytes.length === 0 || bytes.length > APP_ICON_SOURCE_LIMIT) return undefined;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return ".png";
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(ICO_SIGNATURE)) return ".ico";
  const prefix = bytes.subarray(0, 512).toString("utf8").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(prefix)) return ".svg";
  if (hint) {
    const ext = extname(hint.split(/[?#]/, 1)[0] ?? "").toLowerCase();
    if (ext === ".png" || ext === ".svg" || ext === ".ico") {
      // Never mislabel arbitrary HTML/404 text as an icon.
      if (ext === ".svg" && prefix.includes("<svg")) return ".svg";
    }
  }
  return undefined;
}

function decodeDataUriIcon(href: string): WebIcon | undefined {
  const match = /^data:(image\/(?:png|svg\+xml|x-icon|vnd\.microsoft\.icon))(;base64)?,(.*)$/is.exec(href.trim());
  if (!match) return undefined;
  const [, mime = "", isBase64, payload = ""] = match;
  if (payload.length > APP_ICON_SOURCE_LIMIT * 2) return undefined;
  try {
    const bytes = isBase64 ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload), "utf8");
    const ext = detectIconExt(bytes, mime.includes("svg") ? ".svg" : mime.includes("png") ? ".png" : ".ico");
    return ext ? { bytes, ext } : undefined;
  } catch {
    return undefined;
  }
}

async function fetchSameOriginIcon(href: string, baseUrl: string, allowedOrigin: string): Promise<WebIcon | undefined> {
  if (href.startsWith("data:")) return decodeDataUriIcon(href);
  let resolved: URL;
  try {
    resolved = new URL(href, baseUrl);
  } catch {
    return undefined;
  }
  if (resolved.origin !== allowedOrigin || resolved.username || resolved.password) return undefined;
  try {
    const response = await fetch(resolved.href, {
      redirect: "follow",
      signal: AbortSignal.timeout(ICON_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    // Reject redirects that escape the loopback origin.
    if (new URL(response.url).origin !== allowedOrigin) return undefined;
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > APP_ICON_SOURCE_LIMIT) return undefined;
    const bytes = Buffer.from(arrayBuffer);
    const ext = detectIconExt(bytes, resolved.pathname);
    return ext ? { bytes, ext } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract the web app's favicon (`<link rel="icon">`, `/favicon.*`, or local project file).
 * Best-effort: returns `undefined` if no valid icon is present, never failing capture.
 */
export async function loadWebIcon(
  page: Page,
  origin: string,
  projectDir: string,
): Promise<WebIcon | undefined> {
  let allowedOrigin: string;
  try {
    allowedOrigin = new URL(origin).origin;
  } catch {
    return undefined;
  }

  const pageUrl = page.url().startsWith(allowedOrigin) ? page.url() : allowedOrigin;

  const linkCandidates = await page.evaluate((): Array<{ href: string; type: string; rel: string }> => {
    const doc = (globalThis as unknown as {
      document: {
        querySelectorAll: (selector: string) => ArrayLike<{
          getAttribute: (name: string) => string | null;
        }>;
      };
    }).document;
    const links = Array.from(doc.querySelectorAll("link[rel][href]"));
    return links
      .map((el) => ({
        rel: (el.getAttribute("rel") ?? "").toLowerCase(),
        href: (el.getAttribute("href") ?? "").trim(),
        type: (el.getAttribute("type") ?? "").toLowerCase(),
      }))
      .filter((entry) => entry.href && /\bicon\b/.test(entry.rel));
  }).catch(() => []);

  // Prefer PNG icons first because Explore bundles store PNG directly without rasterization.
  const rank = (entry: { href: string; type: string }) => {
    if (entry.type.includes("png") || /\.png(?:[?#]|$)/i.test(entry.href)) return 0;
    if (entry.type.includes("svg") || /\.svg(?:[?#]|$)/i.test(entry.href)) return 1;
    return 2;
  };
  const sortedLinks = [...linkCandidates].sort((a, b) => rank(a) - rank(b));

  for (const link of sortedLinks) {
    const icon = await fetchSameOriginIcon(link.href, pageUrl, allowedOrigin);
    if (icon) return icon;
  }

  for (const fallbackPath of SERVER_ICON_FALLBACKS) {
    const icon = await fetchSameOriginIcon(fallbackPath, allowedOrigin, allowedOrigin);
    if (icon) return icon;
  }

  try {
    const root = await realpath(projectDir);
    for (const candidate of LOCAL_ICON_CANDIDATES) {
      const target = await realpath(resolve(root, candidate)).catch(() => undefined);
      if (!target || !isWithin(root, target) || target === root) continue;
      const info = await lstat(target).catch(() => undefined);
      if (!info?.isFile() || info.size === 0 || info.size > APP_ICON_SOURCE_LIMIT) continue;
      const bytes = await readFile(target).catch(() => undefined);
      if (!bytes) continue;
      const ext = detectIconExt(bytes, candidate);
      if (ext) return { bytes, ext };
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/**
 * Convert a loaded web icon (`.png`, `.svg`, or `.ico`) into a bounded PNG suitable for `storeAppIcon`.
 * Returns `undefined` if conversion fails so capture never fails over a header icon.
 */
export async function webIconToBundlePng(browser: Browser, icon: WebIcon): Promise<Buffer | undefined> {
  if (icon.ext === ".png") {
    try {
      return shrinkAppIcon(icon.bytes);
    } catch {
      return undefined;
    }
  }
  const mime = icon.ext === ".svg" ? "image/svg+xml" : "image/x-icon";
  const dataUri = `data:${mime};base64,${icon.bytes.toString("base64")}`;
  const context = await browser.newContext({
    viewport: { width: 64, height: 64 },
    deviceScaleFactor: 2,
    javaScriptEnabled: false,
  }).catch(() => undefined);
  if (!context) return undefined;
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><html><body style="margin:0;width:64px;height:64px;display:flex;align-items:center;justify-content:center;background:transparent"><img src="${dataUri}" style="max-width:64px;max-height:64px;display:block"/></body></html>`,
      { waitUntil: "load", timeout: 3_000 },
    );
    const png = await page.screenshot({ type: "png", omitBackground: true });
    return shrinkAppIcon(png);
  } catch {
    return undefined;
  } finally {
    await context.close().catch(() => undefined);
  }
}
