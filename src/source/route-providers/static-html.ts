import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { NavigationEdge } from "../../contracts/navigation-graph.js";
import type { SourceRoute } from "../../contracts/source-route.js";

export type StaticHtmlOptions = {
  entry?: string;
};

const HTML_FILE = /\.html?$/i;
const IGNORED_PATH = /(?:^|\/)(?:node_modules|\.next|build|dist|\.git|\.expo-explore|\.screenmap|tests?|__tests__|coverage|fixtures?)(?:\/|$)/;
const EXTERNAL_URL = /^(?:https?:|mailto:|tel:|javascript:|data:|\/\/)/i;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function staticHtmlRouteId(identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `static-html-${slug}-${createHash("sha256").update(`static-html:${identity}`).digest("hex").slice(0, 12)}`;
}

function normalizePath(file: string): string {
  return posix.normalize(file.replaceAll("\\", "/")).replace(/^\.\//, "");
}

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
}

function extractHtmlTitle(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(stripHtmlComments(html));
  if (!match) return undefined;
  const cleaned = decodeHtmlEntities(match[1]!).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function detectStaticBaseDir(htmlFiles: readonly string[], entry?: string): string {
  if (entry) {
    const normalized = normalizePath(entry).replace(/\/$/, "");
    if (!normalized || normalized === ".") return "";
    if (HTML_FILE.test(normalized)) {
      const dir = posix.dirname(normalized);
      return dir === "." ? "" : dir;
    }
    return normalized;
  }
  if (htmlFiles.length > 0 && htmlFiles.every((file) => file.startsWith("public/"))) {
    return "public";
  }
  return "";
}

export function findStaticHtmlFiles(files: ReadonlyMap<string, string>, entry?: string): string[] {
  const allHtml = [...files.keys()]
    .map(normalizePath)
    .filter((file) => HTML_FILE.test(file) && !IGNORED_PATH.test(file))
    .sort(compare);
  if (!entry) return allHtml;
  const baseDir = detectStaticBaseDir(allHtml, entry);
  if (!baseDir) return allHtml;
  return allHtml.filter((file) => file.startsWith(`${baseDir}/`));
}

function encodeRoutePath(relativePath: string): string {
  const segments = relativePath.split("/").filter(Boolean).map((segment) => encodeURIComponent(segment));
  return segments.length ? `/${segments.join("/")}` : "/";
}

function extractAnchorHrefs(html: string): string[] {
  const cleaned = stripHtmlComments(html);
  const hrefs: string[] = [];
  const anchorTag = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of cleaned.matchAll(anchorTag)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (raw) hrefs.push(raw);
  }
  return hrefs;
}

function resolveLinkTarget(
  rawHref: string,
  fromPath: string,
  byPath: ReadonlyMap<string, SourceRoute>,
): SourceRoute | undefined {
  if (!rawHref || rawHref.startsWith("#") || EXTERNAL_URL.test(rawHref)) return undefined;
  const withoutHashOrQuery = rawHref.split(/[?#]/)[0]!;
  if (!withoutHashOrQuery) return undefined;

  let normalized: string;
  if (withoutHashOrQuery.startsWith("/")) {
    normalized = posix.normalize(withoutHashOrQuery);
  } else {
    const baseDir = posix.dirname(fromPath);
    normalized = posix.normalize(posix.join(baseDir, withoutHashOrQuery));
  }
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  if (normalized.includes("..")) return undefined;

  const exact = byPath.get(normalized);
  if (exact) return exact;

  const trimmed = normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized;
  const candidates = trimmed === "/"
    ? ["/index.html", "/index.htm"]
    : [
        trimmed,
        `${trimmed}/index.html`,
        `${trimmed}/index.htm`,
        `${trimmed}.html`,
        `${trimmed}.htm`,
      ];
  for (const candidate of candidates) {
    const matched = byPath.get(candidate);
    if (matched) return matched;
  }
  return undefined;
}

/** Discover plain static HTML/CSS/JS pages without requiring package.json or JS bundlers. */
export function discoverStaticHtmlRoutes(
  files: ReadonlyMap<string, string>,
  options: StaticHtmlOptions = {},
): { routes: SourceRoute[]; edges: NavigationEdge[]; diagnostics: string[] } {
  const normalizedFiles = new Map(
    [...files.entries()].map(([file, source]) => [normalizePath(file), source]),
  );
  const htmlFiles = findStaticHtmlFiles(normalizedFiles, options.entry);
  const baseDir = detectStaticBaseDir(htmlFiles, options.entry);
  const diagnostics: string[] = [];

  if (htmlFiles.length === 0) {
    return { routes: [], edges: [], diagnostics: ["No static HTML files found"] };
  }

  const routes: SourceRoute[] = [];
  const byPath = new Map<string, SourceRoute>();

  for (const routeFile of htmlFiles) {
    const relative = baseDir && routeFile.startsWith(`${baseDir}/`)
      ? routeFile.slice(baseDir.length + 1)
      : routeFile;
    const pattern = encodeRoutePath(relative);
    const id = staticHtmlRouteId(pattern);
    const title = extractHtmlTitle(normalizedFiles.get(routeFile) ?? "");
    const route: SourceRoute = {
      id,
      kind: "screen",
      route: pattern,
      routeFile,
      sourceFiles: [routeFile],
      variant: "default",
      ...(title ? { title } : {}),
      path: pattern,
      provider: "static-html",
      logicalPath: pattern,
    };
    routes.push(route);
    byPath.set(pattern, route);
  }

  const edgeMap = new Map<string, NavigationEdge>();
  for (const route of routes) {
    const html = normalizedFiles.get(route.routeFile) ?? "";
    for (const href of extractAnchorHrefs(html)) {
      const target = resolveLinkTarget(href, route.path!, byPath);
      if (!target || target.id === route.id) continue;
      const edge: NavigationEdge = {
        from: route.id,
        to: target.id,
        kind: "navigate",
        sourceFile: route.routeFile,
        provenance: "source",
      };
      edgeMap.set(JSON.stringify(edge), edge);
    }
  }

  return {
    routes: routes.sort((a, b) => compare(a.id, b.id)),
    edges: [...edgeMap].sort(([a], [b]) => compare(a, b)).map(([, edge]) => edge),
    diagnostics: [...new Set(diagnostics)].sort(compare),
  };
}
