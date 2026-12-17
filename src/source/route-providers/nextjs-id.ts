import { createHash } from "node:crypto";

/** Keep a page paired across revisions when only its Next.js router changes. */
export function nextRouteId(logicalPath: string): string {
  const slug = logicalPath.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "index";
  return `nextjs-${slug}-${createHash("sha256").update(`nextjs:${logicalPath}`).digest("hex").slice(0, 12)}`;
}
