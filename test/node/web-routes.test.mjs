import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { tsImport } from "tsx/esm/api";
import { WEB_FIXTURES } from "../fixtures/web-apps/manifest.mjs";

const { discoverRoutes } = await tsImport("../../src/source/route-inventory.ts", import.meta.url);
const { summarizeRouteEntry } = await tsImport("../../src/ci/route-entry.ts", import.meta.url);
const { readSourceSnapshot, surfaceDependencies } = await tsImport("../../src/source/dependency-graph.ts", import.meta.url);
const { createSourceCapturePlan, verifyDeterministicPlan } = await tsImport("../../src/source/capture-plan.ts", import.meta.url);
const { validateSourceRoutes } = await tsImport("../../src/contracts/source-route.ts", import.meta.url);
const { validateNavigationGraph } = await tsImport("../../src/contracts/navigation-graph.ts", import.meta.url);

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

function readDirectorySnapshot(rootDir, overlayDir) {
  const files = new Map();
  const walk = (dir, prefix = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (["node_modules", ".next", "dist", "build", ".git"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else files.set(rel, readFileSync(full, "utf8"));
    }
  };
  walk(rootDir);
  if (overlayDir) walk(overlayDir);
  return files;
}

function diffSnapshots(baseFiles, headFiles) {
  const changes = [];
  for (const [file, headText] of headFiles) {
    if (!baseFiles.has(file)) changes.push({ status: "added", path: file });
    else if (baseFiles.get(file) !== headText) changes.push({ status: "modified", path: file });
  }
  for (const file of baseFiles.keys()) {
    if (!headFiles.has(file)) changes.push({ status: "removed", path: file });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

test("Next.js App Router discovers pages, strips route groups, ignores special folders, resolves params, and attaches layouts/templates", () => {
  const files = new Map([
    ["package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } })],
    ["src/app/layout.tsx", `import "./globals.css"; export default function Root({ children }) { return children; }`],
    ["src/app/globals.css", `@import "./tokens.css"; body { margin: 0; }`],
    ["src/app/tokens.css", `:root { --accent: blue; }`],
    ["src/app/page.tsx", `import Link from "next/link"; export default () => <Link href="/pricing">Pricing</Link>;`],
    ["src/app/(marketing)/layout.tsx", `export default function MarketingLayout({ children }) { return children; }`],
    ["src/app/(marketing)/template.tsx", `export default function MarketingTemplate({ children }) { return children; }`],
    ["src/app/(marketing)/pricing/page.tsx", `export default () => <a href="/dashboard/acme">Dashboard</a>;`],
    ["src/app/dashboard/[team]/page.tsx", `export default () => <main>Dashboard</main>;`],
    ["src/app/docs/[...slug]/page.mdx", `# Docs\n`],
    ["src/app/shop/[[...filters]]/page.tsx", `export default () => <main>Shop</main>;`],
    ["src/app/_components/page.tsx", `export default () => null;`],
    ["src/app/@modal/login/page.tsx", `export default () => null;`],
    ["src/app/(.)photo/[id]/page.tsx", `export default () => null;`],
    ["src/app/(..)settings/page.tsx", `export default () => null;`],
    ["src/app/(...)help/page.tsx", `export default () => null;`],
    ["src/app/api/health/route.ts", `export function GET() { return new Response("ok"); }`],
    ["src/app/api/page.tsx", `export default () => null;`],
    ["src/app/loading.tsx", `export default () => null;`],
  ]);

  const raw = discoverRoutes(files, { platform: "web" });
  assert.equal(raw.routes.every((r) => r.provider === "nextjs-app"), true);
  assert.deepEqual(
    raw.routes.map((r) => r.logicalPath).sort(),
    ["/", "/dashboard/[team]", "/docs/[...slug]", "/pricing", "/shop/[[...filters]]"],
  );
  assert.equal(raw.routes.find((r) => r.logicalPath === "/shop/[[...filters]]").path, "/shop");
  assert.ok(raw.diagnostics.some((d) => d.includes("parameter team")));
  assert.ok(raw.diagnostics.some((d) => d.includes("parameter slug")));
  assert.equal(raw.diagnostics.some((d) => d.includes("parameter filters")), false);

  const filled = discoverRoutes(files, {
    platform: "web",
    parameters: {
      "/dashboard/[team]": { team: "acme" },
      "/docs/[...slug]": { slug: "guides/getting started" },
      "/shop/[[...filters]]": { filters: "shoes/running" },
    },
  });
  assert.deepEqual(raw.routes.map((r) => r.id), filled.routes.map((r) => r.id));
  assert.equal(filled.routes.find((r) => r.logicalPath === "/dashboard/[team]").path, "/dashboard/acme");
  assert.equal(filled.routes.find((r) => r.logicalPath === "/docs/[...slug]").path, "/docs/guides/getting%20started");
  assert.equal(filled.routes.find((r) => r.logicalPath === "/shop/[[...filters]]").path, "/shop/shoes/running");
  assert.deepEqual(filled.routes.find((r) => r.logicalPath === "/dashboard/[team]").pathParameters, { team: "required" });
  assert.deepEqual(filled.routes.find((r) => r.logicalPath === "/shop/[[...filters]]").pathParameters, { filters: "optional" });

  const pricing = filled.routes.find((r) => r.logicalPath === "/pricing");
  assert.deepEqual(pricing.sourceFiles, [
    "src/app/(marketing)/layout.tsx",
    "src/app/(marketing)/pricing/page.tsx",
    "src/app/(marketing)/template.tsx",
    "src/app/layout.tsx",
  ]);

  // Dependency graph follows CSS imports through RootLayout -> globals.css -> tokens.css.
  const deps = surfaceDependencies(filled.routes, files, "web");
  assert.deepEqual(deps.unresolved, []);
  const pricingWithDeps = deps.routes.find((r) => r.logicalPath === "/pricing");
  assert.ok(pricingWithDeps.sourceFiles.includes("src/app/globals.css"));
  assert.ok(pricingWithDeps.sourceFiles.includes("src/app/tokens.css"));

  // Navigation edges extracted from <Link href> and <a href>.
  const byId = new Map(filled.routes.map((r) => [r.id, r.logicalPath]));
  const edges = filled.navigation.edges.map((e) => `${byId.get(e.from)} -> ${byId.get(e.to)} (${e.kind})`).sort();
  assert.deepEqual(edges, [
    "/ -> /pricing (push)",
    "/pricing -> /dashboard/[team] (navigate)",
  ]);
  validateSourceRoutes(filled.routes);
  validateNavigationGraph(filled.navigation, filled.routes.map((r) => r.id));
});

test("Next.js Pages Router discovers pages, ignores api/system files, attaches _app/_document, and extracts router.push edges", () => {
  const files = new Map([
    ["next.config.mjs", `export default {};`],
    ["pages/_app.tsx", `import "../styles/globals.css"; export default function App({ Component, pageProps }) { return <Component {...pageProps} />; }`],
    ["pages/_document.tsx", `export default function Document() { return null; }`],
    ["pages/_error.tsx", `export default () => null;`],
    ["pages/404.tsx", `export default () => null;`],
    ["pages/500.tsx", `export default () => null;`],
    ["pages/api/users.ts", `export default function handler() {}`],
    ["pages/index.tsx", `import { useRouter } from "next/router"; export default function Home() { const router = useRouter(); return <button onClick={() => router.push("/about")}>About</button>; }`],
    ["pages/about.tsx", `import Link from "next/link"; export default () => <Link href="/blog/launch-day">Post</Link>;`],
    ["pages/blog/[slug].tsx", `export default () => <article>Post</article>;`],
    ["styles/globals.css", `body { font-family: sans-serif; }`],
  ]);

  const inventory = discoverRoutes(files, {
    platform: "web",
    parameters: { "/blog/[slug]": { slug: "launch-day" } },
  });
  assert.equal(inventory.routes.every((r) => r.provider === "nextjs-pages"), true);
  assert.deepEqual(
    inventory.routes.map((r) => [r.logicalPath, r.path]).sort((a, b) => a[0].localeCompare(b[0])),
    [["/", "/"], ["/about", "/about"], ["/blog/[slug]", "/blog/launch-day"]],
  );
  for (const route of inventory.routes) {
    assert.ok(route.sourceFiles.includes("pages/_app.tsx"));
    assert.ok(route.sourceFiles.includes("pages/_document.tsx"));
  }
  const deps = surfaceDependencies(inventory.routes, files, "web");
  assert.deepEqual(deps.unresolved, []);
  for (const route of deps.routes) {
    assert.ok(route.sourceFiles.includes("styles/globals.css"));
  }

  const byId = new Map(inventory.routes.map((r) => [r.id, r.logicalPath]));
  const edges = inventory.navigation.edges.map((e) => `${byId.get(e.from)} -> ${byId.get(e.to)} (${e.kind})`).sort();
  assert.deepEqual(edges, [
    "/ -> /about (push)",
    "/about -> /blog/[slug] (push)",
  ]);
});

test("React Router extracts createBrowserRouter object routes and isolates component impact per route", () => {
  const files = new Map([
    ["package.json", JSON.stringify({ dependencies: { "react-router-dom": "7.0.0" } })],
    ["index.html", `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>`],
    ["src/main.jsx", `import { RouterProvider } from "react-router-dom"; import { router } from "./router.jsx"; export default () => <RouterProvider router={router} />;`],
    ["src/router.jsx", `
      import { createBrowserRouter } from "react-router-dom";
      import Layout from "./routes/Layout.jsx";
      import Home from "./routes/Home.jsx";
      import Products from "./routes/Products.jsx";
      import ProductDetail from "./routes/ProductDetail.jsx";
      import Settings from "./routes/Settings.jsx";
      import NotFound from "./routes/NotFound.jsx";
      const childRoutes = [
        { index: true, element: <Home /> },
        { path: "products", element: <Products /> },
        { path: "products/:id", Component: ProductDetail },
        { path: "settings/:tab?", element: <Settings /> },
        { path: "*", element: <NotFound /> },
      ];
      export const router = createBrowserRouter([{ path: "/", element: <Layout />, children: childRoutes }]);
    `],
    ["src/routes/Layout.jsx", `import { Outlet } from "react-router-dom"; export default () => <main><Outlet /></main>;`],
    ["src/routes/Home.jsx", `import { Link } from "react-router-dom"; export default () => <Link to="/products">Products</Link>;`],
    ["src/routes/Products.jsx", `import { useNavigate } from "react-router-dom"; export default () => { const navigate = useNavigate(); return <button onClick={() => navigate("/products/starter")}>Go</button>; };`],
    ["src/routes/ProductDetail.jsx", `export default () => <h1>Detail</h1>;`],
    ["src/routes/Settings.jsx", `export default () => <h1>Settings</h1>;`],
    ["src/routes/NotFound.jsx", `export default () => <h1>404</h1>;`],
  ]);

  const inventory = discoverRoutes(files, {
    platform: "web",
    parameters: { "/products/:id": { id: "starter" } },
  });
  assert.equal(inventory.routes.every((r) => r.provider === "react-router"), true);
  assert.deepEqual(
    inventory.routes.map((r) => [r.logicalPath, r.path, r.routeFile]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ["/", "/", "src/routes/Home.jsx"],
      ["/products", "/products", "src/routes/Products.jsx"],
      ["/products/:id", "/products/starter", "src/routes/ProductDetail.jsx"],
      ["/settings/:tab?", "/settings", "src/routes/Settings.jsx"],
    ],
  );
  // Wildcard "*" catch-all route is excluded cleanly.
  assert.equal(inventory.routes.some((r) => r.logicalPath.includes("*")), false);

  // Editing Products.jsx impacts ONLY /products (not /settings).
  const headFiles = new Map(files);
  headFiles.set("src/routes/Products.jsx", `import { useNavigate } from "react-router-dom"; export default () => { const navigate = useNavigate(); return <button onClick={() => navigate("/products/starter")}>Browse</button>; };`);
  const plan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: files,
    headFiles,
    changedFiles: [{ status: "modified", path: "src/routes/Products.jsx" }],
    platform: "web",
    parameters: { "/products/:id": { id: "starter" } },
  });
  const modified = plan.surfaces.filter((s) => s.status === "modified").map((s) => s.headSurface.logicalPath);
  assert.deepEqual(modified, ["/products"]);
  assert.equal(plan.surfaces.find((s) => s.headSurface.path === "/settings").headCapture, false);

  // Editing Layout.jsx impacts ALL 4 routes.
  const layoutHead = new Map(files);
  layoutHead.set("src/routes/Layout.jsx", `import { Outlet } from "react-router-dom"; export default () => <div className="shell"><Outlet /></div>;`);
  const layoutPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: files,
    headFiles: layoutHead,
    changedFiles: [{ status: "modified", path: "src/routes/Layout.jsx" }],
    platform: "web",
    parameters: { "/products/:id": { id: "starter" } },
  });
  assert.equal(layoutPlan.surfaces.filter((s) => s.status === "modified").length, 4);

  // Editing index.html in an SPA provider (react-router) expands to all routes.
  const indexHead = new Map(files);
  indexHead.set("index.html", `<!doctype html><html><head><title>Updated</title></head><body><div id="root"></div></body></html>`);
  const indexPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: files,
    headFiles: indexHead,
    changedFiles: [{ status: "modified", path: "index.html" }],
    platform: "web",
    parameters: { "/products/:id": { id: "starter" } },
  });
  assert.equal(indexPlan.surfaces.filter((s) => s.status === "modified").length, 4);
});

test("React Router captures every route for a stylesheet imported only by the app entry", () => {
  const fixture = WEB_FIXTURES.find((item) => item.id === "react-router");
  const baseFiles = readDirectorySnapshot(fixture.baseDir);
  const headFiles = new Map(baseFiles);
  headFiles.set("src/styles.css", readFileSync(path.join(fixture.headOverlayDir, "src/styles.css"), "utf8"));
  const { plan } = verifyDeterministicPlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles,
    changedFiles: diffSnapshots(baseFiles, headFiles),
    platform: "web",
    navigation: fixture.config.navigation,
    parameters: fixture.config.parameters,
  });
  assert.equal(plan.conservative, false);
  assert.equal(plan.surfaces.length, fixture.expectedRoutes.length);
  for (const surface of plan.surfaces) {
    assert.equal(surface.status, "modified", surface.headSurface.path);
    assert.deepEqual(surface.reasons, ["Source changed: src/styles.css"]);
    assert.ok(surface.baseCapture && surface.headCapture);
  }
});

test("React Router follows entry CSS imports without sharing leaf styles across routes", () => {
  const baseFiles = new Map([
    ["index.html", '<link rel="modulepreload" href="/client/Home.tsx"><script type="module" src="/client/start.tsx"></script>'],
    ["client/start.tsx", 'import "/client/site.css"; import "./router";'],
    ["client/site.css", '@import "./theme.css";'],
    ["client/theme.css", "body { color: blue; }"],
    ["client/router.tsx", `
      import { createBrowserRouter } from "react-router-dom";
      import Home from "./Home";
      import About from "./About";
      export const router = createBrowserRouter([{ path: "/", Component: Home }, { path: "/about", Component: About }]);
    `],
    ["client/Home.tsx", 'import "./home.css"; export default () => <h1>Home</h1>;'],
    ["client/home.css", "h1 { color: blue; }"],
    ["client/About.tsx", "export default () => <h1>About</h1>;"],
  ]);
  for (const [file, expected] of [["client/theme.css", ["/", "/about"]], ["client/home.css", ["/"]]]) {
    const headFiles = new Map(baseFiles);
    headFiles.set(file, baseFiles.get(file).replace("blue", "red"));
    const plan = createSourceCapturePlan({
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      baseFiles,
      headFiles,
      changedFiles: diffSnapshots(baseFiles, headFiles),
      platform: "web",
    });
    assert.deepEqual(plan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path).sort(), expected);
  }
});

test("React Router entry scan tracks bounded computed imports and shared styles while keeping leaf edits scoped", () => {
  const baseFiles = new Map([
    ["index.html", '<script type="module" src="/src/main.tsx"></script>'],
    ["src/main.tsx", 'import "./site.css"; const locale = "en"; void import(`./locales/${locale}.js`); import "./router";'],
    ["src/site.css", "body { color: blue; }"],
    ["src/locales/en.js", 'export default { title: "Hello" };'],
    ["src/locales/ko.js", 'export default { title: "안녕하세요" };'],
    ["src/router.tsx", `
      import { createBrowserRouter } from "react-router-dom";
      import Home from "./Home";
      import About from "./About";
      export const router = createBrowserRouter([{ path: "/", Component: Home }, { path: "/about", Component: About }]);
    `],
    ["src/Home.tsx", "export default () => <h1>Home</h1>;"],
    ["src/About.tsx", "export default () => <h1>About</h1>;"],
  ]);

  // 1. Editing only About.tsx stays scoped to /about (does not widen to /).
  const aboutHead = new Map(baseFiles);
  aboutHead.set("src/About.tsx", "export default () => <h1>About Us</h1>;");
  const aboutPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles: aboutHead,
    changedFiles: diffSnapshots(baseFiles, aboutHead),
    platform: "web",
  });
  assert.equal(aboutPlan.conservative, false);
  assert.deepEqual(aboutPlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path), ["/about"]);
  assert.equal(aboutPlan.surfaces.find((s) => s.headSurface.path === "/").status, "unchanged");

  // 2. Editing a bounded locale module imported by src/main.tsx marks ALL routes modified.
  const localeHead = new Map(baseFiles);
  localeHead.set("src/locales/en.js", 'export default { title: "Welcome" };');
  const localePlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles: localeHead,
    changedFiles: diffSnapshots(baseFiles, localeHead),
    platform: "web",
  });
  assert.equal(localePlan.conservative, false);
  assert.deepEqual(localePlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path).sort(), ["/", "/about"]);

  // 3. Editing shared site.css imported by src/main.tsx STILL marks both routes modified.
  const cssHead = new Map(baseFiles);
  cssHead.set("src/site.css", "body { color: green; }");
  const cssPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles: cssHead,
    changedFiles: diffSnapshots(baseFiles, cssHead),
    platform: "web",
  });
  assert.equal(cssPlan.conservative, false);
  assert.deepEqual(cssPlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path).sort(), ["/", "/about"]);

  // 4. An unbounded dynamic import in the entry still triggers conservative capture for safety.
  const unboundedBase = new Map(baseFiles);
  unboundedBase.set("src/main.tsx", 'import "./site.css"; void import(window.__LOCALE_URL__); import "./router";');
  const unboundedHead = new Map(unboundedBase);
  unboundedHead.set("src/locales/en.js", 'export default { title: "Changed" };');
  const unboundedPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: unboundedBase,
    headFiles: unboundedHead,
    changedFiles: diffSnapshots(unboundedBase, unboundedHead),
    platform: "web",
  });
  assert.equal(unboundedPlan.conservative, true);
  assert.deepEqual(unboundedPlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path).sort(), ["/", "/about"]);

  // 5. A nested file under src/locales/admin/en.js is NOT matched by single-segment `./locales/${locale}.js`,
  //    so editing it captures ONLY the route that explicitly imports it.
  const nestedBase = new Map(baseFiles);
  nestedBase.set("src/locales/admin/en.js", 'export default { title: "Admin" };');
  nestedBase.set("src/About.tsx", 'import adminLocale from "./locales/admin/en.js"; export default () => <h1>{adminLocale.title}</h1>;');
  const nestedHead = new Map(nestedBase);
  nestedHead.set("src/locales/admin/en.js", 'export default { title: "Admin v2" };');
  const nestedPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: nestedBase,
    headFiles: nestedHead,
    changedFiles: diffSnapshots(nestedBase, nestedHead),
    platform: "web",
  });
  assert.equal(nestedPlan.conservative, false);
  assert.deepEqual(nestedPlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path), ["/about"]);

  // 6. A root-level entry importing `./locale-${lang}.js` matches root `locale-en.js` (no `./` prefix),
  //    while a bare root `./${name}.js` still falls back to conservative capture.
  const rootEntryBase = new Map([
    ["index.html", '<script type="module" src="/main.tsx"></script>'],
    ["main.tsx", 'const lang = "en"; void import(`./locale-${lang}.js`); import "./router";'],
    ["locale-en.js", 'export default { ok: true };'],
    ["router.tsx", `
      import { createBrowserRouter } from "react-router-dom";
      import Home from "./Home";
      import About from "./About";
      export const router = createBrowserRouter([{ path: "/", Component: Home }, { path: "/about", Component: About }]);
    `],
    ["Home.tsx", "export default () => <h1>Home</h1>;"],
    ["About.tsx", "export default () => <h1>About</h1>;"],
  ]);
  const rootLocaleHead = new Map(rootEntryBase);
  rootLocaleHead.set("locale-en.js", 'export default { ok: false };');
  const rootLocalePlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: rootEntryBase,
    headFiles: rootLocaleHead,
    changedFiles: diffSnapshots(rootEntryBase, rootLocaleHead),
    platform: "web",
  });
  assert.equal(rootLocalePlan.conservative, false);
  assert.deepEqual(rootLocalePlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path).sort(), ["/", "/about"]);

  const bareRootBase = new Map(rootEntryBase);
  bareRootBase.set("main.tsx", 'const name = "x"; void import(`./${name}.js`); import "./router";');
  const bareRootHead = new Map(bareRootBase);
  bareRootHead.set("About.tsx", "export default () => <h1>Updated</h1>;");
  const bareRootPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: bareRootBase,
    headFiles: bareRootHead,
    changedFiles: diffSnapshots(bareRootBase, bareRootHead),
    platform: "web",
  });
  assert.equal(bareRootPlan.conservative, true);
  assert.deepEqual(bareRootPlan.surfaces.filter((s) => s.headCapture).map((s) => s.headSurface.path).sort(), ["/", "/about"]);
});

test("React Router extracts JSX <Routes><Route> trees with nested layouts and createRoutesFromElements", () => {
  const files = new Map([
    ["package.json", JSON.stringify({ dependencies: { "react-router": "7.0.0" } })],
    ["src/App.tsx", `
      import { BrowserRouter, Routes, Route } from "react-router";
      import Shell from "./Shell";
      import Home from "./pages/Home";
      import Team from "./pages/Team";
      export default function App() {
        return (
          <BrowserRouter>
            <Routes>
              <Route path="/" element={<Shell />}>
                <Route index element={<Home />} />
                <Route path="teams">
                  <Route path=":teamId" element={<Team />} />
                </Route>
                <Route path="*" element={<div>Missing</div>} />
              </Route>
            </Routes>
          </BrowserRouter>
        );
      }
    `],
    ["src/Shell.tsx", `export default function Shell() { return null; }`],
    ["src/pages/Home.tsx", `export default function Home() { return null; }`],
    ["src/pages/Team.tsx", `export default function Team() { return null; }`],
  ]);

  const inventory = discoverRoutes(files, {
    platform: "web",
    parameters: { "/teams/:teamId": { teamId: "core" } },
  });
  assert.equal(inventory.routes.every((r) => r.provider === "react-router"), true);
  assert.deepEqual(
    inventory.routes.map((r) => [r.logicalPath, r.path, r.routeFile]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ["/", "/", "src/pages/Home.tsx"],
      ["/teams/:teamId", "/teams/core", "src/pages/Team.tsx"],
    ],
  );
  const helperRouterFiles = new Map([
    ["package.json", JSON.stringify({ dependencies: { "react-router-dom": "7.0.0" } })],
    ["src/routes.jsx", `
      import Home from "./Home.jsx";
      import About from "./About.jsx";
      export function buildRoutes() {
        return [{ path: "/", element: <Home /> }, { path: "/about", element: <About /> }];
      }
    `],
    ["src/app.jsx", `
      import { createHashRouter, createRoutesFromElements, Route } from "react-router-dom";
      import { buildRoutes } from "./routes.jsx";
      import Help from "./Help.jsx";
      export const r1 = createHashRouter(buildRoutes());
      export const r2 = createHashRouter(createRoutesFromElements(<Route path="/help" Component={Help} />));
    `],
    ["src/Home.jsx", `export default () => <h1>Home</h1>;`],
    ["src/About.jsx", `export default () => <h1>About</h1>;`],
    ["src/Help.jsx", `export default () => <h1>Help</h1>;`],
  ]);
  const helperInv = discoverRoutes(helperRouterFiles, { platform: "web" });
  assert.deepEqual(
    helperInv.routes.map((r) => [r.logicalPath, r.routeFile]).sort((a, b) => a[0].localeCompare(b[0])),
    [["/", "src/Home.jsx"], ["/about", "src/About.jsx"], ["/help", "src/Help.jsx"]],
  );
});

test("Static HTML works with zero package.json, tracks HTML/CSS/JS dependencies, extracts <a href> edges, and isolates page edits", () => {
  const baseFiles = new Map([
    ["index.html", `<!doctype html><html><head><title>Home Page</title><link rel="stylesheet" href="/styles/main.css"><script src="/app.js"></script></head><body><a href="/pricing.html">Pricing</a><a href="https://example.com">External</a></body></html>`],
    ["pricing.html", `<!doctype html><html><head><title>Pricing</title><link rel="stylesheet" href="./styles/main.css"></head><body><a href="/">Home</a><a href="./docs/">Docs</a></body></html>`],
    ["docs/index.html", `<!doctype html><html><head><title>Docs</title><link rel="stylesheet" href="./docs.css"></head><body><p>Standalone docs</p></body></html>`],
    ["styles/main.css", `@import url("./tokens.css"); .hero { color: var(--brand); }`],
    ["styles/tokens.css", `:root { --brand: #2563eb; }`],
    ["docs/docs.css", `body { max-width: 720px; }`],
    ["app.js", `console.log("ready");`],
    ["tests/fixture.html", `<html><body>ignored</body></html>`],
    ["dist/index.html", `<html><body>ignored</body></html>`],
  ]);

  const inventory = discoverRoutes(baseFiles, { platform: "web" });
  assert.equal(inventory.routes.every((r) => r.provider === "static-html"), true);
  assert.deepEqual(
    inventory.routes.map((r) => [r.logicalPath, r.title]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ["/docs/index.html", "Docs"],
      ["/index.html", "Home Page"],
      ["/pricing.html", "Pricing"],
    ],
  );

  // <a href> edges include clean "/" -> "/index.html" and "./docs/" -> "/docs/index.html".
  const byId = new Map(inventory.routes.map((r) => [r.id, r.logicalPath]));
  const edges = inventory.navigation.edges.map((e) => `${byId.get(e.from)} -> ${byId.get(e.to)} (${e.kind})`).sort();
  assert.deepEqual(edges, [
    "/index.html -> /pricing.html (navigate)",
    "/pricing.html -> /docs/index.html (navigate)",
    "/pricing.html -> /index.html (navigate)",
  ]);

  // Transitive CSS @import dependency tracking: editing styles/tokens.css impacts /index.html and /pricing.html, NOT /docs/index.html.
  const tokenHead = new Map(baseFiles);
  tokenHead.set("styles/tokens.css", `:root { --brand: #db2777; }`);
  const tokenPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles: tokenHead,
    changedFiles: [{ status: "modified", path: "styles/tokens.css" }],
    platform: "web",
  });
  assert.deepEqual(
    tokenPlan.surfaces.filter((s) => s.status === "modified").map((s) => s.headSurface.logicalPath).sort(),
    ["/index.html", "/pricing.html"],
  );

  // Editing index.html does NOT act as a blanket global file in static-html (only /index.html is modified).
  const homeHead = new Map(baseFiles);
  homeHead.set("index.html", baseFiles.get("index.html").replace("Home Page", "New Home"));
  const homePlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles: homeHead,
    changedFiles: [{ status: "modified", path: "index.html" }],
    platform: "web",
  });
  assert.deepEqual(
    homePlan.surfaces.filter((s) => s.status === "modified").map((s) => s.headSurface.logicalPath),
    ["/index.html"],
  );
  assert.equal(homePlan.surfaces.find((s) => s.headSurface.logicalPath === "/docs/index.html").headCapture, false);

  // Deterministic plan check across reversed inputs.
  verifyDeterministicPlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles,
    headFiles: tokenHead,
    changedFiles: [{ status: "modified", path: "styles/tokens.css" }],
    platform: "web",
  });
  // public/-rooted static HTML maps public/index.html -> /index.html and keeps public/ edits per-page.
  const publicHtml = new Map([
    ["public/index.html", `<!doctype html><html><head><title>Pub Home</title></head><body><a href="/faq.html">FAQ</a></body></html>`],
    ["public/faq.html", `<!doctype html><html><head><title>FAQ</title></head><body><h1>FAQ</h1></body></html>`],
  ]);
  const publicInv = discoverRoutes(publicHtml, { platform: "web" });
  assert.equal(publicInv.routes[0].provider, "static-html");
  assert.deepEqual(publicInv.routes.map((r) => r.path).sort(), ["/faq.html", "/index.html"]);
  const publicHead = new Map(publicHtml);
  publicHead.set("public/faq.html", `<!doctype html><html><head><title>FAQ Updated</title></head><body><h1>FAQ</h1></body></html>`);
  const publicPlan = createSourceCapturePlan({
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseFiles: publicHtml,
    headFiles: publicHead,
    changedFiles: [{ status: "modified", path: "public/faq.html" }],
    platform: "web",
  });
  assert.deepEqual(
    publicPlan.surfaces.filter((s) => s.status === "modified").map((s) => s.headSurface.path),
    ["/faq.html"],
  );
});

test("Web SPA provider supports explicit routes and index.html fallback with auto-detection priority", () => {
  const spaFiles = new Map([
    ["index.html", `<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>`],
    ["src/main.ts", `import "./App";`],
    ["src/App.tsx", `export default function App() { return <a href="/pricing">Pricing</a>; }`],
  ]);

  // Single index.html + explicit routes -> auto selects web-spa.
  const explicit = discoverRoutes(spaFiles, {
    platform: "web",
    routes: ["/", "/pricing", "/orgs/:org"],
    parameters: { "/orgs/:org": { org: "expo" } },
  });
  assert.equal(explicit.routes.every((r) => r.provider === "web-spa"), true);
  assert.deepEqual(
    explicit.routes.map((r) => [r.logicalPath, r.path]).sort((a, b) => a[0].localeCompare(b[0])),
    [["/", "/"], ["/orgs/:org", "/orgs/expo"], ["/pricing", "/pricing"]],
  );

  // Explicit web-spa provider without routes defaults to ["/"].
  const fallback = discoverRoutes(spaFiles, { provider: "web-spa", platform: "web" });
  assert.deepEqual(fallback.routes.map((r) => r.path), ["/"]);

  // Auto-detection priority: expo-router > nextjs-app > nextjs-pages > react-router > react-navigation > static-html > web-spa.
  const nextBoth = new Map([
    ["package.json", JSON.stringify({ dependencies: { next: "15.0.0" } })],
    ["app/page.tsx", `export default () => null;`],
    ["pages/index.tsx", `export default () => null;`],
  ]);
  assert.equal(discoverRoutes(nextBoth, { platform: "web" }).routes[0].provider, "nextjs-app");

  const expoAndNext = new Map([
    ["package.json", JSON.stringify({ dependencies: { "expo-router": "5.0.0", next: "15.0.0" } })],
    ["app/index.tsx", `export default () => null;`],
    ["app/page.tsx", `export default () => null;`],
  ]);
  assert.equal(discoverRoutes(expoAndNext, { platform: "web" }).routes[0].provider, "expo-router");

  const routesOnly = discoverRoutes(new Map(), { platform: "web", routes: ["/", "/status"] });
  assert.equal(routesOnly.routes[0].provider, "web-spa");
  assert.deepEqual(routesOnly.routes.map((r) => r.path).sort(), ["/", "/status"]);
});

test("Expo Router on web and React Navigation on web emit concrete web paths and global web configs expand capture", () => {
  const expoWeb = new Map([
    ["package.json", JSON.stringify({ dependencies: { "expo-router": "5.0.0" } })],
    ["app/+html.tsx", `export default function Html({ children }) { return children; }`],
    ["app/index.tsx", `export default () => <a href="/about">About</a>;`],
    ["app/about.tsx", `export default () => <main>About</main>;`],
    ["app/about.web.tsx", `export default () => <main>About Web</main>;`],
    ["public/logo.png", ""],
  ]);
  const expoInv = discoverRoutes(expoWeb, { platform: "web" });
  assert.equal(expoInv.routes.every((r) => r.provider === "expo-router" && r.path.startsWith("/")), true);
  assert.equal(expoInv.routes.find((r) => r.path === "/about").routeFile, "app/about.web.tsx");
  assert.equal(expoInv.navigation.edges.length, 1);

  for (const globalPath of ["app/+html.tsx", "public/logo.png", "next.config.mjs", "vite.config.ts", "webpack.config.js", "react-router.config.ts"]) {
    const head = new Map(expoWeb);
    head.set(globalPath, `${head.get(globalPath) ?? ""}\nexport const changed = 1;`);
    const plan = createSourceCapturePlan({
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      baseFiles: expoWeb,
      headFiles: head,
      changedFiles: [{ status: expoWeb.has(globalPath) ? "modified" : "added", path: globalPath }],
      platform: "web",
    });
    assert.equal(plan.surfaces.every((s) => s.status === "modified"), true, `expected ${globalPath} to expand capture`);
  }

  // React Navigation on web produces concrete "/" paths without scheme and extracts <Link screen="..."> edges.
  const rnWeb = new Map([
    ["package.json", JSON.stringify({ dependencies: { "@react-navigation/native": "7.0.0", "@react-navigation/native-stack": "7.0.0" } })],
    ["index.html", `<!doctype html><html><body><div id="root"></div></body></html>`],
    ["src/App.tsx", `
      import { NavigationContainer } from "@react-navigation/native";
      import { createNativeStackNavigator } from "@react-navigation/native-stack";
      import HomeScreen from "./HomeScreen";
      import FeedScreen from "./FeedScreen";
      const Stack = createNativeStackNavigator();
      const linking = { prefixes: [], config: { screens: { Home: "", Feed: "feed" } } };
      export default function App() {
        return (
          <NavigationContainer linking={linking}>
            <Stack.Navigator>
              <Stack.Screen name="Home" component={HomeScreen} />
              <Stack.Screen name="Feed" component={FeedScreen} />
            </Stack.Navigator>
          </NavigationContainer>
        );
      }
    `],
    ["src/HomeScreen.tsx", `import { Link } from "@react-navigation/native"; export default () => <Link screen="Feed">Feed</Link>;`],
    ["src/FeedScreen.tsx", `export default () => null;`],
  ]);
  const rnInv = discoverRoutes(rnWeb, { platform: "web" });
  assert.equal(rnInv.routes.every((r) => r.provider === "react-navigation"), true);
  assert.deepEqual(rnInv.routes.map((r) => r.path).sort(), ["/", "/feed"]);
  assert.equal(rnInv.navigation.edges.length, 1);
});

test("readSourceSnapshot reads HTML, CSS, SCSS, MDX, and JS content from a real Git commit", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "explore-web-snapshot-"));
  try {
    const git = (...args) => {
      const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test User");
    mkdirSync(path.join(dir, "styles"), { recursive: true });
    writeFileSync(path.join(dir, "index.html"), `<!doctype html><html><head><title>Snap</title><link rel="stylesheet" href="/styles/site.css"><script src="/app.js"></script></head><body><a href="/about.html">About</a></body></html>`);
    writeFileSync(path.join(dir, "about.html"), `<!doctype html><html><head><title>About</title><link rel="stylesheet" href="/styles/site.css"></head><body><h1>About</h1></body></html>`);
    writeFileSync(path.join(dir, "styles/site.css"), `@import "./theme.scss"; body { color: black; }`);
    writeFileSync(path.join(dir, "styles/theme.scss"), `$fg: #111;`);
    writeFileSync(path.join(dir, "app.js"), `export const ok = true;`);
    writeFileSync(path.join(dir, "notes.mdx"), `# Notes`);
    git("add", ".");
    git("commit", "-m", "initial web app");
    const sha = git("rev-parse", "HEAD");

    const snapshot = readSourceSnapshot(dir, sha);
    assert.ok(snapshot.get("index.html").includes("<title>Snap</title>"));
    assert.ok(snapshot.get("styles/site.css").includes("@import"));
    assert.ok(snapshot.get("styles/theme.scss").includes("$fg"));
    assert.ok(snapshot.get("notes.mdx").includes("# Notes"));
    assert.ok(snapshot.get("app.js").includes("ok = true"));

    const inventory = discoverRoutes(snapshot, { platform: "web" });
    assert.equal(inventory.routes.length, 2);
    assert.equal(inventory.routes[0].provider, "static-html");
    const deps = surfaceDependencies(inventory.routes, snapshot, "web");
    assert.deepEqual(deps.unresolved, []);
    const indexRoute = deps.routes.find((r) => r.logicalPath === "/index.html");
    assert.deepEqual(indexRoute.sourceFiles, ["app.js", "index.html", "styles/site.css", "styles/theme.scss"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const fixture of WEB_FIXTURES) {
  test(`real web fixture "${fixture.id}" discovers all expected base and head routes via explicit and auto provider`, () => {
    const baseFiles = readDirectorySnapshot(fixture.baseDir);
    const headFiles = readDirectorySnapshot(fixture.baseDir, fixture.headOverlayDir);
    const commonOptions = {
      platform: "web",
      ...(fixture.config.navigation?.entry ? { entry: fixture.config.navigation.entry } : {}),
      ...(fixture.config.parameters ? { parameters: fixture.config.parameters } : {}),
    };

    // 1. Explicit provider discovery on base.
    const explicitBase = discoverRoutes(baseFiles, { ...commonOptions, provider: fixture.provider });
    // 2. Auto provider discovery on base must resolve to the exact same provider and routes!
    const autoBase = discoverRoutes(baseFiles, { ...commonOptions, provider: "auto" });
    assert.deepEqual(autoBase, explicitBase);
    assert.equal(explicitBase.routes.every((r) => r.provider === fixture.provider), true);

    const expectedBase = fixture.expectedRoutes.filter((r) => (r.variants ?? "both") !== "head");
    assert.deepEqual(
      explicitBase.routes.map((r) => r.path).sort(),
      expectedBase.map((r) => r.url).sort(),
    );
    for (const route of explicitBase.routes) {
      assert.ok(route.path && route.path.startsWith("/"), `${fixture.id}: expected concrete web path for ${route.logicalPath}, got ${route.path}`);
    }
    validateSourceRoutes(explicitBase.routes);
    validateNavigationGraph(explicitBase.navigation, explicitBase.routes.map((r) => r.id));

    // 3. Head (base + overlay) discovery.
    const headInventory = discoverRoutes(headFiles, { ...commonOptions, provider: "auto" });
    const expectedHead = fixture.expectedRoutes.filter((r) => (r.variants ?? "both") !== "base");
    assert.deepEqual(
      headInventory.routes.map((r) => r.path).sort(),
      expectedHead.map((r) => r.url).sort(),
    );
    validateSourceRoutes(headInventory.routes);
    validateNavigationGraph(headInventory.navigation, headInventory.routes.map((r) => r.id));

    // 4. Capture plan base -> head detects added and modified routes deterministically.
    const plan = createSourceCapturePlan({
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      baseFiles,
      headFiles,
      changedFiles: diffSnapshots(baseFiles, headFiles),
      ...commonOptions,
      provider: "auto",
    });
    const addedUrls = plan.surfaces.filter((s) => s.status === "added").map((s) => s.headSurface.path).sort();
    assert.deepEqual(addedUrls, (fixture.expectedAddedRoutes ?? []).sort());

    const changedOrAddedUrls = new Set(
      plan.surfaces
        .filter((s) => s.status === "modified" || s.status === "added")
        .map((s) => s.headSurface.path),
    );
    for (const expectedChanged of fixture.expectedChangedRoutes) {
      const matched = expectedHead.find((r) => r.route === expectedChanged);
      assert.ok(matched && changedOrAddedUrls.has(matched.url), `${fixture.id}: expected ${expectedChanged} (${matched?.url}) to be marked modified`);
    }
  });
}

test("React Router shares the entry and nested shell imports without sharing sibling screens", () => {
  const fixture = WEB_FIXTURES.find(app => app.id === "react-router");
  const baseFiles = readDirectorySnapshot(fixture.baseDir);
  const main = baseFiles.get("src/main.jsx");
  baseFiles.set("src/main.jsx", 'import Banner from "./Banner";\n' + main.replace("<RouterProvider", "<Banner /><RouterProvider"));
  baseFiles.set("src/Banner.jsx", 'import { title } from "/src/title"; export default () => <header>{title}</header>;');
  baseFiles.set("src/title.js", 'export const title = "Summer";');
  for (const [file, replacement] of [
    ["src/main.jsx", main],
    ["src/Banner.jsx", "export default () => <header>Winter</header>;"],
    ["src/title.js", 'export const title = "Winter";'],
    ["src/routes/Products.jsx", "export default () => <main>Winter</main>;"],
  ]) {
    const headFiles = new Map(baseFiles).set(file, replacement);
    const plan = createSourceCapturePlan({
      baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles,
      changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web", parameters: fixture.config.parameters,
    });
    assert.equal(plan.conservative, false);
    assert.deepEqual(plan.surfaces.filter(row => row.status === "modified").map(row => row.headSurface.logicalPath).sort(),
      file.includes("/routes/") ? ["/products"] : ["/", "/products", "/products/:id", "/settings"], file);
  }
});

test("an inline React Router screen tracks a reused route component without changing its siblings", () => {
  const baseFiles = new Map([
    ["index.html", '<script type="module" src="/src/main.jsx"></script>'],
    ["src/main.jsx", `
      import { createBrowserRouter } from "react-router-dom";
      import Products from "./Products";
      import About from "./About";
      const Home = () => <main><Products /></main>;
      export const router = createBrowserRouter([
        { path: "/", Component: Home },
        { path: "/products", Component: Products },
        { path: "/about", Component: About },
      ]);
    `],
    ["src/Products.jsx", "export default () => <h1>Products</h1>;"],
    ["src/About.jsx", "export default () => <h1>About</h1>;"],
  ]);
  const entry = baseFiles.get("src/main.jsx");
  for (const home of [
    entry,
    entry.replace("const Home = () => <main><Products /></main>;",
      "function Featured() { return <Products />; } const Home = () => <Featured />;"),
    entry.replace("Component: Home", "element: <Home />"),
    entry.replace('from "./Products"', 'from "/src/Products.jsx"'),
  ]) {
    baseFiles.set("src/main.jsx", home);
    for (const [file, expected] of [["Products", ["/", "/products"]], ["About", ["/about"]]]) {
      const headFiles = new Map(baseFiles).set(`src/${file}.jsx`, "export default () => <h1>Sale</h1>;");
      const plan = createSourceCapturePlan({
        baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles,
        changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web",
      });
      assert.deepEqual(plan.surfaces.filter(row => row.status === "modified").map(row => row.headSurface.path).sort(), expected);
      assert.deepEqual(plan.surfaces.filter(row => row.headCapture).map(row => row.headSurface.path).sort(), expected);
    }
  }
  const separate = new Map(baseFiles).set("src/main.jsx", 'import "./router";').set("src/router.jsx", entry);
  const routes = discoverRoutes(separate, { platform: "web" }).routes;
  const home = surfaceDependencies(routes, separate, "web").routes.find(route => route.logicalPath === "/");
  assert.ok(home.sourceFiles.includes("src/Products.jsx"));
  assert.ok(!home.sourceFiles.includes("src/About.jsx"));
});

for (const [name, products, element] of [
  ["a lazy route reused inline", 'const Products = lazy(() => import("./Products"));', "<Home />"],
  ["a local child in an imported wrapper", 'import Products from "./Products";', "<Frame><Home /></Frame>"],
]) {
  test(`React Router follows ${name}`, () => {
    const baseFiles = new Map([
      ["index.html", '<script type="module" src="/src/main.jsx"></script>'],
      ["src/main.jsx", `
        import { lazy } from "react";
        import { createBrowserRouter, RouterProvider } from "react-router-dom";
        import Frame from "/src/Frame.jsx";
        import About from "./About";
        import { title } from "./siteConfig";
        ${products}
        const Home = () => <main>{title}<Products /></main>;
        const router = createBrowserRouter([
          { path: "/", element: ${element} },
          { path: "/products", Component: Products },
          { path: "/about", Component: About },
        ]);
        export const App = () => <><header>{title}</header><RouterProvider router={router} /></>;
      `],
      ["src/Frame.jsx", "export default ({children}) => <div>{children}</div>;"],
      ["src/Products.jsx", "export default () => <h1>Products</h1>;"],
      ["src/About.jsx", "export default () => <h1>About</h1>;"],
      ["src/siteConfig.ts", 'export const title = "Summer";'],
    ]);
    for (const [file, source, expected] of [
      ["src/siteConfig.ts", 'export const title = "Winter";', ["/", "/about", "/products"]],
      ["src/Products.jsx", "export default () => <h1>Sale</h1>;", ["/", "/products"]],
      ["src/About.jsx", "export default () => <h1>Team</h1>;", ["/about"]],
    ]) {
      const headFiles = new Map(baseFiles).set(file, source);
      const plan = createSourceCapturePlan({
        baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles,
        changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web",
      });
      assert.deepEqual(plan.surfaces.filter(row => row.headCapture).map(row => row.headSurface.path).sort(), expected, file);
    }
  });
}

test("React Router keeps a colocated loader local while a separate shell shares the inline screen's config", () => {
  const baseFiles = new Map([
    ["index.html", '<script type="module" src="/src/main.jsx"></script>'],
    ["src/main.jsx", `
      import { RouterProvider } from "react-router-dom";
      import { router } from "./router";
      import { title } from "./siteConfig";
      export const App = () => <><header>{title}</header><RouterProvider router={router} /></>;
    `],
    ["src/router.jsx", `
      import { createBrowserRouter } from "react-router-dom";
      import { Products, loader } from "./Products";
      import { title } from "./siteConfig";
      const Home = () => <main>{title}</main>;
      export const router = createBrowserRouter([
        { path: "/", Component: Home },
        { path: "/products", Component: Products, loader },
      ]);
    `],
    ["src/Products.jsx", "export const Products = () => <h1>Products</h1>; export const loader = () => null;"],
    ["src/siteConfig.ts", 'export const title = "Summer";'],
  ]);
  for (const [file, before, after, expected] of [
    ["src/Products.jsx", ">Products<", ">Sale<", ["/products"]],
    ["src/siteConfig.ts", "Summer", "Winter", ["/", "/products"]],
  ]) {
    const headFiles = new Map(baseFiles).set(file, baseFiles.get(file).replace(before, after));
    const plan = createSourceCapturePlan({
      baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles,
      changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web",
    });
    assert.deepEqual(plan.surfaces.filter(row => row.headCapture).map(row => row.headSurface.path).sort(), expected, file);
  }
});

test("Next.js accepts saved router IDs for parameters and exclusions across a migration", () => {
  const baseFiles = new Map([
    ["package.json", JSON.stringify({ dependencies: { next: "*" } })],
    ["pages/blog/[slug].tsx", "export default () => <main>Old</main>;"],
  ]);
  const headFiles = new Map(baseFiles);
  headFiles.delete("pages/blog/[slug].tsx");
  headFiles.set("app/blog/[slug]/page.tsx", "export default () => <main>New</main>;");
  const options = { baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles,
    changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web" };
  // IDs emitted by each router before cross-router pairing.
  const legacy = ["nextjs-pages-blog-slug-11846c61d895", "nextjs-app-blog-slug-4c8ad0eaa154"];
  for (const key of legacy) {
    const parameters = { [key]: { slug: "launch-day" } };
    const { surfaces } = createSourceCapturePlan({ ...options, parameters });
    assert.equal(surfaces.length, 1);
    const [row] = surfaces;
    assert.equal(row.status, "modified");
    assert.equal(row.baseSurface.path, "/blog/launch-day");
    assert.equal(row.headSurface.path, "/blog/launch-day");
    assert.ok(!legacy.includes(row.id));
    const excluded = createSourceCapturePlan({ ...options, parameters, exclude: [key] });
    assert.deepEqual(excluded.excludedSurfaceIds, [row.id]);
    assert.deepEqual(excluded.baseCaptureSurfaceIds, []);
    assert.deepEqual(excluded.headCaptureSurfaceIds, []);
    const summary = summarizeRouteEntry([row.headSurface], excluded.navigation.head, {
      app: { platform: "web" }, parameters, exploration: { exclude: [key] },
      setup: [{ action: "open", url: "/start", requiresRoute: key }],
    });
    assert.deepEqual(summary.unusedParameterKeys, []);
    assert.deepEqual(summary.unknownExcludedRoutes, []);
    assert.deepEqual(summary.unknownSetupRoutes, []);
    assert.ok(summary.routes[0].excluded && summary.routes[0].openedBySetup);
    const preferred = createSourceCapturePlan({ ...options, parameters: { ...parameters, [row.id]: { slug: "current" } } });
    assert.equal(preferred.surfaces[0].headSurface.path, "/blog/current");
  }
  assert.deepEqual(createSourceCapturePlan({ ...options, exclude: legacy }).headCaptureSurfaceIds, []);
  assert.throws(() => createSourceCapturePlan({ ...options, exclude: [legacy[0] + "x"] }), /not source routes/);
});

test("Next.js keeps one comparison when a page moves between routers", () => {
  const baseFiles = new Map([
    ["package.json", JSON.stringify({ dependencies: { next: "*" } })],
    ["app/page.tsx", "export default () => <main>Home</main>;"],
    ["pages/pricing.tsx", "export default () => <main>Old</main>;"],
  ]);
  const headFiles = new Map(baseFiles);
  headFiles.delete("pages/pricing.tsx");
  headFiles.set("app/(site)/pricing/page.tsx", "export default () => <main>New</main>;");
  const plan = createSourceCapturePlan({
    baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles,
    changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web",
  });
  const changed = plan.surfaces.filter(row => row.baseCapture || row.headCapture);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, "modified");
  assert.equal(changed[0].baseSurface.provider, "nextjs-pages");
  assert.equal(changed[0].headSurface.provider, "nextjs-app");
  assert.equal(changed[0].baseCapture && changed[0].headCapture, true);
});

test("auto discovers both Next.js routers and scopes changes to the affected route", () => {
  const baseFiles = new Map([
    ["package.json", JSON.stringify({ dependencies: { next: "*" } })],
    ["app/page.tsx", "export default () => <main>Home</main>;"],
    ["pages/index.tsx", "export default () => null;"],
    ["pages/legacy.tsx", "export default () => <main>Old</main>;"],
  ]);
  const headFiles = new Map(baseFiles).set("pages/legacy.tsx", "export default () => <main>New</main>;");
  for (const mode of ["changes", "all"]) {
    const plan = createSourceCapturePlan({
      baseSha: BASE_SHA, headSha: HEAD_SHA, baseFiles, headFiles, mode, provider: "auto",
      changedFiles: diffSnapshots(baseFiles, headFiles), platform: "web",
    });
    assert.deepEqual(plan.surfaces.map(row => row.headSurface.routeFile), ["app/page.tsx", "pages/legacy.tsx"]);
    assert.deepEqual(plan.surfaces.filter(row => row.headCapture).map(row => row.headSurface.path),
      mode === "changes" ? ["/legacy"] : ["/", "/legacy"]);
  }
  assert.deepEqual(discoverRoutes(baseFiles, { platform: "web", provider: "nextjs-app" }).routes.map(route => route.path), ["/"]);
});

test("native auto discovery ignores a parallel browser router", () => {
  const files = readDirectorySnapshot(WEB_FIXTURES.find(app => app.id === "react-navigation-web").baseDir);
  files.set("package.json", JSON.stringify({ dependencies: { expo: "*", "@react-navigation/native": "*", "react-router-dom": "*" } }));
  files.set("src/App.web.tsx", 'import { createBrowserRouter } from "react-router-dom"; export const router = createBrowserRouter([{ path: "/site", element: <div /> }]);');
  for (const platform of ["ios", "android"]) {
    const result = discoverRoutes(files, { platform, scheme: "example" });
    assert.deepEqual(result.routes.map(route => route.path).sort(), ["/", "/feed", "/settings"]);
    assert.ok(result.routes.every(route => route.provider === "react-navigation"));
  }
  assert.deepEqual(discoverRoutes(files, { platform: "web" }).routes.map(route => route.path), ["/site"]);
});
