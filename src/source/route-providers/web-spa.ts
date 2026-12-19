import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { SourceRoute } from "../../contracts/source-route.js";

export type WebSpaOptions = {
  entry?: string;
  routes?: readonly string[];
  parameters?: Record<string, Record<string, string>>;
};

const SPA_ENTRY_CANDIDATES = [
  "src/App.tsx",
  "src/App.ts",
  "src/App.jsx",
  "src/App.js",
  "src/main.tsx",
  "src/main.ts",
  "src/main.jsx",
  "src/main.js",
  "src/index.tsx",
  "src/index.ts",
  "src/index.jsx",
  "src/index.js",
  "app/App.tsx",
  "app/App.jsx",
  "index.html",
  "public/index.html",
] as const;

const IGNORED_PATH = /(?:^|\/)(?:node_modules|\.next|\.git|dist|build|\.expo-explore|\.screenmap|__tests__|tests?)(?:\/|$)/;
const VALID_PARAM_NAME = /^[A-Za-z0-9_]{1,256}$/;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function webSpaRouteId(identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `web-spa-${slug}-${createHash("sha256").update(`web-spa:${identity}`).digest("hex").slice(0, 12)}`;
}

function normalizePath(file: string): string {
  return posix.normalize(file.replaceAll("\\", "/")).replace(/^\.\//, "");
}

function detectSpaEntryFiles(files: ReadonlyMap<string, string>, entry?: string): { routeFile: string; sourceFiles: string[] } | undefined {
  const normalizedEntry = entry ? normalizePath(entry) : undefined;
  const companionFiles: string[] = [];
  for (const candidate of SPA_ENTRY_CANDIDATES) {
    if (files.has(candidate)) companionFiles.push(candidate);
  }
  if (normalizedEntry && files.has(normalizedEntry)) {
    return {
      routeFile: normalizedEntry,
      sourceFiles: [...new Set([normalizedEntry, ...companionFiles])].sort(compare),
    };
  }
  if (companionFiles.length > 0) {
    return {
      routeFile: companionFiles[0]!,
      sourceFiles: [...new Set(companionFiles)].sort(compare),
    };
  }
  const fallback = [...files.keys()]
    .filter((file) => !IGNORED_PATH.test(file) && /\.(?:html?|tsx?|jsx?|mjs)$/i.test(file))
    .sort(compare)[0];
  if (fallback) {
    return { routeFile: fallback, sourceFiles: [fallback] };
  }
  if (normalizedEntry) {
    return { routeFile: normalizedEntry, sourceFiles: [normalizedEntry] };
  }
  return undefined;
}

function normalizeRoutePattern(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s\\#]/.test(trimmed)) return undefined;
  const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (prefixed.startsWith("//")) return undefined;
  const [rawPathname, rawQuery] = prefixed.split("?");
  if (prefixed.includes("?") && (rawQuery === undefined || rawQuery === "" || rawQuery.includes("?"))) return undefined;
  const pathname = rawPathname!.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  if (pathname !== "/" && pathname.slice(1).split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    return undefined;
  }
  return rawQuery ? `${pathname}?${rawQuery}` : pathname;
}

function resolveSpaParams(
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
  const [basePattern, existingQuery] = pattern.split("?");
  const configured = allParameters?.[id] ?? allParameters?.[pattern] ?? allParameters?.[logicalPath];
  const pathParameters: Record<string, "required" | "optional"> = {};
  const segmentNames = new Set<string>();
  const resolvedSegments: string[] = [];

  for (const segment of basePattern!.split("/").filter(Boolean)) {
    const colon = /^:([A-Za-z0-9_]+)(\?)?$/.exec(segment);
    if (colon) {
      const name = colon[1]!;
      const optional = Boolean(colon[2]);
      segmentNames.add(name);
      if (VALID_PARAM_NAME.test(name)) pathParameters[name] = optional ? "optional" : "required";
      const value = configured?.[name];
      if (value === undefined || value === "") {
        if (!optional) {
          diagnostics.push(`Route requires parameter ${name}: ${logicalPath}`);
          resolvedSegments.push(`:${name}`);
        }
      } else {
        resolvedSegments.push(encodeURIComponent(value));
      }
      continue;
    }
    const bracket = /^\[(\.\.\.)?([^\]]+)\]$/.exec(segment);
    if (bracket) {
      const catchAll = Boolean(bracket[1]);
      const name = bracket[2]!;
      segmentNames.add(name);
      if (VALID_PARAM_NAME.test(name)) pathParameters[name] = "required";
      const value = configured?.[name];
      if (value === undefined || value === "") {
        diagnostics.push(`Route requires parameter ${name}: ${logicalPath}`);
        resolvedSegments.push(segment);
      } else {
        resolvedSegments.push(
          catchAll ? value.split("/").filter(Boolean).map(encodeURIComponent).join("/") : encodeURIComponent(value),
        );
      }
      continue;
    }
    resolvedSegments.push(segment);
  }

  const pathname = resolvedSegments.length ? `/${resolvedSegments.join("/")}` : "/";
  const extraQuery = Object.entries(configured ?? {})
    .filter(([name]) => !segmentNames.has(name))
    .sort(([a], [b]) => compare(a, b))
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
  const query = [existingQuery, extraQuery].filter(Boolean).join("&");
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

/** Fallback route provider for generic web SPAs using explicit web.routes or index.html. */
export function discoverWebSpaRoutes(
  files: ReadonlyMap<string, string>,
  options: WebSpaOptions = {},
): { routes: SourceRoute[]; diagnostics: string[] } {
  const normalizedFiles = new Map(
    [...files.entries()].map(([file, source]) => [normalizePath(file), source]),
  );
  const diagnostics: string[] = [];
  const entryInfo = detectSpaEntryFiles(normalizedFiles, options.entry);
  const hasExplicitRoutes = Boolean(options.routes && options.routes.length > 0);
  const rawRoutes = hasExplicitRoutes
    ? [...options.routes!]
    : entryInfo
      ? ["/"]
      : [];

  if (rawRoutes.length === 0) {
    return { routes: [], diagnostics: ["No routes or index.html found for web-spa provider"] };
  }

  const routeFile = entryInfo?.routeFile ?? "index.html";
  const sourceFiles = entryInfo?.sourceFiles ?? [routeFile];
  const seen = new Set<string>();
  const routes: SourceRoute[] = [];

  for (const raw of rawRoutes) {
    const pattern = normalizeRoutePattern(raw);
    if (!pattern) {
      diagnostics.push(`Invalid web-spa route pattern: ${raw}`);
      continue;
    }
    if (seen.has(pattern)) continue;
    seen.add(pattern);

    const logicalPath = pattern;
    const id = webSpaRouteId(logicalPath);
    const resolved = resolveSpaParams(pattern, logicalPath, id, options.parameters, diagnostics);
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
      provider: "web-spa",
      logicalPath,
    });
  }

  return {
    routes: routes.sort((a, b) => compare(a.id, b.id)),
    diagnostics: [...new Set(diagnostics)].sort(compare),
  };
}
