import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { CaptureBundle } from "../contracts/capture.js";
import type { ExploreMap } from "../types.js";
import { assertNoSymlinkAncestors, isWithin } from "./fs-safety.js";

/** Project a validated baseline onto the frames selected for this review, leaving unrelated evidence behind. */
export async function restoreFrames(map: ExploreMap, mapDirectory: string, cachedMap: ExploreMap, cacheRoot: string,
  cachedImages: CaptureBundle["images"]): Promise<void> {
  // Restore only the exact verified observations. A partial cache can also
  // contain failed/unverified frames that must disappear before recapture.
  const observations = Object.entries(cachedImages).map(([id, frame]) => cachedMap.observations.find(value => value.screenId === id
    && cachedMap.artifacts.some(artifact => artifact.id === value.screenshotArtifactId && artifact.path === frame.path && artifact.sha256 === frame.sha256))!);
  const observationIds = new Set(observations.map(value => value.id));
  const variantIds = new Set(observations.map(value => value.variantId));
  const elementIds = new Set(observations.flatMap(value => value.elementIds));
  const artifactIds = new Set(observations.flatMap(value => [value.screenshotArtifactId, value.accessibilityArtifactId]));
  map.observations = observations;
  map.artifacts = cachedMap.artifacts.filter(value => artifactIds.has(value.id));
  map.variants = cachedMap.variants.filter(value => variantIds.has(value.id)).map(value => ({
    ...value, observationIds: value.observationIds.filter(id => observationIds.has(id)),
  }));
  map.elements = cachedMap.elements.filter(value => elementIds.has(value.id)).map(value => {
    const retained = value.observationIds.filter(id => observationIds.has(id));
    return { ...value, observationIds: retained, firstSeenObservationId: retained[0]!, lastSeenObservationId: retained.at(-1)! };
  });
  map.screens = cachedMap.screens.filter(value => cachedImages[value.id]).map(value => ({
    ...value, observationIds: value.observationIds.filter(id => observationIds.has(id)),
    variantIds: value.variantIds.filter(id => variantIds.has(id)), elementIds: value.elementIds.filter(id => elementIds.has(id)), visits: 1,
  }));
  if (!map.screens.some(screen => screen.start)) map.screens[0]!.start = true;
  for (const artifact of map.artifacts) {
    const source = resolve(cacheRoot, artifact.path);
    if (!isWithin(cacheRoot, source) || source === cacheRoot) throw new Error("Restored artifact path escapes its cache");
    await assertNoSymlinkAncestors(cacheRoot, source, "restored artifact");
    const target = resolve(mapDirectory, artifact.path);
    if (!isWithin(mapDirectory, target) || target === mapDirectory) throw new Error("Restored artifact path escapes the map");
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  }
}
