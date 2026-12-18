import { isFocusedTextInput } from "../capture/keyboard.js";
import { screenSpace } from "../capture/route-capture.js";
import type { DecodedFrame } from "../shared/png-evidence.js";
import type { ScreenshotDiffMeasurement } from "./visual-evidence.js";

type Nodes = readonly Record<string, unknown>[];
type Rect = { x: number; y: number; width: number; height: number };

function focusedField(nodes: Nodes, image: DecodedFrame) {
  const fields = nodes.filter(isFocusedTextInput);
  if (fields.length !== 1) return;
  const field = fields[0]!;
  const rect = field.rect as Rect | undefined;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return;
  // Argent can nest an Application under the app root. Native Android snapshots
  // instead report physical pixels, with a full-width view at the root.
  const roots = nodes.filter(node => node.parentIndex == null && (node.depth == null || node.depth === 0));
  const space = screenSpace(roots, image, 1);
  const root = roots.length === 1 ? roots[0] : undefined;
  const bounds = root?.rect as Rect | undefined;
  const android = String(root?.type).startsWith("android.") && String(field.type).endsWith("EditText")
    && bounds?.x === 0 && bounds.width === image.width && bounds.y >= 0 && bounds.y + bounds.height <= image.height
    && rect.y >= bounds.y && rect.y + rect.height <= bounds.y + bounds.height;
  if (!android && (!space || space.transposed)) return;
  const scale = space ? image.width / space.width : 1;
  return {
    type: field.type, identifier: field.identifier, label: field.label, value: field.value,
    text: field.text, placeholder: field.placeholder, contentDescription: field.contentDescription,
    left: Math.round(rect.x * scale), right: Math.round((rect.x + rect.width) * scale),
    top: Math.round(rect.y * scale), bottom: Math.round((rect.y + rect.height) * scale),
  };
}

// Only changed pixels need to uncover the same background. At small scales the
// anti-aliased edge of the caret can share a column with the preceding glyph.
function insertionBar(off: DecodedFrame, on: DecodedFrame, rect: Rect, distance: number): boolean {
  const { x, y, width, height } = rect;
  const offset = (col: number, row: number) => (row * off.width + col) * 4;
  const center = x + Math.floor(width / 2);
  const background = off.data.readUInt32BE(offset(center, y));
  const change = (at: number) => [0, 1, 2].map(channel => off.data[at + channel]! - on.data[at + channel]!);
  const core = change(offset(center, y + Math.floor(height / 2)));
  const strength = Math.hypot(...core);
  if (strength <= distance) return false;
  const clear = (col: number) => {
    for (let row = y; row < y + height; row++) {
      if (off.data.readUInt32BE(offset(col, row)) !== background) return false;
    }
    return true;
  };
  if (!clear(x - 1) && !clear(x + width)) return false;
  // Check the entire stroke, allowing rounded caps and slight resampling noise.
  for (let col = x; col < x + width; col++) {
    let ink: number | undefined;
    for (let row = y; row < y + height; row++) {
      const at = offset(col, row);
      const delta = change(at);
      const magnitude = Math.hypot(...delta);
      if (magnitude <= distance) {
        if (col === center && row >= y + width && row < y + height - width) return false;
        continue;
      }
      if (off.data.readUInt32BE(at) !== background) return false;
      // Anti-aliasing blends the same ink into the background at lower opacity.
      // A different hue touching the bar is a separate change.
      const dot = delta.reduce((sum, value, i) => sum + value * core[i]!, 0);
      if (dot < 0.98 * magnitude * strength) return false;
      if (row < y + width || row >= y + height - width) continue;
      ink ??= at;
      for (let channel = 0; channel < 3; channel++) {
        if (Math.abs(on.data[at + channel]! - on.data[ink + channel]!) > 20) return false;
      }
    }
  }
  return true;
}

/** Discount only a lone insertion bar in the same focused field. Never mask the field itself. */
export function caretOnly(
  measurement: ScreenshotDiffMeasurement,
  snapshots: () => [Nodes | undefined, Nodes | undefined],
  frames: () => { baseline: DecodedFrame; current: DecodedFrame; distance: number } | undefined,
): boolean {
  const [region] = measurement.regions;
  if (!region || measurement.regions.length !== 1 || region.differentPixels !== measurement.differentPixels) return false;
  const { x, y, width, height } = region.rect;
  if (![x, y, width, height].every(Number.isInteger)) return false;
  if (width <= 0 || height < 5 * width || region.differentPixels < width * height * 0.6) return false;
  const [base, head] = snapshots();
  if (!base || !head) return false;
  const pair = frames();
  if (!pair) return false;
  const { baseline, current } = pair;
  // Scale with the short edge so point-based iOS and pixel-based Android captures agree.
  const scale = Math.min(baseline.width, baseline.height) / 400;
  if (width > Math.ceil(3 * scale) || height < 10 * scale || height > 36 * scale
    || x < 1 || x + width >= baseline.width || y < 0 || y + height > baseline.height) return false;
  const field = focusedField(base, baseline);
  if (!field || JSON.stringify(field) !== JSON.stringify(focusedField(head, current))) return false;
  if (x < field.left || x + width > field.right || y < field.top - 1 || y + height > field.bottom + 1) return false;
  return insertionBar(baseline, current, region.rect, pair.distance) || insertionBar(current, baseline, region.rect, pair.distance);
}
