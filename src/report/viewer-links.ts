export const DEFAULT_VIEWER_ORIGIN = "https://explore-preview.expo.app";

/**
 * Every link a public review comment publishes, built in one place from the Viewer's URL grammar:
 * the report page (the hosted root) names the run attempt and its report artifact, `focus=`
 * narrows the diff filter to one status, and `screen=` plus `view=compare` opens one changed
 * surface in Compare.
 */
export type ViewerDeepLinks = {
  /** The review as the Viewer opens it by default: Map canvas, Changes rail. */
  open: string;
  /** Changes rail filtered to one diff status, with the Diff inspector selected. */
  focus: (status: "added" | "modified" | "removed") => string;
  /** One changed surface in Compare: large Before and After, and the other changes one key away. */
  surface: (surfaceId: string) => string;
};

/** A hosted preview: the Viewer and its report served from one token-gated Expo Hosting deployment. */
export type PreviewLinks = ViewerDeepLinks & {
  /** Epoch milliseconds after which the deployment's Worker stops serving the report; null when the link does not expire. */
  expiresAt: number | null;
};

export type ViewerLinks = {
  /** Absent until the report artifact is uploaded; the comment then links only GitHub pages. */
  viewer: ViewerDeepLinks | null;
  /** Set once `ci:deploy` has verified a hosted preview; the comment then links to it as **Explore report**. */
  preview?: PreviewLinks;
  /** Set by `ci:report` when `report.preview` asks for a hosted preview that `ci:deploy` has not published yet: the
      comment says the report is not ready rather than linking the central Viewer's download-and-drop page. */
  deploying?: true;
  /** GitHub's download page for the uploaded report ZIP; null before upload. */
  download: string | null;
  /** The GitHub Actions run attempt that produced the review. */
  run: string;
  /** The repository-owned configuration file at the reviewed head commit. */
  config: string;
  /** The Actions run page anchor that lists uploaded artifacts. */
  artifacts: string;
};

export type ViewerLinkInput = {
  /** Viewer URL as configured (`https://host/map` or an origin). Only its origin is used. */
  viewerUrl?: string;
  /** Stable GitHub upload-artifact URL; only set after upload succeeds. */
  artifactUrl?: string;
  /** Published preview or static site URL (e.g. EAS `/p/<token>` or GitHub Pages `https://org.github.io/repo/explore/pr-42/`). */
  previewUrl?: string;
  /** Optional expiry epoch milliseconds for `previewUrl` (defaults to null / non-expiring). */
  previewExpiresAt?: number | null;
  repository: string;
  headSha: string;
  runId: string;
  runAttempt: string;
  /** Set by the matrix workflows; the Viewer then downloads the platform-suffixed report artifact. */
  platform?: "ios" | "android" | "web";
  /** The capture target's id when the run captures several (wins over `platform`); the artifact is suffixed with it. */
  target?: string;
  configPath: string;
};

/** The target id grammar (TARGET_ID_PATTERN, minus the names isTargetId reserves). */
const TARGET_ID = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * The query parameter that selects a target's report: `platform=<id>` for a target named after its platform, so links for
 * configs without targets stay byte-identical and old Workers and Viewers still read them; `target=<id>` for any other.
 */
export function targetParameter(id: string): ["platform" | "target", string] {
  if (!TARGET_ID.test(id) || ["base", "head", "report"].includes(id) || id.startsWith("install-")) throw new Error("target id is invalid");
  return [id === "ios" || id === "android" || id === "web" ? "platform" : "target", id];
}

const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/;
// A secondary appearance surface is `<route>@<scheme>` (see schemeScreenId).
const SURFACE_ID = /^[A-Za-z0-9._-]{1,200}(@(light|dark))?$/;

function safeHttpUrl(value: string, label: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an absolute URL`); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /[\u0000-\u0020\u007f]/.test(value)) {
    throw new Error(`${label} must be an HTTP URL without credentials or whitespace`);
  }
  return url;
}

function repositoryPath(repository: string): string {
  const segments = repository.split("/");
  if (segments.length !== 2 || segments.some((segment) => !/^[A-Za-z0-9._-]{1,100}$/.test(segment))) {
    throw new Error("repository must be owner/name");
  }
  return segments.map(encodeURIComponent).join("/");
}

const PREVIEW_PATH = /^\/p\/[a-z2-7]{32}$/;
const STATIC_SITE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

function isSafeStaticSitePathname(pathname: string, requireTrailingSlash: boolean): boolean {
  if (requireTrailingSlash && !pathname.endsWith("/")) return false;
  if (pathname === "/p" || pathname.startsWith("/p/")) return false;
  if (pathname.includes("\\")) return false;
  const trimmed = pathname.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return true;
  return trimmed.split("/").every(segment => segment !== "." && segment !== ".." && STATIC_SITE_SEGMENT.test(segment));
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function buildDeepLinks(baseUrl: string, expiresAt: number | null, target?: string): PreviewLinks {
  const selection = target ? targetParameter(target) : undefined;
  const make = (params: Record<string, string> = {}) => {
    const link = new URL(baseUrl);
    // Several targets share one page; `platform` or `target` picks this report's archive.
    if (selection) link.searchParams.set(...selection);
    for (const [key, value] of Object.entries(params)) link.searchParams.set(key, value);
    return link.href;
  };
  return {
    open: make(),
    expiresAt,
    focus: (status) => make({ focus: status, inspect: "diff" }),
    surface: (id) => {
      if (!SURFACE_ID.test(id)) throw new Error("route id is invalid");
      return make({ view: "compare", screen: id });
    },
  };
}

/**
 * Deep links on a self-contained static Explore site (such as GitHub Pages `https://org.github.io/repo/explore/pr-42/`).
 * Preserves the full subpath, normalizes a trailing slash, and appends `?target=<id>` (or `?platform=<id>`) and Viewer deep-link params.
 */
export function staticSiteLinks(siteUrl: string, target?: string): PreviewLinks {
  const url = safeHttpUrl(siteUrl, "static site URL");
  const allowedProtocol = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  if (!allowedProtocol || url.search || url.hash || !isSafeStaticSitePathname(url.pathname, false)) {
    throw new Error("static site URL must be an https directory URL without a query or fragment");
  }
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return buildDeepLinks(url.href, null, target);
}

/** Deep links on a verified preview URL (`https://<project>--<id>.expo.app/p/<token>` or a static site directory URL), same grammar as the central Viewer. */
export function previewLinks(previewUrl: string, expiresAt: number | null, target?: string): PreviewLinks {
  const url = safeHttpUrl(previewUrl, "preview URL");
  const isTokenPage = PREVIEW_PATH.test(url.pathname);
  const isStaticDir = isSafeStaticSitePathname(url.pathname, true);
  if (url.protocol !== "https:" || url.search || url.hash || (!isTokenPage && !isStaticDir)) {
    throw new Error("preview URL must be an https token page or static site URL without a query or fragment");
  }
  if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= 0)) throw new Error("preview expiry must be a timestamp or null");
  return buildDeepLinks(url.href, expiresAt, target);
}

export function viewerLinks(input: ViewerLinkInput): ViewerLinks {
  const viewer = safeHttpUrl(input.viewerUrl ?? DEFAULT_VIEWER_ORIGIN, "viewer URL");
  if (!/^[0-9a-f]{40}$/.test(input.headSha)) throw new Error("headSha must be a full lowercase commit");
  if (!SAFE_ID.test(input.runId) || !SAFE_ID.test(input.runAttempt)) throw new Error("run identifiers are invalid");
  if (input.configPath.startsWith("/") || input.configPath.includes("\\")
    || input.configPath.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("configPath must be a relative repository path");
  }
  const repository = `https://github.com/${repositoryPath(input.repository)}`;
  const targetId = input.target ?? input.platform;
  const selection = targetId ? targetParameter(targetId) : undefined;
  const artifact = input.artifactUrl ? safeHttpUrl(input.artifactUrl, "artifact URL") : undefined;
  if (artifact && (artifact.origin !== "https://github.com" || artifact.search || artifact.hash
    || !new RegExp(`^/${repositoryPath(input.repository).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/actions/runs/${input.runId}/artifacts/[1-9][0-9]*$`).test(artifact.pathname))) {
    throw new Error("artifact URL must identify an artifact from this repository and run");
  }
  const preview = input.previewUrl
    ? (PREVIEW_PATH.test(safeHttpUrl(input.previewUrl, "preview URL").pathname)
      ? previewLinks(input.previewUrl, input.previewExpiresAt ?? null, targetId)
      : staticSiteLinks(input.previewUrl, targetId))
    : undefined;
  return {
    viewer: artifact ? (() => {
      const make = (params: Record<string, string> = {}) => {
        const url = new URL("/", viewer.origin);
        url.searchParams.set("repo", input.repository);
        url.searchParams.set("run", input.runId);
        url.searchParams.set("attempt", input.runAttempt);
        if (selection) url.searchParams.set(...selection);
        url.searchParams.set("artifact", artifact.pathname.split("/").at(-1)!);
        for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
        return url.href;
      };
      return { open: make(), focus: (status: "added" | "modified" | "removed") => make({ focus: status, inspect: "diff" }),
        surface: (id: string) => {
          if (!SURFACE_ID.test(id)) throw new Error("route id is invalid");
          return make({ view: "compare", screen: id });
        } };
    })() : null,
    ...(preview ? { preview } : {}),
    download: artifact ? artifact.href : null,
    run: `${repository}/actions/runs/${encodeURIComponent(input.runId)}/attempts/${encodeURIComponent(input.runAttempt)}`,
    config: `${repository}/blob/${input.headSha}/${input.configPath.split("/").map(encodeURIComponent).join("/")}`,
    artifacts: `${repository}/actions/runs/${encodeURIComponent(input.runId)}#artifacts`,
  };
}
