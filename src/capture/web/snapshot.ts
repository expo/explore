import type { Locator, Page } from "playwright-core";
import type { CaptureSetupAction, CaptureSetupReady, CaptureSetupSelector } from "../../config/explore-config.js";
import { explorationSecretNames } from "../../config/exploration-inputs.js";
import { CiError } from "../../shared/ci-errors.js";
import type { ElementRole, ViewportSpec } from "../../types.js";

export type SetupAction = CaptureSetupAction;

export type WebSnapshotRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type WebSnapshotNode = {
  ref: string;
  type: string;
  role: ElementRole;
  label: string;
  identifier?: string;
  value?: string;
  enabled: boolean;
  visible: boolean;
  selected?: boolean;
  rect: WebSnapshotRect;
};

export type WebAccessibilitySnapshot = {
  truncated: boolean;
  refsGeneration: number;
  nodes: WebSnapshotNode[];
};

const MAX_SNAPSHOT_NODES = 600;
const SETUP_TIMEOUT_MS = 10_000;
const SETUP_POLL_MS = 150;
const SECRET_TOKEN = /\{\{secret:([A-Z][A-Z0-9_]{0,127})\}\}/g;

type ExtractedDomNode = Omit<WebSnapshotNode, "ref">;

/**
 * Serialize a web accessibility snapshot into the standard Explore controller JSON envelope
 * so `parseControllerOutput`, `normalizeSnapshot`, and `snapshotBackend` process it identically
 * to native snapshots.
 */
export function serializeWebSnapshot(snapshot: WebAccessibilitySnapshot): string {
  return JSON.stringify({
    success: true,
    data: {
      truncated: snapshot.truncated,
      refsGeneration: snapshot.refsGeneration,
      snapshotQuality: { backend: "playwright-dom" },
      nodes: snapshot.nodes,
    },
  });
}

/**
 * Extract visible semantic and interactive DOM elements from `page` with viewport coordinates,
 * normalized Explore roles/types, and a prepended root `"Application"` node.
 */
export async function collectWebSnapshot(
  page: Page,
  viewport: ViewportSpec,
): Promise<WebAccessibilitySnapshot> {
  const maxDomNodes = Math.max(0, MAX_SNAPSHOT_NODES - 1);
  // esbuild/tsx `keepNames` emits `__name(fn, "...")` inside transpiled `page.evaluate` callbacks.
  await page.evaluate("if (typeof globalThis.__name !== 'function') globalThis.__name = function(fn) { return fn; };");

  const rawNodes = await page.evaluate((limit: number): ExtractedDomNode[] => {
    const win = globalThis as unknown as {
      getComputedStyle: (el: unknown) => {
        display: string;
        visibility: string;
        opacity: string;
        overflow: string;
      };
      document: {
        body: DomEl | null;
        getElementById: (id: string) => DomEl | null;
        querySelector: (selector: string) => DomEl | null;
        createTreeWalker: (root: DomEl, whatToShow: number) => { nextNode: () => DomEl | null };
      };
    };

    type DomNode = { nodeType: number; textContent: string | null };
    type DomEl = DomNode & {
      tagName: string;
      id: string;
      hidden?: boolean;
      disabled?: boolean;
      checked?: boolean;
      value?: string;
      type?: string;
      alt?: string;
      title?: string;
      placeholder?: string;
      name?: string;
      href?: string;
      innerText?: string;
      selectedOptions?: ArrayLike<{ text?: string }>;
      isContentEditable?: boolean;
      parentElement: DomEl | null;
      childNodes: ArrayLike<DomNode>;
      getAttribute: (name: string) => string | null;
      hasAttribute: (name: string) => boolean;
      matches: (selector: string) => boolean;
      closest: (selector: string) => DomEl | null;
      querySelector: (selector: string) => DomEl | null;
      getBoundingClientRect: () => { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number };
    };

    const doc = win.document;
    if (!doc.body) return [];

    const clean = (value: string | null | undefined, max = 500): string => {
      if (!value) return "";
      const compact = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
      return compact.length > max ? compact.slice(0, max) : compact;
    };

    const round2 = (n: number): number => Math.round(n * 100) / 100;

    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "BR", "HR"]);
    const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
    const TEXT_BLOCK_TAGS = new Set(["P", "LI", "DT", "DD", "LABEL", "FIGCAPTION", "CAPTION", "BLOCKQUOTE", "PRE", "TH", "TD"]);
    const LANDMARK_TAGS = new Set(["MAIN", "NAV", "HEADER", "FOOTER", "ASIDE", "FORM", "SECTION", "ARTICLE"]);
    const LANDMARK_ROLES = new Set([
      "main", "navigation", "banner", "contentinfo", "complementary", "dialog", "region", "search", "tablist",
    ]);
    const INTERACTIVE_SELECTOR = [
      "button",
      "a[href]",
      "input:not([type='hidden'])",
      "textarea",
      "select",
      "summary",
      "[contenteditable='true']",
      "[role='button']",
      "[role='link']",
      "[role='tab']",
      "[role='textbox']",
      "[role='searchbox']",
      "[role='combobox']",
      "[role='spinbutton']",
      "[role='checkbox']",
      "[role='radio']",
      "[role='switch']",
      "[role='menuitem']",
      "[role='menuitemcheckbox']",
      "[role='menuitemradio']",
      "[role='option']",
    ].join(",");

    const isVisible = (el: DomEl): boolean => {
      if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
      const ariaHiddenAncestor = el.parentElement?.closest("[aria-hidden='true'], [hidden], template");
      if (ariaHiddenAncestor) return false;
      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (Number.parseFloat(style.opacity) <= 0) return false;
      const rect = el.getBoundingClientRect();
      if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) return false;
      // Ignore visually hidden off-screen / 1px sr-only nodes.
      if (rect.right <= 0 || rect.bottom <= 0) return false;
      if (rect.width <= 1 && rect.height <= 1 && style.overflow === "hidden") return false;
      return true;
    };

    const escapeAttr = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

    const labelledByText = (el: DomEl): string => {
      const ids = clean(el.getAttribute("aria-labelledby"), 500);
      if (!ids) return "";
      const parts: string[] = [];
      for (const id of ids.split(" ")) {
        const target = id ? doc.getElementById(id) : null;
        const text = clean(target?.textContent);
        if (text) parts.push(text);
      }
      return clean(parts.join(" "));
    };

    const directText = (el: DomEl): string => {
      let combined = "";
      for (let i = 0; i < el.childNodes.length; i += 1) {
        const child = el.childNodes[i];
        if (child && child.nodeType === 3) combined += ` ${child.textContent ?? ""}`;
      }
      return clean(combined);
    };

    const elementLabel = (el: DomEl, role: ElementRole): string => {
      const fromLabelledBy = labelledByText(el);
      if (fromLabelledBy) return fromLabelledBy;
      const ariaLabel = clean(el.getAttribute("aria-label"));
      if (ariaLabel) return ariaLabel;

      const tag = el.tagName.toUpperCase();
      if (tag === "IMG") return clean(el.alt) || clean(el.title);
      if (tag === "SVG") {
        const titleEl = el.querySelector("title");
        return clean(titleEl?.textContent) || clean(el.title);
      }
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (el.id) {
          const associated = doc.querySelector(`label[for="${escapeAttr(el.id)}"]`);
          const associatedText = clean(associated?.textContent);
          if (associatedText) return associatedText;
        }
        const wrappingLabel = el.closest("label");
        if (wrappingLabel) {
          const labelText = clean(wrappingLabel.textContent);
          if (labelText) return labelText;
        }
        const inputType = (el.type ?? "").toLowerCase();
        if (tag === "INPUT" && (inputType === "button" || inputType === "submit" || inputType === "reset")) {
          const val = clean(el.value);
          if (val) return val;
        }
        return clean(el.placeholder) || clean(el.title) || clean(el.name);
      }
      if (role === "other") return clean(el.title);
      return clean(el.innerText || el.textContent) || clean(el.title);
    };

    const classify = (el: DomEl): { role: ElementRole; type: string; interactive: boolean; landmark?: boolean } | null => {
      const tag = el.tagName.toUpperCase();
      if (SKIP_TAGS.has(tag)) return null;
      const explicitRole = (el.getAttribute("role") ?? "").trim().toLowerCase();

      if (explicitRole === "alert" || explicitRole === "alertdialog") {
        return { role: "other", type: "Alert", interactive: false, landmark: true };
      }
      if (explicitRole === "button" || tag === "BUTTON" || tag === "SUMMARY") {
        return { role: "button", type: "Button", interactive: true };
      }
      if (tag === "INPUT") {
        const inputType = (el.type ?? "text").toLowerCase();
        if (inputType === "hidden") return null;
        if (inputType === "button" || inputType === "submit" || inputType === "reset") {
          return { role: "button", type: "Button", interactive: true };
        }
        if (inputType === "checkbox" || inputType === "radio") {
          return { role: "toggle", type: "Switch", interactive: true };
        }
        if (inputType === "password") {
          return { role: "field", type: "SecureTextField", interactive: true };
        }
        if (inputType === "search") {
          return { role: "field", type: "SearchField", interactive: true };
        }
        return { role: "field", type: "TextField", interactive: true };
      }
      if (tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable) {
        return { role: "field", type: "TextField", interactive: true };
      }
      if (explicitRole === "searchbox") return { role: "field", type: "SearchField", interactive: true };
      if (explicitRole === "textbox" || explicitRole === "combobox" || explicitRole === "spinbutton") {
        return { role: "field", type: "TextField", interactive: true };
      }
      if (explicitRole === "tab") return { role: "tab", type: "Tab", interactive: true };
      if (explicitRole === "link" || (tag === "A" && el.hasAttribute("href"))) {
        return { role: "link", type: "Link", interactive: true };
      }
      if (explicitRole === "switch" || explicitRole === "checkbox" || explicitRole === "radio") {
        return { role: "toggle", type: "Switch", interactive: true };
      }
      if (
        explicitRole === "menuitem"
        || explicitRole === "menuitemcheckbox"
        || explicitRole === "menuitemradio"
        || explicitRole === "option"
      ) {
        return { role: "menu-item", type: "MenuItem", interactive: true };
      }
      if (explicitRole === "img" || tag === "IMG" || (tag === "SVG" && (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")))) {
        return { role: "image", type: "Image", interactive: false };
      }
      if (HEADING_TAGS.has(tag) || explicitRole === "heading") {
        return { role: "text", type: "Heading", interactive: false };
      }

      // Skip non-interactive descendants inside already-captured interactive controls unless explicitly identified.
      const insideInteractive = Boolean(el.parentElement?.closest(INTERACTIVE_SELECTOR));
      const explicitIdentifier = clean(el.getAttribute("data-testid") || el.getAttribute("data-test-id") || el.id, 256);
      if (insideInteractive && !explicitIdentifier && !el.hasAttribute("aria-label")) {
        return null;
      }

      if (LANDMARK_ROLES.has(explicitRole) || LANDMARK_TAGS.has(tag)) {
        const hasIdentity = Boolean(explicitIdentifier || el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby"));
        if (!hasIdentity) return null;
        const landmarkType = explicitRole
          ? `${explicitRole[0]!.toUpperCase()}${explicitRole.slice(1)}`
          : `${tag[0]!}${tag.slice(1).toLowerCase()}`;
        return { role: "other", type: landmarkType, interactive: false, landmark: true };
      }

      const hasNestedInteractive = Boolean(el.querySelector(INTERACTIVE_SELECTOR));
      const hasNestedHeading = Boolean(el.querySelector("h1,h2,h3,h4,h5,h6,[role='heading']"));

      if (TEXT_BLOCK_TAGS.has(tag)) {
        if (hasNestedInteractive || hasNestedHeading) {
          const own = directText(el);
          return own ? { role: "text", type: "StaticText", interactive: false } : null;
        }
        return { role: "text", type: "StaticText", interactive: false };
      }

      const ownText = directText(el);
      if (ownText && !hasNestedInteractive && !hasNestedHeading) {
        return { role: "text", type: "StaticText", interactive: false };
      }
      if (explicitIdentifier && (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || (!hasNestedInteractive && !hasNestedHeading && clean(el.textContent)))) {
        return { role: "text", type: "StaticText", interactive: false };
      }

      return null;
    };

    const capturedTextAncestors = new Set<DomEl>();
    const seenSignatures = new Set<string>();
    const results: ExtractedDomNode[] = [];
    const walker = doc.createTreeWalker(doc.body, 1 /* NodeFilter.SHOW_ELEMENT */);

    for (let current = walker.nextNode(); current && results.length < limit; current = walker.nextNode()) {
      if (!isVisible(current)) continue;
      const info = classify(current);
      if (!info) continue;

      // Avoid emitting inline child spans when a clean text container already captured them.
      if (!info.interactive && !info.landmark && info.type === "StaticText") {
        let ancestor = current.parentElement;
        let covered = false;
        while (ancestor) {
          if (capturedTextAncestors.has(ancestor)) {
            covered = true;
            break;
          }
          ancestor = ancestor.parentElement;
        }
        if (covered && !current.getAttribute("data-testid") && !current.getAttribute("data-test-id") && !current.id) {
          continue;
        }
      }

      const rawId = clean(current.getAttribute("data-testid") || current.getAttribute("data-test-id") || current.id, 256);
      const identifier = rawId && !/^@e\d+$/i.test(rawId) ? rawId : undefined;
      const label = info.type === "StaticText" && current.querySelector(INTERACTIVE_SELECTOR)
        ? directText(current)
        : elementLabel(current, info.role);

      if (!label && !identifier) continue;
      if (info.role === "image" && !label && !identifier) continue;

      const tag = current.tagName.toUpperCase();
      let value: string | undefined;
      if (info.role === "field") {
        if (tag === "SELECT") {
          const selectedOption = current.selectedOptions?.[0];
          const optionText = clean(selectedOption?.text) || clean(current.value);
          if (optionText) value = optionText;
        } else if (tag === "INPUT" && (current.type ?? "").toLowerCase() === "password") {
          if (current.value && current.value.length > 0) value = current.value;
        } else {
          const fieldVal = clean(current.value ?? (current.isContentEditable ? current.textContent : ""));
          if (fieldVal) value = fieldVal;
        }
      } else if (info.role === "toggle") {
        const ariaChecked = current.getAttribute("aria-checked");
        const isChecked = ariaChecked !== null ? ariaChecked === "true" : Boolean(current.checked);
        value = isChecked ? "checked" : "unchecked";
      } else {
        const ariaValue = clean(current.getAttribute("aria-valuenow"));
        if (ariaValue) value = ariaValue;
      }

      const enabled = !current.disabled && current.getAttribute("aria-disabled") !== "true";
      const ariaSelected = current.getAttribute("aria-selected");
      const ariaCurrent = current.getAttribute("aria-current");
      const selected = ariaSelected === "true"
        || (ariaCurrent !== null && ariaCurrent !== "false")
        || (info.role === "toggle" && value === "checked")
        ? true
        : undefined;

      const rawRect = current.getBoundingClientRect();
      const rect = {
        x: round2(rawRect.x),
        y: round2(rawRect.y),
        width: Math.max(0, round2(rawRect.width)),
        height: Math.max(0, round2(rawRect.height)),
      };

      const resolvedLabel = label || identifier || info.type;
      const signature = JSON.stringify([
        info.role,
        resolvedLabel,
        identifier ?? "",
        value ?? "",
        enabled,
        rect.x,
        rect.y,
        rect.width,
        rect.height,
      ]);
      if (seenSignatures.has(signature)) continue;
      seenSignatures.add(signature);

      if (!info.interactive && !info.landmark && !current.querySelector(INTERACTIVE_SELECTOR)) {
        capturedTextAncestors.add(current);
      }

      results.push({
        type: info.type,
        role: info.role,
        label: resolvedLabel,
        ...(identifier ? { identifier } : {}),
        ...(value !== undefined ? { value } : {}),
        enabled,
        visible: true,
        ...(selected ? { selected } : {}),
        rect,
      });
    }

    return results;
  }, maxDomNodes);

  const rootNode: WebSnapshotNode = {
    ref: "e1",
    type: "Application",
    role: "other",
    label: "Application",
    enabled: true,
    visible: true,
    rect: { x: 0, y: 0, width: viewport.width, height: viewport.height },
  };

  const nodes: WebSnapshotNode[] = [
    rootNode,
    ...rawNodes.slice(0, maxDomNodes).map((node, index): WebSnapshotNode => ({
      ref: `e${index + 2}`,
      ...node,
    })),
  ];

  return {
    truncated: false,
    refsGeneration: 1,
    nodes,
  };
}

function resolveSecretPlaceholders(text: string, secrets?: Readonly<Record<string, string>>): string {
  const names = explorationSecretNames(text);
  if (!names.length) return text;
  const resolved = new Map<string, string>();
  for (const name of names) {
    const value = secrets?.[name];
    if (!value?.trim()) {
      throw new CiError({
        code: "EXPLORATION_SECRET_MISSING",
        stage: "setup",
        message: `Required setup secret ${name} is missing.`,
        nextAction: `Provide ${name} in the environment before running web capture.`,
        details: { secretName: name },
      });
    }
    if (value.length > 4096 || /[\u0000\r\n]/.test(value)) {
      throw new CiError({
        code: "EXPLORATION_SECRET_INVALID",
        stage: "setup",
        message: `Setup secret ${name} must be a single-line string of at most 4096 characters.`,
        nextAction: `Set ${name} to a single-line value without newlines.`,
      });
    }
    resolved.set(name, value);
  }
  return text.replace(SECRET_TOKEN, (_, name: string) => resolved.get(name)!);
}

function resolveAllowedOpenUrl(rawUrl: string, origin: string): string {
  let allowedOrigin: URL;
  try {
    allowedOrigin = new URL(origin);
  } catch {
    throw new CiError({
      code: "SETUP_ORIGIN_INVALID",
      stage: "setup",
      message: "Web setup requires a valid loopback server origin.",
      nextAction: "Ensure the local web server started cleanly before running setup actions.",
    });
  }
  if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
    return new URL(rawUrl, allowedOrigin.origin).href;
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new CiError({
      code: "SETUP_URL_INVALID",
      stage: "setup",
      message: `Setup open URL is invalid: ${rawUrl}`,
      nextAction: "Use a relative /path or same-origin loopback URL in setup open actions.",
    });
  }
  if (
    (target.protocol !== "http:" && target.protocol !== "https:")
    || target.username
    || target.password
    || target.origin !== allowedOrigin.origin
  ) {
    throw new CiError({
      code: "SETUP_URL_OUTSIDE_ORIGIN",
      stage: "setup",
      message: "Setup open URL must stay on the local application origin.",
      nextAction: "Use a relative /path or the same loopback origin in web setup actions.",
    });
  }
  return target.href;
}

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function firstMatchingLocator(
  candidates: readonly Locator[],
  requireEnabled: boolean | undefined,
): Promise<Locator | undefined> {
  for (const candidate of candidates) {
    const count = await candidate.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 10); i += 1) {
      const item = candidate.nth(i);
      const visible = await item.isVisible().catch(() => false);
      if (!visible) continue;
      if (requireEnabled !== undefined) {
        const enabled = await item.isEnabled().catch(() => false);
        if (enabled !== requireEnabled) continue;
      }
      return item;
    }
  }
  return undefined;
}

function candidateLocators(page: Page, selector: CaptureSetupSelector, intent: "tap" | "fill" | "ready"): Locator[] {
  if (selector.identifier !== undefined) {
    const escaped = escapeAttributeValue(selector.identifier);
    return [
      page.locator(`[data-testid="${escaped}"]`),
      page.locator(`[data-test-id="${escaped}"]`),
      page.locator(`[id="${escaped}"]`),
    ];
  }
  const label = selector.label;
  if (intent === "fill") {
    return [
      page.getByLabel(label, { exact: true }),
      page.getByPlaceholder(label, { exact: true }),
      page.getByRole("textbox", { name: label, exact: true }),
      page.getByRole("searchbox", { name: label, exact: true }),
      page.getByRole("combobox", { name: label, exact: true }),
    ];
  }
  if (intent === "tap") {
    return [
      page.getByRole("button", { name: label, exact: true }),
      page.getByRole("link", { name: label, exact: true }),
      page.getByRole("tab", { name: label, exact: true }),
      page.getByRole("checkbox", { name: label, exact: true }),
      page.getByRole("switch", { name: label, exact: true }),
      page.getByRole("radio", { name: label, exact: true }),
      page.getByRole("menuitem", { name: label, exact: true }),
      page.getByRole("textbox", { name: label, exact: true }),
      page.getByLabel(label, { exact: true }),
      page.getByText(label, { exact: true }),
    ];
  }
  return [
    page.getByRole("heading", { name: label, exact: true }),
    page.getByRole("button", { name: label, exact: true }),
    page.getByRole("link", { name: label, exact: true }),
    page.getByLabel(label, { exact: true }),
    page.getByText(label, { exact: true }),
  ];
}

async function waitForControl(
  page: Page,
  selector: CaptureSetupSelector,
  intent: "tap" | "fill" | "ready",
  requireEnabled: boolean | undefined,
  timeoutMs = SETUP_TIMEOUT_MS,
): Promise<Locator | undefined> {
  const deadline = Date.now() + timeoutMs;
  const candidates = candidateLocators(page, selector, intent);
  while (Date.now() < deadline) {
    const matched = await firstMatchingLocator(candidates, requireEnabled);
    if (matched) return matched;
    await page.waitForTimeout(SETUP_POLL_MS);
  }
  return await firstMatchingLocator(candidates, requireEnabled);
}

async function waitForReadyCondition(page: Page, ready: CaptureSetupReady, index: number): Promise<void> {
  const matched = await waitForControl(page, ready, "ready", ready.enabled, SETUP_TIMEOUT_MS);
  if (!matched) {
    throw new CiError({
      code: "SETUP_READINESS_TIMEOUT",
      stage: "setup",
      message: `Setup step ${index} readiness condition did not appear within ${SETUP_TIMEOUT_MS / 1000} s.`,
      nextAction: "Verify the ready label or identifier in .expo-explore/config.yaml setup steps.",
      details: { index, ready },
    });
  }
}

/**
 * Execute Explore `setup` steps against a Playwright `Page` on the loopback `origin`.
 * Substitutes `{{secret:NAME}}` placeholders safely and restricts `open` to same-origin paths.
 */
export async function runWebSetupActions(
  page: Page,
  origin: string,
  actions: readonly SetupAction[],
  secrets?: Readonly<Record<string, string>>,
): Promise<void> {
  if (actions.length > 100) {
    throw new CiError({
      code: "SETUP_LIMIT_INVALID",
      stage: "setup",
      message: "Web setup may contain at most 100 actions.",
      nextAction: "Reduce the number of setup steps in .expo-explore/config.yaml.",
    });
  }

  for (const [index, action] of actions.entries()) {
    switch (action.action) {
      case "open": {
        const targetUrl = resolveAllowedOpenUrl(action.url, origin);
        await page.goto(targetUrl, { waitUntil: "load", timeout: 30_000 });
        await page.waitForLoadState("networkidle", { timeout: 1_500 }).catch(() => undefined);
        break;
      }
      case "tap": {
        const control = await waitForControl(page, action, "tap", true);
        if (!control) {
          throw new CiError({
            code: "SETUP_CONTROL_NOT_READY",
            stage: "setup",
            message: `Setup tap control (${action.identifier ?? action.label}) did not become visible and enabled.`,
            nextAction: "Check the element's label, id, or data-testid in .expo-explore/config.yaml.",
            details: { index, action: "tap", selector: action.identifier ?? action.label },
          });
        }
        await control.click({ timeout: SETUP_TIMEOUT_MS });
        break;
      }
      case "fill": {
        const value = resolveSecretPlaceholders(action.text, secrets);
        const control = await waitForControl(page, action, "fill", true);
        if (!control) {
          throw new CiError({
            code: "SETUP_CONTROL_NOT_READY",
            stage: "setup",
            message: `Setup fill control (${action.identifier ?? action.label}) did not become visible and enabled.`,
            nextAction: "Check the input's label, placeholder, id, or data-testid in .expo-explore/config.yaml.",
            details: { index, action: "fill", selector: action.identifier ?? action.label },
          });
        }
        await control.fill(value, { timeout: SETUP_TIMEOUT_MS });
        break;
      }
      case "type": {
        const value = resolveSecretPlaceholders(action.text, secrets);
        await page.keyboard.type(value);
        break;
      }
      case "scroll": {
        await page.evaluate((direction: string) => {
          const win = globalThis as unknown as {
            innerWidth: number;
            innerHeight: number;
            scrollTo: (x: number, y: number) => void;
            scrollBy: (x: number, y: number) => void;
            document: { documentElement: { scrollHeight: number } };
          };
          switch (direction) {
            case "top": win.scrollTo(0, 0); break;
            case "bottom": win.scrollTo(0, win.document.documentElement.scrollHeight); break;
            case "down": win.scrollBy(0, Math.round(win.innerHeight * 0.75)); break;
            case "up": win.scrollBy(0, -Math.round(win.innerHeight * 0.75)); break;
            case "right": win.scrollBy(Math.round(win.innerWidth * 0.75), 0); break;
            case "left": win.scrollBy(-Math.round(win.innerWidth * 0.75), 0); break;
          }
        }, action.direction);
        break;
      }
      case "wait": {
        if (!Number.isSafeInteger(action.milliseconds) || action.milliseconds < 1 || action.milliseconds > 30_000) {
          throw new CiError({
            code: "SETUP_WAIT_INVALID",
            stage: "setup",
            message: "Setup wait duration must be between 1 and 30,000 ms.",
            nextAction: "Adjust setup wait.milliseconds in .expo-explore/config.yaml.",
          });
        }
        await page.waitForTimeout(action.milliseconds);
        break;
      }
    }

    if (action.ready) {
      await waitForReadyCondition(page, action.ready, index);
    }
  }
}
