import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import type { SourceRoute } from "../../contracts/source-route.js";

export type NextPagesRouteOptions = {
  entry?: string;
  parameters?: Record<string, Record<string, string>>;
};

const PAGE_EXT = /\.(?:tsx|ts|jsx|js|mdx)$/;
const IGNORED_PATH = /(?:^|\/)(?:node_modules|\.next|\.git|dist|build|\.expo-explore|\.screenmap|__tests__|__mocks__)(?:\/|$)|\.(?:test|spec|d)\.[cm]?[jt]sx?$/;
const RESERVED_ROOT_PAGES = new Set(["_app", "_document", "_error", "404", "500"]);
const SHELL_EXTENSIONS = ["tsx", "ts", "jsx", "js"] as const;
const VALID_PARAM_NAME = /^[A-Za-z0-9_]{1,256}$/;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function nextPagesRouteId(identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `nextjs-pages-${slug}-${createHash("sha256").update(`nextjs-pages:${identity}`).digest("hex").slice(0, 12)}`;
}

function normalizeEntry(entry: string): string {
  return posix.normalize(entry.replaceAll("\\", "/")).replace(/^\.\//, "").replace(/\/$/, "");
}

function isNextPageFile(path: string, pagesDir: string): boolean {
  if (!path.startsWith(`${pagesDir}/`) || !PAGE_EXT.test(path) || IGNORED_PATH.test(path)) return false;
  const relative = path.slice(pagesDir.length + 1);
  const parts = relative.split("/");
  if (parts[0] === "api") return false;
  const file = parts[parts.length - 1]!;
  const stem = file.replace(PAGE_EXT, "");
  if (parts.length === 1 && RESERVED_ROOT_PAGES.has(stem)) return false;
  if (stem.startsWith("_")) return false;
  if (parts.slice(0, -1).some((segment) => segment.startsWith("_"))) return false;
  return true;
}

export function detectNextPagesDir(files: ReadonlyMap<string, string>, entry?: string): string | undefined {
  if (entry) {
    const normalized = normalizeEntry(entry);
    return normalized || undefined;
  }
  for (const candidate of ["src/pages", "pages"]) {
    if ([...files.keys()].some((path) => isNextPageFile(path, candidate))) return candidate;
  }
  return undefined;
}

export function hasNextPages(files: ReadonlyMap<string, string>, entry?: string): boolean {
  const pagesDir = detectNextPagesDir(files, entry);
  return pagesDir !== undefined && [...files.keys()].some((path) => isNextPageFile(path, pagesDir));
}

function shellFiles(pagesDir: string, files: ReadonlyMap<string, string>): string[] {
  const found: string[] = [];
  for (const name of ["_app", "_document"] as const) {
    const file = SHELL_EXTENSIONS.map((ext) => `${pagesDir}/${name}.${ext}`).find((candidate) => files.has(candidate));
    if (file) found.push(file);
  }
  return found;
}

function resolveDynamicPattern(
  pattern: string,
  logicalPath: string,
  id: string,
  allParameters: Record<string, Record<string, string>> | undefined,
  diagnostics: string[],
): {
  path: string;
  parameters?: Record<string, string>;
  pathParameters?: Record<string, "required" | "optional">;
} {
  const configured = allParameters?.[id] ?? allParameters?.[pattern] ?? allParameters?.[logicalPath];
  const pathParameters: Record<string, "required" | "optional"> = {};
  const segmentNames = new Set<string>();
  const resolvedSegments: string[] = [];

  for (const segment of pattern.split("/").filter(Boolean)) {
    const optionalCatchAll = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(segment);
    if (optionalCatchAll) {
      const name = optionalCatchAll[1]!;
      segmentNames.add(name);
      if (VALID_PARAM_NAME.test(name)) pathParameters[name] = "optional";
      const value = configured?.[name];
      if (value !== undefined && value !== "") {
        resolvedSegments.push(...value.split("/").filter(Boolean).map(encodeURIComponent));
      }
      continue;
    }
    const catchAll = /^\[\.\.\.([^\]]+)\]$/.exec(segment);
    if (catchAll) {
      const name = catchAll[1]!;
      segmentNames.add(name);
      if (VALID_PARAM_NAME.test(name)) pathParameters[name] = "required";
      const value = configured?.[name];
      if (value === undefined || value === "") {
        diagnostics.push(`Route requires parameter ${name}: ${logicalPath}`);
        resolvedSegments.push(segment);
      } else {
        const parts = value.split("/").filter(Boolean).map(encodeURIComponent);
        if (parts.length === 0) {
          diagnostics.push(`Route requires parameter ${name}: ${logicalPath}`);
          resolvedSegments.push(segment);
        } else {
          resolvedSegments.push(...parts);
        }
      }
      continue;
    }
    const dynamic = /^\[([^\]]+)\]$/.exec(segment);
    if (dynamic) {
      const name = dynamic[1]!;
      segmentNames.add(name);
      if (VALID_PARAM_NAME.test(name)) pathParameters[name] = "required";
      const value = configured?.[name];
      if (value === undefined || value === "") {
        diagnostics.push(`Route requires parameter ${name}: ${logicalPath}`);
        resolvedSegments.push(segment);
      } else {
        resolvedSegments.push(encodeURIComponent(value));
      }
      continue;
    }
    resolvedSegments.push(segment);
  }

  const pathname = resolvedSegments.length ? `/${resolvedSegments.join("/")}` : "/";
  const query = Object.entries(configured ?? {})
    .filter(([name]) => !segmentNames.has(name))
    .sort(([a], [b]) => compare(a, b))
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
  const path = query ? `${pathname}?${query}` : pathname;
  const sortedPathParams = Object.keys(pathParameters).length
    ? Object.fromEntries(Object.entries(pathParameters).sort(([a], [b]) => compare(a, b)))
    : undefined;
  const sortedConfigured = configured
    ? Object.fromEntries(Object.entries(configured).sort(([a], [b]) => compare(a, b)))
    : undefined;

  return {
    path,
    ...(sortedConfigured ? { parameters: sortedConfigured } : {}),
    ...(sortedPathParams ? { pathParameters: sortedPathParams } : {}),
  };
}

/** Discover Next.js Pages Router routes from pages/ or src/pages/. */
export function discoverNextPagesRoutes(
  files: ReadonlyMap<string, string>,
  options: NextPagesRouteOptions = {},
): { routes: SourceRoute[]; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const pagesDir = detectNextPagesDir(files, options.entry);
  if (!pagesDir) return { routes: [], diagnostics: ["No Next.js Pages Router directory found"] };

  const sharedShell = shellFiles(pagesDir, files);
  const pageFiles = [...files.keys()].filter((path) => isNextPageFile(path, pagesDir)).sort(compare);
  const seenPatterns = new Map<string, string>();
  const routes: SourceRoute[] = [];

  for (const routeFile of pageFiles) {
    if (/\.[jt]sx?$/.test(routeFile)) {
      const ast = ts.createSourceFile(routeFile, files.get(routeFile) ?? "", ts.ScriptTarget.Latest, true);
      if ((ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
        diagnostics.push(`Route source could not be parsed completely: ${routeFile}`);
      }
    }
    const relative = routeFile.slice(pagesDir.length + 1).replace(PAGE_EXT, "");
    const segments = relative.split("/");
    if (segments[segments.length - 1] === "index") segments.pop();
    const pattern = segments.length ? `/${segments.join("/")}` : "/";
    if (seenPatterns.has(pattern)) {
      diagnostics.push(`Duplicate Next.js Pages Router route pattern: ${pattern}`);
      continue;
    }
    seenPatterns.set(pattern, routeFile);

    const logicalPath = pattern;
    const id = nextPagesRouteId(logicalPath);
    const resolved = resolveDynamicPattern(pattern, logicalPath, id, options.parameters, diagnostics);
    const sourceFiles = [...new Set([routeFile, ...sharedShell])].sort(compare);
    routes.push({
      id,
      kind: "screen",
      route: resolved.path,
      routeFile,
      sourceFiles,
      variant: "default",
      path: resolved.path,
      ...(resolved.parameters ? { parameters: resolved.parameters } : {}),
      ...(resolved.pathParameters ? { pathParameters: resolved.pathParameters } : {}),
      provider: "nextjs-pages",
      logicalPath,
    });
  }

  return {
    routes: routes.sort((a, b) => compare(a.id, b.id)),
    diagnostics: [...new Set(diagnostics)].sort(compare),
  };
}
