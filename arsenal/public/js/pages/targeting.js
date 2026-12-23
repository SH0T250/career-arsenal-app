// @ts-check

/**
 * Targeting page: named presets, parameter summary, safe parameter file editor,
 * and read-only grading rules (AI sort lanes, search profiles, triage brief).
 * Every node is built via DOM APIs and textContent (no raw HTML strings, no inline styles).
 */

import {
  cleanKeyword,
  createParamsEditor,
  formatByteSize,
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
 * @property {TargetingParams} params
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
 * Extracts a safe error message from a JSON error response.
 * @param {Response} response
 * @param {string} fallback
 * @returns {Promise<string>}
 */
async function readErrorMessage(response, fallback) {
  try {
    const body = /** @type {{ error?: { message?: unknown } | unknown }} */ (await response.json());
    if (body && typeof body.error === "object" && body.error !== null) {
      const msg = /** @type {{ message?: unknown }} */ (body.error).message;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
  } catch {
    // Ignore malformed error body.
  }
  return fallback;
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
    "Which roles the scan and AI sort look for. Switching a preset changes the rules; new jobs show up after the next scan.",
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
  /** @type {Map<ParamFileName, HTMLButtonElement>} */
  const fileTabButtons = new Map();

  /**
   * @param {string} message
   * @param {boolean} [ok]
   */
  function showToast(message, ok = true) {
    toast.textContent = message;
    toast.className = "tg-toast " + (ok ? "tg-toast-ok" : "tg-toast-err");
    toast.hidden = false;
  }

  const editor = createParamsEditor({
    load: async (name) => {
      editorLoading = true;
      editorLoadError = null;
      syncEditorChrome();
      try {
        const res = await win.fetch("/api/presets/file?name=" + encodeURIComponent(name), {
          cache: "no-store",
        });
        if (!res.ok) {
          editorLoadError = await readErrorMessage(res, "Could not load " + name + ".");
          return null;
        }
        const json = /** @type {{ ok?: boolean, content?: unknown }} */ (await res.json());
        if (!json || json.ok !== true || typeof json.content !== "string") {
          editorLoadError = "Server returned an unexpected file response.";
          return null;
        }
        return json.content;
      } catch {
        editorLoadError = "Could not reach the server to load " + name + ".";
        return null;
      } finally {
        editorLoading = false;
      }
    },
    confirm: (message) => win.confirm(message),
  });

  function buildEditorShell() {
    editorHost.replaceChildren();
    const panelH = el(doc, "div", "tg-panel-h");
    const hLeft = el(doc, "div");
    const hTitle = el(doc, "h2", "", "Parameter editor");
    hTitle.id = "tg-editor-title";
    const hDesc = el(
      doc,
      "p",
      "",
      "Edit the three targeting files directly. Saving updates the live workspace; use Save current as preset to snapshot your changes.",
    );
    hLeft.append(hTitle, hDesc);

    editorStateBadge = el(doc, "span", "tg-chip tg-chip-muted", "Loading");
    panelH.append(hLeft, editorStateBadge);

    const tabRow = el(doc, "div", "tg-pill-tabs");
    tabRow.setAttribute("role", "tablist");
    tabRow.setAttribute("aria-label", "Targeting files");
    fileTabButtons.clear();
    for (const meta of PARAM_FILES) {
      const btn = el(doc, "button", "tg-pill-tab", meta.label);
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.dataset.file = meta.name;
      btn.setAttribute("aria-selected", meta.name === selectedFile ? "true" : "false");
      btn.addEventListener("click", () => {
        void openFileInEditor(meta.name);
      });
      fileTabButtons.set(meta.name, btn);
      tabRow.append(btn);
    }

    editorHintEl = el(doc, "p", "tg-hint tg-editor-hint");

    const textarea = el(doc, "textarea", "tg-editor-textarea");
    textarea.id = "tg-editor-input";
    textarea.rows = 12;
    textarea.spellcheck = false;
    textarea.setAttribute("aria-label", "Targeting file contents");
    textarea.addEventListener("input", () => {
      editor.markDirty();
      syncEditorChrome();
    });
    editorTextarea = textarea;

    const footer = el(doc, "div", "tg-editor-footer");
    editorMetaEl = el(doc, "span", "tg-editor-meta");
    const actions = el(doc, "div", "tg-editor-actions");

    const reloadBtn = el(doc, "button", "tg-btn", "Reload file");
    reloadBtn.type = "button";
    reloadBtn.addEventListener("click", () => {
      if (editor.dirty && !win.confirm("Discard unsaved edits and reload from disk?")) return;
      void openFileInEditor(selectedFile, { force: true });
    });
    editorReloadBtn = reloadBtn;

    const saveBtn = el(doc, "button", "tg-btn tg-btn-primary", "Save file");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => {
      void saveCurrentFile();
    });
    editorSaveBtn = saveBtn;

    actions.append(reloadBtn, saveBtn);
    footer.append(editorMetaEl, actions);

    const pad = el(doc, "div", "tg-editor-body");
    pad.append(tabRow, editorHintEl, textarea, footer);
    editorHost.append(panelH, pad);
  }

  function syncEditorChrome() {
    const currentMeta = PARAM_FILES.find((item) => item.name === selectedFile) ?? PARAM_FILES[0];
    for (const [name, btn] of fileTabButtons.entries()) {
      btn.setAttribute("aria-selected", name === selectedFile ? "true" : "false");
      btn.disabled = editorLoading || editorSaving;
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
      editorTextarea.disabled = editorLoading || editorSaving || target === null;
    }
    if (editorSaveBtn) {
      editorSaveBtn.disabled = editorLoading || editorSaving || target === null || overCap;
      editorSaveBtn.textContent = editorSaving ? "Saving..." : "Save file";
    }
    if (editorReloadBtn) {
      editorReloadBtn.disabled = editorLoading || editorSaving;
    }
    if (editorStateBadge) {
      if (editorLoading) {
        editorStateBadge.textContent = "Loading";
        editorStateBadge.className = "tg-chip tg-chip-muted";
      } else if (target === null) {
        editorStateBadge.textContent = "Load failed";
        editorStateBadge.className = "tg-chip tg-chip-danger";
      } else if (overCap) {
        editorStateBadge.textContent = "Over 500 KB cap";
        editorStateBadge.className = "tg-chip tg-chip-danger";
      } else if (editor.dirty) {
        editorStateBadge.textContent = "Unsaved edits";
        editorStateBadge.className = "tg-chip tg-chip-warn";
      } else {
        editorStateBadge.textContent = "Saved";
        editorStateBadge.className = "tg-chip tg-chip-acc";
      }
    }
    if (editorMetaEl) {
      const sizeText = formatByteSize(bytes) + " / 500 KB";
      editorMetaEl.textContent = target ? target + " - " + sizeText : "Not loaded";
    }
  }

  /**
   * @param {ParamFileName} name
   * @param {{ force?: boolean }} [options]
   */
  async function openFileInEditor(name, options = {}) {
    const outcome = await editor.switchTo(name, options);
    if (destroyed || outcome.stale) return;
    if (!outcome.switched) {
      if (outcome.name) selectedFile = outcome.name;
      syncEditorChrome();
      return;
    }
    selectedFile = name;
    if (editorTextarea) {
      editorTextarea.value = outcome.content ?? "";
    }
    syncEditorChrome();
  }

  async function saveCurrentFile() {
    const target = editor.saveTarget();
    if (!target || !editorTextarea || editorSaving) return;
    const content = editorTextarea.value;
    if (utf8ByteLength(content) > MAX_PARAM_FILE_BYTES) {
      showToast("File is over the 500 KB limit.", false);
      return;
    }
    editorSaving = true;
    syncEditorChrome();
    try {
      const res = await win.fetch("/api/presets/file", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ name: target, content }),
      });
      if (!res.ok) {
        const msg = await readErrorMessage(res, "Could not save " + target + ".");
        showToast(msg, false);
        return;
      }
      editor.markSaved();
      showToast("Saved " + target + ".", true);
      await loadData({ reloadEditorIfClean: false });
    } catch {
      showToast("Could not reach the server to save " + target + ".", false);
    } finally {
      editorSaving = false;
      if (!destroyed) syncEditorChrome();
    }
  }

  /**
   * @param {string} name
   */
  async function handleSavePreset(name) {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    busy = true;
    renderSummary();
    try {
      const res = await win.fetch("/api/presets/save", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ name: trimmed }),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, "Could not save preset."), false);
        return;
      }
      presetNameDraft = "";
      showToast('Saved preset "' + trimmed + '".', true);
      await loadData({ reloadEditorIfClean: false });
    } catch {
      showToast("Could not reach the server to save preset.", false);
    } finally {
      busy = false;
      if (!destroyed) renderSummary();
    }
  }

  /**
   * @param {string} slug
   * @param {string} displayName
   */
  async function handleSwitchPreset(slug, displayName) {
    if (busy) return;
    if (editor.dirty && !win.confirm("Discard unsaved editor edits and switch preset?")) return;
    busy = true;
    renderSummary();
    try {
      const res = await win.fetch("/api/presets/switch", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ slug }),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, "Could not switch preset."), false);
        return;
      }
      showToast('Switched to preset "' + displayName + '".', true);
      await loadData({ reloadEditorIfClean: true, forceEditorReload: true });
    } catch {
      showToast("Could not reach the server to switch preset.", false);
    } finally {
      busy = false;
      if (!destroyed) renderSummary();
    }
  }

  async function handleResetPreset() {
    if (busy) return;
    if (!win.confirm("Reset the live targeting files back to the active preset?")) return;
    busy = true;
    renderSummary();
    try {
      const res = await win.fetch("/api/presets/reset", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, "Could not reset to the active preset."), false);
        return;
      }
      showToast("Reset live files to the active preset.", true);
      await loadData({ reloadEditorIfClean: true, forceEditorReload: true });
    } catch {
      showToast("Could not reach the server to reset preset.", false);
    } finally {
      busy = false;
      if (!destroyed) renderSummary();
    }
  }

  function renderSummary() {
    const activeInput = doc.getElementById("tg-preset-name");
    const hadFocus = activeInput !== null && doc.activeElement === activeInput;
    let selStart = null;
    let selEnd = null;
    if (activeInput instanceof HTMLInputElement) {
      presetNameDraft = activeInput.value;
      selStart = activeInput.selectionStart;
      selEnd = activeInput.selectionEnd;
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
          "Could not load presets. Check that the local server is running.",
        ),
      );
      return;
    }

    const data = presetsData;
    const params = data.params;
    const activePreset = data.presets.find((item) => item.slug === data.active) ?? null;

    const twoCol = el(doc, "div", "tg-two-col");

    // Left panel: Active preset + parameter summary (TG2)
    const leftPanel = el(doc, "section", "tg-panel tg-pad");
    leftPanel.append(el(doc, "div", "tg-sel-sub", "Active preset"));
    leftPanel.append(
      el(doc, "h2", "tg-big", activePreset ? activePreset.name : (data.active ?? "None saved")),
    );

    const kv = el(doc, "dl", "tg-kv");
    /** @type {[string, string][]} */
    const rows = [
      ["Comp target", params.comp ?? "Not set"],
      ["Location", params.location ?? "Not set"],
      ["Search queries on", fmt(params.queriesEnabled)],
      ["Company boards on", fmt(params.boardsEnabled) + " of " + fmt(params.boardsTotal)],
    ];
    for (const [label, value] of rows) {
      kv.append(el(doc, "dt", "", label), el(doc, "dd", "", value));
    }
    leftPanel.append(kv);

    if (params.target_roles.length > 0) {
      leftPanel.append(el(doc, "div", "tg-sel-sub tg-mt", "Target roles"));
      const chips = el(doc, "div", "tg-chips");
      for (const role of params.target_roles) {
        chips.append(el(doc, "span", "tg-chip", role));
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
        info.append(el(doc, "small", "", "saved " + formatShortDate(item.saved)));
        li.append(info);
        if (item.slug === data.active) {
          li.append(el(doc, "span", "tg-chip tg-chip-acc", "Active"));
        } else {
          const switchBtn = el(doc, "button", "tg-btn tg-btn-sm", "Switch to this");
          switchBtn.type = "button";
          switchBtn.disabled = busy;
          switchBtn.dataset.presetSwitch = item.slug;
          switchBtn.addEventListener("click", () => {
            void handleSwitchPreset(item.slug, item.name);
          });
          li.append(switchBtn);
        }
        list.append(li);
      }
      rightPanel.append(list);
    } else {
      rightPanel.append(
        el(
          doc,
          "p",
          "tg-empty-inline",
          "No presets saved yet. Save your current targeting files to create your first snapshot.",
        ),
      );
    }

    const form = el(doc, "form", "tg-inline-form");
    form.id = "tg-save-form";
    const nameInput = el(doc, "input", "tg-input");
    nameInput.id = "tg-preset-name";
    nameInput.name = "pname";
    nameInput.type = "text";
    nameInput.placeholder = "Name for a new preset";
    nameInput.maxLength = 60;
    nameInput.required = true;
    nameInput.autocomplete = "off";
    nameInput.setAttribute("aria-label", "New preset name");
    nameInput.value = presetNameDraft;
    nameInput.addEventListener("input", () => {
      presetNameDraft = nameInput.value;
    });

    const savePresetBtn = el(doc, "button", "tg-btn tg-btn-primary", "Save current as preset");
    savePresetBtn.type = "submit";
    savePresetBtn.disabled = busy;
    form.append(nameInput, savePresetBtn);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void handleSavePreset(nameInput.value);
    });
    rightPanel.append(form);

    const resetBtn = el(
      doc,
      "button",
      "tg-linkish",
      "Undo edits: reset the live files to the active preset",
    );
    resetBtn.type = "button";
    resetBtn.id = "tg-reset-btn";
    resetBtn.disabled = busy || !data.active;
    resetBtn.addEventListener("click", () => {
      void handleResetPreset();
    });
    rightPanel.append(resetBtn);

    if (data.history.length > 0) {
      rightPanel.append(el(doc, "div", "tg-sel-sub tg-mt", "Recent switches"));
      const histList = el(doc, "ul", "tg-history");
      for (const entry of data.history) {
        const match = data.presets.find((item) => item.slug === entry.slug);
        const li = el(doc, "li");
        li.append(el(doc, "span", "", match ? match.name : entry.slug));
        li.append(el(doc, "small", "", formatShortDate(entry.at)));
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
      el(doc, "div", "tg-sel-sub", "Search queries on (" + fmt(params.queries.length) + ")"),
    );
    const queryChips = el(doc, "div", "tg-chips");
    if (params.queries.length > 0) {
      for (const q of params.queries) {
        const chip = el(doc, "span", "tg-chip tg-chip-ghost", q.name || q.query);
        chip.title = q.query;
        queryChips.append(chip);
      }
    } else {
      queryChips.append(el(doc, "span", "tg-chip tg-chip-ghost", "None"));
    }
    queriesPanel.append(queryChips);
    summaryHost.append(queriesPanel);

    if (hadFocus) {
      nameInput.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          nameInput.setSelectionRange(selStart, selEnd);
        } catch {
          // Ignore selection restore failure on non-selectable input.
        }
      }
    }
  }

  function renderRules() {
    rulesHost.replaceChildren();
    if (rulesData === undefined) {
      rulesHost.append(el(doc, "p", "tg-loading", "Loading grading rules..."));
      return;
    }
    if (rulesData === null) {
      rulesHost.append(el(doc, "p", "tg-loading", "Could not load grading rules."));
      return;
    }

    const data = rulesData;
    const heading = el(doc, "h2", "tg-rules-h", "How postings are graded");
    rulesHost.append(heading);

    const twoCol = el(doc, "div", "tg-two-col");

    // Left: AI sort lanes
    const lanesPanel = el(doc, "section", "tg-panel tg-pad");
    lanesPanel.append(el(doc, "div", "tg-sel-sub", "AI sort lanes"));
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
        "AI sort reads only the posting's public fields plus the targeting brief below, and assigns a lane and location-policy fit.",
      ),
    );

    // Right: Search profiles
    const profilesPanel = el(doc, "section", "tg-panel tg-pad");
    profilesPanel.append(el(doc, "div", "tg-sel-sub", "Search profiles"));
    profilesPanel.append(
      el(
        doc,
        "p",
        "tg-hint",
        "Profiles filter what you see in the workspace; the active preset decides what the scanner hunts.",
      ),
    );
    if (data.profiles.length > 0) {
      for (const pf of data.profiles) {
        const sec = el(doc, "div", "tg-rule-sec");
        sec.append(el(doc, "h3", "", pf.label));
        if (pf.description) sec.append(el(doc, "p", "", pf.description));
        if (pf.title_keywords.length > 0) {
          sec.append(el(doc, "div", "tg-sel-sub", "Titles"));
          const chips = el(doc, "div", "tg-chips");
          for (const kw of pf.title_keywords.slice(0, 40)) {
            chips.append(el(doc, "span", "tg-chip tg-chip-ghost", cleanKeyword(kw)));
          }
          if (pf.title_keywords.length > 40) {
            chips.append(
              el(
                doc,
                "span",
                "tg-chip tg-chip-ghost",
                "+" + String(pf.title_keywords.length - 40) + " more",
              ),
            );
          }
          sec.append(chips);
        }
        if (pf.title_exclude.length > 0) {
          sec.append(el(doc, "div", "tg-sel-sub tg-mt-sm", "Never"));
          const chips = el(doc, "div", "tg-chips");
          for (const kw of pf.title_exclude) {
            chips.append(el(doc, "span", "tg-chip tg-chip-no", cleanKeyword(kw)));
          }
          sec.append(chips);
        }
        if (pf.company_keywords.length > 0) {
          sec.append(el(doc, "div", "tg-sel-sub tg-mt-sm", "Always, by company"));
          const chips = el(doc, "div", "tg-chips");
          for (const kw of pf.company_keywords) {
            chips.append(el(doc, "span", "tg-chip tg-chip-ghost", kw));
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
          "No search profiles configured yet. Add config/search-profiles.yml to group roles by title or company.",
        ),
      );
    }

    twoCol.append(lanesPanel, profilesPanel);
    rulesHost.append(twoCol);

    // Full-width panel: Triage brief sections
    const briefPanel = el(doc, "section", "tg-panel tg-pad");
    briefPanel.append(
      el(
        doc,
        "div",
        "tg-sel-sub",
        "Triage brief of the active preset (what role evaluations and triage passes follow)",
      ),
    );
    if (data.brief.length > 0) {
      const grid = el(doc, "div", "tg-rules-grid");
      for (const section of data.brief) {
        const sec = el(doc, "div", "tg-rule-sec");
        sec.append(el(doc, "h3", "", section.title));
        const ul = el(doc, "ul");
        for (const line of section.lines) {
          ul.append(el(doc, "li", "", line));
        }
        sec.append(ul);
        grid.append(sec);
      }
      briefPanel.append(grid);
    } else {
      briefPanel.append(
        el(
          doc,
          "p",
          "tg-empty-inline",
          "No scoring sections found in modes/_brief.md yet. Add ## headings like Target Archetypes or Comp Strategy in the editor above.",
        ),
      );
    }
    rulesHost.append(briefPanel);
  }

  /**
   * @param {{ reloadEditorIfClean?: boolean, forceEditorReload?: boolean }} [options]
   */
  async function loadData(options = {}) {
    const seq = ++loadSeq;
    const [presetsRes, rulesRes] = await Promise.all([
      win
        .fetch("/api/presets", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      win
        .fetch("/api/targeting-rules", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    if (destroyed || seq !== loadSeq) return;

    if (presetsRes && presetsRes.ok === true) {
      presetsData = /** @type {PresetsPayload} */ (presetsRes);
    } else if (presetsData === undefined) {
      presetsData = null;
    } else {
      showToast("Could not reload presets; showing the last copy.", false);
    }

    if (rulesRes && rulesRes.ok === true) {
      rulesData = /** @type {RulesPayload} */ (rulesRes);
    } else if (rulesData === undefined) {
      rulesData = null;
    }

    renderSummary();
    renderRules();

    if (options.forceEditorReload || (options.reloadEditorIfClean && !editor.dirty)) {
      await openFileInEditor(selectedFile, { force: true });
    }
  }

  buildEditorShell();
  renderSummary();
  renderRules();
  void loadData({ reloadEditorIfClean: false });
  void openFileInEditor(selectedFile, { force: true });

  return {
    element: root,
    onRefresh: () => {
      void loadData({ reloadEditorIfClean: true });
    },
    destroy: () => {
      destroyed = true;
      loadSeq += 1;
    },
    canLeave: () => {
      if (!editor.dirty) return true;
      return win.confirm("Discard unsaved edits to the current targeting file?");
    },
  };
}
