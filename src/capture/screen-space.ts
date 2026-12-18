import { createHash } from "node:crypto";
import type { DecodedFrame } from "../shared/png-evidence.js";
import { isRecord } from "./common.js";
import { isFocusedTextInput } from "./keyboard.js";

/**
 * The full-screen logical space a screenshot shows: the one Application node at the origin whose aspect is the image's,
 * at any pixel density. Failing that, the one whose aspect is the image's transpose (`transposed`): the image is then the
 * screen turned a quarter. A square screen matches both ways and is read upright. `slack` is how many image pixels the
 * root, scaled to the image, may miss it by; capture asks for an exact match.
 */
export function screenSpace(nodes: readonly Record<string, unknown>[], image: { width: number; height: number }, slack = 0): { width: number; height: number; transposed: boolean } | undefined {
  const roots = (transposed: boolean) => nodes.filter(node => node.type === "Application" && isRecord(node.rect)
    && node.rect.x === 0 && node.rect.y === 0 && typeof node.rect.width === "number" && typeof node.rect.height === "number"
    && Number.isFinite(node.rect.width) && Number.isFinite(node.rect.height) && node.rect.width > 0 && node.rect.height > 0
    && Math.abs(transposed ? node.rect.width * image.width - node.rect.height * image.height : node.rect.width * image.height - node.rect.height * image.width) <= slack * node.rect.height);
  const upright = roots(false), turned = upright.length ? [] : roots(true);
  const matched = upright.length ? upright : turned;
  if (matched.length !== 1) return undefined;
  const rect = matched[0]!.rect as { width: number; height: number };
  return { width: rect.width, height: rect.height, transposed: turned.length === 1 };
}

type Nodes = readonly Record<string, unknown>[];
type Rect = { x: number; y: number; width: number; height: number };

export function focusedField(nodes: Nodes, image: { width: number; height: number }) {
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
  const boundsPx = {
    type: field.type, identifier: field.identifier, label: field.label, value: field.value,
    text: field.text, placeholder: field.placeholder, contentDescription: field.contentDescription,
    left: Math.round(rect.x * scale), right: Math.round((rect.x + rect.width) * scale),
    top: Math.round(rect.y * scale), bottom: Math.round((rect.y + rect.height) * scale),
  };
  if (boundsPx.left < 0 || boundsPx.right > image.width || boundsPx.top < 0 || boundsPx.bottom > image.height
    || boundsPx.left >= boundsPx.right || boundsPx.top >= boundsPx.bottom) return;
  return boundsPx;
}

/** Include the same one-pixel vertical rounding allowance as the caret test. */
export function fieldDigest(frame: DecodedFrame, field: NonNullable<ReturnType<typeof focusedField>>): string {
  const hash = createHash("sha256");
  for (let y = Math.max(0, field.top - 1); y < Math.min(frame.height, field.bottom + 1); y++) {
    hash.update(frame.data.subarray((y * frame.width + field.left) * 4, (y * frame.width + field.right) * 4));
  }
  return hash.digest("hex");
}
