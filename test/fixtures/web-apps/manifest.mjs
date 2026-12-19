// Metadata for the real, runnable web fixture apps used by Explore's web end-to-end checks.
// Each fixture has a `base` tree and a `head-overlay` tree. The `head` commit is `base` with the overlay copied on top.
// `verify-fixtures.mjs` builds, serves, and renders both variants of every fixture in headless Chromium.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WEB_APPS_ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {object} RouteExpectation
 * @property {string} route    Source route pattern (what a route provider discovers).
 * @property {string} url      Concrete URL path to open (dynamic segments filled in).
 * @property {string} heading  Visible heading text expected on the base build (and head unless `headHeading` is set).
 * @property {string} [headHeading] Heading text expected on the head build when it differs.
 * @property {"base"|"head"|"both"} [variants] Variants where the route exists. Defaults to "both".
 */

/**
 * @typedef {object} WebFixture
 * @property {string} id
 * @property {string} name
 * @property {import("../../../src/contracts/source-route.js").SourceRouteProvider} provider
 * @property {string} baseDir
 * @property {string} headOverlayDir
 * @property {boolean} hasPackageJson
 * @property {{ kind: "static", outDir: string, spaFallback: boolean } | { kind: "next" }} serve
 * @property {string} [buildCommand]
 * @property {Record<string, unknown>} config  Explore `.explore/config.yaml` content (as an object) for this app.
 * @property {RouteExpectation[]} expectedRoutes
 * @property {string[]} expectedChangedRoutes   Routes whose rendering differs between base and head.
 * @property {string[]} expectedUnchangedRoutes Routes that render identically in base and head.
 * @property {string[]} [expectedAddedRoutes]   Routes that exist only in head.
 */

const fixtureDir = (id, part) => path.join(WEB_APPS_ROOT, id, part);

/** A dashboard revision paired with a stable secondary page for false-positive checks. */
function dashboard(id, name, heading, secondary, secondaryHeading) {
  return {
    id, name,
    provider: "static-html",
    baseDir: fixtureDir(id, "base"),
    headOverlayDir: fixtureDir(id, "head-overlay"),
    hasPackageJson: false,
    serve: { kind: "static", outDir: ".", spaFallback: false },
    config: {
      app: { name, platform: "web" },
      navigation: { provider: "static-html" },
      web: { framework: "static-html", staticDir: "." },
    },
    expectedRoutes: [
      { route: "/index.html", url: "/index.html", heading },
      { route: secondary, url: secondary, heading: secondaryHeading },
    ],
    expectedChangedRoutes: ["/index.html"],
    expectedUnchangedRoutes: [secondary],
  };
}

/** @type {WebFixture[]} */
export const WEB_FIXTURES = [
  dashboard("ledger", "Ledger", "Overview", "/transactions.html", "Transactions"),
  dashboard("github-issues", "GitHub Issues", "All issues", "/assigned.html", "Assigned to me"),
  {
    id: "static-html",
    name: "Plain HTML, CSS, and JavaScript",
    provider: "static-html",
    baseDir: fixtureDir("static-html", "base"),
    headOverlayDir: fixtureDir("static-html", "head-overlay"),
    hasPackageJson: false,
    serve: { kind: "static", outDir: ".", spaFallback: false },
    config: {
      app: { name: "Static HTML Fixture", platform: "web" },
      navigation: { provider: "static-html" },
      web: { framework: "static-html", staticDir: "." },
    },
    expectedRoutes: [
      { route: "/index.html", url: "/index.html", heading: "Static HTML Home" },
      { route: "/pricing.html", url: "/pricing.html", heading: "Pricing" },
      { route: "/docs/index.html", url: "/docs/index.html", heading: "Documentation" },
      { route: "/about.html", url: "/about.html", heading: "About us", variants: "head" },
    ],
    // The head stylesheet changes the shared hero color, so the home hero changes too.
    expectedChangedRoutes: ["/pricing.html", "/index.html"],
    expectedUnchangedRoutes: ["/docs/index.html"],
    expectedAddedRoutes: ["/about.html"],
  },
  {
    id: "react-router",
    name: "React + React Router (Vite)",
    provider: "react-router",
    baseDir: fixtureDir("react-router", "base"),
    headOverlayDir: fixtureDir("react-router", "head-overlay"),
    hasPackageJson: true,
    buildCommand: "npm run build",
    serve: { kind: "static", outDir: "dist", spaFallback: true },
    config: {
      app: { name: "React Router Fixture", platform: "web" },
      navigation: { provider: "react-router", entry: "src/router.jsx" },
      web: { framework: "react-router", build: "npm run build", staticDir: "dist" },
      parameters: { "/products/:id": { id: "starter" } },
    },
    expectedRoutes: [
      { route: "/", url: "/", heading: "React Router Home" },
      { route: "/products", url: "/products", heading: "Product catalog" },
      { route: "/products/:id", url: "/products/starter", heading: "Starter Kit" },
      { route: "/settings", url: "/settings", heading: "Settings" },
    ],
    expectedChangedRoutes: ["/products"],
    expectedUnchangedRoutes: ["/", "/products/:id", "/settings"],
  },
  {
    id: "nextjs-app",
    name: "Next.js App Router",
    provider: "nextjs-app",
    baseDir: fixtureDir("nextjs-app", "base"),
    headOverlayDir: fixtureDir("nextjs-app", "head-overlay"),
    hasPackageJson: true,
    buildCommand: "npm run build",
    serve: { kind: "next" },
    config: {
      app: { name: "Next.js App Router Fixture", platform: "web" },
      navigation: { provider: "nextjs-app" },
      web: { framework: "nextjs", build: "npm run build", start: "npm run start -- -p $PORT" },
      parameters: { "/dashboard/[team]": { team: "acme" } },
    },
    expectedRoutes: [
      { route: "/", url: "/", heading: "Next.js App Router Home" },
      { route: "/pricing", url: "/pricing", heading: "Plans and pricing" },
      { route: "/dashboard/[team]", url: "/dashboard/acme", heading: "Dashboard for acme" },
    ],
    expectedChangedRoutes: ["/pricing"],
    expectedUnchangedRoutes: ["/", "/dashboard/[team]"],
  },
  {
    id: "nextjs-pages",
    name: "Next.js Pages Router",
    provider: "nextjs-pages",
    baseDir: fixtureDir("nextjs-pages", "base"),
    headOverlayDir: fixtureDir("nextjs-pages", "head-overlay"),
    hasPackageJson: true,
    buildCommand: "npm run build",
    serve: { kind: "next" },
    config: {
      app: { name: "Next.js Pages Router Fixture", platform: "web" },
      navigation: { provider: "nextjs-pages" },
      web: { framework: "nextjs", build: "npm run build", start: "npm run start -- -p $PORT" },
      parameters: { "/blog/[slug]": { slug: "hello-world" } },
    },
    expectedRoutes: [
      { route: "/", url: "/", heading: "Next.js Pages Router Home" },
      { route: "/about", url: "/about", heading: "About this site", headHeading: "About our team" },
      { route: "/blog/[slug]", url: "/blog/hello-world", heading: "Hello World" },
    ],
    expectedChangedRoutes: ["/about"],
    expectedUnchangedRoutes: ["/", "/blog/[slug]"],
  },
  {
    id: "expo-web",
    name: "Expo Web (Expo Router, Metro)",
    provider: "expo-router",
    baseDir: fixtureDir("expo-web", "base"),
    headOverlayDir: fixtureDir("expo-web", "head-overlay"),
    hasPackageJson: true,
    buildCommand: "npx expo export --platform web --output-dir dist",
    serve: { kind: "static", outDir: "dist", spaFallback: true },
    config: {
      app: { name: "Expo Web Fixture", platform: "web" },
      navigation: { provider: "expo-router" },
      web: { framework: "expo-web", build: "npx expo export --platform web --output-dir dist", staticDir: "dist" },
    },
    expectedRoutes: [
      { route: "/", url: "/", heading: "Expo Web Home" },
      { route: "/explore", url: "/explore", heading: "Explore places", headHeading: "Discover new places" },
      { route: "/profile", url: "/profile", heading: "Your profile" },
    ],
    expectedChangedRoutes: ["/explore"],
    expectedUnchangedRoutes: ["/", "/profile"],
  },
  {
    id: "react-navigation-web",
    name: "React Navigation (react-native-web + Vite)",
    provider: "react-navigation",
    baseDir: fixtureDir("react-navigation-web", "base"),
    headOverlayDir: fixtureDir("react-navigation-web", "head-overlay"),
    hasPackageJson: true,
    buildCommand: "npm run build",
    serve: { kind: "static", outDir: "dist", spaFallback: true },
    config: {
      app: { name: "React Navigation Web Fixture", platform: "web" },
      navigation: { provider: "react-navigation", entry: "src/App.tsx" },
      web: { framework: "vite", build: "npm run build", staticDir: "dist" },
    },
    expectedRoutes: [
      { route: "/", url: "/", heading: "React Navigation Home" },
      { route: "/feed", url: "/feed", heading: "Latest updates", headHeading: "Breaking product news" },
      { route: "/settings", url: "/settings", heading: "Settings" },
    ],
    expectedChangedRoutes: ["/feed"],
    expectedUnchangedRoutes: ["/", "/settings"],
  },
];

export function webFixture(id) {
  const fixture = WEB_FIXTURES.find(item => item.id === id);
  if (!fixture) throw new Error(`Unknown web fixture ${id}`);
  return fixture;
}
