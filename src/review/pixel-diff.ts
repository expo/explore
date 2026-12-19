import { lstat, readFile, realpath } from "node:fs/promises";
import { decodePng, maxColorDistance, type DecodedFrame } from "../shared/png-evidence.js";
import type { ScreenshotDiffMeasurement, VisualDiffRegion } from "./visual-evidence.js";

const CELL_SIZE = 16;
const MAX_CLUSTERS = 64;

function roundPercent(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((value / total) * 10_000) / 100;
}

function regionLocation(cx: number, cy: number, width: number, height: number): string {
  const col = cx < width / 3 ? "left" : cx > (width * 2) / 3 ? "right" : "center";
  const row = cy < height / 3 ? "top" : cy > (height * 2) / 3 ? "bottom" : "middle";
  if (row === "middle" && col === "center") return "center";
  if (row === "middle") return col;
  if (col === "center") return row;
  return `${row}-${col}`;
}

function regionShape(width: number, height: number): string {
  const ratio = width / Math.max(1, height);
  if (ratio >= 2) return "wide";
  if (ratio <= 0.5) return "tall";
  return "block";
}

function regionSize(area: number, totalPixels: number): string {
  const share = area / Math.max(1, totalPixels);
  if (share < 0.02) return "small";
  if (share < 0.15) return "medium";
  return "large";
}

function dominantChangeLabel(brighter: number, darker: number, colorShift: number): string {
  const total = brighter + darker + colorShift;
  if (total === 0) return "mixed";
  if (brighter / total >= 0.65) return "brighter";
  if (darker / total >= 0.65) return "darker";
  if (colorShift / total >= 0.65) return "color";
  return "mixed";
}

async function canonicalPngBytes(path: string): Promise<{ canonical: string; frame: DecodedFrame }> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Screenshot must be a regular file: ${path}`);
  }
  const canonical = await realpath(path);
  const bytes = await readFile(canonical);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (bytes.length < signature.length || !bytes.subarray(0, 8).equals(signature)) {
    throw new Error(`Screenshot must be a PNG: ${path}`);
  }
  const frame = decodePng(bytes);
  if (!frame || frame.width <= 0 || frame.height <= 0) {
    throw new Error(`Screenshot PNG could not be decoded: ${path}`);
  }
  return { canonical, frame };
}

/**
 * Pure-Node pixel comparison of two decoded RGBA frames.
 * Uses the same RGB Euclidean distance rule as agent-device (`threshold * sqrt(3 * 255^2)`).
 * When `allowHeightMismatch` is true (e.g. full-page web captures), frames of identical width
 * and differing heights compare across `max(h1, h2)` and mark the extra rows as changed.
 */
export function diffDecodedFrames(options: {
  baseline: DecodedFrame;
  current: DecodedFrame;
  baselinePath: string;
  currentPath: string;
  threshold?: number;
  allowHeightMismatch?: boolean;
}): ScreenshotDiffMeasurement {
  const threshold = options.threshold ?? 0.1;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error("Screenshot diff threshold must be between 0 and 1");
  }
  const { baseline, current } = options;
  if (baseline.width !== current.width) {
    throw new Error(
      `Screenshot widths differ: baseline ${baseline.width}x${baseline.height}, current ${current.width}x${current.height}`,
    );
  }
  if (baseline.height !== current.height && !options.allowHeightMismatch) {
    throw new Error(
      `Screenshot dimensions differ: baseline ${baseline.width}x${baseline.height}, current ${current.width}x${current.height}`,
    );
  }

  const width = baseline.width;
  const minHeight = Math.min(baseline.height, current.height);
  const height = Math.max(baseline.height, current.height);
  const totalPixels = width * height;
  const maxDistSq = maxColorDistance(threshold) ** 2;

  const gridCols = Math.ceil(width / CELL_SIZE);
  const gridRows = Math.ceil(height / CELL_SIZE);
  const cellCounts = new Uint32Array(gridCols * gridRows);
  const cellMinX = new Int32Array(gridCols * gridRows).fill(width);
  const cellMinY = new Int32Array(gridCols * gridRows).fill(height);
  const cellMaxX = new Int32Array(gridCols * gridRows).fill(-1);
  const cellMaxY = new Int32Array(gridCols * gridRows).fill(-1);
  const cellBrighter = new Uint32Array(gridCols * gridRows);
  const cellDarker = new Uint32Array(gridCols * gridRows);
  const cellColor = new Uint32Array(gridCols * gridRows);

  let differentPixels = 0;

  const markPixel = (x: number, y: number, dr: number, dg: number, db: number) => {
    differentPixels += 1;
    const cellIndex = ((y / CELL_SIZE) | 0) * gridCols + ((x / CELL_SIZE) | 0);
    cellCounts[cellIndex] = cellCounts[cellIndex]! + 1;
    if (x < cellMinX[cellIndex]!) cellMinX[cellIndex] = x;
    if (y < cellMinY[cellIndex]!) cellMinY[cellIndex] = y;
    if (x > cellMaxX[cellIndex]!) cellMaxX[cellIndex] = x;
    if (y > cellMaxY[cellIndex]!) cellMaxY[cellIndex] = y;
    const lumDelta = 0.299 * dr + 0.587 * dg + 0.114 * db;
    if (lumDelta > 12) cellBrighter[cellIndex] = cellBrighter[cellIndex]! + 1;
    else if (lumDelta < -12) cellDarker[cellIndex] = cellDarker[cellIndex]! + 1;
    else cellColor[cellIndex] = cellColor[cellIndex]! + 1;
  };

  for (let y = 0; y < minHeight; y += 1) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const offset = rowOffset + x * 4;
      const r1 = baseline.data[offset]!;
      const g1 = baseline.data[offset + 1]!;
      const b1 = baseline.data[offset + 2]!;
      const a1 = baseline.data[offset + 3]!;
      const r2 = current.data[offset]!;
      const g2 = current.data[offset + 1]!;
      const b2 = current.data[offset + 2]!;
      const a2 = current.data[offset + 3]!;
      if (r1 === r2 && g1 === g2 && b1 === b2 && a1 === a2) continue;
      const dr = r2 - r1;
      const dg = g2 - g1;
      const db = b2 - b1;
      const da = a2 - a1;
      if (dr * dr + dg * dg + db * db > maxDistSq || Math.abs(da) > threshold * 255) {
        markPixel(x, y, dr, dg, db);
      }
    }
  }

  // Extra rows when full-page capture changed height: every pixel in the overhang counts as changed.
  if (height > minHeight) {
    const currentLonger = current.height > baseline.height;
    for (let y = minHeight; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        markPixel(x, y, currentLonger ? 20 : -20, currentLonger ? 20 : -20, currentLonger ? 20 : -20);
      }
    }
  }

  if (differentPixels === 0) {
    return {
      baselinePath: options.baselinePath,
      currentPath: options.currentPath,
      totalPixels,
      differentPixels: 0,
      mismatchPercentage: 0,
      match: true,
      regions: [],
    };
  }

  // Group adjacent changed cells (8-connected) into tight pixel bounding boxes.
  const visited = new Uint8Array(gridCols * gridRows);
  const queue = new Int32Array(gridCols * gridRows);
  const rawRegions: Omit<VisualDiffRegion, "index">[] = [];

  for (let start = 0; start < cellCounts.length; start += 1) {
    if (cellCounts[start] === 0 || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let pixels = 0;
    let brighter = 0;
    let darker = 0;
    let color = 0;

    while (head < tail) {
      const idx = queue[head++]!;
      pixels += cellCounts[idx]!;
      brighter += cellBrighter[idx]!;
      darker += cellDarker[idx]!;
      color += cellColor[idx]!;
      if (cellMinX[idx]! < minX) minX = cellMinX[idx]!;
      if (cellMinY[idx]! < minY) minY = cellMinY[idx]!;
      if (cellMaxX[idx]! > maxX) maxX = cellMaxX[idx]!;
      if (cellMaxY[idx]! > maxY) maxY = cellMaxY[idx]!;

      const gy = (idx / gridCols) | 0;
      const gx = idx - gy * gridCols;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = gy + dy;
        if (ny < 0 || ny >= gridRows) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = gx + dx;
          if (nx < 0 || nx >= gridCols) continue;
          const nIdx = ny * gridCols + nx;
          if (cellCounts[nIdx]! > 0 && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const rw = Math.max(1, maxX - minX + 1);
    const rh = Math.max(1, maxY - minY + 1);
    const area = rw * rh;
    rawRegions.push({
      rect: { x: minX, y: minY, width: rw, height: rh },
      normalizedRect: {
        x: roundPercent(minX, width),
        y: roundPercent(minY, height),
        width: roundPercent(rw, width),
        height: roundPercent(rh, height),
      },
      differentPixels: pixels,
      shareOfDiffPercentage: Math.min(100, roundPercent(pixels, differentPixels)),
      densityPercentage: Math.min(100, roundPercent(pixels, area)),
      shape: regionShape(rw, rh),
      size: regionSize(area, totalPixels),
      location: regionLocation(minX + rw / 2, minY + rh / 2, width, height),
      dominantChange: dominantChangeLabel(brighter, darker, color),
    });
  }

  const regions: VisualDiffRegion[] = rawRegions
    .sort((left, right) => right.differentPixels - left.differentPixels)
    .slice(0, MAX_CLUSTERS)
    .map((region, index) => ({ index, ...region }));

  const mismatchPercentage = Math.round((differentPixels / totalPixels) * 10_000) / 100;
  return {
    baselinePath: options.baselinePath,
    currentPath: options.currentPath,
    totalPixels,
    differentPixels,
    mismatchPercentage,
    match: false,
    regions,
  };
}

/** Pure-Node screenshot comparison without spawning any external binary. */
export async function diffScreenshotsInNode(options: {
  baselinePath: string;
  currentPath: string;
  threshold?: number;
  allowHeightMismatch?: boolean;
}): Promise<ScreenshotDiffMeasurement> {
  const [baseline, current] = await Promise.all([
    canonicalPngBytes(options.baselinePath),
    canonicalPngBytes(options.currentPath),
  ]);
  return diffDecodedFrames({
    baseline: baseline.frame,
    current: current.frame,
    baselinePath: baseline.canonical,
    currentPath: current.canonical,
    ...(options.threshold !== undefined ? { threshold: options.threshold } : {}),
    ...(options.allowHeightMismatch ? { allowHeightMismatch: true } : {}),
  });
}
