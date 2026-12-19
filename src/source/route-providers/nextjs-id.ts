import { createHash } from "node:crypto";

function routeId(prefix: string, logicalPath: string): string {
  const slug = logicalPath.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `${prefix}-${slug}-${createHash("sha256").update(`${prefix}:${logicalPath}`).digest("hex").slice(0, 12)}`;
}

/** Only the first ID is emitted. Saved config keys still work after a router migration. */
export function nextRouteIds(logicalPath: string, provider: "nextjs-app" | "nextjs-pages") {
  const other = provider === "nextjs-app" ? "nextjs-pages" : "nextjs-app";
  return [routeId("nextjs", logicalPath), routeId(provider, logicalPath), routeId(other, logicalPath)] as const;
}
