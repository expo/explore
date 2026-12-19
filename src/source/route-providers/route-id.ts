import { createHash } from "node:crypto";
import type { SourceRoute } from "../../contracts/source-route.js";
import { nextRouteIds } from "./nextjs-id.js";

/** IDs saved before a Next.js router migration remain valid configuration keys. */
export function sourceRouteIds(route: SourceRoute): readonly string[] {
  return route.provider === "nextjs-app" || route.provider === "nextjs-pages"
    ? nextRouteIds(route.logicalPath, route.provider) : [route.id];
}

export function sourceRouteNames(route: SourceRoute): string[] {
  return [...sourceRouteIds(route), route.route, route.logicalPath, ...(route.path ? [route.path, route.path.split("?")[0]!] : [])];
}

export function sourceRouteId(provider: SourceRoute["provider"], identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `${provider === "expo-router" ? "expo" : "rn"}-${slug}-${createHash("sha256").update(`${provider}:${identity}`).digest("hex").slice(0, 12)}`;
}
