import { posix } from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import type { SourceChange } from "./git-diff.js";
import { validateSourceRoutes, type SourceRoute } from "../contracts/source-route.js";
import { readTsconfigAlias, resolveTsconfigAlias, resolveTsconfigBaseUrl } from "../shared/tsconfig-alias.js";

/** Repository path → file text at one exact commit. Non-source files carry an empty string. */
export type SourceSnapshot = ReadonlyMap<string, string>;

const SNAPSHOT_TEXT_FILE = /\.[cm]?[jt]sx?$|\.(?:json|html?|css|scss|mdx)$/i;
const EXTERNAL_URL = /^(?:https?:|\/\/|data:|mailto:|tel:|javascript:|#)/i;
const HTML_LOCAL_ASSET_EXT = /\.(?:css|scss|[cm]?[jt]sx?)(?:[?#]|$)/i;
const STYLESHEET = /\.(?:css|scss)$/i;
const NEXT_LAYOUT_EXTENSIONS = ["tsx", "ts", "jsx", "js"] as const;

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function readHtmlAttribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i").exec(attrs);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "").trim() : undefined;
}

/** Read every tracked file name at an exact commit, plus the text of source, config, HTML, CSS, and MDX files. */
export function readSourceSnapshot(repository: string, commit: string): SourceSnapshot {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("A full commit SHA is required");
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", repository, ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error("Could not read the exact source snapshot", { cause: result.error });
    return result.stdout;
  };
  const entries = git(["ls-tree", "--full-tree", "-r", "-z", commit]).split("\0").filter(Boolean);
  if (entries.length > 50_000) throw new Error("Source snapshot exceeds 50,000 files");
  const snapshot = new Map<string, string>();
  for (const entry of entries) {
    const match = /^\d{6} (?:blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Could not read a source snapshot tree entry");
    const blob = match[1]!; const path = match[2]!;
    if (/(?:^|\/)(?:node_modules|\.git|\.next)\//.test(path) || /(?:^|\/)surfaces?\.json$/.test(path)) continue;
    snapshot.set(path, SNAPSHOT_TEXT_FILE.test(path) ? git(["show", blob]) : "");
  }
  return snapshot;
}

/** True when any changed path can affect the running app (not docs, tests, scripts, or CI). */
export function hasRuntimeChange(changes: readonly SourceChange[]): boolean {
  return changes.some((change) => {
    const paths = [change.path, ...("previousPath" in change ? [change.previousPath] : [])];
    return paths.some((path) => !/(?:^|\/)surfaces?\.json$/.test(path)
      && !/^(?:\.github\/|docs\/|tests?\/|scripts\/)|(?:\.md$|\.(?:test|spec)\.[jt]sx?$)/.test(path));
  });
}

/** Resolve only bounded, static imports. Unknown resolution expands capture, never narrows it. */
export function surfaceDependencies(routes: readonly SourceRoute[], files: SourceSnapshot, platform: "ios" | "android" | "web" = "ios"): {
  routes: SourceRoute[];
  unresolved: string[];
} {
  routes = validateSourceRoutes(routes);
  const unresolved = new Set<string>();
  const alias = readTsconfigAlias(files.get("tsconfig.json"));
  if (alias.unsupported) unresolved.add("Custom TypeScript module resolution requires conservative capture");
  const cache = new Map<string, string[]>();

  const resolveModule = (importer: string, specifier: string): string | undefined => {
    const clean = specifier.split(/[?#]/)[0]!;
    if (!clean) return undefined;
    if (platform === "web" && clean.startsWith("/") && !clean.startsWith("//") && STYLESHEET.test(clean)) {
      const stylesheet = posix.normalize(clean).slice(1);
      return files.has(stylesheet) ? stylesheet : undefined;
    }
    const base = resolveTsconfigAlias(alias, clean)
      ?? (clean.startsWith(".") ? posix.normalize(posix.join(posix.dirname(importer), clean))
        : resolveTsconfigBaseUrl(alias, clean));
    if (!base) return undefined;
    // Metro tries a platform suffix with every extension before the next suffix, so `Foo.ios.ts` beats `Foo.tsx`.
    const extensions = [`.${platform}`, ...(platform === "web" ? [] : [".native"]), ""]
      .flatMap(suffix => ["tsx", "ts", "jsx", "js"].map(ext => `${suffix}.${ext}`))
      .concat([".mjs", ".cjs", ".json"]);
    const styleExtensions = [".css", ".module.css", ".scss"];
    const withoutJs = /\.[cm]?jsx?$/.test(base) ? base.replace(/\.[cm]?jsx?$/, "") : undefined;
    const candidates = [
      ...extensions.map((ext) => base + ext),
      base,
      ...(withoutJs ? extensions.map((ext) => withoutJs + ext) : []),
      ...styleExtensions.map((ext) => base + ext),
      ...extensions.map((ext) => `${base}/index${ext}`),
    ];
    return candidates.find((candidate) => !/(?:^|\/)surfaces?\.json$/.test(candidate) && files.has(candidate));
  };

  const resolveHtmlAsset = (htmlPath: string, rawRef: string): string | undefined => {
    const trimmed = rawRef.trim();
    if (!trimmed || EXTERNAL_URL.test(trimmed)) return undefined;
    const clean = trimmed.split(/[?#]/)[0]!;
    if (!clean) return undefined;
    const bases: string[] = [];
    if (clean.startsWith("/")) {
      const rootRel = posix.normalize(clean).replace(/^\/+/, "");
      if (rootRel && !rootRel.startsWith("..")) {
        bases.push(rootRel);
        bases.push(`public/${rootRel}`);
      }
    } else {
      const rel = posix.normalize(posix.join(posix.dirname(htmlPath), clean)).replace(/^\.\//, "");
      if (rel && !rel.startsWith("..")) bases.push(rel);
    }
    const exts = [".css", ".scss", ".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"];
    for (const base of bases) {
      if (!/(?:^|\/)surfaces?\.json$/.test(base) && files.has(base)) return base;
      const withoutJs = /\.[cm]?jsx?$/.test(base) ? base.replace(/\.[cm]?jsx?$/, "") : undefined;
      for (const ext of exts) {
        if (files.has(base + ext)) return base + ext;
        if (withoutJs && files.has(withoutJs + ext)) return withoutJs + ext;
      }
    }
    return undefined;
  };

  const resolveCssImport = (cssPath: string, rawRef: string): string | undefined => {
    const trimmed = rawRef.trim();
    if (!trimmed || EXTERNAL_URL.test(trimmed)) return undefined;
    const clean = trimmed.split(/[?#]/)[0]!;
    if (!clean) return undefined;
    const base = clean.startsWith("/")
      ? posix.normalize(clean).replace(/^\/+/, "")
      : posix.normalize(posix.join(posix.dirname(cssPath), clean)).replace(/^\.\//, "");
    if (!base || base.startsWith("..")) return undefined;
    const dir = posix.dirname(base);
    const stem = posix.basename(base);
    const partial = dir === "." ? `_${stem}` : `${dir}/_${stem}`;
    const candidates = [base, `${base}.css`, `${base}.scss`, partial, `${partial}.scss`, `${partial}.css`];
    return candidates.find((candidate) => !/(?:^|\/)surfaces?\.json$/.test(candidate) && files.has(candidate));
  };

  const htmlDependencies = (path: string, entryOnly = false): string[] => {
    const source = files.get(path);
    if (source === undefined) { unresolved.add(`Missing runtime source: ${path}`); return []; }
    const dependencies: string[] = [];
    const cleaned = stripHtmlComments(source);
    for (const match of cleaned.matchAll(/<link\b([^>]*)>/gi)) {
      const attrs = match[1] ?? "";
      const href = readHtmlAttribute(attrs, "href");
      if (!href) continue;
      const rel = (readHtmlAttribute(attrs, "rel") ?? "").toLowerCase();
      // Preloading a route module or its stylesheet doesn't apply its styles globally.
      if (entryOnly && !rel.split(/\s+/).includes("stylesheet")) continue;
      if (rel && !/(?:stylesheet|modulepreload|preload)/.test(rel) && !HTML_LOCAL_ASSET_EXT.test(href)) continue;
      const resolved = resolveHtmlAsset(path, href);
      if (resolved) dependencies.push(resolved);
    }
    for (const match of cleaned.matchAll(/<script\b([^>]*)>/gi)) {
      const attrs = match[1] ?? "";
      const src = readHtmlAttribute(attrs, "src");
      if (!src) continue;
      const resolved = resolveHtmlAsset(path, src);
      if (resolved) dependencies.push(resolved);
    }
    return [...new Set(dependencies)].sort();
  };

  const cssDependencies = (path: string): string[] => {
    const source = files.get(path);
    if (source === undefined) { unresolved.add(`Missing runtime source: ${path}`); return []; }
    const dependencies: string[] = [];
    const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, "");
    const importPattern = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')/gi;
    for (const match of cleaned.matchAll(importPattern)) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "").trim();
      if (!raw || EXTERNAL_URL.test(raw)) continue;
      const resolved = resolveCssImport(path, raw);
      if (resolved) dependencies.push(resolved);
      else if (raw.startsWith(".")) unresolved.add(`Unresolved runtime import: ${path} -> ${raw}`);
    }
    return [...new Set(dependencies)].sort();
  };

  const mdxDependencies = (path: string): string[] => {
    const source = files.get(path);
    if (source === undefined) { unresolved.add(`Missing runtime source: ${path}`); return []; }
    const dependencies: string[] = [];
    for (const match of source.matchAll(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm)) {
      const specifier = match[1]!;
      const resolved = resolveModule(path, specifier);
      if (resolved) dependencies.push(resolved);
    }
    return [...new Set(dependencies)].sort();
  };

  const imports = (path: string): string[] => {
    const cached = cache.get(path);
    if (cached) return cached;
    const dependencies: string[] = [];
    cache.set(path, dependencies);
    if (/\.html?$/i.test(path)) {
      dependencies.push(...htmlDependencies(path));
      return dependencies;
    }
    if (STYLESHEET.test(path)) {
      dependencies.push(...cssDependencies(path));
      return dependencies;
    }
    if (/\.mdx$/i.test(path)) {
      dependencies.push(...mdxDependencies(path));
      return dependencies;
    }
    if (!/\.[cm]?[jt]sx?$/.test(path)) return dependencies;
    const source = files.get(path);
    if (source === undefined) { unresolved.add(`Missing runtime source: ${path}`); return dependencies; }
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    if ((ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
      unresolved.add(`Runtime source could not be parsed completely: ${path}`);
    }
    const add = (node: ts.Expression | undefined) => {
      if (!node || !ts.isStringLiteralLike(node)) {
        unresolved.add(`Dynamic runtime import: ${path}`);
        return;
      }
      const specifier = node.text;
      const resolved = resolveModule(path, specifier);
      if (resolved) dependencies.push(resolved);
      // An alias that matches but finds no file (an .svg, a scale variant) is local code this analysis cannot follow, not a package.
      else if (specifier.startsWith(".") || resolveTsconfigAlias(alias, specifier) !== undefined || specifier.startsWith("@/") || specifier.startsWith("~")) {
        unresolved.add(`Unresolved runtime import: ${path} -> ${specifier}`);
      }
      // Bare npm packages are covered by lockfile/package changes.
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        if (!node.importClause?.isTypeOnly) add(node.moduleSpecifier);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        if (!node.isTypeOnly) add(node.moduleSpecifier);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        add(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    return dependencies;
  };

  // The browser entry can differ from the router declaration. Share its styles and bounded
  // relative computed imports (e.g. `./locales/${locale}.js`), while preserving conservative
  // capture for unbounded dynamic imports without pulling sibling routes from `./router`.
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundedTemplateMatches = (importer: string, node: ts.Expression): string[] | undefined => {
    if (!ts.isTemplateExpression(node)) return undefined;
    const head = node.head.text.split(/[?#]/)[0]!;
    if (!head.startsWith("./") && !head.startsWith("../")) return undefined;
    const lastSlash = head.lastIndexOf("/");
    const rawDir = head.slice(0, lastSlash + 1);
    const filePrefix = head.slice(lastSlash + 1);
    const resolvedDir = posix.normalize(posix.join(posix.dirname(importer), rawDir));
    if (resolvedDir === ".." || resolvedDir.startsWith("../")) return undefined;
    const importerDir = posix.dirname(importer);
    // Require either a deeper subdirectory (e.g. `./locales/`) or a non-empty filename prefix (e.g. `./locale-`).
    const normalizedDir = resolvedDir === "." || resolvedDir === "./" ? "" : `${resolvedDir.replace(/\/+$/, "")}/`;
    const normalizedImporterDir = importerDir === "." || importerDir === "./" ? "" : `${importerDir.replace(/\/+$/, "")}/`;
    if (normalizedDir === normalizedImporterDir && !filePrefix) return undefined;
    const tails = node.templateSpans.map(span => span.literal.text.split(/[?#]/)[0]!);
    const lastTail = tails.at(-1) ?? "";
    const middlePattern = tails.slice(0, -1).map(part => `[^/]+${escapeRegExp(part)}`).join("");
    const suffixPattern = /\.[cm]?jsx?$/i.test(lastTail)
      ? `${escapeRegExp(lastTail.replace(/\.[cm]?jsx?$/i, ""))}\\.[cm]?[jt]sx?`
      : lastTail
        ? escapeRegExp(lastTail)
        : "(?:\\.[cm]?[jt]sx?|\\.json|\\.css|\\.scss)?";
    const pattern = new RegExp(`^${escapeRegExp(normalizedDir + filePrefix)}${middlePattern}[^/]+${suffixPattern}$`, "i");
    return [...files.keys()].filter(candidate => !/(?:^|\/)surfaces?\.json$/.test(candidate) && pattern.test(candidate)).sort();
  };
  const entrySharedDependencies = (path: string): string[] => {
    if (!/\.[cm]?[jt]sx?$/.test(path)) return [];
    const source = files.get(path);
    if (source === undefined) return [];
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const shared: string[] = [];
    const collectStaticStyle = (node: ts.Expression | undefined) => {
      if (!node || !ts.isStringLiteralLike(node)) return;
      const resolved = resolveModule(path, node.text);
      if (resolved && STYLESHEET.test(resolved)) shared.push(resolved);
    };
    const collectDynamic = (node: ts.Expression | undefined) => {
      if (!node) {
        unresolved.add(`Dynamic runtime import: ${path}`);
        return;
      }
      if (ts.isStringLiteralLike(node)) {
        collectStaticStyle(node);
        return;
      }
      const bounded = boundedTemplateMatches(path, node);
      if (bounded !== undefined) shared.push(...bounded);
      else unresolved.add(`Dynamic runtime import: ${path}`);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        if (!node.importClause?.isTypeOnly) collectStaticStyle(node.moduleSpecifier);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        if (!node.isTypeOnly) collectStaticStyle(node.moduleSpecifier);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        collectDynamic(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    return shared;
  };
  const reactRouterShared = new Set<string>();
  if (routes.some(route => route.provider === "react-router")) {
    const assets = ["index.html", "index.htm", "public/index.html", "public/index.htm"]
      .filter(path => files.has(path)).flatMap(path => htmlDependencies(path, true));
    const scripts = assets.filter(path => /\.[cm]?[jt]sx?$/i.test(path));
    if (!scripts.length) {
      for (const path of files.keys()) {
        if (/^(?:src\/)?(?:main|index)\.[cm]?[jt]sx?$/.test(path)) scripts.push(path);
      }
    }
    for (const path of assets) {
      if (STYLESHEET.test(path)) reactRouterShared.add(path);
    }
    for (const path of scripts.flatMap(entrySharedDependencies)) {
      reactRouterShared.add(path);
    }
  }

  return {
    routes: routes.map((surface) => {
      const visited = new Set<string>();
      const pending = [surface.routeFile, ...surface.sourceFiles];
      if (surface.provider === "react-router") pending.push(...reactRouterShared);
      let directory = posix.dirname(surface.routeFile);
      while (directory !== "." && directory !== "/") {
        const suffixes = [`.${platform}`, ...(platform === "web" ? [] : [".native"]), ""].flatMap(suffix => ["tsx", "ts", "jsx", "js"].map(ext => `${suffix}.${ext}`));
        const layout = suffixes.map(suffix => `${directory}/_layout${suffix}`).find(path => files.has(path));
        if (layout) pending.push(layout);
        if (surface.provider === "nextjs-app") {
          for (const kind of ["layout", "template"] as const) {
            const nextLayout = NEXT_LAYOUT_EXTENSIONS.map(ext => `${directory}/${kind}.${ext}`).find(path => files.has(path));
            if (nextLayout) pending.push(nextLayout);
          }
        }
        directory = posix.dirname(directory);
      }
      if (surface.provider === "nextjs-pages") {
        const pagesDir = surface.routeFile.startsWith("src/pages/")
          ? "src/pages"
          : surface.routeFile.startsWith("pages/")
            ? "pages"
            : surface.routeFile.split("/")[0]!;
        for (const kind of ["_app", "_document"] as const) {
          const shell = NEXT_LAYOUT_EXTENSIONS.map(ext => `${pagesDir}/${kind}.${ext}`).find(path => files.has(path));
          if (shell) pending.push(shell);
        }
      }
      while (pending.length) {
        const path = pending.pop()!;
        if (visited.has(path)) continue;
        visited.add(path);
        pending.push(...imports(path));
      }
      return { ...surface, sourceFiles: [...visited].sort() };
    }),
    unresolved: [...unresolved].sort(),
  };
}
