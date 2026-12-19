import { toolPath, type ToolCommand } from "../shared/tool-command.js";
import { unattributedIssue } from "../capture/health.js";
import { appearancePairs, bundleColorSchemes, failedPassOutcome, type ColorScheme } from "../capture/appearance.js";
import { launchSurfaceId, systemRegions as defaultSystemRegions, type SystemRegion } from "../contracts/capture.js";
import { readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import type { CaptureBundle, PublicSurfaceReview, PublicVisualVerdict } from "../contracts/capture.js";
import { serializeCiError, toCiError } from "../shared/ci-errors.js";
import {
  compareSurfaceEvidence,
  type ComparatorSurfaceImpact,
  type MatchedSurfaceSide,
} from "./evidence-comparator.js";
import { summarizeReviewerChanges, type WhatChangedSummary } from "./reviewer-changes.js";
import { runtimeEvidenceInputFromMap, type RuntimeExecutionContext } from "./runtime-adapter.js";
import { projectRuntimeEvidence } from "./runtime-evidence.js";
import { surfaceSourceScope, type SourceCapturePlan, type SurfaceSourceScope } from "../source/capture-plan.js";
import { ExploreStore, validateMap } from "../map/store.js";
import type { SourceRoute } from "../contracts/source-route.js";
import type { ExploreMap, Platform } from "../types.js";
import {
  assessVisualMeasurements,
  diffScreenshots,
  diffScreenshotsInNode,
  type ScreenshotDiffMeasurement,
  type VisualDiffRegion,
  type VisualEvidenceAssessment,
} from "./visual-evidence.js";
import { AGENT_DEVICE_VERSION } from "../shared/agent-device-version.js";
import { STATUS_BAR_BAND_PERCENT, decodePng, differentPixelsInRect, maxColorDistance, type DecodedFrame } from "../shared/png-evidence.js";
import type { RegionMove, RegionShift } from "./region-shift.js";
import { measureRegionMovesInWorker } from "./region-shift-worker.js";
import { caretOnly } from "./text-caret.js";
import { availableParallelism } from "node:os";

export const DEFAULT_VISUAL_THRESHOLD = 0.1;
export const DEFAULT_EVIDENCE_TIME_BUDGET_MS = 10 * 60_000;
const MAX_DESCRIPTION_LENGTH = 160;
const MAX_REGIONS = 8;
const VISUAL_TOOL = `agent-device@${AGENT_DEVICE_VERSION}`;
const NODE_VISUAL_TOOL = "explore-pixel-diff";

/** One captured side of the public review: its export directory, bundle, and optional runtime map. */
export type PublicEvidenceSide = {
  directory: string;
  bundle: CaptureBundle;
  /** The exported `screen-map.json`; absent when only cached screenshots were restored. */
  map?: ExploreMap;
  /** The Expo Simulators execution context recorded for that capture. */
  execution?: RuntimeExecutionContext;
  /** Why `execution` is absent although the export shipped an `execution.json`. */
  executionIssue?: string;
};

export type PublicSurfaceAssessment = {
  visual?: PublicVisualVerdict;
  review?: PublicSurfaceReview;
};

export type PublicCaptureHealth = {
  planned: number; captured: number; verified: number; unverified: number; unavailable: number;
};

export type PublicEvidenceDiagnostic = {
  surfaceId: string;
  side?: "base" | "head";
  code: string; stage: string; message: string; nextAction: string; retryable: boolean;
};

export type PublicEvidenceSummary = {
  /** Null when the diff tool was unavailable, so the comment falls back to source status. */
  visual: {
    compared: number; modified: number; unchanged: number; needsReview: number; failed: number;
    threshold: number; tool: string;
    /** First few failure messages, for the run log. Never shown to reviewers. */
    errors: string[];
  } | null;
  accessibility: { compared: number; described: number; failed: number; skipped: number; errors: string[] } | null;
  /** Final verdicts of compared surfaces; variants are runtime-state differences, not review targets. */
  review?: { modified: number; needsReview: number; variants: number; unchanged: number };
  capture: { base: PublicCaptureHealth; head: PublicCaptureHealth };
  comparison: { planned: number; eligible: number; skipped: number };
  /** Every unavailable or unverified requested side, plus operational comparison errors. */
  diagnostics: PublicEvidenceDiagnostic[];
  /**
   * Each appearance pass of a side that failed while its primary one captured (the bundle's `sessionFailures`), with how
   * many of its frames the failure left unavailable: the comment names it once, not once per frame.
   */
  sessionFailures?: PublicSessionFailure[];
};

export type PublicSessionFailure = { side: "base" | "head"; scheme: ColorScheme; frames: number;
  code: string; stage: string; message: string; nextAction: string; retryable: boolean };

const MAX_SUMMARY_ERRORS = 5;

function recordError(errors: string[], surfaceId: string, error: unknown): void {
  if (errors.length >= MAX_SUMMARY_ERRORS) return;
  const message = error instanceof Error ? error.message : String(error);
  errors.push(truncate(`${surfaceId}: ${message}`));
}

export type PublicEvidenceResult = {
  surfaces: Record<string, PublicSurfaceAssessment>;
  summary: PublicEvidenceSummary;
};

type PlanSurface = SourceCapturePlan["surfaces"][number];

/** Read an exported map from a side directory and check it structurally and semantically. */
export async function readExportedMap(
  directory: string,
  options: { checkArtifacts?: boolean } = {},
): Promise<ExploreMap> {
  const store = new ExploreStore(directory);
  const map = await store.read();
  const errors = await validateMap(map, store, { checkArtifacts: options.checkArtifacts ?? true });
  if (errors.length > 0) throw new Error(`Exported map is invalid: ${errors.join("; ")}`);
  return map;
}

function truncate(text: string): string {
  const compact = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return compact.length > MAX_DESCRIPTION_LENGTH ? `${compact.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…` : compact;
}

function percentage(value: number | undefined): string {
  return value === undefined ? "?" : `${(Math.round(value * 100) / 100).toString()}%`;
}

function visualVerdict(assessment: VisualEvidenceAssessment, threshold: number, tool = VISUAL_TOOL): PublicVisualVerdict {
  const representative = assessment.representative;
  const regions = representative
    ? [...representative.regions]
        .sort((left, right) => right.shareOfDiffPercentage - left.shareOfDiffPercentage)
        .slice(0, MAX_REGIONS)
        .map((region) => ({
          rect: region.rect,
          normalizedRect: region.normalizedRect,
          differentPixels: region.differentPixels,
          shareOfDiffPercentage: region.shareOfDiffPercentage,
          dominantChange: region.dominantChange,
          location: region.location,
        }))
    : undefined;
  return {
    verdict: assessment.status,
    reason: assessment.reason,
    ...(assessment.crossBuildMismatchPercentage === undefined
      ? {}
      : { mismatchPercentage: assessment.crossBuildMismatchPercentage }),
    threshold,
    ...(regions && regions.length > 0 ? { regions } : {}),
    tool,
  };
}

type PublishedRegion = NonNullable<PublicVisualVerdict["regions"]>[number];

/** A region as published: the fields a review carries, without the comparison's own bookkeeping. */
function publishedRegion(region: VisualDiffRegion): PublishedRegion {
  return { rect: region.rect, normalizedRect: region.normalizedRect, differentPixels: region.differentPixels,
    shareOfDiffPercentage: region.shareOfDiffPercentage, dominantChange: region.dominantChange, location: region.location };
}

/**
 * The regions to publish from every region the comparison found, given what moved: each region with its small
 * shift, if one explains it, and each large move as one region in place of the regions it explains (where the
 * content is now, their pixels and share, its location the region the content arrived in), largest share first.
 * `allRegionsMoved` when every region, before any are left out, moved.
 */
export function publishMeasuredRegions(all: readonly VisualDiffRegion[], shifts: ReadonlyArray<RegionShift | undefined>,
  moves: readonly RegionMove[], width: number, height: number): Pick<PublicVisualVerdict, "regions" | "allRegionsMoved"> {
  const merged = new Set(moves.flatMap(move => move.members));
  const percent = (value: number, total: number) => Math.round((value / total) * 10_000) / 100;
  const regions: PublishedRegion[] = [
    ...all.flatMap((region, index) => {
      if (merged.has(index)) return [];
      const shift = shifts[index];
      return [{ ...publishedRegion(region), ...(shift ? { shift } : {}) }];
    }),
    ...moves.map(move => {
      const members = move.members.map(index => all[index]!);
      return {
        rect: move.rect,
        normalizedRect: { x: percent(move.rect.x, width), y: percent(move.rect.y, height), width: percent(move.rect.width, width), height: percent(move.rect.height, height) },
        differentPixels: members.reduce((sum, region) => sum + region.differentPixels, 0),
        // Each member's share is rounded, so their sum can pass 100; a share is at most the whole difference.
        shareOfDiffPercentage: Math.min(100, Math.round(members.reduce((sum, region) => sum + region.shareOfDiffPercentage, 0) * 100) / 100),
        dominantChange: "mixed", location: members[0]!.location, shift: move.shift,
      };
    }),
  ];
  return {
    regions: regions.sort((left, right) => right.shareOfDiffPercentage - left.shareOfDiffPercentage).slice(0, MAX_REGIONS),
    ...(regions.length > 0 && regions.every(region => region.shift) ? { allRegionsMoved: true as const } : {}),
  };
}

/**
 * The published regions with how far their content moved, where a move explains it: a layout that shifted by a
 * device pixel reads as moved, not as changed, and an element that moved further (a card recentred on a wider
 * screen) reads as one moved region instead of the fragments the comparison split it into. Every region the
 * comparison found is measured, not only the ones published, so `allRegionsMoved` can say nothing else on the
 * screen changed. A measurement that fails leaves the regions as they were.
 */
async function withRegionShifts(basePath: string, headPath: string, all: readonly VisualDiffRegion[], published: NonNullable<PublicVisualVerdict["regions"]>):
  Promise<Pick<PublicVisualVerdict, "regions" | "allRegionsMoved">> {
  try {
    const { shifts, moves, width, height } = await measureRegionMovesInWorker(basePath, headPath,
      all.map(region => ({ ...region.rect, dominantChange: region.dominantChange })));
    if (moves.length) return publishMeasuredRegions(all, shifts, moves, width, height);
    const shiftOf = new Map(all.map((region, index) => [region.rect, shifts[index]] as const));
    return {
      regions: published.map(region => {
        const shift = shiftOf.get(region.rect);
        return shift ? { ...region, shift } : region;
      }),
      ...(all.length > 0 && shifts.every(Boolean) ? { allRegionsMoved: true as const } : {}),
    };
  } catch {
    return { regions: published };
  }
}

/** Remove status-bar-only diff regions from a measurement and recompute its verdict inputs. */
export function ignoreStatusBar(measurement: ScreenshotDiffMeasurement, bandPercent: number = STATUS_BAR_BAND_PERCENT): { measurement: ScreenshotDiffMeasurement; ignored: number } {
  const bands = ignoreSystemBands(measurement, { top: bandPercent, bottom: 0 });
  return { measurement: bands.measurement, ignored: bands.ignoredTop };
}

/** Both frames a measurement compared, decoded on demand for system band edges and potential carets. */
export type SystemBandFrames = { baseline: DecodedFrame; current: DecodedFrame; distance: number };
export type SystemBandFrameLoader = () => SystemBandFrames | undefined;

/** Reads the measurement's two screenshots when a band's edge has to be resolved pixel by pixel. */
export function systemBandFrameLoader(measurement: ScreenshotDiffMeasurement, threshold: number): SystemBandFrameLoader {
  return () => {
    try {
      const baseline = decodePng(readFileSync(measurement.baselinePath)); const current = decodePng(readFileSync(measurement.currentPath));
      if (!baseline || !current || baseline.width !== current.width || baseline.height !== current.height) return undefined;
      return { baseline, current, distance: maxColorDistance(threshold) };
    } catch { return undefined; }
  };
}

/** `ignoreSystemRegions` for the plain case: a status-bar band across the top and a home-indicator band along the bottom. */
export function ignoreSystemBands(measurement: ScreenshotDiffMeasurement, bands: { top: number; bottom: number }, frames?: SystemBandFrameLoader):
{ measurement: ScreenshotDiffMeasurement; ignoredTop: number; ignoredBottom: number } {
  const regions: SystemRegion[] = [
    ...(bands.top > 0 ? [{ kind: "status-bar" as const, x: 0, y: 0, width: 100, height: bands.top }] : []),
    ...(bands.bottom > 0 ? [{ kind: "home-indicator" as const, x: 0, y: 100 - bands.bottom, width: 100, height: bands.bottom }] : []),
  ];
  const result = ignoreSystemRegions(measurement, regions, frames);
  return { measurement: result.measurement, ignoredTop: result.ignoredStatusBar, ignoredBottom: result.ignoredHomeIndicator };
}

/**
 * Leaves out of a measurement every diff region that lies inside a system-drawn area: the status bar (a band across
 * the top of a phone, a pill in the rail of a foldable) and, on iOS, the home indicator at the bottom. Both differ
 * between captures without the app having changed. A region that crosses the edge of a band across the whole width
 * is clipped to the part outside it when the frames can be read: its pixels inside the band are dropped, and it stays
 * only for what differs in the app's area. Without frames, and across a pill's edge, such a region is kept whole.
 * (A region's pixel count is its own cluster's, while its rect can overlap other regions, so what it keeps is counted
 * outside the band and clamped to its own count.)
 */
export function ignoreSystemRegions(measurement: ScreenshotDiffMeasurement, system: readonly SystemRegion[], frames?: SystemBandFrameLoader):
{ measurement: ScreenshotDiffMeasurement; ignoredStatusBar: number; ignoredHomeIndicator: number } {
  if (measurement.match || measurement.regions.length === 0 || system.length === 0) return { measurement, ignoredStatusBar: 0, ignoredHomeIndicator: 0 };
  // agent-device rounds each of x, y, width and height to 0.01%, so an edge it reports can be up to 0.01% past the real one.
  const slack = 0.015;
  const inside = (region: VisualDiffRegion, area: SystemRegion) => {
    const rect = region.normalizedRect;
    return rect.x >= area.x - slack && rect.y >= area.y - slack
      && rect.x + rect.width <= area.x + area.width + slack && rect.y + rect.height <= area.y + area.height + slack;
  };
  const across = system.filter((area) => area.x <= slack && area.x + area.width >= 100 - slack);
  const topBand = across.find((area) => area.y <= slack);
  const bottomBand = across.find((area) => area !== topBand && area.y + area.height >= 100 - slack);
  const crossesTop = (region: VisualDiffRegion) => topBand !== undefined && region.normalizedRect.y < topBand.y + topBand.height - slack;
  const crossesBottom = (region: VisualDiffRegion) => bottomBand !== undefined && region.normalizedRect.y + region.normalizedRect.height > bottomBand.y + slack;
  let loaded: SystemBandFrames | undefined | null = null;
  const load = () => { if (loaded === null) loaded = frames?.() ?? undefined; return loaded; };
  const ignored: Record<SystemRegion["kind"], number> = { "status-bar": 0, "home-indicator": 0 };
  let ignoredPixels = 0;
  const remaining: VisualDiffRegion[] = [];
  for (const region of measurement.regions) {
    const area = system.find((candidate) => inside(region, candidate));
    if (area) { ignored[area.kind] += 1; ignoredPixels += region.differentPixels; continue; }
    const top = crossesTop(region) ? topBand : undefined; const bottom = crossesBottom(region) ? bottomBand : undefined;
    const decoded = top || bottom ? load() : undefined;
    if (!decoded) { remaining.push(region); continue; }
    const { height, width } = decoded.baseline;
    const rect = { ...region.rect };
    if (top) {
      const bandRows = Math.floor((height * (top.y + top.height)) / 100);
      const rows = Math.max(0, Math.min(rect.y + rect.height, bandRows) - rect.y); rect.y += rows; rect.height -= rows;
    }
    if (bottom) rect.height = Math.min(rect.y + rect.height, height - Math.floor((height * bottom.height) / 100)) - rect.y;
    // Counted in what is left of the rect, not in what the band takes: the rect can enclose another region's pixels,
    // which can only add to what is kept (up to the region's own count), never take from it.
    const differentPixels = rect.height > 0 ? Math.min(region.differentPixels, differentPixelsInRect(decoded.baseline, decoded.current, rect, decoded.distance)) : 0;
    const inBand = region.differentPixels - differentPixels;
    if (differentPixels === 0) {
      ignored[(top ?? bottom)!.kind] += 1;
      ignoredPixels += region.differentPixels;
      continue;
    }
    // Its pixels inside the band were left out too, so the band is marked as not compared, as for a dropped region.
    if (inBand > 0) { if (top) ignored[top.kind] += 1; if (bottom) ignored[bottom.kind] += 1; }
    ignoredPixels += inBand;
    const round = (value: number) => Math.round(value * 100) / 100;
    remaining.push({ ...region, rect, differentPixels,
      normalizedRect: { x: round((rect.x / width) * 100), y: round((rect.y / height) * 100), width: round((rect.width / width) * 100), height: round((rect.height / height) * 100) } });
  }
  if (ignoredPixels === 0) return { measurement, ignoredStatusBar: 0, ignoredHomeIndicator: 0 };
  const differentPixels = Math.max(0, measurement.differentPixels - ignoredPixels);
  const regions = remaining.map((region) => ({ ...region,
    shareOfDiffPercentage: differentPixels > 0 ? Math.round((region.differentPixels / differentPixels) * 10000) / 100 : 0 }));
  return {
    ignoredStatusBar: ignored["status-bar"],
    ignoredHomeIndicator: ignored["home-indicator"],
    measurement: {
      ...measurement,
      differentPixels,
      mismatchPercentage: measurement.totalPixels > 0 ? Math.round((differentPixels / measurement.totalPixels) * 10000) / 100 : 0,
      match: differentPixels === 0 || regions.length === 0,
      regions,
    },
  };
}

function visualDescription(visual: PublicVisualVerdict): string {
  const location = visual.regions?.[0]?.location;
  return truncate(`Visual change · ${percentage(visual.mismatchPercentage)}${location ? ` · ${location}` : ""}`);
}

function visualReasonText(visual: PublicVisualVerdict): string {
  switch (visual.reason) {
    case "diff-failed": return "Visual comparison failed";
    case "insufficient-samples": return "Not enough capture samples";
    case "within-side-instability": return "Capture samples are unstable";
    case "inconsistent-cross-build-delta": return "Screenshot difference is inconsistent";
    default: return "Needs review";
  }
}

function readSnapshot(directory: string, map: ExploreMap, observationId: string) {
  const observation = map.observations.find((entry) => entry.id === observationId);
  const artifact = map.artifacts.find((entry) => entry.id === observation?.accessibilityArtifactId && entry.kind === "accessibility");
  if (!artifact || isAbsolute(artifact.path)) return undefined;
  const path = resolve(directory, artifact.path);
  if (!path.startsWith(resolve(directory) + sep)) return undefined;
  try {
    if (statSync(path).size > 32 * 1024 * 1024) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as { exploreFieldSampleSha256?: unknown; data?: { snapshotQuality?: { backend?: unknown }; nodes?: unknown } };
    const nodes = Array.isArray(value.data?.nodes) ? value.data.nodes as Record<string, unknown>[] : undefined;
    if (!nodes || !nodes.every(node => node && typeof node === "object")) return undefined;
    return { nodes, fieldSample: value.exploreFieldSampleSha256, backend: value.data?.snapshotQuality?.backend };
  } catch {
    return undefined;
  }
}

function screenSnapshot(side: PublicEvidenceSide, id: string) {
  const map = side.map;
  const ids = map?.screens.find(screen => screen.id === id)?.observationIds;
  if (!map || ids?.length !== 1) return undefined;
  return readSnapshot(side.directory, map, ids[0]!);
}

/**
 * The backend that served a capture's accessibility snapshot, read from its saved controller
 * response: agent-device reports `snapshotQuality.backend` for XCTest-family snapshots, and host
 * AX bridge nodes carry `pid` and `subrole`. Undefined when the response is unavailable.
 */
export function snapshotBackend(directory: string, map: ExploreMap, observationId: string): string | undefined {
  const snapshot = readSnapshot(directory, map, observationId);
  if (!snapshot) return undefined;
  if (snapshot.nodes.some(node => "pid" in node || "subrole" in node)) return "ax-bridge";
  const backend = snapshot.backend;
  return typeof backend === "string" && /^[a-z-]{1,32}$/.test(backend) ? backend : undefined;
}

/** The review contract caps a description at 160 characters; a long route (an encoded share link) is clipped, never the verdict. */
export const MAX_PRESENCE_DESCRIPTION = 160;
export function presenceDescription(prefix: string, route: string, suffix: string): string {
  const room = MAX_PRESENCE_DESCRIPTION - prefix.length - suffix.length;
  const shown = route.length <= room ? route : `${route.slice(0, Math.max(room - 1, 1))}\u2026`;
  return `${prefix}${shown}${suffix}`;
}

function matchedSide(
  side: "base" | "head",
  evidence: PublicEvidenceSide,
  surface: SourceRoute,
  profile: string,
): MatchedSurfaceSide {
  const map = evidence.map;
  const execution = evidence.execution;
  if (!map || !execution) throw new Error(`${side} runtime map or execution context is unavailable`);
  const screen = map.screens.find((entry) => entry.id === surface.id);
  if (!screen) throw new Error(`${side} runtime map is missing ${surface.id}`);
  const observationId = screen.observationIds[0];
  if (!observationId || screen.observationIds.length !== 1) {
    throw new Error(`${side} surface ${surface.id} must have exactly one capture sample`);
  }
  const runtimeEvidence = projectRuntimeEvidence(runtimeEvidenceInputFromMap({
    side,
    map,
    screenId: surface.id,
    representativeObservationId: observationId,
    sampleObservationIds: [observationId],
    expectedSampleCount: 1,
    profile,
    execution,
  }));
  const backend = snapshotBackend(evidence.directory, map, observationId);
  return { map, observationId, runtimeEvidence, ...(backend ? { snapshotBackend: backend } : {}) };
}

function impactFor(surface: PlanSurface, presence: ComparatorSurfaceImpact["presence"]): ComparatorSurfaceImpact {
  const route = (surface.headSurface ?? surface.baseSurface)?.route;
  if (!route) throw new Error(`Surface ${surface.id} has no route`);
  return {
    id: surface.id,
    route,
    presence,
    reasons: [...surface.reasons],
    baseSamples: presence === "head-only" ? 0 : 1,
    headSamples: presence === "base-only" ? 0 : 1,
  };
}

/** The screenshot pairs `assessPublicEvidence` compares: both sides captured and landed, in the loop's order. */
type ScreenshotPair = { id: string; baseId: string; basePath: string; headPath: string };
function comparablePairs(options: { plan: SourceCapturePlan; base: PublicEvidenceSide; head: PublicEvidenceSide }, colorSchemes: readonly ColorScheme[],
  baseColorSchemes: readonly ColorScheme[]): ScreenshotPair[] {
  const pairs: ScreenshotPair[] = [];
  for (const surface of options.plan.surfaces) {
    if (surface.baseSurface?.kind !== "screen" || surface.headSurface?.kind !== "screen" || (!surface.baseCapture && !surface.headCapture)) continue;
    for (const { id, baseId } of appearancePairs(surface.id, colorSchemes, baseColorSchemes)) {
      if (baseId === null) continue;
      const basePath = localImagePath(options.base, baseId);
      const headPath = localImagePath(options.head, id);
      if (!basePath || !headPath || captureDiagnostic(surface, "base", options.base, baseId) || captureDiagnostic(surface, "head", options.head, id)) continue;
      pairs.push({ id, baseId, basePath, headPath });
    }
  }
  return pairs;
}

/** Runs tasks at most `size` at a time, each started in the order it was queued. */
function concurrencyLimit(size: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => { if (active < size) queue.shift()?.(); };
  return task => new Promise((resolve, reject) => {
    queue.push(() => {
      active += 1;
      task().then(resolve, reject).finally(() => { active -= 1; next(); });
    });
    next();
  });
}

/** The limit the reviews in this process share when none is given: a local review compares its targets at once. */
let processLimit: ReturnType<typeof concurrencyLimit> | undefined;

function localImagePath(side: PublicEvidenceSide, id: string): string | undefined {
  const frame = side.bundle.images[id];
  return frame ? localEvidencePath(side, frame.path) : undefined;
}
function localEvidencePath(side: PublicEvidenceSide, relativePath: string): string | undefined {
  if (isAbsolute(relativePath)) return undefined;
  const path = resolve(side.directory, relativePath);
  return path.startsWith(resolve(side.directory)) ? path : undefined;
}

/**
 * The verdict combines the source scope with the evidence. Only a source change makes a surface a
 * review target: a changed screen is Modified when its evidence differs, Needs review when the
 * comparison could not tell, and Unchanged when both captures show the same thing. Explore reports
 * visual changes, so a source change nobody can see is not one. A source-unchanged screen is never a
 * review target: a difference there is the same screen captured in another runtime state (a screen
 * variant), not a change. The PR comment names an app-wide change once.
 */
export function decideReview(scope: SurfaceSourceScope, visual: PublicVisualVerdict, summary?: WhatChangedSummary): PublicSurfaceReview {
  const facts = summary?.facts.map((fact) => ({ category: fact.category, templateId: fact.templateId, bullet: truncate(fact.bullet) })) ?? [];
  // Text that also differs between two captures of the same build is runtime state: listed, never what makes a change.
  const changes = facts.filter((fact) => fact.templateId !== "visible-text.unstable-within-build");
  const differs = visual.verdict === "modified" || changes.length > 0;
  const inconclusive = !differs && (visual.verdict === "needs-review" || Boolean(summary?.needsReview));
  const issue = summary?.reviewIssues[0]?.reason;
  const evidenceText = changes[0]?.bullet ?? visualDescription(visual);
  if (scope === "none") {
    if (!differs) return { status: "unchanged", description: "No visible change" };
    // The comparator's generic visual fact reads as a styling change; a variant names what differs.
    const state = [...changes, ...facts].find((fact) => fact.category !== "visual")?.bullet
      ?? `${percentage(visual.mismatchPercentage)}${visual.regions?.[0]?.location ? ` · ${visual.regions[0].location}` : ""}`;
    return { status: "variant", description: truncate(`Runtime state differs: ${state}`), ...(facts.length ? { facts } : {}) };
  }
  if (differs) {
    const description = !changes.length && issue ? `${visualDescription(visual)} · ${issue}` : evidenceText;
    return { status: "modified", description: truncate(description), ...(facts.length ? { facts } : {}) };
  }
  if (inconclusive) {
    return { status: "needs-review", description: truncate(visual.verdict === "needs-review" ? visualReasonText(visual) : issue ?? "Needs review") };
  }
  return { status: "unchanged", description: "No visible change" };
}

function captureDiagnostic(surface: PlanSurface, side: "base" | "head", evidence: PublicEvidenceSide, surfaceId: string = surface.id): PublicEvidenceDiagnostic | undefined {
  // A secondary appearance (`<id>@<scheme>`) has an outcome of its own only when that pass did not verify it.
  const outcome = evidence.bundle.outcomes[surfaceId] ?? evidence.bundle.outcomes[surface.id];
  const captured = outcome?.status === "captured" && Boolean(localImagePath(evidence, surfaceId));
  if (captured && outcome?.landing === "verified") return undefined;
  const status = outcome?.status;
  const fallback = captured
    ? (outcome?.observed ? { code: unattributedIssue(outcome).code, message: unattributedIssue(outcome).message, nextAction: unattributedIssue(outcome).nextAction }
      : { code: "CAPTURE_LANDING_UNVERIFIED", message: "Screenshot captured, but the destination route was not verified.",
        nextAction: "Check route navigation and the app's route marker, then rerun capture." })
    : status === "missing-params"
      ? { code: "CAPTURE_PARAMETERS_MISSING", message: "The route requires parameter values before it can be captured.",
        nextAction: "Add the missing route parameters to config.yaml, then rerun capture." }
      : status === "unsupported-link"
        ? { code: "CAPTURE_LINK_UNSUPPORTED", message: "The route has no supported navigation link.",
          nextAction: "Configure the app's linking path and scheme for this route, then rerun capture." }
        : status === "budget-exhausted"
          ? { code: "CAPTURE_BUDGET_EXHAUSTED", message: "The capture budget was exhausted before this route completed.",
            nextAction: "Increase capture.maxMinutes or capture.maxActions in config.yaml, then rerun capture." }
          : status === "failed"
            ? { code: "CAPTURE_FAILED", message: "The requested capture failed before producing a screenshot.",
              nextAction: "Inspect this side's capture diagnostics, fix the reported failure, then rerun capture." }
            : { code: "CAPTURE_EVIDENCE_MISSING", message: "The requested capture did not produce a screenshot and capture outcome.",
              nextAction: "Inspect this side's capture diagnostics, fix the reported failure, then rerun capture." };
  const diagnostic = serializeCiError(toCiError(undefined, {
    ...fallback, stage: "capture", retryable: status === "failed" || status === "budget-exhausted", ...outcome?.error,
    message: outcome?.error?.message ?? outcome?.reason ?? fallback.message,
  }));
  return { surfaceId, side, ...diagnostic };
}

/**
 * Compare every captured surface of a public review deterministically: pixels through the pinned
 * agent-device diff and accessibility snapshots through the same comparator the private lane
 * uses. No model is involved; every description is a templated fact backed by runtime evidence.
 */
export async function assessPublicEvidence(options: {
  /** The captured platform; its status bar band is left out of the visual verdict. Absent: iOS. */
  platform?: Platform;
  /** The system-drawn areas left out of the visual verdict; absent, the platform's bands. */
  systemRegions?: SystemRegion[];
  plan: SourceCapturePlan;
  base: PublicEvidenceSide;
  head: PublicEvidenceSide;
  agentDeviceCommand?: ToolCommand;
  profile: string;
  threshold?: number;
  timeBudgetMs?: number;
  now?: () => number;
  measure?: (baselinePath: string, currentPath: string) => Promise<ScreenshotDiffMeasurement>;
  /** How many screenshot pairs compare at once. Absent: one per available CPU, shared by every review in this process. */
  concurrency?: number;
}): Promise<PublicEvidenceResult> {
  const threshold = options.threshold ?? DEFAULT_VISUAL_THRESHOLD;
  const system = options.systemRegions ?? defaultSystemRegions({ platform: options.platform });
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeBudgetMs ?? DEFAULT_EVIDENCE_TIME_BUDGET_MS);
  const surfaces: Record<string, PublicSurfaceAssessment> = {};
  const useNodeDiff = options.platform === "web"
    || options.head.bundle.platform === "web"
    || options.head.bundle.controller === "playwright";
  const visualTool = useNodeDiff && !options.measure ? NODE_VISUAL_TOOL : VISUAL_TOOL;
  let visualAvailable = true;
  if (!options.measure && !useNodeDiff) {
    try {
      // Check the launcher's entry file. An explicit executable may also be a symlink.
      const entry = options.agentDeviceCommand && toolPath(options.agentDeviceCommand);
      visualAvailable = !!entry && isAbsolute(entry) && (await stat(entry)).isFile();
    } catch {
      visualAvailable = false;
    }
  }
  const measure = options.measure ?? (useNodeDiff
    ? (async (baselinePath: string, currentPath: string) => (
      await diffScreenshotsInNode({ baselinePath, currentPath, threshold, allowHeightMismatch: true })
    ))
    : (async (baselinePath: string, currentPath: string) => (
      await diffScreenshots({ baselinePath, currentPath, command: options.agentDeviceCommand!, threshold })
    )));
  type ComparedPair = { visual: PublicVisualVerdict; assessment: VisualEvidenceAssessment };
  /** One pair's measurement, verdict and region moves: the work that runs ahead of the surface loop. */
  const comparePair = async ({ basePath, headPath, baseId, id }: ScreenshotPair): Promise<ComparedPair> => {
    const raw = await measure(basePath, headPath);
    const frames = systemBandFrameLoader(raw, threshold);
    const { measurement: app, ignoredStatusBar: ignoredTop, ignoredHomeIndicator: ignoredBottom } = ignoreSystemRegions(raw, system, frames);
    const measurement = caretOnly(app, () => [screenSnapshot(options.base, baseId), screenSnapshot(options.head, id)], frames)
      ? { ...app, match: true, differentPixels: 0, mismatchPercentage: 0, regions: [] }
      : app;
    const assessment = assessVisualMeasurements({
      baselineSamples: 1,
      currentSamples: 1,
      requiredSamples: 1,
      baselineWithin: [],
      currentWithin: [],
      crossBuild: [measurement],
      representative: measurement,
    });
    const visual = visualVerdict(assessment, threshold, visualTool);
    // Measuring moves is extra: once the comparison budget is spent, regions go out unmeasured.
    if (visual.verdict === "modified" && visual.regions?.length && now() <= deadline) {
      Object.assign(visual, await withRegionShifts(basePath, headPath, measurement.regions, visual.regions));
    }
    if (ignoredTop > 0) visual.ignoredStatusBarRegions = ignoredTop;
    if (ignoredBottom > 0) visual.ignoredHomeIndicatorRegions = ignoredBottom;
    if (ignoredTop > 0 || ignoredBottom > 0) visual.systemRegions = system.map((area) => ({ ...area }));
    return { visual, assessment };
  };
  /** A pair compared if the budget has not expired when its turn to start comes; undefined when it has. */
  const compareInBudget = async (pair: ScreenshotPair): Promise<ComparedPair | undefined> => (
    now() > deadline ? undefined : await comparePair(pair)
  );
  const visualCounts = { compared: 0, modified: 0, unchanged: 0, needsReview: 0, failed: 0, errors: [] as string[] };
  const accessibilityCounts = { compared: 0, described: 0, failed: 0, skipped: 0, errors: [] as string[] };
  const reviewCounts = { modified: 0, needsReview: 0, variants: 0, unchanged: 0 };
  const accessibilityAvailable = Boolean(options.base.map && options.base.execution && options.head.map && options.head.execution);
  const health = (): PublicCaptureHealth => ({ planned: 0, captured: 0, verified: 0, unverified: 0, unavailable: 0 });
  const capture = { base: health(), head: health() };
  const comparison = { planned: 0, eligible: 0, skipped: 0 };
  const diagnostics: PublicEvidenceDiagnostic[] = [];
  const comparisonError = (surfaceId: string, error: unknown, fallback: Parameters<typeof toCiError>[1]) => {
    const diagnostic = serializeCiError(toCiError(error, fallback));
    diagnostics.push({ surfaceId, ...diagnostic });
    return diagnostic;
  };

  const colorSchemes = bundleColorSchemes(options.head.bundle);
  const baseColorSchemes = bundleColorSchemes(options.base.bundle);
  // The pairs the loop below compares start now, a few at a time: each is a comparator process and a pixel search
  // that take seconds on a large screenshot, so they overlap instead of queueing behind one another. The loop reads
  // them in its own order, so the result does not depend on which finishes first. A pair whose turn comes after the
  // budget expired is not started; one started in time is waited for and used.
  const ahead = new Map<string, Promise<ComparedPair | undefined>>();
  if (visualAvailable) {
    const limit = options.concurrency !== undefined ? concurrencyLimit(Math.max(1, Math.floor(options.concurrency)))
      : processLimit ??= concurrencyLimit(availableParallelism());
    for (const pair of comparablePairs(options, colorSchemes, baseColorSchemes)) {
      const started = limit(() => compareInBudget(pair));
      started.catch(() => undefined);
      ahead.set(pair.id, started);
    }
  }
  for (const surface of options.plan.surfaces) {
    for (const side of ["base", "head"] as const) {
      if (!surface[`${side}Capture`] || surface[`${side}Surface`]?.kind !== "screen") continue;
      const evidence = options[side];
      const counts = capture[side];
      counts.planned += 1;
      const outcome = evidence.bundle.outcomes[surface.id];
      if (outcome?.status === "captured" && localImagePath(evidence, surface.id)) {
        counts.captured += 1;
        if (outcome.landing === "verified") counts.verified += 1;
        else counts.unverified += 1;
      } else counts.unavailable += 1;
      const diagnostic = captureDiagnostic(surface, side, evidence);
      if (diagnostic) diagnostics.push(diagnostic);
    }
    if (!surface.baseSurface && surface.headSurface) {
      if (surface.headSurface.kind === "redirect") continue;
      surfaces[surface.id] = { review: { status: "added", description: presenceDescription("Added ", surface.headSurface.route, " screen.") } };
      continue;
    }
    if (surface.baseSurface && !surface.headSurface) {
      if (surface.baseSurface.kind === "redirect") continue;
      surfaces[surface.id] = { review: { status: "removed", description: presenceDescription("Removed ", surface.baseSurface.route, " screen.") } };
      continue;
    }
    if (surface.baseSurface?.kind !== "screen" || surface.headSurface?.kind !== "screen"
      || (!surface.baseCapture && !surface.headCapture)) continue;
    // Every appearance the capture rendered is compared like-for-like: `<id>@<scheme>` frames against each other.
    const pairs = appearancePairs(surface.id, colorSchemes, baseColorSchemes);
    // The screen's other appearances, rendered by both builds and verified on both: a label that varies between a
    // build's own appearances is runtime state. An unverified capture may show another screen, so it is no evidence.
    const baseRoute = surface.baseSurface, headRoute = surface.headSurface;
    const siblings = (current: string) => pairs.flatMap((pair) => {
      if (pair.id === current || pair.baseId === null || captureDiagnostic(surface, "base", options.base, pair.baseId)
        || captureDiagnostic(surface, "head", options.head, pair.id)) return [];
      try {
        return [{ base: matchedSide("base", options.base, { ...baseRoute, id: pair.baseId }, options.profile),
          head: matchedSide("head", options.head, { ...headRoute, id: pair.id }, options.profile) }];
      } catch { return []; }
    });
    for (const { id, scheme, baseId } of pairs) {
      // An appearance the base never rendered has nothing to compare against: the head frame is new evidence.
      if (baseId === null) {
        if (localImagePath(options.head, id)) {
          surfaces[id] = { review: { status: "added", description: presenceDescription(`Added the ${scheme} appearance of `, surface.headSurface.route, ".") } };
        }
        continue;
      }
      comparison.planned += 1;
      const basePath = localImagePath(options.base, baseId);
      const headPath = localImagePath(options.head, id);
      // Pixels and accessibility are meaningful only after both intended destinations are proven.
      if (!basePath || !headPath || captureDiagnostic(surface, "base", options.base, baseId)
        || captureDiagnostic(surface, "head", options.head, id)) {
        comparison.skipped += 1;
        continue;
      }
      comparison.eligible += 1;
      if (!visualAvailable) {
        comparisonError(id, undefined, { code: "VISUAL_COMPARISON_UNAVAILABLE", stage: "compare",
          message: "The screenshot comparison tool is unavailable.",
          nextAction: "Install the pinned agent-device version and pass its absolute executable path, then rerun comparison." });
        continue;
      }

      let compared: ComparedPair | undefined;
      try {
        compared = await (ahead.get(id) ?? compareInBudget({ basePath, headPath, baseId, id }));
      } catch (error) {
        visualCounts.failed += 1;
        const diagnostic = comparisonError(id, error, { code: "VISUAL_COMPARISON_FAILED", stage: "compare",
          message: "Screenshot comparison failed.", nextAction: "Check the screenshot files and the agent-device comparison diagnostics, then rerun comparison.", retryable: true });
        recordError(visualCounts.errors, id, diagnostic.message);
        continue;
      }
      if (!compared) {
        visualCounts.failed += 1;
        const diagnostic = comparisonError(id, undefined, { code: "VISUAL_COMPARISON_BUDGET_EXHAUSTED", stage: "compare",
          message: "The time budget expired before screenshot comparison.",
          nextAction: "Increase the evidence comparison time budget or reduce the number of selected routes, then rerun comparison.", retryable: true });
        recordError(visualCounts.errors, id, diagnostic.message);
        continue;
      }
      const { visual, assessment } = compared;
      visualCounts.compared += 1;
      if (visual.verdict === "modified") visualCounts.modified += 1;
      else if (visual.verdict === "unchanged") visualCounts.unchanged += 1;
      else visualCounts.needsReview += 1;

      const scope = surfaceSourceScope(surface) ?? "none";
      let review: PublicSurfaceReview | undefined;
      if (assessment && accessibilityAvailable) {
        try {
          const result = compareSurfaceEvidence({
            impact: { ...impactFor(surface, "both"), id, presence: "both" },
            base: matchedSide("base", options.base, { ...surface.baseSurface, id: baseId }, options.profile),
            head: matchedSide("head", options.head, { ...surface.headSurface, id }, options.profile),
            visualAssessment: assessment,
            siblings: siblings(id),
          });
          const summary = summarizeReviewerChanges({ changes: result.reviewerChanges });
          accessibilityCounts.compared += 1;
          review = decideReview(scope, visual, summary);
          if (result.offScreen && review.status === "modified" && visual.verdict === "unchanged") review = { ...review, offScreen: true };
          if (review.facts?.length) accessibilityCounts.described += 1;
        } catch (error) {
          accessibilityCounts.failed += 1;
          const diagnostic = comparisonError(id, error, { code: "ACCESSIBILITY_COMPARISON_FAILED", stage: "compare",
            message: "Accessibility comparison failed.", nextAction: "Check both sides' runtime maps and capture diagnostics, then rerun capture and comparison.", retryable: true });
          recordError(accessibilityCounts.errors, id, diagnostic.message);
        }
      } else if (assessment) {
        accessibilityCounts.skipped += 1;
      }
      review ??= decideReview(scope, visual);
      reviewCounts[review.status === "needs-review" ? "needsReview" : review.status === "variant" ? "variants"
        : review.status === "modified" ? "modified" : "unchanged"] += 1;
      surfaces[id] = { visual, review };
    }
  }

  // The app launch per appearance: splash frames compare like screens when both sides observed one.
  for (const [index, scheme] of colorSchemes.entries()) {
    const baseLaunch = options.base.bundle.launch?.[scheme]; const headLaunch = options.head.bundle.launch?.[scheme];
    if (!baseLaunch?.splash || !headLaunch?.splash || !visualAvailable || now() > deadline) continue;
    const id = launchSurfaceId(scheme, index === 0);
    const basePath = localEvidencePath(options.base, baseLaunch.splash.path); const headPath = localEvidencePath(options.head, headLaunch.splash.path);
    if (!basePath || !headPath) continue;
    try {
      const raw = await measure(basePath, headPath);
      const { measurement, ignoredStatusBar: ignoredTop, ignoredHomeIndicator: ignoredBottom } = ignoreSystemRegions(raw, system, systemBandFrameLoader(raw, threshold));
      const visual = visualVerdict(assessVisualMeasurements({ baselineSamples: 1, currentSamples: 1, requiredSamples: 1,
        baselineWithin: [], currentWithin: [], crossBuild: [measurement], representative: measurement }), threshold, visualTool);
      if (ignoredTop > 0) visual.ignoredStatusBarRegions = ignoredTop;
      if (ignoredBottom > 0) visual.ignoredHomeIndicatorRegions = ignoredBottom;
      if (ignoredTop > 0 || ignoredBottom > 0) visual.systemRegions = system.map((area) => ({ ...area }));
      surfaces[id] = { visual };
    } catch (error) {
      comparisonError(id, error, { code: "VISUAL_COMPARISON_FAILED", stage: "compare",
        message: "Launch screenshot comparison failed.", nextAction: "Check the launch frames and the agent-device comparison diagnostics, then rerun comparison.", retryable: true });
    }
  }

  const sessionFailures = (["base", "head"] as const).flatMap(side => (options[side].bundle.sessionFailures ?? []).map(({ scheme, error }): PublicSessionFailure => ({
    side, scheme, frames: Object.keys(options[side].bundle.outcomes).filter(id => id.endsWith(`@${scheme}`) && failedPassOutcome(options[side].bundle, id)
      && options[side].bundle.outcomes[id]!.error?.message === error.message).length, ...error })));
  return {
    surfaces,
    summary: {
      visual: visualAvailable ? { ...visualCounts, threshold, tool: visualTool } : null,
      accessibility: accessibilityAvailable ? accessibilityCounts : null,
      review: reviewCounts,
      capture, comparison, diagnostics,
      ...(sessionFailures.length ? { sessionFailures } : {}),
    },
  };
}
