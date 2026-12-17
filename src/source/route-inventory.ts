import { discoverExpoRoutes, detectAppDir } from "./route-providers/expo-router.js";
import { discoverNextAppRoutes, hasNextAppPages } from "./route-providers/nextjs-app.js";
import { discoverNextPagesRoutes, hasNextPages } from "./route-providers/nextjs-pages.js";
import { discoverReactNavigation } from "./route-providers/react-navigation.js";
import { discoverReactRouterRoutes, hasReactRouterDeclarations } from "./route-providers/react-router.js";
import { discoverStaticHtmlRoutes, findStaticHtmlFiles } from "./route-providers/static-html.js";
import { discoverWebSpaRoutes } from "./route-providers/web-spa.js";
import { validateSourceRoutes, type SourceRoute, type SourceRouteProvider } from "../contracts/source-route.js";
import { extractSourceNavigation } from "./navigation.js";
import { validateNavigationGraph, type NavigationEdge, type NavigationGraph } from "../contracts/navigation-graph.js";
import type { SourceSnapshot } from "./dependency-graph.js";

export type DiscoverRouteOptions = {
  provider?: "auto" | SourceRouteProvider;
  entry?: string;
  scheme?: string;
  parameters?: Record<string, Record<string, string>>;
  platform?: "ios" | "android" | "web";
  routes?: readonly string[];
};
export type RouteInventory = { routes: SourceRoute[]; navigation: NavigationGraph; diagnostics: string[] };

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function buildNavigationGraph(
  edges: readonly NavigationEdge[],
  unresolved: readonly string[],
  routeIds: readonly string[],
): NavigationGraph {
  const edgeMap = new Map(edges.map((edge) => [JSON.stringify(edge), edge]));
  return validateNavigationGraph({
    contract: "explore.navigation",
    edges: [...edgeMap].sort(([a], [b]) => compare(a, b)).map(([, edge]) => edge),
    modalSurfaceIds: [],
    unresolved: [...new Set(unresolved)].sort(compare),
  }, routeIds);
}

/** The only discovery inputs are source files and explicit analysis/runtime settings. */
export function discoverRoutes(input: SourceSnapshot | Record<string, string>, options: DiscoverRouteOptions = {}): RouteInventory {
  const entries = input instanceof Map ? [...input] : Object.entries(input);
  const files = new Map(
    entries
      .filter(([file]) => !/(?:^|\/)surfaces?\.json$/.test(file) && !/(?:^|\/)(?:node_modules|\.next|\.git|dist|build|\.expo-explore|\.screenmap)\//.test(file))
      .sort(([a], [b]) => compare(a, b)),
  );
  if (files.size > 50_000) throw new Error("Route inventory exceeds 50,000 source files");

  let provider = options.provider ?? "auto";
  if (provider === "auto") {
    let deps: Record<string, unknown> = {};
    try {
      const pkg = JSON.parse(files.get("package.json") ?? "{}");
      deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    } catch { /* Source evidence remains available when package metadata is absent. */ }

    const appDir = detectAppDir(files, options.entry);
    const hasFileRoutes = [...files.keys()].some((path) => path.startsWith(`${appDir}/`) && /\.[jt]sx?$/.test(path));
    const hasNextConfig = [...files.keys()].some((path) => /^next\.config\.[cm]?[jt]s$/.test(path));
    const allowWeb = options.platform !== "ios" && options.platform !== "android";
    const hasNext = allowWeb && (Boolean(deps["next"]) || hasNextConfig);
    const hasNextApp = hasNext && hasNextAppPages(files, options.entry);
    const hasNextPagesRoutes = hasNext && hasNextPages(files, options.entry);
    const hasReactRouterDep = Boolean(deps["react-router"] || deps["react-router-dom"]);
    const hasReactRouter = allowWeb && (hasReactRouterDep || options.platform === "web") && hasReactRouterDeclarations(files, options.entry);
    const hasRegistrations = [...files].some(([path, source]) => /\.[jt]sx?$/.test(path) && /create(?:NativeStack|Stack|BottomTab|MaterialTopTab|Drawer|MaterialBottomTab)Navigator|<[A-Za-z_$][\w$]*\.Screen\b/.test(source));
    const htmlFiles = allowWeb ? findStaticHtmlFiles(files, options.entry) : [];
    const onlyIndexHtml = htmlFiles.length === 1 && /(?:^|\/)index\.html?$/i.test(htmlFiles[0]!);

    if (deps["expo-router"] && hasFileRoutes) provider = "expo-router";
    else if (hasNextApp) provider = "nextjs-app";
    else if (hasNextPagesRoutes) provider = "nextjs-pages";
    else if (hasReactRouter) provider = "react-router";
    else if (hasRegistrations) provider = "react-navigation";
    else if (hasFileRoutes) provider = "expo-router";
    else if (onlyIndexHtml && options.routes?.length) provider = "web-spa";
    else if (htmlFiles.length > 0) provider = "static-html";
    else if (allowWeb && options.routes?.length) provider = "web-spa";
    else throw new Error("No supported navigation source found: expected Expo Router, Next.js, React Router, React Navigation, static HTML, or web SPA routes");
  }

  if (provider === "expo-router") {
    const discovered = discoverExpoRoutes(files, options);
    const routes = validateSourceRoutes(discovered.routes);
    const navigation = extractSourceNavigation(routes, files, options);
    return { routes, navigation, diagnostics: [...new Set([...discovered.diagnostics, ...navigation.unresolved])].sort(compare) };
  }

  if (provider === "nextjs-app") {
    const discovered = discoverNextAppRoutes(files, options);
    // In a hybrid project, App Router owns overlapping URLs. Explicit providers/entries stay scoped.
    if ((!options.provider || options.provider === "auto") && !options.entry && hasNextPages(files)) {
      const pages = discoverNextPagesRoutes(files, options);
      const appPaths = new Set(discovered.routes.map(route => route.logicalPath));
      discovered.routes.push(...pages.routes.filter(route => !appPaths.has(route.logicalPath)));
      discovered.diagnostics.push(...pages.diagnostics);
    }
    const routes = validateSourceRoutes(discovered.routes);
    const navigation = extractSourceNavigation(routes, files, { ...options, platform: options.platform ?? "web" });
    return { routes, navigation, diagnostics: [...new Set([...discovered.diagnostics, ...navigation.unresolved])].sort(compare) };
  }

  if (provider === "nextjs-pages") {
    const discovered = discoverNextPagesRoutes(files, options);
    const routes = validateSourceRoutes(discovered.routes);
    const navigation = extractSourceNavigation(routes, files, { ...options, platform: options.platform ?? "web" });
    return { routes, navigation, diagnostics: [...new Set([...discovered.diagnostics, ...navigation.unresolved])].sort(compare) };
  }

  if (provider === "react-router") {
    const discovered = discoverReactRouterRoutes(files, options);
    const routes = validateSourceRoutes(discovered.routes);
    const navigation = extractSourceNavigation(routes, files, { ...options, platform: options.platform ?? "web" });
    return { routes, navigation, diagnostics: [...new Set([...discovered.diagnostics, ...navigation.unresolved])].sort(compare) };
  }

  if (provider === "static-html") {
    const discovered = discoverStaticHtmlRoutes(files, options);
    const routes = validateSourceRoutes(discovered.routes);
    const navigation = buildNavigationGraph(discovered.edges, [], routes.map((route) => route.id));
    return { routes, navigation, diagnostics: [...new Set(discovered.diagnostics)].sort(compare) };
  }

  if (provider === "web-spa") {
    const discovered = discoverWebSpaRoutes(files, options);
    const routes = validateSourceRoutes(discovered.routes);
    const navigation = extractSourceNavigation(routes, files, { ...options, platform: options.platform ?? "web" });
    return { routes, navigation, diagnostics: [...new Set([...discovered.diagnostics, ...navigation.unresolved])].sort(compare) };
  }

  const discovered = discoverReactNavigation(Object.fromEntries(files), options);
  const routes = validateSourceRoutes(discovered.routes);
  const edges: NavigationEdge[] = discovered.edges.map((edge) => ({
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    sourceFile: edge.sourceFile,
    provenance: "source" as const,
  }));
  if (options.platform === "web") {
    const webNavigation = extractSourceNavigation(routes, files, options);
    edges.push(...webNavigation.edges);
  }
  const navigation = buildNavigationGraph(edges, discovered.diagnostics, routes.map((route) => route.id));
  return { routes, navigation, diagnostics: [...new Set(discovered.diagnostics)].sort(compare) };
}
