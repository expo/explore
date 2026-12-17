import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import type { SourceRoute } from "../../contracts/source-route.js";

export type NextAppRouteOptions = {
  entry?: string;
  parameters?: Record<string, Record<string, string>>;
};

const PAGE_FILE = /^page\.(?:tsx|ts|jsx|js|mdx)$/;
const IGNORED_PATH = /(?:^|\/)(?:node_modules|\.next|\.git|dist|build|\.expo-explore|\.screenmap|__tests__|__mocks__)(?:\/|$)|\.(?:test|spec|d)\.[cm]?[jt]sx?$/;
const LAYOUT_EXTENSIONS = ["tsx", "ts", "jsx", "js"] as const;
const INTERCEPTING_SEGMENT = /^(?:\(\.\)|\(\.\.\)|\(\.\.\)\(\.\.\)|\(\.\.\.\))/;
const VALID_PARAM_NAME = /^[A-Za-z0-9_]{1,256}$/;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function nextAppRouteId(identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `nextjs-app-${slug}-${createHash("sha256").update(`nextjs-app:${identity}`).digest("hex").slice(0, 12)}`;
}

function normalizeEntry(entry: string): string {
  return posix.normalize(entry.replaceAll("\\", "/")).replace(/^\.\//, "").replace(/\/$/, "");
}

function isNextAppPage(path: string, appDir: string): boolean {
  if (!path.startsWith(`${appDir}/`) || IGNORED_PATH.test(path)) return false;
  const relative = path.slice(appDir.length + 1);
  const parts = relative.split("/");
  const file = parts.pop();
  if (!file || !PAGE_FILE.test(file)) return false;
  if (parts[0] === "api") return false;
  return !parts.some((segment) => segment.startsWith("_") || segment.startsWith("@") || INTERCEPTING_SEGMENT.test(segment));
}

export function detectNextAppDir(files: ReadonlyMap<string, string>, entry?: string): string | undefined {
  if (entry) {
    const normalized = normalizeEntry(entry);
    return normalized || undefined;
  }
  for (const candidate of ["src/app", "app"]) {
    if ([...files.keys()].some((path) => isNextAppPage(path, candidate))) return candidate;
  }
  return undefined;
}

export function hasNextAppPages(files: ReadonlyMap<string, string>, entry?: string): boolean {
  const appDir = detectNextAppDir(files, entry);
  return appDir !== undefined && [...files.keys()].some((path) => isNextAppPage(path, appDir));
}

function ancestorLayoutFiles(routeFile: string, appDir: string, files: ReadonlyMap<string, string>): string[] {
  const result = new Set<string>([routeFile]);
  let directory = posix.dirname(routeFile);
  while (directory === appDir || directory.startsWith(`${appDir}/`)) {
    for (const kind of ["layout", "template"] as const) {
      const found = LAYOUT_EXTENSIONS.map((ext) => `${directory}/${kind}.${ext}`).find((candidate) => files.has(candidate));
      if (found) result.add(found);
    }
    if (directory === appDir) break;
    const parent = posix.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return [...result].sort(compare);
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
        const parts = value.split("/").filter(Boolean).map(encodeURIComponent);
        resolvedSegments.push(...parts);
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

/** Discover Next.js App Router pages from app/ or src/app/. */
export function discoverNextAppRoutes(
  files: ReadonlyMap<string, string>,
  options: NextAppRouteOptions = {},
): { routes: SourceRoute[]; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const appDir = detectNextAppDir(files, options.entry);
  if (!appDir) return { routes: [], diagnostics: ["No Next.js App Router directory found"] };

  const pageFiles = [...files.keys()].filter((path) => isNextAppPage(path, appDir)).sort(compare);
  const patternCounts = new Map<string, number>();
  const entries = pageFiles.map((routeFile) => {
    const rawSegments = routeFile.slice(appDir.length + 1).split("/").slice(0, -1);
    const publicSegments = rawSegments.filter((segment) => !/^\([^)]+\)$/.test(segment));
    const pattern = publicSegments.length ? `/${publicSegments.join("/")}` : "/";
    patternCounts.set(pattern, (patternCounts.get(pattern) ?? 0) + 1);
    return { routeFile, rawSegments, pattern };
  });

  const routes: SourceRoute[] = [];
  for (const { routeFile, rawSegments, pattern } of entries) {
    if (/\.[jt]sx?$/.test(routeFile)) {
      const ast = ts.createSourceFile(routeFile, files.get(routeFile) ?? "", ts.ScriptTarget.Latest, true);
      if ((ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
        diagnostics.push(`Route source could not be parsed completely: ${routeFile}`);
      }
    }
    const collided = (patternCounts.get(pattern) ?? 0) > 1;
    if (collided) diagnostics.push(`Duplicate Next.js App Router route pattern: ${pattern}`);
    const logicalPath = collided ? (rawSegments.length ? `/${rawSegments.join("/")}` : `/${routeFile}`) : pattern;
    const id = nextAppRouteId(logicalPath);
    const resolved = resolveDynamicPattern(pattern, logicalPath, id, options.parameters, diagnostics);
    routes.push({
      id,
      kind: "screen",
      route: resolved.path,
      routeFile,
      sourceFiles: ancestorLayoutFiles(routeFile, appDir, files),
      variant: "default",
      path: resolved.path,
      ...(resolved.parameters ? { parameters: resolved.parameters } : {}),
      ...(resolved.pathParameters ? { pathParameters: resolved.pathParameters } : {}),
      provider: "nextjs-app",
      logicalPath,
    });
  }

  return {
    routes: routes.sort((a, b) => compare(a.id, b.id)),
    diagnostics: [...new Set(diagnostics)].sort(compare),
  };
}
