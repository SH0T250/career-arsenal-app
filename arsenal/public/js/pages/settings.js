// @ts-check

/**
 * The Settings page: lets the owner pick one of the six War Room accent colors
 * or reset to Mint. Changes apply immediately to <html data-accent="..."> and
 * save in this browser's localStorage.
 */

import { SVG_NS } from "../icons.js";
import {
  ACCENTS,
  DEFAULT_ACCENT,
  clearSettings,
  normalizeAccent,
  saveSettings,
} from "../settings-model.js";

/** @typedef {import("../settings-model.js").AccentId} AccentId */
/** @typedef {import("../settings-model.js").StorageLike} StorageLike */

/**
 * Read window.localStorage safely. Some locked-down browsers throw on access.
 *
 * @param {Document} doc
 * @returns {StorageLike | null}
 */
function browserStorage(doc) {
  try {
    return doc.defaultView?.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {Document} doc
 * @param {AccentId} accent
 */
function applyAccent(doc, accent) {
  doc.documentElement.setAttribute("data-accent", accent);
}

/**
 * @param {AccentId} id
 * @returns {string}
 */
function labelFor(id) {
  return ACCENTS.find((item) => item.id === id)?.label ?? id;
}

/**
 * @param {Document} doc
 * @returns {SVGSVGElement}
 */
function createCheckIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "accent-check");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M3.5 8.5 6.5 11.5 12.5 4.5");
  svg.append(path);
  return svg;
}

/**
 * Sync the checked state of rendered accent radios in place without tearing
 * down the view or dropping keyboard focus (used on cross-tab storage events).
 * When announceRemote is true, updates the live status region so it does not
 * keep stale local confirmation text.
 *
 * @param {ParentNode} root
 * @param {AccentId} accent
 * @param {boolean} [announceRemote=false]
 */
export function syncSettingsRadios(root, accent, announceRemote = false) {
  for (const radio of root.querySelectorAll('input.accent-radio[name="accent"]')) {
    if (radio instanceof HTMLInputElement) {
      radio.checked = radio.value === accent;
    }
  }
  if (announceRemote) {
    const status = root.querySelector('[data-testid="settings-status"]');
    if (status) {
      status.textContent = `Accent updated to ${labelFor(accent)} in another tab.`;
    }
  }
}

/**
 * @param {Document} doc
 * @returns {HTMLElement}
 */
export function renderSettings(doc) {
  // Read the active accent from <html> so a session-only choice after a failed
  // storage write stays active when navigating away and back to Settings.
  const current = normalizeAccent(doc.documentElement.getAttribute("data-accent"));

  const section = doc.createElement("section");
  section.className = "page";
  section.setAttribute("aria-labelledby", "settings-heading");

  const eyebrow = doc.createElement("p");
  eyebrow.className = "page-eyebrow";
  eyebrow.textContent = "Appearance";

  const heading = doc.createElement("h1");
  heading.className = "page-heading";
  heading.id = "settings-heading";
  heading.textContent = "Settings";

  const panel = doc.createElement("div");
  panel.className = "settings-panel";

  const fieldset = doc.createElement("fieldset");
  fieldset.className = "accent-fieldset";
  fieldset.setAttribute("aria-describedby", "accent-hint");

  const legend = doc.createElement("legend");
  legend.className = "settings-legend";
  legend.textContent = "Accent color";

  const hint = doc.createElement("p");
  hint.className = "settings-hint";
  hint.id = "accent-hint";
  hint.textContent = "Pick the War Room highlight color. Saved in this browser on this computer.";

  const grid = doc.createElement("div");
  grid.className = "accent-grid";

  const status = doc.createElement("p");
  status.className = "settings-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("data-testid", "settings-status");

  for (const option of ACCENTS) {
    const label = doc.createElement("label");
    label.className = "accent-option";
    label.setAttribute("data-testid", `accent-option-${option.id}`);

    const radio = doc.createElement("input");
    radio.className = "accent-radio";
    radio.type = "radio";
    radio.name = "accent";
    radio.value = option.id;
    radio.checked = option.id === current;
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      const next = normalizeAccent(radio.value);
      applyAccent(doc, next);
      const saved = saveSettings(browserStorage(doc), { accent: next });
      status.textContent = saved.ok
        ? `Accent set to ${labelFor(next)}.`
        : `Accent set to ${labelFor(next)} for this session (browser storage unavailable).`;
    });

    const swatch = doc.createElement("span");
    swatch.className = "accent-swatch";
    swatch.setAttribute("data-accent", option.id);
    swatch.setAttribute("aria-hidden", "true");

    const meta = doc.createElement("span");
    meta.className = "accent-meta";

    const name = doc.createElement("span");
    name.className = "accent-name";
    name.textContent = option.label;

    const desc = doc.createElement("span");
    desc.className = "accent-desc";
    desc.textContent = option.description;

    meta.append(name, desc);
    label.append(radio, swatch, meta, createCheckIcon(doc));
    grid.append(label);
  }

  fieldset.append(legend, hint, grid);

  const actions = doc.createElement("div");
  actions.className = "settings-actions";

  const reset = doc.createElement("button");
  reset.type = "button";
  reset.className = "settings-reset";
  reset.setAttribute("data-testid", "reset-accent");
  reset.textContent = "Reset to default";
  reset.addEventListener("click", () => {
    applyAccent(doc, DEFAULT_ACCENT);
    const cleared = clearSettings(browserStorage(doc));
    syncSettingsRadios(grid, DEFAULT_ACCENT);
    status.textContent = cleared
      ? `Reset to ${labelFor(DEFAULT_ACCENT)}.`
      : `Reset to ${labelFor(DEFAULT_ACCENT)} for this session (browser storage unavailable).`;
  });

  actions.append(reset, status);
  panel.append(fieldset, actions);
  section.append(eyebrow, heading, panel);
  return section;
}
