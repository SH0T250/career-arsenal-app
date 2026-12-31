// @ts-check

/**
 * Targeting page: named presets, parameter summary, safe parameter file editor,
 * and read-only grading rules (AI sort lanes, search profiles, triage brief).
 * Every node is built via DOM APIs and textContent (no raw HTML strings, no inline styles).
 */

import {
  createParamsEditor,
  formatByteSize,
  formatChipLabel,
  formatExactByteSize,
  formatProfileIdLabel,
  formatSavedLabel,
  formatShortDate,
  MAX_PARAM_FILE_BYTES,
  PARAM_FILES,
  utf8ByteLength,
} from "../targeting-model.js";

/** @typedef {import("../targeting-model.js").ParamFileName} ParamFileName */

/**
 * @typedef {object} PresetSummary
 * @property {string} slug
 * @property {string} name
 * @property {string} saved
 * @property {string} revision
 */

/**
 * @typedef {object} PresetHistoryEntry
 * @property {string} slug
 * @property {string} at
 */

/**
 * @typedef {object} PortalQueryItem
 * @property {string} name
 * @property {string} query
 */

/**
 * @typedef {object} TargetingParams
 * @property {string[]} target_roles
 * @property {string | null} comp
 * @property {string | null} location
 * @property {number} queriesEnabled
 * @property {number} boardsEnabled
 * @property {number} boardsTotal
 * @property {PortalQueryItem[]} queries
 */

/**
 * @typedef {object} PresetsPayload
 * @property {true} ok
 * @property {string | null} active
 * @property {PresetSummary[]} presets
 * @property {PresetHistoryEntry[]} history
 * @property {number} generation
 * @property {string | null} liveRevision
 * @property {TargetingParams | null} params
 * @property {string | null} paramsError
 */

/**
 * @typedef {object} BriefRuleSection
 * @property {string} title
 * @property {string[]} lines
 */

/**
 * @typedef {object} ProfileRule
 * @property {string} id
 * @property {string} label
 * @property {string} description
 * @property {string[]} title_keywords
 * @property {string[]} title_exclude
 * @property {string[]} company_keywords
 */

/**
 * @typedef {object} AiSortLane
 * @property {string} id
 * @property {string} label
 * @property {string} description
 */

/**
 * @typedef {object} RulesPayload
 * @property {true} ok
 * @property {BriefRuleSection[]} brief
 * @property {ProfileRule[]} profiles
 * @property {AiSortLane[]} lanes
 */

/** Mirrors slugifyPresetName on the server, used only to find a listed preset by name. */
/** @param {string} name */
function slugifyPresetNameClient(name) {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

const WRITE_HEADERS = Object.freeze({
  "Content-Type": "application/json",
  "X-Dashboard": "1",
});

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {number} n
 * @returns {string}
 */
function fmt(n) {
  return Number(n || 0).toLocaleString("en-US");
}

/**
 * Replaces raw file paths and internal identifiers in server messages with
 * friendly labels before they are shown to the user.
 * @param {string} message
 */
function friendlyServerMessage(message) {
  return (
    message
      // Whole recovery phrases first, so the recovery file path stays visible for manual recovery.
      .replace(
        /The targeting recovery journal data\/presets\/\.targeting-tx\.json/g,
        "The targeting recovery file (data/presets/.targeting-tx.json)",
      )
      .replace(
        /recovery journal data\/presets\/\.targeting-tx\.json/g,
        "recovery file (data/presets/.targeting-tx.json)",
      )
      .replace(/Preset manifest \(data\/presets\/presets\.json\)/g, "The saved preset list")
      .replace(/\bdata\/presets\/presets\.json\b/g, "the saved preset list")
      .replace(/\bmodes\/_profile\.md/g, "the Profile file")
      .replace(/\bmodes\/_brief\.md/g, "the Triage Brief file")
      .replace(/\bconfig\/search-profiles\.yml\b/g, "the Search Profiles file")
      .replace(/\bconfig\/profile\.yml\b/g, "the workspace profile settings")
      .replace(/\bportals\.yml\b/g, "the Portals file")
      .replace(/\bparameter editor\b/g, "Parameter Editor")
      .replace(/\bwith slug "/g, 'with the name "')
      .replace(/\bslug\b(?= is (?:required|too long))/g, "name")
      .replace(
        /(\d+)-byte limit/g,
        (_all, bytes) => String(Math.round(Number(bytes) / 1000)) + " KB limit",
      )
      // A friendly name at the start of a sentence is capitalized.
      .replace(/(^|[.!?]\s+)the\b/g, (_all, lead) => lead + "The")
  );
}

/**
 * Extracts a safe error message and code from a JSON error response.
 * @param {Response} response
 * @param {string} fallback
 * @returns {Promise<{ code: string | null, message: string, snapshotRevision: string | null }>}
 */
async function readErrorInfo(response, fallback) {
  try {
    const body = /** @type {{ error?: { code?: unknown, message?: unknown } | unknown }} */ (
      await response.json()
    );
    if (body && typeof body.error === "object" && body.error !== null) {
      const errObj =
        /** @type {{ code?: unknown, message?: unknown, snapshotRevision?: unknown }} */ (
          body.error
        );
      const code = typeof errObj.code === "string" ? errObj.code : null;
      const snapshotRevision =
        typeof errObj.snapshotRevision === "string" ? errObj.snapshotRevision : null;
      const msg =
        typeof errObj.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : fallback;
      return { code, message: friendlyServerMessage(msg), snapshotRevision };
    }
  } catch {
    // Ignore malformed error body.
  }
  return { code: null, message: fallback, snapshotRevision: null };
}

/**
 * Mounts the Targeting page.
 * @param {Document} doc
 * @returns {{
 *   element: HTMLElement,
 *   onRefresh: () => void,
 *   destroy: () => void,
 *   canLeave: () => boolean,
 * }}
 */
export function mountTargeting(doc) {
  const win = doc.defaultView ?? window;
  let destroyed = false;
  let loadSeq = 0;
  let busy = false;
  let editorSaving = false;
  let editorLoading = false;
  /** @type {ParamFileName} */
  let selectedFile = "modes/_profile.md";
  /** @type {string | null} */
  let editorLoadError = null;
  let presetNameDraft = "";
  /** Whether the file currently shown in the editor exists on disk. */
  let editorFileExists = true;
  /** @type {Map<string, boolean>} */
  const pendingFileExists = new Map();
  /** @type {string | null} */
  let lastSummaryFocusKey = null;
  /** Latest server error message when the presets summary failed to load. @type {string | null} */
  let presetsLoadError = null;
  /** Latest server error message when grading rules failed to load. @type {string | null} */
  let rulesLoadError = null;

  /** @type {PresetsPayload | null | undefined} */
  let presetsData = undefined;
  /** @type {RulesPayload | null | undefined} */
  let rulesData = undefined;

  const root = el(doc, "section", "tg-page");
  root.setAttribute("aria-labelledby", "tg-title");

  // Header
  const header = el(doc, "header", "tg-page-h");
  const title = el(doc, "h1", "", "Targeting");
  title.id = "tg-title";
  const subtitle = el(
    doc,
    "p",
    "tg-page-sub",
    "Choose which roles to search for and how AI evaluates them. Switching presets changes the rules, and new jobs appear after the next scan.",
  );
  header.append(title, subtitle);

  // Status toast
  const toast = el(doc, "p", "tg-toast");
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.hidden = true;

  const summaryHost = el(doc, "div", "tg-summary-host");
  const editorHost = el(doc, "section", "tg-panel tg-editor-panel");
  editorHost.setAttribute("aria-labelledby", "tg-editor-title");
  const rulesHost = el(doc, "div", "tg-rules-host");

  root.append(header, toast, summaryHost, editorHost, rulesHost);

  /** @type {HTMLTextAreaElement | null} */
  let editorTextarea = null;
  /** @type {HTMLDivElement | null} */
  let editorTabPanel = null;
  /** @type {HTMLButtonElement | null} */
  let editorSaveBtn = null;
  /** @type {HTMLButtonElement | null} */
  let editorReloadBtn = null;
  /** @type {HTMLElement | null} */
  let editorMetaEl = null;
  /** @type {HTMLElement | null} */
  let editorHintEl = null;
  /** @type {HTMLElement | null} */
  let editorStateBadge = null;
  /** Inline error beside the editor buttons, so a failed save is visible where the user is working. */
  /** @type {HTMLElement | null} */
  let editorErrorEl = null;
  /** @type {string | null} */
  let editorError = null;
  /** Inline error beside the preset form. */
  /** @type {string | null} */
  let presetError = null;
  /** Sections and profiles expanded with Show More. */
  const expandedKeys = new Set();
  /** @type {Map<ParamFileName, HTMLButtonElement>} */
  const fileTabButtons = new Map();

  /**
   * @param {BeforeUnloadEvent} event
   */
  function onBeforeUnload(event) {
    if (!editor.dirty) return;
    event.preventDefault();
  }
  win.addEventListener("beforeunload", onBeforeUnload);

  /**
   * @param {string} message
   * @param {boolean} [ok]
   */
  function showToast(message, ok = true) {
    // Error toasts carry a text cue, so they stay distinct from success toasts in every accent.
    toast.textContent = ok || /^error\b/i.test(message) ? message : "Error: " + message;
    toast.className = "tg-toast " + (ok ? "tg-toast-ok" : "tg-toast-err");
    toast.hidden = false;
    refreshWarning = null;
  }

  /** Which data the visible "last loaded version" warning refers to, or null. */
  /** @type {"presets" | "rules" | null} */
  let refreshWarning = null;

  /** Hides a stale refresh warning once the data it described loads again. */
  /** @param {"presets" | "rules"} source */
  function clearRefreshWarning(source) {
    if (refreshWarning !== source) return;
    refreshWarning = null;
    toast.hidden = true;
  }

  function syncEditorError() {
    if (!editorErrorEl) return;
    editorErrorEl.textContent = editorError ?? "";
    editorErrorEl.hidden = editorError === null;
  }

  /** Active preset currently shown in the summary, sent with switch and reset for conflict checks. */
  function shownActive() {
    return presetsData && presetsData.ok === true ? (presetsData.active ?? null) : null;
  }

  /**
   * Live-file revision explicitly reviewed by the user in this tab. Background SSE
   * refreshes, ordinary file-tab switches, and file saves that observe outside changes
   * to another file never advance this value, so reset, switch, and preset save stay
   * bound to what the user explicitly loaded or reloaded.
   */
  /** @type {string | null} */
  let reviewedLiveRevision = null;

  function shownLiveRevision() {
    return reviewedLiveRevision;
  }

  /** Snapshot revision of a listed preset, or null when it is not listed. */
  /** @param {string} name */
  function shownSnapshotRevision(name) {
    if (!presetsData || presetsData.ok !== true) return null;
    const slug = slugifyPresetNameClient(name);
    const match = presetsData.presets.find((item) => item.slug === slug);
    return match && typeof match.revision === "string" ? match.revision : null;
  }

  function isLocked() {
    return busy || editorSaving || editor.isSwitchPending();
  }

  const editor = createParamsEditor({
    load: async (name) => {
      editorLoading = true;
      editorLoadError = null;
      syncEditorChrome();
      renderSummary();
      try {
        const res = await win.fetch("/api/presets/file?name=" + encodeURIComponent(name), {
          cache: "no-store",
        });
        if (!res.ok) {
          const info = await readErrorInfo(res, "Could not load the " + fileLabel(name) + " file.");
          editorLoadError = info.message;
          return null;
        }
        const json =
          /**
           * @type {{ ok?: boolean, content?: unknown, active?: unknown, revision?: unknown, generation?: unknown, liveRevision?: unknown, exists?: unknown }}
           */ (await res.json());
        if (
          !json ||
          json.ok !== true ||
          typeof json.content !== "string" ||
          typeof json.revision !== "string" ||
          typeof json.generation !== "number" ||
          typeof json.liveRevision !== "string" ||
          !(json.active === null || typeof json.active === "string")
        ) {
          editorLoadError =
            "The server returned an unexpected response for this file. Reload the page and try again.";
          return null;
        }
        pendingFileExists.set(name, json.exists !== false);
        return {
          content: json.content,
          active: /** @type {string | null} */ (json.active),
          revision: json.revision,
          generation: json.generation,
          liveRevision: json.liveRevision,
        };
      } catch {
        editorLoadError = "Could not reach the server to load the " + fileLabel(name) + " file.";
        return null;
      } finally {
        editorLoading = false;
      }
    },
    confirm: (message) => win.confirm(message),
  });

  /** Friendly label for an allow-listed targeting file, for messages. */
  /** @param {string} name */
  function fileLabel(name) {
    const meta = PARAM_FILES.find((item) => item.name === name);
    return meta ? meta.label : name;
  }

  /** @param {string} name */
  function tabIdFor(name) {
    return "tg-tab-" + name.replace(/[^a-z0-9]+/gi, "-");
  }

  function buildEditorShell() {
    editorHost.replaceChildren();
    const panelH = el(doc, "div", "tg-panel-h");
    const hLeft = el(doc, "div");
    const hTitle = el(doc, "h2", "", "Parameter Editor");
    hTitle.id = "tg-editor-title";
    const hDesc = el(
      doc,
      "p",
      "",
      "Edit the three targeting files directly. Save File updates your workspace immediately. Save Current as Preset saves all three files together.",
    );
    hLeft.append(hTitle, hDesc);

    editorStateBadge = el(doc, "span", "tg-chip tg-chip-muted", "Loading");
    panelH.append(hLeft, editorStateBadge);

    const tabRow = el(doc, "div", "tg-pill-tabs");
    tabRow.setAttribute("role", "tablist");
    tabRow.setAttribute("aria-label", "Targeting files");
    fileTabButtons.clear();
    PARAM_FILES.forEach((meta, index) => {
      const btn = el(doc, "button", "tg-pill-tab", meta.label);
      btn.type = "button";
      btn.id = tabIdFor(meta.name);
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-controls", "tg-editor-panel");
      btn.dataset.file = meta.name;
      const selected = meta.name === selectedFile;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.tabIndex = selected ? 0 : -1;
      btn.addEventListener("click", () => {
        if (isLocked() || editorLoading) return;
        void openFileInEditor(meta.name);
      });
      btn.addEventListener("keydown", (event) => {
        if (isLocked() || editorLoading) return;
        let nextIndex = -1;
        if (event.key === "ArrowRight") nextIndex = (index + 1) % PARAM_FILES.length;
        else if (event.key === "ArrowLeft") {
          nextIndex = (index - 1 + PARAM_FILES.length) % PARAM_FILES.length;
        } else if (event.key === "Home") nextIndex = 0;
        else if (event.key === "End") nextIndex = PARAM_FILES.length - 1;
        if (nextIndex < 0) return;
        event.preventDefault();
        const nextMeta = PARAM_FILES[nextIndex];
        if (!nextMeta) return;
        const nextBtn = fileTabButtons.get(nextMeta.name);
        if (nextBtn) nextBtn.focus();
        void openFileInEditor(nextMeta.name);
      });
      fileTabButtons.set(meta.name, btn);
      tabRow.append(btn);
    });

    editorHintEl = el(doc, "p", "tg-hint tg-editor-hint");

    const textarea = el(doc, "textarea", "tg-editor-textarea");
    textarea.id = "tg-editor-input";
    textarea.rows = 12;
    textarea.spellcheck = false;
    textarea.setAttribute("aria-label", "Profile contents");
    textarea.addEventListener("input", () => {
      editor.markDirty();
      syncEditorChrome();
    });
    editorTextarea = textarea;

    const footer = el(doc, "div", "tg-editor-footer");
    editorMetaEl = el(doc, "span", "tg-editor-meta");
    const actions = el(doc, "div", "tg-editor-actions");

    const reloadBtn = el(doc, "button", "tg-btn", "Reload File");
    reloadBtn.type = "button";
    reloadBtn.addEventListener("click", () => {
      if (isLocked()) return;
      if (editor.dirty && !win.confirm("Discard your unsaved edits and reload this file?")) return;
      void openFileInEditor(selectedFile, { force: true, syncReviewedRevision: true });
    });
    editorReloadBtn = reloadBtn;

    const saveBtn = el(doc, "button", "tg-btn tg-btn-primary", "Save File");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => {
      void saveCurrentFile();
    });
    editorSaveBtn = saveBtn;

    actions.append(reloadBtn, saveBtn);
    footer.append(editorMetaEl, actions);

    editorErrorEl = el(doc, "p", "tg-hint tg-hint-err tg-editor-error");
    editorErrorEl.hidden = true;

    const tabPanel = el(doc, "div", "tg-editor-tabpanel");
    tabPanel.id = "tg-editor-panel";
    tabPanel.setAttribute("role", "tabpanel");
    tabPanel.setAttribute("aria-labelledby", tabIdFor(selectedFile));
    tabPanel.append(editorHintEl, textarea, footer, editorErrorEl);
    editorTabPanel = tabPanel;

    const pad = el(doc, "div", "tg-editor-body");
    pad.append(tabRow, tabPanel);
    editorHost.append(panelH, pad);
  }

  function syncEditorChrome() {
    const currentMeta = PARAM_FILES.find((item) => item.name === selectedFile);
    const locked = isLocked();
    for (const [name, btn] of fileTabButtons.entries()) {
      const selected = name === selectedFile;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.tabIndex = selected ? 0 : -1;
      // aria-disabled keeps the focused tab focusable so arrow-key navigation keeps working while loading.
      if (editorLoading || locked) btn.setAttribute("aria-disabled", "true");
      else btn.removeAttribute("aria-disabled");
    }
    if (editorTabPanel) {
      editorTabPanel.setAttribute("aria-labelledby", tabIdFor(selectedFile));
    }
    if (editorHintEl) {
      editorHintEl.textContent = editorLoadError
        ? editorLoadError
        : currentMeta
          ? currentMeta.hint
          : "";
      editorHintEl.className = "tg-hint tg-editor-hint" + (editorLoadError ? " tg-hint-err" : "");
    }
    const text = editorTextarea ? editorTextarea.value : "";
    const bytes = utf8ByteLength(text);
    const overCap = bytes > MAX_PARAM_FILE_BYTES;
    const target = editor.saveTarget();
    if (editorTextarea) {
      // Keep textarea focusable with readOnly while saving or busy instead of disabling.
      editorTextarea.readOnly = editorLoading || locked || target === null;
      editorTextarea.setAttribute("aria-busy", editorLoading || editorSaving ? "true" : "false");
    }
    if (editorSaveBtn) {
      editorSaveBtn.disabled = editorLoading || locked || target === null || overCap;
      editorSaveBtn.textContent = editorSaving ? "Saving..." : "Save File";
    }
    if (editorReloadBtn) {
      editorReloadBtn.disabled = editorLoading || locked;
    }
    if (editorStateBadge) {
      if (editorLoading) {
        editorStateBadge.textContent = "Loading";
        editorStateBadge.className = "tg-chip tg-chip-muted";
      } else if (target === null) {
        editorStateBadge.textContent = "Load Failed";
        editorStateBadge.className = "tg-chip tg-chip-danger";
      } else if (overCap) {
        editorStateBadge.textContent = "Exceeds 500 KB";
        editorStateBadge.className = "tg-chip tg-chip-danger";
      } else if (editor.dirty) {
        editorStateBadge.textContent = "Unsaved Edits";
        editorStateBadge.className = "tg-chip tg-chip-warn";
      } else {
        editorStateBadge.textContent = editorFileExists ? "Saved" : "Not Created Yet";
        editorStateBadge.className = editorFileExists
          ? "tg-chip tg-chip-acc"
          : "tg-chip tg-chip-muted";
      }
    }
    if (editorMetaEl) {
      const sizeText =
        bytes > MAX_PARAM_FILE_BYTES
          ? formatExactByteSize(bytes) + " / 500 KB"
          : formatByteSize(bytes) + " / 500 KB";
      editorMetaEl.textContent = target ? target + " · " + sizeText : "Not loaded";
    }
    if (editorTextarea && currentMeta) {
      editorTextarea.setAttribute("aria-label", currentMeta.label + " contents");
    }
    syncEditorError();
  }

  /**
   * @param {ParamFileName} name
   * @param {{ force?: boolean, syncReviewedRevision?: boolean }} [options]
   */
  async function openFileInEditor(name, options = {}) {
    const outcome = await editor.switchTo(name, options);
    if (destroyed || outcome.stale || outcome.noop) return;
    if (outcome.switched && pendingFileExists.has(name)) {
      editorFileExists = pendingFileExists.get(name) !== false;
    }
    pendingFileExists.clear();
    if (!outcome.switched) {
      if (outcome.name) selectedFile = outcome.name;
      // A cancelled keyboard tab switch leaves focus on the rejected tab; return it.
      const active = doc.activeElement;
      const selectedBtn = fileTabButtons.get(selectedFile);
      if (
        active &&
        selectedBtn &&
        active !== selectedBtn &&
        active.getAttribute("role") === "tab"
      ) {
        selectedBtn.focus();
      }
      syncEditorChrome();
      renderSummary();
      return;
    }
    selectedFile = name;
    // A successful load of this file (or a switch to another file) makes an earlier save error obsolete.
    editorError = null;
    if (options.syncReviewedRevision) {
      const baseline = editor.baseline;
      reviewedLiveRevision =
        baseline && typeof baseline.liveRevision === "string" ? baseline.liveRevision : null;
    }
    if (editorTextarea) {
      editorTextarea.value = outcome.content ?? "";
    }
    syncEditorChrome();
    // Preset controls lock while an editor load is pending; unlock them once it settles.
    renderSummary();
  }

  /** @returns {Promise<boolean>} */
  async function saveCurrentFile() {
    const target = editor.saveTarget();
    if (!target || !editorTextarea || editorSaving || busy) return false;
    const content = editorTextarea.value;
    if (utf8ByteLength(content) > MAX_PARAM_FILE_BYTES) {
      editorError = "This file exceeds the 500 KB limit.";
      showToast(editorError, false);
      syncEditorError();
      return false;
    }
    editorSaving = true;
    editorError = null;
    syncEditorChrome();
    renderSummary();
    try {
      const baseline = editor.baseline;
      if (baseline === null) {
        editorError = "Reload the " + fileLabel(target) + " file before saving.";
        showToast(editorError, false);
        return false;
      }
      const res = await win.fetch("/api/presets/file", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({
          name: target,
          content,
          expectedActive: baseline.active,
          expectedRevision: baseline.revision,
          expectedGeneration: baseline.generation,
        }),
      });
      if (!res.ok) {
        const info = await readErrorInfo(res, "Could not save the " + fileLabel(target) + " file.");
        editorError = info.message;
        showToast(info.message, false);
        return false;
      }
      const saved =
        /** @type {{ revision?: unknown, previousLiveRevision?: unknown, liveRevision?: unknown } | null} */
        (await res.json().catch(() => null));
      if (saved && typeof saved.revision === "string") editor.setRevision(saved.revision);
      if (saved && typeof saved.liveRevision === "string") {
        editor.setLiveRevision(saved.liveRevision);
        // Only advance the destructive-action baseline when no sibling file changed
        // externally between the user's reviewed baseline and this save.
        if (
          typeof saved.previousLiveRevision === "string" &&
          saved.previousLiveRevision === reviewedLiveRevision
        ) {
          reviewedLiveRevision = saved.liveRevision;
        }
      }
      editor.markSaved();
      editorFileExists = true;
      showToast("Saved the " + fileLabel(target) + " file.", true);
      await loadSummaryAndRules();
      return true;
    } catch {
      editorError = "Could not reach the server to save the " + fileLabel(target) + " file.";
      showToast(editorError, false);
      return false;
    } finally {
      editorSaving = false;
      if (!destroyed) {
        syncEditorChrome();
        renderSummary();
      }
    }
  }

  /**
   * @param {string} name
   */
  async function handleSavePreset(name) {
    const trimmed = name.trim();
    if (isLocked()) return;
    if (!trimmed) {
      if (name.length > 0) showToast("Enter a preset name.", false);
      return;
    }
    // Bind the save (and any overwrite confirmation) to what this page shows before any await.
    const expectedActive = shownActive();
    let expectedLiveRevision = shownLiveRevision();
    if (expectedLiveRevision === null) {
      showToast("Reload the Targeting page before saving a preset.", false);
      return;
    }
    if (editor.dirty) {
      const saveFirst = win.confirm(
        "You have unsaved edits in the editor. Save the file first, then save this preset?",
      );
      if (!saveFirst) return;
      const savedOk = await saveCurrentFile();
      if (!savedOk || destroyed) return;
      // This tab's own file save changed the live files; follow it while keeping the
      // active preset captured before the save.
      expectedLiveRevision = shownLiveRevision() ?? expectedLiveRevision;
    }
    // Bind an overwrite confirmation to the destination snapshot shown when the collision appears.
    let expectedSnapshotRevision = shownSnapshotRevision(trimmed);
    busy = true;
    syncEditorChrome();
    renderSummary();
    try {
      /** @param {boolean} overwrite */
      const submitSave = (overwrite) =>
        win.fetch("/api/presets/save", {
          method: "POST",
          headers: WRITE_HEADERS,
          body: JSON.stringify(
            overwrite
              ? {
                  name: trimmed,
                  overwrite: true,
                  expectedActive,
                  expectedLiveRevision,
                  expectedSnapshotRevision,
                }
              : { name: trimmed, expectedActive, expectedLiveRevision },
          ),
        });

      let res = await submitSave(false);
      if (destroyed) return;
      if (res.status === 409) {
        const conflict = await readErrorInfo(res, "Could not save the preset.");
        if (destroyed) return;
        // Only a name collision offers overwrite; other conflicts show their real reason.
        if (conflict.code !== "preset_exists") {
          // Only show the inline error while the field still holds the submitted name.
          if (presetNameDraft.trim() === trimmed) presetError = conflict.message;
          showToast(conflict.message, false);
          await loadSummaryAndRules();
          return;
        }
        // Bind the confirmation to the destination revision the server saw when it reported
        // the collision, including snapshot folders that are not in the preset list.
        if (conflict.snapshotRevision !== null)
          expectedSnapshotRevision = conflict.snapshotRevision;
        const collisionSlug = slugifyPresetNameClient(trimmed);
        const existing =
          presetsData && presetsData.ok === true
            ? presetsData.presets.find((item) => item.slug === collisionSlug)
            : undefined;
        const existingName = existing ? existing.name : null;
        const proceed = win.confirm(
          existingName === null
            ? 'Saved files for a preset named "' + trimmed + '" already exist. Replace them?'
            : existingName === trimmed
              ? 'A preset named "' + existingName + '" already exists. Replace it?'
              : '"' +
                trimmed +
                '" conflicts with the existing preset "' +
                existingName +
                '". Replace "' +
                existingName +
                '" with "' +
                trimmed +
                '"?',
        );
        if (!proceed || destroyed) return;
        res = await submitSave(true);
        if (destroyed) return;
      }
      if (!res.ok) {
        const info = await readErrorInfo(res, "Could not save the preset.");
        if (presetNameDraft.trim() === trimmed) presetError = info.message;
        showToast(info.message, false);
        await loadSummaryAndRules();
        return;
      }
      // Saving a preset activates it without changing the live files, so the editor's
      // active-preset baseline follows this tab's own preset save.
      const savedPreset = /** @type {{ slug?: unknown }} */ (await res.json().catch(() => null));
      if (savedPreset && typeof savedPreset.slug === "string") editor.setActive(savedPreset.slug);
      if (destroyed) return;
      presetError = null;
      const inputEl = root.querySelector("#tg-preset-name");
      if (presetNameDraft.trim() === trimmed) {
        presetNameDraft = "";
        if (inputEl instanceof HTMLInputElement) inputEl.value = "";
      }
      showToast('Saved preset "' + trimmed + '".', true);
      await loadSummaryAndRules();
    } catch {
      const networkError = "Could not reach the server to save the preset.";
      if (presetNameDraft.trim() === trimmed) presetError = networkError;
      showToast(networkError, false);
    } finally {
      busy = false;
      if (!destroyed) {
        syncEditorChrome();
        renderSummary();
      }
    }
  }

  /**
   * @param {string} slug
   * @param {string} displayName
   */
  async function handleSwitchPreset(slug, displayName) {
    if (isLocked()) return;
    const expectedActive = shownActive();
    const expectedLiveRevision = shownLiveRevision();
    if (expectedLiveRevision === null) {
      showToast("Reload the Targeting page before switching presets.", false);
      return;
    }
    const activeSlug = shownActive();
    const activeMatch =
      activeSlug && presetsData && presetsData.ok === true
        ? presetsData.presets.find((item) => item.slug === activeSlug)
        : undefined;
    const activeName = activeMatch
      ? activeMatch.name
      : activeSlug
        ? formatProfileIdLabel(activeSlug)
        : null;
    const switchNote = activeName
      ? 'Switch to "' +
        displayName +
        '"? Your current files will be saved to "' +
        activeName +
        '" first. To discard them instead, cancel and use Reset Live Files to Active Preset.'
      : 'Switch to "' +
        displayName +
        '"? No preset is active. If any current targeting files exist, save them first with Save Current as Preset, then switch.';
    // With no active preset and files on disk, the server always refuses the switch, so show
    // the save-first guidance instead of a confirmation that cannot succeed.
    let liveFilesExist = editorFileExists;
    if (!activeName) {
      try {
        const reads = await Promise.all(
          PARAM_FILES.map((meta) =>
            win
              .fetch("/api/presets/file?name=" + encodeURIComponent(meta.name), {
                cache: "no-store",
              })
              .then((r) => r.json()),
          ),
        );
        liveFilesExist = reads.some(
          (body) => !(body && typeof body === "object" && body.exists === false),
        );
      } catch {
        liveFilesExist = true;
      }
      if (destroyed) return;
    }
    if (!activeName && liveFilesExist) {
      showToast(
        "No preset is active. Save your current files with Save Current as Preset, then switch.",
        false,
      );
      return;
    }
    if (
      activeName &&
      !win.confirm(
        editor.dirty
          ? switchNote + " Your unsaved edits in the editor will be discarded."
          : switchNote,
      )
    )
      return;
    if (
      !activeName &&
      editor.dirty &&
      !win.confirm(
        'Switch to "' + displayName + '"? Your unsaved edits in the editor will be discarded.',
      )
    )
      return;
    if (destroyed) return;
    busy = true;
    syncEditorChrome();
    renderSummary();
    try {
      const res = await win.fetch("/api/presets/switch", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ slug, expectedActive, expectedLiveRevision }),
      });
      if (!res.ok) {
        const info = await readErrorInfo(res, "Could not switch the preset.");
        showToast(info.message, false);
        await loadSummaryAndRules();
        return;
      }
      presetError = null;
      showToast('Switched to preset "' + displayName + '".', true);
      // Run mandatory editor reload independently of cancellable summary refreshes.
      await Promise.all([
        loadSummaryAndRules(),
        openFileInEditor(selectedFile, { force: true, syncReviewedRevision: true }),
      ]);
    } catch {
      showToast("Could not reach the server to switch the preset.", false);
    } finally {
      busy = false;
      if (!destroyed) {
        syncEditorChrome();
        renderSummary();
      }
    }
  }

  async function handleResetPreset() {
    if (isLocked()) return;
    const expectedActive = shownActive();
    const expectedLiveRevision = shownLiveRevision();
    if (expectedLiveRevision === null) {
      showToast("Reload the Targeting page before resetting.", false);
      return;
    }
    const promptMsg = editor.dirty
      ? "Discard your unsaved edits and reset the live files to the active preset?"
      : "Reset the live files to the active preset?";
    if (!win.confirm(promptMsg)) return;
    busy = true;
    syncEditorChrome();
    renderSummary();
    try {
      const res = await win.fetch("/api/presets/reset", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ expectedActive, expectedLiveRevision }),
      });
      if (!res.ok) {
        const info = await readErrorInfo(res, "Could not reset to the active preset.");
        showToast(info.message, false);
        await loadSummaryAndRules();
        return;
      }
      presetError = null;
      showToast("Restored the active preset's files.", true);
      await Promise.all([
        loadSummaryAndRules(),
        openFileInEditor(selectedFile, { force: true, syncReviewedRevision: true }),
      ]);
    } catch {
      showToast("Could not reach the server to reset the preset.", false);
    } finally {
      busy = false;
      if (!destroyed) {
        syncEditorChrome();
        renderSummary();
      }
    }
  }

  function renderSummary() {
    const focusedEl = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
    const focusLostToBody = focusedEl === null || focusedEl === doc.body;
    const focusKey =
      focusedEl && summaryHost.contains(focusedEl)
        ? (focusedEl.dataset.focusKey ?? null)
        : focusLostToBody
          ? lastSummaryFocusKey
          : null;
    if (focusedEl && summaryHost.contains(focusedEl)) lastSummaryFocusKey = focusKey;
    const activeInput = doc.getElementById("tg-preset-name");
    let selStart = null;
    let selEnd = null;
    if (activeInput instanceof HTMLInputElement) {
      presetNameDraft = activeInput.value;
      if (focusedEl === activeInput) {
        selStart = activeInput.selectionStart;
        selEnd = activeInput.selectionEnd;
      }
    }

    summaryHost.replaceChildren();
    if (presetsData === undefined) {
      summaryHost.append(el(doc, "p", "tg-loading", "Loading presets..."));
      return;
    }
    if (presetsData === null) {
      summaryHost.append(
        el(
          doc,
          "p",
          "tg-loading",
          presetsLoadError ?? "Could not load presets. Check that the local server is running.",
        ),
      );
      return;
    }

    const data = presetsData;
    const params = data.params;
    const activePreset = data.presets.find((item) => item.slug === data.active) ?? null;
    const locked = isLocked();
    // Without a reviewed live revision, preset save, switch, and reset cannot succeed.
    const presetActionsBlocked = locked || reviewedLiveRevision === null;

    const twoCol = el(doc, "div", "tg-two-col");

    // Left panel: Active preset + parameter summary (TG2)
    const leftPanel = el(doc, "section", "tg-panel tg-pad");
    leftPanel.append(el(doc, "div", "tg-sel-sub", "Active Preset"));
    leftPanel.append(
      el(
        doc,
        "h2",
        "tg-big",
        activePreset
          ? activePreset.name
          : data.active
            ? formatProfileIdLabel(data.active)
            : "No Active Preset",
      ),
    );

    const kv = el(doc, "dl", "tg-kv");
    if (!params) kv.hidden = true;
    /** @type {[string, string][]} */
    const rows = [
      ["Comp Target", params?.comp ?? "Not set"],
      ["Location", params?.location ?? "Not set"],
      ["Active Search Queries", params ? fmt(params.queriesEnabled) : "Unavailable"],
      [
        "Active Company Boards",
        params ? fmt(params.boardsEnabled) + " of " + fmt(params.boardsTotal) : "Unavailable",
      ],
    ];
    for (const [label, value] of rows) {
      kv.append(el(doc, "dt", "", label), el(doc, "dd", "", value));
    }
    leftPanel.append(kv);
    leftPanel.append(
      el(
        doc,
        "p",
        "tg-hint tg-workspace-note",
        "Compensation, location, and target roles come from your workspace profile and stay the same for every preset. Search queries and company boards come from the Portals file, which is saved with each preset.",
      ),
    );

    if (!params) {
      leftPanel.append(
        el(
          doc,
          "p",
          "tg-hint tg-hint-err tg-mt",
          data.paramsError
            ? friendlyServerMessage(data.paramsError)
            : "Could not read the targeting parameter summary.",
        ),
      );
    }

    if (params && params.target_roles.length > 0) {
      leftPanel.append(el(doc, "div", "tg-sel-sub tg-mt", "Target Roles"));
      const chips = el(doc, "div", "tg-chips");
      for (const role of params.target_roles) {
        const label = formatChipLabel(role);
        if (label) chips.append(el(doc, "span", "tg-chip", label));
      }
      leftPanel.append(chips);
    }

    // Right panel: Presets list, save form, reset, switch history (TG1)
    const rightPanel = el(doc, "section", "tg-panel tg-pad");
    rightPanel.append(el(doc, "div", "tg-sel-sub", "Presets"));

    if (data.presets.length > 0) {
      const list = el(doc, "ul", "tg-presets");
      for (const item of data.presets) {
        const li = el(doc, "li");
        const info = el(doc, "div", "tg-preset-info");
        info.append(el(doc, "b", "", item.name));
        info.append(el(doc, "small", "", formatSavedLabel(item.saved)));
        li.append(info);
        if (item.slug === data.active) {
          const activeChip = el(doc, "span", "tg-chip tg-chip-acc", "Active");
          activeChip.tabIndex = -1;
          activeChip.dataset.focusKey = "preset-active:" + item.slug;
          li.append(activeChip);
        } else {
          const switchBtn = el(doc, "button", "tg-btn tg-btn-sm", "Switch to This");
          switchBtn.type = "button";
          // The accessible name starts with the visible label so speech control can activate it.
          switchBtn.setAttribute("aria-label", "Switch to This: " + item.name);
          switchBtn.disabled = presetActionsBlocked;
          switchBtn.dataset.presetSwitch = item.slug;
          switchBtn.dataset.focusKey = "preset-switch:" + item.slug;
          switchBtn.addEventListener("click", () => {
            void handleSwitchPreset(item.slug, item.name);
          });
          li.append(switchBtn);
        }
        list.append(li);
      }
      rightPanel.append(list);
    } else {
      rightPanel.append(el(doc, "p", "tg-empty-inline", "Enter a name to save your first preset."));
    }

    const form = el(doc, "form", "tg-inline-form");
    form.id = "tg-save-form";
    const nameInput = el(doc, "input", "tg-input");
    nameInput.id = "tg-preset-name";
    nameInput.name = "pname";
    nameInput.type = "text";
    nameInput.placeholder = "New preset name";
    nameInput.maxLength = 60;
    nameInput.required = true;
    nameInput.autocomplete = "off";
    nameInput.dataset.focusKey = "preset-name";
    nameInput.setAttribute("aria-label", "New preset name");
    nameInput.value = presetNameDraft;
    nameInput.addEventListener("input", () => {
      presetNameDraft = nameInput.value;
      if (presetError !== null) {
        presetError = null;
        const stale = rightPanel.querySelector(".tg-preset-error");
        if (stale) stale.remove();
      }
    });

    const savePresetBtn = el(doc, "button", "tg-btn tg-btn-primary", "Save Current as Preset");
    savePresetBtn.type = "submit";
    savePresetBtn.disabled = presetActionsBlocked;
    savePresetBtn.dataset.focusKey = "preset-save-btn";
    form.append(nameInput, savePresetBtn);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void handleSavePreset(nameInput.value);
    });
    rightPanel.append(form);
    if (presetError !== null) {
      rightPanel.append(el(doc, "p", "tg-hint tg-hint-err tg-preset-error", presetError));
    }

    const resetBtn = el(doc, "button", "tg-linkish", "Reset Live Files to Active Preset");
    resetBtn.type = "button";
    resetBtn.id = "tg-reset-btn";
    resetBtn.disabled = presetActionsBlocked || !data.active;
    resetBtn.dataset.focusKey = "preset-reset";
    resetBtn.addEventListener("click", () => {
      void handleResetPreset();
    });
    rightPanel.append(resetBtn);

    if (data.history.length > 0) {
      rightPanel.append(el(doc, "div", "tg-sel-sub tg-mt", "Recent Switches"));
      const histList = el(doc, "ul", "tg-history");
      for (const entry of data.history) {
        const match = data.presets.find((item) => item.slug === entry.slug);
        const li = el(doc, "li");
        li.append(el(doc, "span", "", match ? match.name : formatProfileIdLabel(entry.slug)));
        li.append(el(doc, "small", "", entry.at ? formatShortDate(entry.at) : "Date unknown"));
        histList.append(li);
      }
      rightPanel.append(histList);
    }

    rightPanel.append(
      el(
        doc,
        "p",
        "tg-hint",
        "After switching, the next scan and AI sort use the new rules. Scores across different presets are not comparable.",
      ),
    );

    twoCol.append(leftPanel, rightPanel);
    summaryHost.append(twoCol);

    // Search queries on panel
    const queriesPanel = el(doc, "section", "tg-panel tg-pad");
    queriesPanel.append(
      el(
        doc,
        "div",
        "tg-sel-sub",
        params
          ? "Active Search Queries (" + fmt(params.queries.length) + ")"
          : "Active Search Queries",
      ),
    );
    const queryChips = el(doc, "div", "tg-chips");
    if (params && params.queries.length > 0) {
      for (const q of params.queries) {
        const chip = el(
          doc,
          "span",
          "tg-chip tg-chip-ghost",
          (q.name ? formatChipLabel(q.name.replace(/[\u2013\u2014]/g, "-")) : "") || q.query,
        );
        chip.title = q.query;
        queryChips.append(chip);
      }
    } else {
      queryChips.append(el(doc, "span", "tg-chip tg-chip-ghost", params ? "None" : "Unavailable"));
    }
    queriesPanel.append(queryChips);
    summaryHost.append(queriesPanel);

    if (focusKey) {
      let restore = summaryHost.querySelector('[data-focus-key="' + CSS.escape(focusKey) + '"]');
      if (!restore && focusKey.startsWith("preset-switch:")) {
        restore = summaryHost.querySelector(
          '[data-focus-key="preset-active:' +
            CSS.escape(focusKey.slice("preset-switch:".length)) +
            '"]',
        );
      }
      if (restore instanceof HTMLElement && !restore.hasAttribute("disabled")) {
        restore.focus();
        lastSummaryFocusKey = focusKey;
        if (restore instanceof HTMLInputElement && selStart !== null && selEnd !== null) {
          try {
            restore.setSelectionRange(selStart, selEnd);
          } catch {
            // Ignore selection restore failure on non-selectable input.
          }
        }
      }
    }
  }

  /**
   * @param {string} key
   * @param {boolean} expanded
   * @param {number} hiddenCount
   */
  function showMoreButton(key, expanded, hiddenCount) {
    const btn = el(
      doc,
      "button",
      "tg-linkish tg-show-more",
      expanded ? "Show less" : "Show more (" + String(hiddenCount) + " hidden)",
    );
    btn.type = "button";
    btn.setAttribute("aria-expanded", expanded ? "true" : "false");
    btn.dataset.focusKey = "show-more:" + key;
    btn.addEventListener("click", () => {
      if (expandedKeys.has(key)) expandedKeys.delete(key);
      else expandedKeys.add(key);
      renderRules();
      const again = rulesHost.querySelector(
        '[data-focus-key="' + CSS.escape("show-more:" + key) + '"]',
      );
      if (again instanceof HTMLElement) again.focus();
    });
    return btn;
  }

  function renderRules() {
    rulesHost.replaceChildren();
    if (rulesData === undefined) {
      rulesHost.append(el(doc, "p", "tg-loading", "Loading grading rules..."));
      return;
    }
    if (rulesData === null) {
      rulesHost.append(
        el(doc, "p", "tg-loading", rulesLoadError ?? "Could not load grading rules."),
      );
      return;
    }

    const data = rulesData;
    const heading = el(doc, "h2", "tg-rules-h", "How Postings Are Graded");
    rulesHost.append(heading);

    const twoCol = el(doc, "div", "tg-two-col");

    // Left: AI sort lanes
    const lanesPanel = el(doc, "section", "tg-panel tg-pad");
    lanesPanel.append(el(doc, "div", "tg-sel-sub", "AI Sort Lanes"));
    const lanesList = el(doc, "ul", "tg-lanes-list");
    for (const lane of data.lanes) {
      const li = el(doc, "li");
      li.append(el(doc, "b", "", lane.label));
      li.append(el(doc, "span", "", lane.description));
      lanesList.append(li);
    }
    lanesPanel.append(lanesList);
    lanesPanel.append(
      el(
        doc,
        "p",
        "tg-hint",
        "AI sort reads the posting's public details and the Triage Brief below, then assigns a lane and checks whether the location matches your preferences. You can filter by lane in Job Leads.",
      ),
    );

    // Right: Search profiles
    const profilesPanel = el(doc, "section", "tg-panel tg-pad");
    profilesPanel.append(el(doc, "div", "tg-sel-sub", "Search Profiles"));
    profilesPanel.append(
      el(
        doc,
        "p",
        "tg-hint",
        "Search profiles list the titles and companies shown below. The active preset decides what the scanner looks for.",
      ),
    );
    if (data.profiles.length > 0) {
      for (const pf of data.profiles) {
        const sec = el(doc, "div", "tg-rule-sec");
        sec.append(
          el(
            doc,
            "h3",
            "",
            pf.label === pf.id || /_/.test(pf.label)
              ? formatProfileIdLabel(pf.label) ||
                  (/[\p{L}\p{N}]/u.test(pf.label) ? pf.label : "Untitled Profile")
              : pf.label,
          ),
        );
        if (pf.description) sec.append(el(doc, "p", "", pf.description));
        if (pf.title_keywords.length > 0) {
          sec.append(el(doc, "div", "tg-sel-sub", "Titles"));
          const chips = el(doc, "div", "tg-chips");
          const kwKey = "profile:" + pf.id;
          const kwExpanded = expandedKeys.has(kwKey);
          const shownKeywords = kwExpanded ? pf.title_keywords : pf.title_keywords.slice(0, 40);
          for (const kw of shownKeywords) {
            const label = formatChipLabel(kw);
            if (label) chips.append(el(doc, "span", "tg-chip tg-chip-ghost", label));
          }
          sec.append(chips);
          if (pf.title_keywords.length > 40) {
            sec.append(showMoreButton(kwKey, kwExpanded, pf.title_keywords.length - 40));
          }
        }
        if (pf.title_exclude.length > 0) {
          sec.append(el(doc, "div", "tg-sel-sub tg-mt-sm", "Never"));
          const chips = el(doc, "div", "tg-chips");
          for (const kw of pf.title_exclude) {
            const label = formatChipLabel(kw);
            if (label) chips.append(el(doc, "span", "tg-chip tg-chip-no", label));
          }
          sec.append(chips);
        }
        if (pf.company_keywords.length > 0) {
          sec.append(el(doc, "div", "tg-sel-sub tg-mt-sm", "Always, by company"));
          const chips = el(doc, "div", "tg-chips");
          for (const kw of pf.company_keywords) {
            const label = formatChipLabel(kw);
            if (label) chips.append(el(doc, "span", "tg-chip tg-chip-ghost", label));
          }
          sec.append(chips);
        }
        profilesPanel.append(sec);
      }
    } else {
      profilesPanel.append(
        el(
          doc,
          "p",
          "tg-empty-inline",
          "No search profiles yet. Add profiles to the Search Profiles file in your workspace folder.",
        ),
      );
    }

    twoCol.append(lanesPanel, profilesPanel);
    rulesHost.append(twoCol);

    // Full-width panel: Triage brief sections
    const briefPanel = el(doc, "section", "tg-panel tg-pad");
    briefPanel.append(el(doc, "div", "tg-sel-sub", "Current Triage Brief"));
    if (data.brief.length > 0) {
      const grid = el(doc, "div", "tg-rules-grid");
      data.brief.forEach((section, sectionIndex) => {
        const sec = el(doc, "div", "tg-rule-sec");
        sec.append(el(doc, "h3", "", section.title));
        const ul = el(doc, "ul");
        const lineKey = "brief:" + String(sectionIndex) + ":" + section.title;
        const lineExpanded = expandedKeys.has(lineKey);
        const shownLines = lineExpanded ? section.lines : section.lines.slice(0, 16);
        for (const line of shownLines) {
          ul.append(el(doc, "li", "", line));
        }
        sec.append(ul);
        if (section.lines.length > 16) {
          sec.append(showMoreButton(lineKey, lineExpanded, section.lines.length - 16));
        }
        grid.append(sec);
      });
      briefPanel.append(grid);
    } else {
      briefPanel.append(
        el(
          doc,
          "p",
          "tg-empty-inline",
          "No scoring sections in the Triage Brief yet. In the Triage Brief tab, add a heading such as ## Target Archetypes, followed by your scoring criteria.",
        ),
      );
    }
    rulesHost.append(briefPanel);
  }

  /**
   * @param {Response} response
   * @param {string} fallback
   * @returns {Promise<{ ok: boolean, body: unknown, message: string | null }>}
   */
  async function readPayload(response, fallback) {
    if (response.ok) {
      return { ok: true, body: await response.json().catch(() => null), message: null };
    }
    const info = await readErrorInfo(response, fallback);
    return { ok: false, body: null, message: info.message };
  }

  async function loadSummaryAndRules() {
    const seq = ++loadSeq;
    const [presetsRes, rulesRes] = await Promise.all([
      win
        .fetch("/api/presets", { cache: "no-store" })
        .then((r) =>
          readPayload(r, "Could not load presets. Check that the local server is running."),
        )
        .catch(() => ({ ok: false, body: null, message: null })),
      win
        .fetch("/api/targeting-rules", { cache: "no-store" })
        .then((r) => readPayload(r, "Could not load grading rules."))
        .catch(() => ({ ok: false, body: null, message: null })),
    ]);
    if (destroyed || seq !== loadSeq) return;

    const presetsBody = /** @type {{ ok?: unknown } | null} */ (presetsRes.body);
    if (presetsRes.ok && presetsBody && presetsBody.ok === true) {
      presetsData = /** @type {PresetsPayload} */ (presetsRes.body);
      presetsLoadError = null;
      clearRefreshWarning("presets");
    } else if (presetsData === undefined || presetsData === null) {
      presetsData = null;
      presetsLoadError = presetsRes.message;
    } else {
      showToast(
        presetsRes.message
          ? presetsRes.message + " Showing the last loaded version."
          : "Could not refresh presets. Showing the last loaded version.",
        false,
      );
      refreshWarning = "presets";
    }

    const rulesBody = /** @type {{ ok?: unknown } | null} */ (rulesRes.body);
    if (rulesRes.ok && rulesBody && rulesBody.ok === true) {
      rulesData = /** @type {RulesPayload} */ (rulesRes.body);
      rulesLoadError = null;
      clearRefreshWarning("rules");
    } else if (rulesData === undefined || rulesData === null) {
      rulesData = null;
      rulesLoadError = rulesRes.message;
    } else {
      showToast(
        rulesRes.message
          ? rulesRes.message + " Showing the last loaded version."
          : "Could not refresh grading rules. Showing the last loaded version.",
        false,
      );
      refreshWarning = "rules";
    }

    renderSummary();
    renderRules();
  }

  buildEditorShell();
  renderSummary();
  renderRules();
  void loadSummaryAndRules();
  void openFileInEditor(selectedFile, { force: true, syncReviewedRevision: true });

  return {
    element: root,
    onRefresh: () => {
      void loadSummaryAndRules();
      // Never let a live refresh cancel a file load the user explicitly requested.
      if (!editor.dirty && !isLocked() && !editorLoading && doc.activeElement !== editorTextarea) {
        void openFileInEditor(selectedFile, { force: true });
      }
    },
    destroy: () => {
      destroyed = true;
      loadSeq += 1;
      win.removeEventListener("beforeunload", onBeforeUnload);
    },
    canLeave: () => {
      if (!editor.dirty) return true;
      return win.confirm("Discard your unsaved edits to the current targeting file?");
    },
  };
}
