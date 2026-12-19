import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import type { SourceRoute } from "../../contracts/source-route.js";
import { readTsconfigAlias, resolveTsconfigAlias, resolveTsconfigBaseUrl } from "../../shared/tsconfig-alias.js";

export type ReactRouterOptions = {
  entry?: string;
  parameters?: Record<string, Record<string, string>>;
};

type Ref = { file: string; node: ts.Node };
type ImportBinding = { module: string; imported: string };
type Module = { ast: ts.SourceFile; imports: Map<string, ImportBinding> };

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const IGNORED_PATH = /(?:^|\/)(?:node_modules|\.next|\.git|dist|build|\.expo-explore|\.screenmap|__tests__|__mocks__|tests?|fixtures?)(?:\/|$)|\.(?:test|spec|d)\.[cm]?[jt]sx?$|^(?:vite|webpack|babel|metro|tailwind|postcss|next|eslint|prettier)\.config\.[cm]?[jt]s$/;
const REACT_ROUTER_PACKAGE = /^react-router(?:-dom)?(?:\/|$)/;
const ROUTER_FACTORIES = new Set(["createBrowserRouter", "createHashRouter", "createMemoryRouter", "useRoutes"]);
const REACT_WRAPPERS = new Set(["Fragment", "StrictMode", "Suspense", "Profiler", "Outlet", "Routes", "BrowserRouter", "HashRouter", "MemoryRouter"]);
const VALID_PARAM_NAME = /^[A-Za-z0-9_]{1,256}$/;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function reactRouterRouteId(identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `react-router-${slug}-${createHash("sha256").update(`react-router:${identity}`).digest("hex").slice(0, 12)}`;
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (/\.tsx$/i.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?ts$/i.test(file)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JSX;
}

function normalizePath(file: string): string {
  return posix.normalize(file.replaceAll("\\", "/")).replace(/^\.\//, "");
}

function joinRoutePath(prefix: string, segment?: string, isIndex?: boolean): string {
  if (isIndex) return prefix || "/";
  if (!segment) return prefix || "/";
  if (segment.startsWith("/")) {
    return segment.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  }
  const base = prefix === "/" ? "" : prefix;
  return `${base}/${segment}`.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

function unwrap(node: ts.Node): ts.Node {
  while (
    ts.isParenthesizedExpression(node)
    || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node)
    || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

export function hasReactRouterDeclarations(files: ReadonlyMap<string, string>, entry?: string): boolean {
  const normalizedEntry = entry ? normalizePath(entry) : undefined;
  const candidates = normalizedEntry && files.has(normalizedEntry)
    ? [[normalizedEntry, files.get(normalizedEntry)!] as const]
    : [...files.entries()].filter(([path]) => SCRIPT_FILE.test(path) && !IGNORED_PATH.test(path));
  return candidates.some(([, source]) => {
    const hasRouterImport = /from\s+["']react-router(?:-dom)?(?:\/[^"']*)?["']/.test(source);
    if (!hasRouterImport) return false;
    return /\b(?:createBrowserRouter|createHashRouter|createMemoryRouter|useRoutes|createRoutesFromElements)\s*\(|<Route\b/.test(source);
  });
}

function resolveReactRouterParams(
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
    const dynamic = /^:([A-Za-z0-9_]+)(\?)?$/.exec(segment);
    if (dynamic) {
      const name = dynamic[1]!;
      const optional = Boolean(dynamic[2]);
      segmentNames.add(name);
      if (VALID_PARAM_NAME.test(name)) {
        pathParameters[name] = optional ? "optional" : "required";
      }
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

/** Discover React Router v6/v7 routes from both JSX <Route> trees and object route configurations. */
export function discoverReactRouterRoutes(
  files: ReadonlyMap<string, string>,
  options: ReactRouterOptions = {},
): { routes: SourceRoute[]; diagnostics: string[] } {
  const diagnostics = new Set<string>();
  const normalizedFiles = new Map(
    [...files.entries()].map(([file, source]) => [normalizePath(file), source]),
  );
  const alias = readTsconfigAlias(normalizedFiles.get("tsconfig.json"));
  const modules = new Map<string, Module>();

  const resolveModule = (importer: string, specifier: string): string | undefined => {
    const cleanSpecifier = specifier.split(/[?#]/)[0]!;
    const base = cleanSpecifier.startsWith("/") && !cleanSpecifier.startsWith("//")
      ? posix.normalize(cleanSpecifier).slice(1) : resolveTsconfigAlias(alias, cleanSpecifier)
      ?? (cleanSpecifier.startsWith(".")
        ? posix.normalize(posix.join(posix.dirname(importer), cleanSpecifier)).replace(/^\.\//, "")
        : resolveTsconfigBaseUrl(alias, cleanSpecifier));
    if (!base || base.startsWith("../")) return undefined;
    const withoutJs = /\.[cm]?jsx?$/.test(base) ? base.replace(/\.[cm]?jsx?$/, "") : base;
    const suffixes = [".web", ""];
    const exts = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs", ".cts", ".cjs"];
    const candidates = [
      base,
      ...suffixes.flatMap((suffix) => exts.map((ext) => `${base}${suffix}${ext}`)),
      ...suffixes.flatMap((suffix) => exts.map((ext) => `${withoutJs}${suffix}${ext}`)),
      ...suffixes.flatMap((suffix) => exts.map((ext) => `${base}/index${suffix}${ext}`)),
    ];
    return candidates.find((candidate) => SCRIPT_FILE.test(candidate) && normalizedFiles.has(candidate));
  };

  const getModule = (file: string): Module | undefined => {
    const cached = modules.get(file);
    if (cached) return cached;
    const source = normalizedFiles.get(file);
    if (source === undefined || !SCRIPT_FILE.test(file)) return undefined;
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
    const mod: Module = { ast, imports: new Map() };
    modules.set(file, mod);
    if ((ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
      diagnostics.add(`React Router source could not be parsed completely: ${file}`);
    }
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
      const clause = statement.importClause;
      if (clause?.name) mod.imports.set(clause.name.text, { module: statement.moduleSpecifier.text, imported: "default" });
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        mod.imports.set(named.name.text, { module: statement.moduleSpecifier.text, imported: "*" });
      } else if (named && ts.isNamedImports(named)) {
        for (const binding of named.elements) {
          if (!binding.isTypeOnly) {
            mod.imports.set(binding.name.text, {
              module: statement.moduleSpecifier.text,
              imported: binding.propertyName?.text ?? binding.name.text,
            });
          }
        }
      }
    }
    return mod;
  };

  const eligible = (file: string): boolean => SCRIPT_FILE.test(file) && !IGNORED_PATH.test(file);

  let sourcePaths = [...normalizedFiles.keys()].filter(eligible).sort(compare);
  if (options.entry) {
    const entry = normalizePath(options.entry);
    if (!normalizedFiles.has(entry)) {
      diagnostics.add(`React Router entry is missing: ${entry}`);
      sourcePaths = [];
    } else {
      const reachable = new Set<string>();
      const walkImports = (file: string): void => {
        if (reachable.has(file)) return;
        reachable.add(file);
        const mod = getModule(file);
        if (!mod) return;
        for (const statement of mod.ast.statements) {
          if (
            (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
            && statement.moduleSpecifier
            && ts.isStringLiteral(statement.moduleSpecifier)
          ) {
            const target = resolveModule(file, statement.moduleSpecifier.text);
            if (target) walkImports(target);
          }
        }
      };
      walkImports(entry);
      sourcePaths = [...reachable].filter(eligible).sort(compare);
    }
  }

  for (const file of sourcePaths) getModule(file);

  const refKey = (ref: Ref): string => `${ref.file}:${ref.node.pos}:${ref.node.end}`;

  const findDeclarationInScope = (scope: ts.Node, name: string): ts.Node | undefined => {
    let found: ts.Node | undefined;
    const visit = (node: ts.Node): void => {
      if (node !== scope && (ts.isFunctionLike(node) || ts.isBlock(node))) {
        if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
        return;
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
        found = node.initializer ?? node;
      }
      if (ts.isClassDeclaration(node) && node.name?.text === name) found = node;
      ts.forEachChild(node, visit);
    };
    visit(scope);
    return found;
  };

  const lookupLocal = (ref: Ref, name: string): Ref | undefined => {
    for (let scope: ts.Node | undefined = ref.node; scope; scope = scope.parent) {
      if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isFunctionLike(scope)) {
        const found = findDeclarationInScope(scope, name);
        if (found) return { file: ref.file, node: found };
      }
    }
    return undefined;
  };

  const resolveExport = (file: string, name: string, seen: Set<string>): Ref | undefined => {
    const marker = `export:${file}:${name}`;
    if (seen.has(marker)) return undefined;
    seen.add(marker);
    const mod = getModule(file);
    if (!mod) return undefined;
    for (const statement of mod.ast.statements) {
      if (name === "default" && ts.isExportAssignment(statement)) {
        return resolveRef({ file, node: statement.expression }, seen);
      }
      if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        const isDefault = ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
        if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && ((isDefault && name === "default") || statement.name?.text === name)) {
          return { file, node: statement };
        }
        if (ts.isVariableStatement(statement)) {
          for (const decl of statement.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
              return resolveRef({ file, node: decl.initializer }, seen);
            }
          }
        }
      }
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const target = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
          ? resolveModule(file, statement.moduleSpecifier.text)
          : file;
        if (!target) continue;
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          const binding = statement.exportClause.elements.find((element) => element.name.text === name);
          if (binding) {
            const origName = binding.propertyName?.text ?? binding.name.text;
            if (target !== file) return resolveExport(target, origName, seen);
            const local = lookupLocal({ file, node: binding }, origName);
            if (local) return resolveRef(local, seen);
            const imported = mod.imports.get(origName);
            const importedFile = imported && resolveModule(file, imported.module);
            if (importedFile && imported) return resolveExport(importedFile, imported.imported, seen);
          }
        } else if (!statement.exportClause && name !== "default") {
          const candidate = resolveExport(target, name, new Set(seen));
          if (candidate) return candidate;
        }
      }
    }
    return undefined;
  };

  const resolveRef = (input: Ref, seen = new Set<string>()): Ref => {
    const ref: Ref = { file: input.file, node: unwrap(input.node) };
    if (seen.size > 60 || seen.has(refKey(ref))) return ref;
    seen.add(refKey(ref));
    if (ts.isIdentifier(ref.node)) {
      const local = lookupLocal(ref, ref.node.text);
      if (local && refKey(local) !== refKey(ref)) return resolveRef(local, seen);
      const imported = getModule(ref.file)?.imports.get(ref.node.text);
      const target = imported && resolveModule(ref.file, imported.module);
      if (imported && target && imported.imported !== "*") {
        return resolveExport(target, imported.imported, seen) ?? { file: target, node: ref.node };
      }
    } else if (ts.isPropertyAccessExpression(ref.node) && ts.isIdentifier(ref.node.expression)) {
      const imported = getModule(ref.file)?.imports.get(ref.node.expression.text);
      const target = imported?.imported === "*" ? resolveModule(ref.file, imported.module) : undefined;
      if (target) return resolveExport(target, ref.node.name.text, seen) ?? { file: target, node: ref.node };
    }
    return ref;
  };

  const readStringLiteral = (input: Ref | undefined, seen = new Set<string>()): string | undefined => {
    if (!input) return undefined;
    const ref = resolveRef(input, seen);
    if (ts.isStringLiteralLike(ref.node)) return ref.node.text;
    if (ts.isBinaryExpression(ref.node) && ref.node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = readStringLiteral({ file: ref.file, node: ref.node.left }, new Set(seen));
      const right = readStringLiteral({ file: ref.file, node: ref.node.right }, new Set(seen));
      if (left !== undefined && right !== undefined) return left + right;
    }
    return undefined;
  };

  const readBooleanLiteral = (input: Ref | undefined): boolean | undefined => {
    if (!input) return undefined;
    const ref = resolveRef(input);
    if (ref.node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (ref.node.kind === ts.SyntaxKind.FalseKeyword) return false;
    return undefined;
  };

  const importedRouterSymbol = (ref: Ref): string | undefined => {
    const node = unwrap(ref.node);
    const mod = getModule(ref.file);
    if (!mod) return undefined;
    if (ts.isIdentifier(node)) {
      const binding = mod.imports.get(node.text);
      if (binding && REACT_ROUTER_PACKAGE.test(binding.module)) return binding.imported;
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const binding = mod.imports.get(node.expression.text);
      if (binding && REACT_ROUTER_PACKAGE.test(binding.module) && binding.imported === "*") return node.name.text;
    }
    return undefined;
  };

  const extractLazyImportFile = (file: string, node: ts.Node): string | undefined => {
    let found: string | undefined;
    const visit = (current: ts.Node): void => {
      if (found) return;
      if (
        ts.isCallExpression(current)
        && current.expression.kind === ts.SyntaxKind.ImportKeyword
        && current.arguments[0]
        && ts.isStringLiteralLike(current.arguments[0])
      ) {
        found = resolveModule(file, current.arguments[0].text);
        return;
      }
      ts.forEachChild(current, visit);
    };
    visit(node);
    return found;
  };

  const resolveIdentifierComponentFile = (file: string, expr: ts.Node): string | undefined => {
    const node = unwrap(expr);
    const mod = getModule(file);
    if (!mod) return undefined;

    if (ts.isIdentifier(node)) {
      if (REACT_WRAPPERS.has(node.text)) return undefined;
      const binding = mod.imports.get(node.text);
      if (binding) {
        if (REACT_ROUTER_PACKAGE.test(binding.module) || binding.module === "react") return undefined;
        return resolveModule(file, binding.module);
      }
      const local = lookupLocal({ file, node }, node.text);
      if (local) {
        const lazyFile = extractLazyImportFile(local.file, local.node);
        if (lazyFile) return lazyFile;
        const resolved = resolveRef(local);
        if (resolved.file !== file) return resolved.file;
      }
      return undefined;
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      if (REACT_WRAPPERS.has(node.name.text)) return undefined;
      const binding = mod.imports.get(node.expression.text);
      if (binding && !REACT_ROUTER_PACKAGE.test(binding.module) && binding.module !== "react") {
        return resolveModule(file, binding.module);
      }
    }

    return undefined;
  };

  const routeExpressions = new Set<ts.Node>();
  const routeModules = new Set<string>();
  const isBindingReference = (node: ts.Node): node is ts.Identifier => {
    if (!ts.isIdentifier(node)) return false;
    const parent = node.parent;
    return !(ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)
      || ts.isJsxAttribute(parent) || ts.isMethodDeclaration(parent)) || parent.name !== node;
  };

  /** Collect imported component files referenced by an element / Component / lazy declaration. */
  const collectComponentFiles = (file: string, node: ts.Node | undefined): string[] => {
    if (!node) return [];
    const unwrapped = unwrap(node);
    const found: string[] = [];
    const addUnique = (target: string | undefined): void => {
      if (target && !found.includes(target)) found.push(target);
    };

    // An inline screen shares its module with the route table. Follow only its
    // references (including local helpers), keeping the declaring file as the leaf.
    const referencedFiles = (): string[] => {
      const leaf = found.at(-1) ?? file;
      routeModules.add(file);
      const seen = new Set<ts.Node>();
      const visit = (current: ts.Node): void => {
        if (seen.has(current) || ts.isTypeNode(current)) return;
        seen.add(current);
        if (ts.isCallExpression(current) && current.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const target = current.arguments[0];
          if (target && ts.isStringLiteralLike(target)) addUnique(resolveModule(file, target.text));
        }
        if (isBindingReference(current)) {
          const binding = getModule(file)?.imports.get(current.text);
          if (binding) addUnique(resolveModule(file, binding.module));
          else {
            const local = lookupLocal({ file, node: current }, current.text);
            if (local) {
              routeExpressions.add(local.node);
              visit(local.node);
            }
          }
        }
        ts.forEachChild(current, visit);
      };
      routeExpressions.add(unwrapped);
      visit(unwrapped);
      return [...found.filter(path => path !== leaf), leaf];
    };

    if (ts.isIdentifier(unwrapped) || ts.isPropertyAccessExpression(unwrapped)) {
      addUnique(resolveIdentifierComponentFile(file, unwrapped));
      return referencedFiles();
    }

    const lazyTarget = extractLazyImportFile(file, unwrapped);
    if (lazyTarget) addUnique(lazyTarget);

    const visitJsx = (current: ts.Node): void => {
      if (ts.isJsxElement(current)) {
        const tag = current.openingElement.tagName;
        if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) {
          addUnique(resolveIdentifierComponentFile(file, tag));
        } else if (ts.isPropertyAccessExpression(tag)) {
          addUnique(resolveIdentifierComponentFile(file, tag));
        }
        for (const child of current.children) visitJsx(child);
        return;
      }
      if (ts.isJsxSelfClosingElement(current)) {
        const tag = current.tagName;
        if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) {
          addUnique(resolveIdentifierComponentFile(file, tag));
        } else if (ts.isPropertyAccessExpression(tag)) {
          addUnique(resolveIdentifierComponentFile(file, tag));
        }
        return;
      }
      if (ts.isJsxFragment(current)) {
        for (const child of current.children) visitJsx(child);
        return;
      }
      if (ts.isJsxExpression(current) && current.expression) {
        visitJsx(current.expression);
        return;
      }
      if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
        visitJsx(current.expression);
      }
    };
    visitJsx(unwrapped);
    return referencedFiles();
  };

  const getObjectProperties = (input: Ref): Map<string, Ref> => {
    const result = new Map<string, Ref>();
    const ref = resolveRef(input);
    if (!ts.isObjectLiteralExpression(ref.node)) return result;
    for (const property of ref.node.properties) {
      if (ts.isSpreadAssignment(property)) {
        for (const [k, v] of getObjectProperties({ file: ref.file, node: property.expression })) {
          result.set(k, v);
        }
      } else if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
        const name = ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)
          ? property.name.text
          : undefined;
        if (name) {
          result.set(name, {
            file: ref.file,
            node: ts.isPropertyAssignment(property) ? property.initializer : property.name,
          });
        }
      } else if (ts.isMethodDeclaration(property) && ts.isIdentifier(property.name)) {
        result.set(property.name.text, { file: ref.file, node: property });
      }
    }
    return result;
  };

  const extractReturnedExpressions = (fnRef: Ref): Ref[] => {
    const fn = fnRef.node;
    if (
      !(ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn))
      || !fn.body
    ) {
      return [];
    }
    if (!ts.isBlock(fn.body)) return [{ file: fnRef.file, node: fn.body }];
    const returns: Ref[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) {
        returns.push({ file: fnRef.file, node: node.expression });
        return;
      }
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return returns;
  };

  const discoveredById = new Map<string, SourceRoute>();
  const visitedJsxRoutes = new WeakSet<ts.Node>();

  const registerLeaf = (
    pattern: string,
    declaringFile: string,
    componentFiles: readonly string[],
    ancestors: readonly string[],
  ): void => {
    if (pattern.includes("*")) return;
    const logicalPath = pattern;
    const id = reactRouterRouteId(logicalPath);
    if (discoveredById.has(id)) return;
    const leafFile = componentFiles[componentFiles.length - 1] ?? declaringFile;
    const sourceFiles = [...new Set([leafFile, ...ancestors, ...componentFiles])].sort(compare);
    const localDiagnostics: string[] = [];
    const resolved = resolveReactRouterParams(pattern, logicalPath, id, options.parameters, localDiagnostics);
    for (const message of localDiagnostics) diagnostics.add(message);
    discoveredById.set(id, {
      id,
      kind: "screen",
      route: resolved.path,
      routeFile: leafFile,
      sourceFiles,
      variant: "default",
      path: resolved.path,
      ...(resolved.parameters ? { parameters: resolved.parameters } : {}),
      ...(resolved.pathParameters ? { pathParameters: resolved.pathParameters } : {}),
      provider: "react-router",
      logicalPath,
    });
  };

  const isJsxRouteTag = (file: string, tagName: ts.JsxTagNameExpression): boolean => {
    const imported = importedRouterSymbol({ file, node: tagName });
    if (imported === "Route") return true;
    const mod = getModule(file);
    if (ts.isIdentifier(tagName) && tagName.text === "Route") {
      const binding = mod?.imports.get("Route");
      return !binding || REACT_ROUTER_PACKAGE.test(binding.module);
    }
    return false;
  };

  const readJsxAttr = (
    file: string,
    element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
    name: string,
  ): { present: boolean; ref?: Ref } => {
    for (const prop of element.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || prop.name.getText() !== name) continue;
      if (!prop.initializer) return { present: true };
      if (ts.isStringLiteral(prop.initializer)) return { present: true, ref: { file, node: prop.initializer } };
      if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        return { present: true, ref: { file, node: prop.initializer.expression } };
      }
      return { present: true };
    }
    return { present: false };
  };

  const collectChildRouteJsx = (file: string, nodes: readonly ts.JsxChild[]): Array<ts.JsxElement | ts.JsxSelfClosingElement> => {
    const found: Array<ts.JsxElement | ts.JsxSelfClosingElement> = [];
    const walk = (child: ts.JsxChild): void => {
      if (ts.isJsxElement(child)) {
        if (isJsxRouteTag(file, child.openingElement.tagName)) {
          found.push(child);
        } else {
          for (const nested of child.children) walk(nested);
        }
      } else if (ts.isJsxSelfClosingElement(child)) {
        if (isJsxRouteTag(file, child.tagName)) found.push(child);
      } else if (ts.isJsxFragment(child)) {
        for (const nested of child.children) walk(nested);
      }
    };
    for (const child of nodes) walk(child);
    return found;
  };

  const visitJsxRoute = (
    file: string,
    node: ts.JsxElement | ts.JsxSelfClosingElement,
    prefix: string,
    ancestors: readonly string[],
  ): void => {
    if (visitedJsxRoutes.has(node)) return;
    visitedJsxRoutes.add(node);
    routeExpressions.add(node);
    const opening = ts.isJsxElement(node) ? node.openingElement : node;
    const pathAttr = readJsxAttr(file, opening, "path");
    const indexAttr = readJsxAttr(file, opening, "index");
    const elementAttr = readJsxAttr(file, opening, "element");
    const componentAttr = readJsxAttr(file, opening, "Component");
    const lazyAttr = readJsxAttr(file, opening, "lazy");

    const segment = readStringLiteral(pathAttr.ref);
    if (segment?.includes("*")) return;
    const isIndex = indexAttr.present && (indexAttr.ref === undefined || readBooleanLiteral(indexAttr.ref) === true);
    const nextPath = joinRoutePath(prefix, segment, isIndex);

    const ownFiles = [
      ...collectComponentFiles(file, componentAttr.ref?.node),
      ...collectComponentFiles(file, elementAttr.ref?.node),
      ...collectComponentFiles(file, lazyAttr.ref?.node),
    ];

    const childRoutes = ts.isJsxElement(node) ? collectChildRouteJsx(file, node.children) : [];
    if (childRoutes.length > 0) {
      const nextAncestors = [...new Set([...ancestors, ...ownFiles])];
      for (const child of childRoutes) visitJsxRoute(file, child, nextPath, nextAncestors);
      return;
    }

    if (!isIndex && segment === undefined) return;
    registerLeaf(nextPath, file, ownFiles, ancestors);
  };

  const visitObjectRoute = (
    input: Ref,
    prefix: string,
    ancestors: readonly string[],
    seen: Set<string>,
  ): void => {
    const ref = resolveRef(input);
    const marker = `routeObj:${refKey(ref)}:${prefix}`;
    if (seen.has(marker)) return;
    seen.add(marker);
    if (!ts.isObjectLiteralExpression(ref.node)) return;

    // Loaders, actions and other route fields also reference screen modules.
    // Only references outside the registration can belong to the app shell.
    routeExpressions.add(ref.node);
    const props = getObjectProperties(ref);
    const segment = readStringLiteral(props.get("path"));
    if (segment?.includes("*")) return;
    const isIndex = readBooleanLiteral(props.get("index")) === true;
    const nextPath = joinRoutePath(prefix, segment, isIndex);

    const componentRef = props.get("Component");
    const elementRef = props.get("element");
    const lazyRef = props.get("lazy");
    const ownFiles = [
      ...(componentRef ? collectComponentFiles(componentRef.file, componentRef.node) : []),
      ...(elementRef ? collectComponentFiles(elementRef.file, elementRef.node) : []),
      ...(lazyRef ? collectComponentFiles(lazyRef.file, lazyRef.node) : []),
    ];

    const childrenRef = props.get("children");
    if (childrenRef) {
      const nextAncestors = [...new Set([...ancestors, ...ownFiles])];
      const visitedChildren = visitRouteCollection(childrenRef, nextPath, nextAncestors, seen);
      if (visitedChildren > 0) return;
    }

    if (!isIndex && segment === undefined) return;
    registerLeaf(nextPath, ref.file, ownFiles, ancestors);
  };

  const visitRouteCollection = (
    input: Ref,
    prefix: string,
    ancestors: readonly string[],
    seen = new Set<string>(),
  ): number => {
    const ref = resolveRef(input);
    const marker = `collection:${refKey(ref)}:${prefix}`;
    if (seen.has(marker)) return 0;
    seen.add(marker);

    if (ts.isCallExpression(ref.node)) {
      const imported = importedRouterSymbol({ file: ref.file, node: ref.node.expression });
      const calleeName = ts.isIdentifier(ref.node.expression) ? ref.node.expression.text : undefined;
      if (imported === "createRoutesFromElements" || calleeName === "createRoutesFromElements") {
        const arg = ref.node.arguments[0];
        if (arg) {
          let count = 0;
          const findJsx = (node: ts.Node): void => {
            if (ts.isJsxElement(node) && isJsxRouteTag(ref.file, node.openingElement.tagName)) {
              visitJsxRoute(ref.file, node, prefix, ancestors);
              count += 1;
              return;
            }
            if (ts.isJsxSelfClosingElement(node) && isJsxRouteTag(ref.file, node.tagName)) {
              visitJsxRoute(ref.file, node, prefix, ancestors);
              count += 1;
              return;
            }
            ts.forEachChild(node, findJsx);
          };
          findJsx(arg);
          return count;
        }
      }
      const fnRef = resolveRef({ file: ref.file, node: ref.node.expression });
      let count = 0;
      for (const returned of extractReturnedExpressions(fnRef)) {
        count += visitRouteCollection(returned, prefix, ancestors, seen);
      }
      return count;
    }

    if (ts.isArrayLiteralExpression(ref.node)) {
      let count = 0;
      for (const element of ref.node.elements) {
        if (ts.isSpreadElement(element)) {
          count += visitRouteCollection({ file: ref.file, node: element.expression }, prefix, ancestors, seen);
        } else {
          visitObjectRoute({ file: ref.file, node: element }, prefix, ancestors, seen);
          count += 1;
        }
      }
      return count;
    }

    return 0;
  };

  for (const file of sourcePaths) {
    const mod = getModule(file);
    if (!mod) continue;

    // Pass 1: Object routes in createBrowserRouter / createHashRouter / createMemoryRouter / useRoutes.
    const visitCalls = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.arguments[0]) {
        const imported = importedRouterSymbol({ file, node: node.expression });
        const bareName = ts.isIdentifier(node.expression) ? node.expression.text : undefined;
        const binding = bareName ? mod.imports.get(bareName) : undefined;
        const isFactory = (imported && ROUTER_FACTORIES.has(imported))
          || (bareName !== undefined && ROUTER_FACTORIES.has(bareName) && (!binding || REACT_ROUTER_PACKAGE.test(binding.module)));
        if (isFactory) {
          visitRouteCollection({ file, node: node.arguments[0] }, "", []);
        }
      }
      ts.forEachChild(node, visitCalls);
    };
    visitCalls(mod.ast);

    // Pass 2: Top-level JSX <Route> declarations (e.g. inside <Routes>).
    const visitJsxTrees = (node: ts.Node): void => {
      if (ts.isJsxElement(node) && isJsxRouteTag(file, node.openingElement.tagName)) {
        visitJsxRoute(file, node, "", []);
        return;
      }
      if (ts.isJsxSelfClosingElement(node) && isJsxRouteTag(file, node.tagName)) {
        visitJsxRoute(file, node, "", []);
        return;
      }
      ts.forEachChild(node, visitJsxTrees);
    };
    visitJsxTrees(mod.ast);
  }

  // A binding can be used both by an inline screen and by the surrounding
  // application. Keep shell references even when the shared import walk stops
  // at that same file because it is a registered screen dependency.
  const shared = new Set<string>();
  const screenFiles = new Set([...discoveredById.values()].flatMap(route => route.sourceFiles));
  for (const file of routeModules) {
    const mod = getModule(file);
    if (!mod) continue;
    const visitShell = (node: ts.Node): void => {
      if (routeExpressions.has(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
      if (isBindingReference(node)) {
        const binding = mod.imports.get(node.text);
        const target = binding && resolveModule(file, binding.module);
        if (target && screenFiles.has(target)) shared.add(target);
      }
      ts.forEachChild(node, visitShell);
    };
    visitShell(mod.ast);
  }
  const routes = [...discoveredById.values()].sort((a, b) => compare(a.id, b.id));
  if (shared.size) {
    for (const route of routes) route.sourceFiles = [...new Set([...route.sourceFiles, ...shared])].sort(compare);
  }
  return {
    routes,
    diagnostics: [...diagnostics].sort(compare),
  };
}
