// @ts-check

/**
 * Edit mode drawer (walkthrough PR 20): a pencil "Edit" button in the top bar
 * opens a resizable left slide-out drawer for War Room panels, Tools row
 * preferences, Application notes/status/follow-up dates, and Recent edits with
 * one-click Undo. Every DOM node is created via the DOM API and textContent
 * with zero HTML strings and zero inline styles, keeping strict CSP intact.
 */

import {
  DRAWER_WIDTH,
  EDIT_TABS,
  MAX_PANEL_TITLE_LENGTH,
  MAX_TOOL_NOTE_LENGTH,
  PANEL_GROUP_LABELS,
  formatEditTimestamp,
  isValidEditStateResponse,
  resolveWarroomLayout,
  snapDrawerWidth,
  validateIsoDate,
  validatePanelTitle,
  validateToolNote,
} from "./edit-model.js";
import { SVG_NS } from "./icons.js";

export const EDIT_LAYOUT_EVENT = "ca:edit-layout-changed";

/** @type {unknown} */
let latestWarroomLayout = null;

/**
 * Returns the most recently loaded War Room layout, or null before first load.
 * @returns {unknown}
 */
export function getCurrentWarroomLayout() {
  return latestWarroomLayout;
}

/** @typedef {import("./edit-model.js").EditHistoryItem} EditHistoryItem */
/** @typedef {import("./edit-model.js").EditStatePayload} EditStatePayload */
/** @typedef {import("./edit-model.js").WarroomPanelGroup} WarroomPanelGroup */
/** @typedef {import("./edit-model.js").WarroomPanelId} WarroomPanelId */

/**
 * @typedef {object} ToolRowSummary
 * @property {string} id
 * @property {string} name
 * @property {string} status
 * @property {boolean} hidden
 * @property {string} note
 */

/**
 * @typedef {object} AppSummaryItem
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {string} statusLabel
 * @property {string | null} statusId
 */

/**
 * @typedef {object} AppDetailItem
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {string} statusRaw
 * @property {string | null} statusId
 * @property {string} statusLabel
 * @property {string} notes
 * @property {string | null} revision
 * @property {boolean} canEditStatus
 * @property {boolean} canEditNotes
 */

/**
 * @typedef {object} MountEditModeOptions
 * @property {typeof fetch} [fetchImpl]
 * @property {() => void} [onMutate]
 */

/**
 * @typedef {object} EditModeController
 * @property {() => boolean} isOpen
 * @property {(open: boolean) => void} setOpen
 * @property {() => void} enableLayoutSync
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 */

/**
 * Applies a saved War Room layout to any [data-ed-panel] elements currently
 * mounted inside root, using only classes and data attributes (zero inline styles).
 *
 * @param {ParentNode} root
 * @param {unknown} savedLayout
 */
export function applyWarroomLayoutToDom(root, savedLayout) {
  const resolved = resolveWarroomLayout(savedLayout);
  const panels = /** @type {WarroomPanelId[]} */ (Object.keys(resolved));
  for (const id of panels) {
    const el = root.querySelector(`[data-ed-panel="${id}"]`);
    if (!(el instanceof HTMLElement)) continue;
    const item = resolved[id];
    el.classList.toggle("ed-off", item.hidden);
    if (item.group === "side") {
      el.setAttribute("data-ed-order", String(item.order));
    } else {
      el.removeAttribute("data-ed-order");
    }
    if (item.defaultTitle !== null) {
      const titleEl = el.querySelector(`[data-ed-title-for="${id}"]`);
      if (titleEl instanceof HTMLElement) {
        const want = item.title ?? item.defaultTitle;
        if (titleEl.textContent !== want) titleEl.textContent = want;
      }
    }
  }
}

/**
 * @param {Document} doc
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Builds the pencil icon with DOM SVG APIs (zero HTML strings).
 * @param {Document} doc
 * @returns {SVGSVGElement}
 */
function createPencilIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const d of ["M4 20l1-4.5L15.5 5a2.1 2.1 0 0 1 3 3L8 18.5z", "M13.5 7l3 3"]) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeAttr(value) {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replaceAll('"', '\\"');
}

/**
 * @param {Document} doc
 * @param {MountEditModeOptions} [options]
 * @returns {EditModeController}
 */
export function mountEditMode(doc, options = {}) {
  const fetchFn = options.fetchImpl ?? fetch.bind(window);
  const onMutate = options.onMutate ?? (() => {});

  /** @type {EditStatePayload | null} */
  let editState = null;
  /** @type {ToolRowSummary[]} */
  let toolsList = [];
  /** @type {AppSummaryItem[]} */
  let appsList = [];
  /** @type {Array<{ id: string, label: string }>} */
  let statusStates = [];
  /** @type {AppDetailItem | null} */
  let selectedApp = null;
  /** @type {string | null} */
  let selectedAppId = null;
  // A choice the user made in the Job row picker and has not loaded yet, kept in
  // state so forced redraws cannot lose it. null means follow the loaded row.
  // "" means the user chose the placeholder.
  /** @type {string | null} */
  let pendingPick = null;
  let appDetailReqSeq = 0;

  let activeTab = "panels";
  let busy = false;
  let dirty = false;
  let destroyed = false;
  /**
   * Unsaved field values keyed by form identity and field name, so a redraw
   * caused by saving another form or by a delayed load keeps drafts.
   * @type {Map<string, string>}
   */
  const draftFields = new Map();
  /** @type {string | null} */
  /**
   * Base attributes (row id, revision, original status and notes) captured when a
   * Job row draft starts, so a restored draft keeps the revision it was based on.
   * @type {Map<string, Record<string, string>>}
   */
  const draftFormBases = new Map();
  /** @type {{ key: string | null, values: Map<string, string> } | null} */
  let pendingSubmit = null;
  /** Backup id of the Undo entry blocked by an outside file edit, if any. */
  /** @type {string | null} */
  let blockedUndoId = null;
  /** Job row save waiting for the reloaded row so newer typing can rebase onto it. */
  /** @type {{ key: string, id: string, revision: string, status?: string, notes?: string } | null} */
  let pendingRowRebase = null;
  let noticeText = "";
  /** @type {"ok" | "error" | "none"} */
  let noticeTone = "none";
  /** @type {number | null} */
  let noticeTimer = null;
  /** @type {number} */
  let drawerWidth = DRAWER_WIDTH.def;
  let layoutSyncEnabled = false;

  // Create topbar Edit toggle button
  const toggleBtn = doc.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.id = "edToggle";
  toggleBtn.className = "ed-toggle";
  toggleBtn.setAttribute("aria-pressed", "false");
  toggleBtn.setAttribute("aria-label", "Edit mode");
  toggleBtn.setAttribute("data-testid", "edit-mode-toggle");
  toggleBtn.title =
    "Edit mode: customize War Room panels, Tools rows, and job follow-ups. Everything can be undone.";
  const toggleLabel = doc.createElement("span");
  toggleLabel.textContent = "Edit";
  toggleBtn.append(createPencilIcon(doc), toggleLabel);

  const topbarActions = doc.querySelector(".topbar-actions");
  const refreshBtn = doc.getElementById("refresh-button");
  if (topbarActions) {
    if (refreshBtn && refreshBtn.parentElement === topbarActions) {
      topbarActions.insertBefore(toggleBtn, refreshBtn);
    } else {
      topbarActions.append(toggleBtn);
    }
  }

  // Create left slide-out drawer
  const drawer = doc.createElement("aside");
  drawer.id = "edPanel";
  drawer.className = "ed-panel-drawer";
  drawer.hidden = true;
  drawer.setAttribute("aria-label", "Edit your dashboard");
  drawer.setAttribute("data-testid", "edit-drawer");
  doc.body.append(drawer);
  doc.documentElement.dataset.edit = "off";

  /** @returns {boolean} */
  function isOpen() {
    return doc.documentElement.dataset.edit === "on";
  }

  /** @param {number} raw */
  function applyWidth(raw) {
    drawerWidth = snapDrawerWidth(raw, window.innerWidth);
    doc.documentElement.setAttribute("data-ed-w", String(drawerWidth));
    const handle = drawer.querySelector(".ed-resize");
    if (handle instanceof HTMLElement) {
      const max = snapDrawerWidth(DRAWER_WIDTH.max, window.innerWidth);
      handle.setAttribute("aria-valuenow", String(drawerWidth));
      handle.setAttribute("aria-valuemin", String(DRAWER_WIDTH.min));
      handle.setAttribute("aria-valuemax", String(max));
    }
  }

  function saveWidth() {
    try {
      window.localStorage.setItem(DRAWER_WIDTH.key, String(drawerWidth));
    } catch {
      // Ignore storage errors in private mode.
    }
  }

  function resetWidth() {
    applyWidth(DRAWER_WIDTH.def);
    try {
      window.localStorage.removeItem(DRAWER_WIDTH.key);
    } catch {
      // ignore
    }
  }

  /**
   * @param {string} message
   * @param {"ok" | "error" | "none"} tone
   */
  function setNotice(message, tone) {
    if (noticeTimer !== null) {
      window.clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    noticeText = message;
    noticeTone = tone;
    const node = drawer.querySelector('[data-testid="edit-notice"]');
    if (node instanceof HTMLElement) {
      node.textContent = message;
      node.hidden = tone === "none" || !message;
      if (tone === "none") {
        node.removeAttribute("data-tone");
      } else {
        node.setAttribute("data-tone", tone);
        node.setAttribute("role", tone === "error" ? "alert" : "status");
      }
    }
    if (tone === "ok" && message) {
      noticeTimer = window.setTimeout(() => {
        noticeTimer = null;
        if (!destroyed && noticeTone === "ok") {
          setNotice("", "none");
        }
      }, 6000);
    }
  }

  function broadcastLayoutChanged() {
    if (!editState) return;
    latestWarroomLayout = editState.layout;
    applyWarroomLayoutToDom(doc, editState.layout);
    window.dispatchEvent(
      new CustomEvent(EDIT_LAYOUT_EVENT, {
        detail: { layout: editState.layout },
      }),
    );
  }

  let editStateReqSeq = 0;
  let editStateAppliedSeq = 0;

  async function loadEditState() {
    const reqSeq = ++editStateReqSeq;
    try {
      const res = await fetchFn("/api/edit/state", {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) return;
      const payload = await res.json();
      if (!isValidEditStateResponse(payload)) return;
      // Ignore a read that started before a newer read or save already applied.
      if (reqSeq < editStateAppliedSeq) return;
      editStateAppliedSeq = reqSeq;
      editState = payload;
      broadcastLayoutChanged();
    } catch {
      // Keep last good state if offline or server restarting.
    }
  }

  async function loadTools() {
    try {
      const res = await fetchFn("/api/tools", {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) return;
      const payload = await res.json();
      if (payload && Array.isArray(payload.tools)) {
        toolsList = payload.tools.map((/** @type {Record<string, unknown>} */ t) => ({
          id: String(t.id ?? ""),
          name: String(t.name ?? ""),
          status: String(t.status ?? "gray"),
          hidden: t.hidden === true,
          note: typeof t.note === "string" ? t.note : "",
        }));
      }
    } catch {
      // ignore
    }
  }

  async function loadApplicationsList() {
    try {
      const [appsRes, statesRes] = await Promise.all([
        fetchFn("/api/applications?limit=40&sort=date&dir=desc", {
          headers: { Accept: "application/json" },
          cache: "no-store",
        }),
        fetchFn("/api/applications/states", {
          headers: { Accept: "application/json" },
          cache: "no-store",
        }),
      ]);
      if (appsRes.ok) {
        const data = await appsRes.json();
        if (data && Array.isArray(data.items)) {
          appsList = data.items.map((/** @type {Record<string, unknown>} */ x) => ({
            id: String(x.id ?? ""),
            num: Number(x.num ?? 0),
            company: String(x.company ?? ""),
            role: String(x.role ?? ""),
            statusLabel: String(x.statusLabel ?? ""),
            statusId: typeof x.statusId === "string" ? x.statusId : null,
          }));
        }
      }
      if (statesRes.ok) {
        const data = await statesRes.json();
        if (data && Array.isArray(data.states)) {
          statusStates = data.states.map((/** @type {Record<string, unknown>} */ s) => ({
            id: String(s.id ?? ""),
            label: String(s.label ?? ""),
          }));
        }
      }
    } catch {
      // ignore
    }
  }

  /** @param {string} appId */
  async function loadApplicationDetail(appId) {
    selectedAppId = appId;
    const reqSeq = ++appDetailReqSeq;
    try {
      const res = await fetchFn(`/api/applications/detail?id=${encodeURIComponent(appId)}`, {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (reqSeq !== appDetailReqSeq) return;
      if (!res.ok) {
        selectedApp = null;
        return;
      }
      const data = await res.json();
      if (reqSeq !== appDetailReqSeq) return;
      const item = data?.item;
      if (item && typeof item === "object") {
        const nextApp = {
          id: String(item.id ?? appId),
          num: Number(item.num ?? 0),
          company: String(item.company ?? ""),
          role: String(item.role ?? ""),
          statusRaw: String(item.statusRaw ?? ""),
          statusId: typeof item.statusId === "string" ? item.statusId : null,
          statusLabel: String(item.statusLabel ?? ""),
          notes: typeof item.notes === "string" ? item.notes : "",
          revision: typeof item.revision === "string" ? item.revision : null,
          canEditStatus: item.canEditStatus !== false,
          canEditNotes: item.canEditNotes !== false,
        };
        selectedApp = nextApp;
      } else {
        selectedApp = null;
      }
    } catch {
      if (reqSeq !== appDetailReqSeq) return;
      selectedApp = null;
    }
  }

  /**
   * Posts a JSON payload to an /api/edit/* endpoint with X-Dashboard: 1.
   * @param {string} url
   * @param {Record<string, unknown>} body
   * @param {"POST" | "PATCH"} [method]
   */
  async function sendMutation(url, body, method = "POST") {
    const submitted = pendingSubmit;
    pendingSubmit = null;
    if (busy) {
      setNotice("Not saved: another edit is still saving. Try again in a moment.", "error");
      return { ok: false, error: "Another edit is already saving." };
    }
    busy = true;
    try {
      const res = await fetchFn(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      const errObj =
        data && typeof data === "object" && data.error && typeof data.error === "object"
          ? data.error
          : null;
      const errCode = errObj && typeof errObj.code === "string" ? errObj.code : "";
      if (res.ok || errCode === "sync_failed") {
        if (submitted && submitted.key) {
          // Clear only draft values that still match what this request saved.
          for (const [key, value] of submitted.values) {
            if (draftFields.get(key) === value) draftFields.delete(key);
          }
          const prefix = submitted.key + "|";
          if (!Array.from(draftFields.keys()).some((k) => k.startsWith(prefix))) {
            draftFormBases.delete(submitted.key);
          }
        }
      }
      if (!res.ok && errCode === "sync_failed") {
        // The tracker file was written even though the local index refresh failed.
        dirty = false;
        if (selectedAppId && activeTab === "row") {
          await loadApplicationDetail(selectedAppId);
        }
        setNotice(
          "Saved. The local index will catch up in a moment; reload the page if the change is not shown.",
          "ok",
        );
        onMutate();
        renderDrawer(true);
        return { ok: true, data };
      }
      if (!res.ok) {
        const msg =
          errObj && typeof errObj.message === "string"
            ? errObj.message
            : data && typeof data.message === "string"
              ? data.message
              : data && typeof data.error === "string"
                ? data.error
                : `HTTP ${res.status}`;
        if (
          url === "/api/edit/undo" &&
          (errCode === "file_changed" ||
            errCode === "corrupt_file" ||
            errCode === "file_too_large" ||
            errCode === "symlink_refused")
        ) {
          const sentId =
            body && typeof body === "object" && typeof body.id === "string" ? body.id : null;
          blockedUndoId = sentId;
          setNotice(`Not saved: ${msg} Use Skip blocked change to undo older changes.`, "error");
          renderDrawer(true);
          return { ok: false, error: msg };
        }
        if (res.status === 409 && url === "/api/edit/undo" && errCode === "undo_conflict") {
          // Another tab saved a newer edit; reload state so Undo targets the newest entry.
          await loadEditState();
          setNotice(`Not saved: ${msg}`, "error");
          renderDrawer(true);
          return { ok: false, error: msg };
        }
        if (res.status === 409 && url === "/api/applications/detail") {
          setNotice(
            `Not saved: ${msg} Your draft is kept, and it will not overwrite the newer save.`,
            "error",
          );
        } else {
          setNotice(`Not saved: ${msg}`, "error");
        }
        return { ok: false, error: msg };
      }
      if (data && data.state && isValidEditStateResponse({ ok: true, ...data.state })) {
        editStateAppliedSeq = ++editStateReqSeq;
        editState = { ok: true, ...data.state };
        broadcastLayoutChanged();
      } else {
        await loadEditState();
      }
      dirty = false;
      blockedUndoId = null;
      const msg =
        typeof data?.undid === "string"
          ? `Undid: ${data.undid}.`
          : typeof data?.label === "string"
            ? `${data.label}.`
            : "Saved.";
      setNotice(msg, "ok");
      if (activeTab === "tools" || data?.file === "data/tools-panel.json") {
        await loadTools();
      }
      if (selectedAppId && activeTab === "row") {
        await loadApplicationDetail(selectedAppId);
      }
      rebaseRowDraftAfterOwnSave();
      onMutate();
      renderDrawer(true);
      return { ok: true, data };
    } catch {
      setNotice("Not saved: the local server did not answer.", "error");
      return { ok: false, error: "network_error" };
    } finally {
      busy = false;
    }
  }

  // ---------------------------------------------------------------- pane builders

  /** @returns {DocumentFragment} */
  function buildPanelsPane() {
    const frag = doc.createDocumentFragment();
    frag.append(
      el(
        doc,
        "p",
        "ed-lead",
        "Rename War Room panels, hide ones you do not use, or swap side column panels. Every change is backed up and can be undone.",
      ),
    );
    const layout = resolveWarroomLayout(editState?.layout);
    /** @type {WarroomPanelGroup[]} */
    const groupOrder = ["hero", "kpis", "main", "side"];
    for (const group of groupOrder) {
      const items = Object.values(layout)
        .filter((p) => p.group === group)
        .sort((a, b) => a.order - b.order);
      if (items.length === 0) continue;

      const groupEl = el(doc, "div", "ed-group");
      groupEl.append(el(doc, "div", "ed-group-h", PANEL_GROUP_LABELS[group]));

      items.forEach((panel, idx) => {
        const card = el(doc, "div", `ed-panel-card${panel.hidden ? " faded" : ""}`);
        card.setAttribute("data-ed-panel-row", panel.id);

        const nameRow = el(doc, "div", "ed-panel-name");
        nameRow.append(el(doc, "b", "", panel.name));
        if (panel.hidden) {
          nameRow.append(el(doc, "span", "ed-chip", "Hidden"));
        }
        card.append(nameRow);

        if (panel.defaultTitle !== null) {
          const form = doc.createElement("form");
          form.className = "ed-inline";
          form.setAttribute("data-ed-ptitle", panel.id);

          const input = doc.createElement("input");
          input.name = "title";
          input.type = "text";
          input.maxLength = MAX_PANEL_TITLE_LENGTH;
          input.value = panel.title ?? panel.defaultTitle;
          input.autocomplete = "off";
          input.setAttribute("aria-label", `Title for ${panel.name}`);

          const submit = el(doc, "button", "ed-btn", "Rename");
          submit.setAttribute("type", "submit");
          form.append(input, submit);
          card.append(form);
        }

        const actions = el(doc, "div", "ed-row");
        if (items.length > 1) {
          const upBtn = doc.createElement("button");
          upBtn.type = "button";
          upBtn.className = "ed-btn";
          upBtn.textContent = "Earlier";
          upBtn.disabled = idx === 0;
          upBtn.setAttribute("data-ed-pmove", panel.id);
          upBtn.setAttribute("data-dir", "up");

          const downBtn = doc.createElement("button");
          downBtn.type = "button";
          downBtn.className = "ed-btn";
          downBtn.textContent = "Later";
          downBtn.disabled = idx === items.length - 1;
          downBtn.setAttribute("data-ed-pmove", panel.id);
          downBtn.setAttribute("data-dir", "down");
          actions.append(upBtn, downBtn);
        }

        const visBtn = doc.createElement("button");
        visBtn.type = "button";
        visBtn.className = "ed-btn";
        visBtn.textContent = panel.hidden ? "Show" : "Hide";
        visBtn.setAttribute("data-ed-phide", panel.id);
        visBtn.setAttribute("data-hidden", panel.hidden ? "0" : "1");
        actions.append(visBtn);

        card.append(actions);
        groupEl.append(card);
      });

      frag.append(groupEl);
    }

    const resetRow = el(doc, "div", "ed-row");
    const resetBtn = doc.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "ed-btn";
    resetBtn.textContent = "Reset layout";
    resetBtn.setAttribute("data-ed-reset-layout", "1");
    resetRow.append(resetBtn);
    frag.append(resetRow);

    return frag;
  }

  /** @returns {DocumentFragment} */
  function buildToolsPane() {
    const frag = doc.createDocumentFragment();
    frag.append(
      el(
        doc,
        "p",
        "ed-lead",
        "Hide a tool row you do not need, or save a short note on it. Status lights and reasons come from live checks and cannot be edited here.",
      ),
    );
    if (toolsList.length === 0) {
      frag.append(el(doc, "p", "ed-none", "Loading tools..."));
      return frag;
    }

    for (const tool of toolsList) {
      const form = doc.createElement("form");
      form.className = `ed-tool-card${tool.hidden ? " faded" : ""}`;
      form.setAttribute("data-ed-tool", tool.id);

      const head = el(doc, "div", "ed-tool-head");
      const dot = el(doc, "span", `ed-dot ${tool.status}`);
      dot.setAttribute("aria-hidden", "true");
      head.append(dot, el(doc, "b", "", tool.name));
      if (tool.hidden) {
        head.append(el(doc, "span", "ed-chip", "Hidden"));
      }
      form.append(head);

      const label = el(doc, "label", "ed-label", "Note");
      const textarea = doc.createElement("textarea");
      textarea.name = "note";
      textarea.rows = 2;
      textarea.maxLength = MAX_TOOL_NOTE_LENGTH;
      textarea.placeholder = "Optional note for this tool row";
      textarea.value = tool.note;
      label.append(textarea);
      form.append(label);

      const actions = el(doc, "div", "ed-row");
      const saveBtn = doc.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "ed-btn ed-btn-primary";
      saveBtn.textContent = "Save note";

      const visBtn = doc.createElement("button");
      visBtn.type = "button";
      visBtn.className = "ed-btn";
      visBtn.textContent = tool.hidden ? "Show row" : "Hide row";
      visBtn.setAttribute("data-ed-tool-vis", tool.id);
      visBtn.setAttribute("data-op", tool.hidden ? "show" : "hide");

      actions.append(saveBtn, visBtn);
      form.append(actions);
      frag.append(form);
    }

    return frag;
  }

  /** @returns {DocumentFragment} */
  function buildRowPane() {
    const frag = doc.createDocumentFragment();
    frag.append(
      el(
        doc,
        "p",
        "ed-lead",
        "Pick an application to update its status, notes, or follow-up date. Open any application in Applications to jump right to it.",
      ),
    );

    const pickForm = doc.createElement("form");
    pickForm.className = "ed-form";
    pickForm.setAttribute("data-ed-pick-app", "1");

    const pickLabel = el(doc, "label", "ed-label", "Application");
    const select = doc.createElement("select");
    select.name = "appId";
    select.setAttribute("aria-label", "Pick an application");

    // Show a choice the user made in the picker but has not loaded yet. A forced
    // redraw, such as the applications list arriving after the Job row tab opens,
    // rebuilds this select. If that choice is no longer listed, follow the loaded row.
    const loadedId = selectedAppId ?? "";
    const pickValue =
      pendingPick !== null && (pendingPick === "" || appsList.some((app) => app.id === pendingPick))
        ? pendingPick
        : loadedId;

    const placeholderOpt = doc.createElement("option");
    placeholderOpt.value = "";
    placeholderOpt.textContent =
      appsList.length > 0 ? "Choose an application..." : "No applications found";
    select.append(placeholderOpt);

    for (const app of appsList) {
      const opt = doc.createElement("option");
      opt.value = app.id;
      opt.textContent = `#${app.num} ${app.company} - ${app.role}`;
      if (pickValue === app.id) opt.selected = true;
      select.append(opt);
    }
    pickLabel.append(select);
    const openBtn = doc.createElement("button");
    openBtn.type = "submit";
    openBtn.className = "ed-btn";
    openBtn.textContent = "Load row";
    const pickRow = el(doc, "div", "ed-row");
    pickRow.append(openBtn);
    pickForm.append(pickLabel, pickRow);
    frag.append(pickForm);

    if (!selectedApp) {
      frag.append(
        el(
          doc,
          "p",
          "ed-hint",
          "Select an application above or click Edit notes and follow-up on an application detail view.",
        ),
      );
      return frag;
    }

    const summary = el(doc, "p", "ed-lead");
    summary.append(
      el(doc, "b", "", `#${selectedApp.num} ${selectedApp.company}`),
      doc.createElement("br"),
      doc.createTextNode(selectedApp.role),
    );
    frag.append(summary);

    // Status + Notes form (uses the safe PATCH /api/applications/detail path)
    if (selectedApp.revision && (selectedApp.canEditStatus || selectedApp.canEditNotes)) {
      const trackerForm = doc.createElement("form");
      trackerForm.className = "ed-form";
      trackerForm.setAttribute("data-ed-app-save", selectedApp.id);
      // Bind the row id, revision, and baseline values to this rendered form so a
      // background refresh can never pair an old form with a newer revision.
      trackerForm.setAttribute("data-ed-base-id", selectedApp.id);
      trackerForm.setAttribute("data-ed-base-rev", selectedApp.revision);
      trackerForm.setAttribute("data-ed-base-status", selectedApp.statusId ?? "");
      trackerForm.setAttribute("data-ed-base-notes", selectedApp.notes);

      if (selectedApp.canEditStatus && statusStates.length > 0) {
        const stLabel = el(doc, "label", "ed-label", "Status");
        const stSelect = doc.createElement("select");
        stSelect.name = "status";
        if (selectedApp.statusId === null) {
          const keepOpt = doc.createElement("option");
          keepOpt.value = "";
          keepOpt.textContent = selectedApp.statusRaw
            ? `(unchanged: ${selectedApp.statusRaw})`
            : "(unchanged)";
          keepOpt.selected = true;
          stSelect.append(keepOpt);
        }
        for (const s of statusStates) {
          const opt = doc.createElement("option");
          opt.value = s.id;
          opt.textContent = s.label;
          if (s.id === selectedApp.statusId) opt.selected = true;
          stSelect.append(opt);
        }
        stLabel.append(stSelect);
        trackerForm.append(stLabel);
      }

      if (selectedApp.canEditNotes) {
        const notesLabel = el(doc, "label", "ed-label", "Notes");
        const notesInput = doc.createElement("textarea");
        notesInput.name = "notes";
        notesInput.rows = 4;
        notesInput.maxLength = 2000;
        notesInput.value = selectedApp.notes;
        notesLabel.append(notesInput);
        trackerForm.append(notesLabel);
      }

      const saveRow = el(doc, "div", "ed-row");
      const saveBtn = doc.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "ed-btn ed-btn-primary";
      saveBtn.textContent = "Save status and notes";
      saveRow.append(saveBtn);
      trackerForm.append(
        saveRow,
        el(
          doc,
          "p",
          "ed-hint",
          "Status and notes use the safe tracker path and are not undone by the drawer Undo button.",
        ),
      );
      frag.append(trackerForm);
    }

    // Follow-up date form (backed up in data/edit-history/ with Undo)
    const fuDate = editState?.followups?.[selectedApp.id] ?? "";
    const fuForm = doc.createElement("form");
    fuForm.className = "ed-form";
    fuForm.setAttribute("data-ed-followup", selectedApp.id);

    const fuLabel = el(doc, "label", "ed-label", "Follow-up date");
    const fuInput = doc.createElement("input");
    fuInput.type = "date";
    fuInput.name = "date";
    fuInput.value = fuDate;
    fuLabel.append(fuInput);

    const fuRow = el(doc, "div", "ed-row");
    const fuSave = doc.createElement("button");
    fuSave.type = "submit";
    fuSave.className = "ed-btn ed-btn-primary";
    fuSave.textContent = "Save date";
    fuRow.append(fuSave);

    if (fuDate) {
      const fuClear = doc.createElement("button");
      fuClear.type = "button";
      fuClear.className = "ed-btn";
      fuClear.textContent = "Clear date";
      fuClear.setAttribute("data-ed-fu-clear", selectedApp.id);
      fuRow.append(fuClear);
    }

    fuForm.append(
      fuLabel,
      fuRow,
      el(doc, "p", "ed-hint", "Saved in your workspace with automatic backup and undo."),
    );
    frag.append(fuForm);

    return frag;
  }

  /** @returns {DocumentFragment} */
  function buildHistoryPane() {
    const frag = doc.createDocumentFragment();
    frag.append(
      el(
        doc,
        "p",
        "ed-lead",
        "Every change saved here keeps a backup snapshot first. Undo restores the most recent change.",
      ),
    );
    const list = el(doc, "ul", "ed-hist");
    list.setAttribute("data-testid", "edit-history-list");
    const items = editState?.history ?? [];
    if (items.length === 0) {
      list.append(el(doc, "li", "ed-none", "No edits yet."));
    } else {
      for (const item of items) {
        const li = el(doc, "li", item.undone ? "undone" : "");
        li.append(el(doc, "b", "", item.label));
        const when = formatEditTimestamp(item.at);
        const meta = item.undone ? `${when} (undone)` : when;
        li.append(el(doc, "small", "", meta));
        list.append(li);
      }
    }
    frag.append(list);
    return frag;
  }

  /** @returns {HTMLElement} */
  function buildResizeHandle() {
    const handle = el(doc, "div", "ed-resize");
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", "Resize edit drawer");
    handle.setAttribute("tabindex", "0");
    handle.setAttribute("data-testid", "edit-resize-handle");
    handle.title = "Drag to resize. Double-click or press Home to reset.";
    const max = snapDrawerWidth(DRAWER_WIDTH.max, window.innerWidth);
    handle.setAttribute("aria-valuenow", String(drawerWidth));
    handle.setAttribute("aria-valuemin", String(DRAWER_WIDTH.min));
    handle.setAttribute("aria-valuemax", String(max));

    let dragging = false;
    let startX = 0;
    let startW = drawerWidth;

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startW = drawerWidth;
      drawer.classList.add("ed-resizing");
      doc.documentElement.classList.add("ed-resizing");
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // ignore in synthetic tests
      }
      e.preventDefault();
    });

    handle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      applyWidth(startW + (e.clientX - startX));
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      drawer.classList.remove("ed-resizing");
      doc.documentElement.classList.remove("ed-resizing");
      saveWidth();
    };
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
    handle.addEventListener("lostpointercapture", endDrag);
    handle.addEventListener("dblclick", (e) => {
      e.preventDefault();
      resetWidth();
    });
    handle.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 60 : DRAWER_WIDTH.step;
      if (e.key === "ArrowRight") applyWidth(drawerWidth + step);
      else if (e.key === "ArrowLeft") applyWidth(drawerWidth - step);
      else if (e.key === "Home") resetWidth();
      else return;
      e.preventDefault();
      saveWidth();
    });
    return handle;
  }

  const FOCUS_KEY_ATTRS = [
    "data-ed-tab",
    "data-ed-done",
    "data-ed-undo",
    "data-testid",
    "data-ed-fu-clear",
    "name",
  ];

  /**
   * Describes the focused drawer control so focus can be restored to the same
   * control after a forced rebuild replaces the drawer contents.
   * @returns {{ selector: string, formKey: string | null } | null}
   */
  function captureDrawerFocus() {
    const active = doc.activeElement;
    if (!(active instanceof HTMLElement) || !drawer.contains(active)) return null;
    let selector = null;
    for (const attr of FOCUS_KEY_ATTRS) {
      const v = active.getAttribute(attr);
      if (v !== null && v !== "") {
        selector = active.tagName.toLowerCase() + "[" + attr + "=" + JSON.stringify(v) + "]";
        break;
      }
    }
    if (!selector && active.tagName === "BUTTON" && active.getAttribute("type") === "submit") {
      selector = "button[type=submit]";
    }
    if (!selector) return { selector: "", formKey: null };
    const form = active.closest("form");
    let formKey = null;
    if (form) {
      for (const attr of Array.from(form.attributes)) {
        if (attr.name.startsWith("data-ed-") && !attr.name.startsWith("data-ed-base-")) {
          formKey = "form[" + attr.name + "=" + JSON.stringify(attr.value) + "]";
          break;
        }
      }
    }
    return { selector, formKey };
  }

  /** @param {{ selector: string, formKey: string | null } | null} saved */
  function restoreDrawerFocus(saved) {
    if (!saved || destroyed || drawer.hidden) return;
    const active = doc.activeElement;
    if (active instanceof Node && active !== doc.body && drawer.contains(active)) return;
    /** @type {Element | null} */
    let next = null;
    if (saved.selector) {
      const scope = saved.formKey ? drawer.querySelector(saved.formKey) : drawer;
      next = scope ? scope.querySelector(saved.selector) : null;
      if (!next) next = drawer.querySelector(saved.selector);
    }
    if (!(next instanceof HTMLElement)) {
      next = drawer.querySelector(".ed-head h2");
    }
    if (next instanceof HTMLElement) next.focus({ preventScroll: true });
  }

  /**
   * @param {Element | null} form
   * @returns {string | null}
   */
  function formKeyOf(form) {
    if (!(form instanceof HTMLFormElement)) return null;
    for (const attr of Array.from(form.attributes)) {
      if (attr.name.startsWith("data-ed-") && !attr.name.startsWith("data-ed-base-")) {
        return attr.name + "=" + attr.value;
      }
    }
    return null;
  }

  /**
   * @param {Element} field
   * @returns {string | null}
   */
  function fieldKeyOf(field) {
    if (
      !(field instanceof HTMLInputElement) &&
      !(field instanceof HTMLTextAreaElement) &&
      !(field instanceof HTMLSelectElement)
    ) {
      return null;
    }
    if (!field.name || field.type === "hidden" || field.type === "submit") return null;
    const form = field.form;
    // The application picker is navigation, not an editable value.
    if (form instanceof HTMLFormElement && form.hasAttribute("data-ed-pick-app")) return null;
    const fk = formKeyOf(form);
    return fk ? fk + "|" + field.name : null;
  }

  /** @param {string} formKey */
  function clearFormDrafts(formKey) {
    for (const key of Array.from(draftFields.keys())) {
      if (key.startsWith(formKey + "|")) draftFields.delete(key);
    }
    draftFormBases.delete(formKey);
  }

  /** Records the Job row form base the first time one of its fields is edited. */
  /** @param {Element} field */
  function rememberFormBase(field) {
    const form = field instanceof HTMLElement ? field.closest("form") : null;
    if (!(form instanceof HTMLFormElement) || !form.dataset.edAppSave) return;
    const fk = formKeyOf(form);
    if (!fk || draftFormBases.has(fk)) return;
    /** @type {Record<string, string>} */
    const base = {};
    for (const attr of Array.from(form.attributes)) {
      if (attr.name.startsWith("data-ed-base-")) base[attr.name] = attr.value;
    }
    draftFormBases.set(fk, base);
  }

  /**
   * After the user's own Job row save, newer typing in that form is based on the
   * saved row. Move its stored base to the reloaded revision, but only when the
   * reloaded row still holds exactly what this save wrote.
   */
  function rebaseRowDraftAfterOwnSave() {
    const rebase = pendingRowRebase;
    pendingRowRebase = null;
    if (!rebase || !rebase.key || !selectedApp || selectedApp.id !== rebase.id) return;
    if (!selectedApp.revision || selectedApp.revision === rebase.revision) return;
    const prefix = rebase.key + "|";
    if (!Array.from(draftFields.keys()).some((k) => k.startsWith(prefix))) return;
    const base = draftFormBases.get(rebase.key);
    if (!base) return;
    const wantStatus = rebase.status ?? base["data-ed-base-status"] ?? "";
    const wantNotes = rebase.notes ?? base["data-ed-base-notes"] ?? "";
    if ((selectedApp.statusId ?? "") !== wantStatus || selectedApp.notes !== wantNotes) return;
    draftFormBases.set(rebase.key, {
      ...base,
      "data-ed-base-rev": selectedApp.revision,
      "data-ed-base-status": selectedApp.statusId ?? "",
      "data-ed-base-notes": selectedApp.notes,
    });
  }

  /** Puts unsaved drafts back into freshly rendered fields. */
  function restoreDraftFields() {
    if (draftFields.size === 0) return;
    for (const form of Array.from(drawer.querySelectorAll("form[data-ed-app-save]"))) {
      const fk = formKeyOf(form);
      const base = fk ? draftFormBases.get(fk) : undefined;
      if (!base) continue;
      for (const [name, value] of Object.entries(base)) form.setAttribute(name, value);
    }
    for (const field of Array.from(drawer.querySelectorAll("input, textarea, select"))) {
      const key = fieldKeyOf(field);
      if (!key || !draftFields.has(key)) continue;
      const value = draftFields.get(key) ?? "";
      if (
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement ||
        field instanceof HTMLSelectElement
      ) {
        if (field.value !== value) field.value = value;
      }
    }
  }

  /**
   * Text selection of the focused drawer field. A rebuild replaces the field, and
   * without the selection a replacement that is in progress (text selected, new
   * text not inserted yet) would append the new text after the old value.
   * @returns {{ key: string, value: string, start: number | null, end: number | null, direction: "forward" | "backward" | "none" | null } | null}
   */
  function captureFieldSelection() {
    const active = doc.activeElement;
    if (!(active instanceof HTMLInputElement) && !(active instanceof HTMLTextAreaElement))
      return null;
    if (!drawer.contains(active)) return null;
    const key = fieldKeyOf(active);
    if (!key) return null;
    try {
      return {
        key,
        value: active.value,
        start: active.selectionStart,
        end: active.selectionEnd,
        direction: active.selectionDirection,
      };
    } catch {
      // Some input types do not expose a text selection.
      return null;
    }
  }

  /** @param {ReturnType<typeof captureFieldSelection>} saved */
  function restoreFieldSelection(saved) {
    if (!saved || saved.start === null || saved.end === null) return;
    const active = doc.activeElement;
    if (!(active instanceof HTMLInputElement) && !(active instanceof HTMLTextAreaElement)) return;
    if (!drawer.contains(active) || fieldKeyOf(active) !== saved.key) return;
    // Only put the captured text back when it is still an unsaved draft. After a
    // save, or when another tab changed the stored value, the fresh render is
    // authoritative and must not be overwritten by the pre-rebuild text.
    if (active.value !== saved.value && draftFields.get(saved.key) === saved.value) {
      active.value = saved.value;
    }
    // Another load changed the stored text during the rebuild. The captured
    // offsets belong to the old text, so leave the fresh field's selection alone.
    if (active.value !== saved.value) return;
    try {
      active.setSelectionRange(saved.start, saved.end, saved.direction ?? undefined);
    } catch {
      // Some input types do not support selection ranges.
    }
  }

  /** @param {boolean} [force] */
  function renderDrawer(force = false) {
    if (destroyed || drawer.hidden) return;
    if (!force && (dirty || drawer.contains(doc.activeElement))) return;
    const savedFocus = captureDrawerFocus();
    const savedSelection = captureFieldSelection();

    const prevBody = drawer.querySelector(".ed-body");
    const scrollTop = prevBody ? prevBody.scrollTop : 0;

    // Header
    const head = el(doc, "div", "ed-head");
    const heading = el(doc, "h2", "", "Edit your dashboard");
    heading.setAttribute("tabindex", "-1");
    head.append(heading);
    const doneBtn = doc.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "ed-btn";
    doneBtn.textContent = "Done";
    doneBtn.setAttribute("data-ed-done", "1");
    doneBtn.setAttribute("data-testid", "edit-done-button");
    head.append(doneBtn);

    // Tablist
    const tabs = el(doc, "div", "ed-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Edit sections");
    for (const [key, label] of EDIT_TABS) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "ed-tab";
      btn.setAttribute("role", "tab");
      btn.setAttribute("data-ed-tab", key);
      btn.setAttribute("data-testid", `edit-tab-${key}`);
      btn.setAttribute("aria-selected", String(activeTab === key));
      btn.setAttribute("aria-controls", "edTabPanel");
      btn.id = `edTab-${key}`;
      btn.setAttribute("tabindex", activeTab === key ? "0" : "-1");
      btn.textContent = label;
      tabs.append(btn);
    }

    // Notice banner
    const notice = el(doc, "p", "ed-notice", noticeText);
    notice.setAttribute("data-testid", "edit-notice");
    notice.setAttribute("aria-live", "polite");
    notice.hidden = noticeTone === "none" || !noticeText;
    if (noticeTone !== "none") {
      notice.setAttribute("data-tone", noticeTone);
      notice.setAttribute("role", noticeTone === "error" ? "alert" : "status");
    }

    // Active pane body
    const body = el(doc, "div", "ed-body");
    body.id = "edTabPanel";
    body.setAttribute("role", "tabpanel");
    body.setAttribute("aria-labelledby", `edTab-${activeTab}`);
    body.setAttribute("tabindex", "0");
    if (activeTab === "tools") body.append(buildToolsPane());
    else if (activeTab === "row") body.append(buildRowPane());
    else if (activeTab === "history") body.append(buildHistoryPane());
    else body.append(buildPanelsPane());

    // Footer with Undo
    const nextUndo =
      editState && editState.nextUndo !== undefined
        ? editState.nextUndo
        : ((editState?.history ?? []).find((h) => !h.undone) ?? null);
    const foot = el(doc, "div", "ed-foot");
    const undoBtn = doc.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "ed-btn";
    undoBtn.textContent = "Undo last change";
    undoBtn.disabled = nextUndo === null;
    undoBtn.setAttribute("data-ed-undo", nextUndo ? nextUndo.id : "");
    undoBtn.setAttribute("data-testid", "edit-undo-button");
    const undoMeta = el(
      doc,
      "small",
      "",
      nextUndo ? `Last: ${nextUndo.label}` : "Nothing to undo.",
    );
    foot.append(undoBtn, undoMeta);
    if (blockedUndoId !== null && nextUndo && blockedUndoId === nextUndo.id) {
      const skipBtn = doc.createElement("button");
      skipBtn.type = "button";
      skipBtn.className = "ed-btn";
      skipBtn.textContent = "Skip blocked change";
      skipBtn.title =
        "Marks this change as done without restoring it, so older changes can be undone.";
      skipBtn.setAttribute("data-ed-skip-undo", blockedUndoId);
      skipBtn.setAttribute("data-testid", "edit-skip-undo-button");
      foot.append(skipBtn);
    }

    drawer.replaceChildren(head, tabs, notice, body, foot, buildResizeHandle());
    restoreDraftFields();
    body.scrollTop = scrollTop;
    restoreDrawerFocus(savedFocus);
    restoreFieldSelection(savedSelection);
  }

  /** True when the drawer holds typed values that were never saved. */
  function hasUnsavedDrafts() {
    return draftFields.size > 0 || dirty;
  }

  /** Asks before throwing away unsaved drawer drafts. */
  function confirmDiscardDrafts() {
    if (!hasUnsavedDrafts() || typeof window.confirm !== "function") return true;
    return window.confirm("Discard unsaved edits in the drawer?");
  }

  /**
   * While the mobile sheet covers the page, keeps covered controls out of the tab
   * order and away from screen readers. The top bar stays active for Done.
   */
  function syncCoveredInert() {
    const cover = isOpen() && window.innerWidth <= DRAWER_WIDTH.sheetMaxVw;
    for (const node of Array.from(doc.querySelectorAll("main.content, #rail"))) {
      if (!(node instanceof HTMLElement)) continue;
      if (cover) node.setAttribute("inert", "");
      else node.removeAttribute("inert");
    }
  }

  /** @param {boolean} open */
  function setOpen(open) {
    if (!open && isOpen() && !confirmDiscardDrafts()) return;
    doc.documentElement.dataset.edit = open ? "on" : "off";
    toggleBtn.setAttribute("aria-pressed", String(open));
    toggleBtn.setAttribute("aria-label", open ? "Done editing" : "Edit mode");
    toggleLabel.textContent = open ? "Done" : "Edit";
    drawer.hidden = !open;
    syncCoveredInert();
    if (open) {
      const hadToggleFocus = doc.activeElement === toggleBtn;
      renderDrawer(true);
      if (hadToggleFocus) {
        const heading = drawer.querySelector(".ed-head h2");
        if (heading instanceof HTMLElement) heading.focus({ preventScroll: true });
      }
      void Promise.all([loadEditState(), loadTools(), loadApplicationsList()]).then(() => {
        if (!destroyed && isOpen()) renderDrawer(true);
      });
    } else {
      dirty = false;
      pendingPick = null;
      draftFields.clear();
      draftFormBases.clear();
      setNotice("", "none");
      if (drawer.contains(doc.activeElement)) {
        toggleBtn.focus({ preventScroll: true });
      }
    }
  }

  // ---------------------------------------------------------------- events

  /** @param {MouseEvent} e */
  function onDocumentClick(e) {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (target.closest("#edToggle")) {
      setOpen(!isOpen());
      return;
    }
    if (!isOpen()) return;

    // Click-to-edit on the page outside the drawer
    if (!target.closest("#edPanel")) {
      const editRowBtn = target.closest("[data-edit-row]");
      if (editRowBtn instanceof HTMLElement && editRowBtn.dataset.editRow) {
        e.preventDefault();
        e.stopPropagation();
        activeTab = "row";
        dirty = false;
        const appId = editRowBtn.dataset.editRow;
        // Opening a row from Applications replaces any unloaded picker choice.
        pendingPick = null;
        void Promise.all([loadApplicationsList(), loadApplicationDetail(appId)]).then(() => {
          renderDrawer(true);
        });
        return;
      }

      const toolRow = target.closest("[data-tl-id]");
      if (
        toolRow instanceof HTMLElement &&
        toolRow.dataset.tlId &&
        !target.closest("button, a, summary")
      ) {
        e.preventDefault();
        e.stopPropagation();
        activeTab = "tools";
        dirty = false;
        const toolId = toolRow.dataset.tlId;
        void loadTools().then(() => {
          renderDrawer(true);
          drawer
            .querySelector(`[data-ed-tool="${escapeAttr(toolId)}"]`)
            ?.scrollIntoView({ block: "nearest" });
        });
        return;
      }

      const panelHeader = target.closest(
        '[data-ed-panel] .ov-panel-head, .ov-header[data-ed-panel="hero"], [data-ed-panel="kpis"]',
      );
      // Links and buttons inside a panel keep their normal action, such as All applications.
      if (panelHeader && !target.closest("a, button")) {
        const panelEl = panelHeader.closest("[data-ed-panel]");
        const panelId = panelEl instanceof HTMLElement ? panelEl.dataset.edPanel : null;
        if (panelId) {
          e.preventDefault();
          e.stopPropagation();
          activeTab = "panels";
          dirty = false;
          renderDrawer(true);
          drawer
            .querySelector(`[data-ed-panel-row="${escapeAttr(panelId)}"]`)
            ?.scrollIntoView({ block: "nearest" });
          return;
        }
      }
      return;
    }

    // Clicks inside the drawer
    if (target.closest("[data-ed-done]")) {
      setOpen(false);
      return;
    }

    const tabBtn = target.closest("[data-ed-tab]");
    if (tabBtn instanceof HTMLElement && tabBtn.dataset.edTab) {
      activeTab = tabBtn.dataset.edTab;
      dirty = false;
      renderDrawer(true);
      const newTabEl = drawer.querySelector(`[data-ed-tab="${activeTab}"]`);
      if (newTabEl instanceof HTMLElement) newTabEl.focus({ preventScroll: true });
      const restoreTabFocus = () => {
        const curTabEl = drawer.querySelector(`[data-ed-tab="${activeTab}"]`);
        if (curTabEl instanceof HTMLElement) curTabEl.focus({ preventScroll: true });
      };
      if (activeTab === "tools") {
        void loadTools().then(() => {
          renderDrawer(true);
          restoreTabFocus();
        });
      } else if (activeTab === "row") {
        void loadApplicationsList().then(() => {
          renderDrawer(true);
          restoreTabFocus();
        });
      } else if (activeTab === "history") {
        void loadEditState().then(() => {
          renderDrawer(true);
          restoreTabFocus();
        });
      }
      return;
    }

    const pMove = target.closest("[data-ed-pmove]");
    if (pMove instanceof HTMLButtonElement && !pMove.disabled && pMove.dataset.edPmove) {
      pendingSubmit = null;
      void sendMutation("/api/edit/layout", {
        op: "panel-move",
        id: pMove.dataset.edPmove,
        dir: pMove.dataset.dir,
      });
      return;
    }

    const pHide = target.closest("[data-ed-phide]");
    if (pHide instanceof HTMLButtonElement && pHide.dataset.edPhide) {
      pendingSubmit = null;
      void sendMutation("/api/edit/layout", {
        op: "panel-hidden",
        id: pHide.dataset.edPhide,
        hidden: pHide.dataset.hidden === "1",
      });
      return;
    }

    if (target.closest("[data-ed-reset-layout]")) {
      pendingSubmit = null;
      void sendMutation("/api/edit/layout", { op: "reset-layout" });
      return;
    }

    const toolVis = target.closest("[data-ed-tool-vis]");
    if (toolVis instanceof HTMLButtonElement && toolVis.dataset.edToolVis) {
      pendingSubmit = null;
      void sendMutation("/api/edit/tool", {
        op: toolVis.dataset.op,
        id: toolVis.dataset.edToolVis,
      });
      return;
    }

    const fuClear = target.closest("[data-ed-fu-clear]");
    if (fuClear instanceof HTMLButtonElement && fuClear.dataset.edFuClear) {
      pendingSubmit = null;
      void sendMutation("/api/edit/followup", {
        id: fuClear.dataset.edFuClear,
        date: null,
      });
      return;
    }

    const skipBtn = target.closest("[data-ed-skip-undo]");
    if (skipBtn instanceof HTMLButtonElement && skipBtn.dataset.edSkipUndo) {
      pendingSubmit = null;
      void sendMutation("/api/edit/undo", {
        id: skipBtn.dataset.edSkipUndo,
        dismissBlocked: true,
      });
      return;
    }

    const undoBtn = target.closest("[data-ed-undo]");
    if (undoBtn instanceof HTMLButtonElement && !undoBtn.disabled) {
      const expectedId = undoBtn.dataset.edUndo || undefined;
      pendingSubmit = null;
      void sendMutation("/api/edit/undo", expectedId ? { id: expectedId } : {});
    }
  }

  /** @param {SubmitEvent} e */
  function onDocumentSubmit(e) {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !drawer.contains(form)) return;
    e.preventDefault();
    const submitKey = formKeyOf(form);
    /** @type {Map<string, string>} */
    const submitValues = new Map();
    if (submitKey) {
      for (const field of Array.from(form.elements)) {
        const key = fieldKeyOf(field);
        if (
          key &&
          (field instanceof HTMLInputElement ||
            field instanceof HTMLTextAreaElement ||
            field instanceof HTMLSelectElement)
        ) {
          submitValues.set(key, field.value);
        }
      }
    }
    pendingSubmit = { key: submitKey, values: submitValues };
    pendingRowRebase = null;

    if (form.dataset.edPtitle) {
      const input = form.elements.namedItem("title");
      const raw = input instanceof HTMLInputElement ? input.value : "";
      const check = validatePanelTitle(raw);
      if (!check.ok) {
        setNotice(`Not saved: ${check.error}`, "error");
        return;
      }
      void sendMutation("/api/edit/layout", {
        op: "panel-title",
        id: form.dataset.edPtitle,
        title: check.value,
      });
      return;
    }

    if (form.dataset.edTool) {
      const input = form.elements.namedItem("note");
      const raw = input instanceof HTMLTextAreaElement ? input.value : "";
      const check = validateToolNote(raw);
      if (!check.ok) {
        setNotice(`Not saved: ${check.error}`, "error");
        return;
      }
      void sendMutation("/api/edit/tool", {
        op: "note",
        id: form.dataset.edTool,
        note: check.value,
      });
      return;
    }

    if (form.dataset.edPickApp) {
      const select = form.elements.namedItem("appId");
      const id = select instanceof HTMLSelectElement ? select.value : "";
      pendingPick = null;
      if (!id) {
        selectedApp = null;
        selectedAppId = null;
        renderDrawer(true);
        return;
      }
      // Loading a different row drops that row's stale drafts. Reloading the
      // same row keeps its drafts and the revision they started from.
      if (id !== selectedAppId || !selectedApp) clearFormDrafts("data-ed-app-save=" + id);
      void loadApplicationDetail(id).then(() => renderDrawer(true));
      return;
    }

    const baseId = form.dataset.edBaseId;
    const baseRev = form.dataset.edBaseRev;
    if (form.dataset.edAppSave && baseId && baseRev && form.dataset.edAppSave === baseId) {
      const baseStatus = form.dataset.edBaseStatus ?? "";
      const baseNotes = form.dataset.edBaseNotes ?? "";
      const statusEl = form.elements.namedItem("status");
      const notesEl = form.elements.namedItem("notes");
      /** @type {Record<string, unknown>} */
      const payload = {
        id: baseId,
        expectedRevision: baseRev,
      };
      let changed = false;
      if (statusEl instanceof HTMLSelectElement) {
        const nextStatus = statusEl.value;
        if (nextStatus && nextStatus !== baseStatus) {
          payload.status = nextStatus;
          changed = true;
        }
      }
      if (notesEl instanceof HTMLTextAreaElement) {
        if (notesEl.value !== baseNotes) {
          payload.notes = notesEl.value;
          changed = true;
        }
      }
      if (!changed) {
        setNotice("No changes to save.", "ok");
        return;
      }
      pendingRowRebase = {
        key: submitKey ?? "",
        id: baseId,
        revision: baseRev,
        ...(typeof payload.status === "string" ? { status: payload.status } : {}),
        ...(typeof payload.notes === "string" ? { notes: payload.notes } : {}),
      };
      void sendMutation("/api/applications/detail", payload, "PATCH");
      return;
    }

    if (form.dataset.edFollowup) {
      const dateEl = form.elements.namedItem("date");
      if (dateEl instanceof HTMLInputElement && dateEl.validity.badInput) {
        setNotice("Not saved: enter a complete follow-up date, or use Clear date.", "error");
        return;
      }
      const raw = dateEl instanceof HTMLInputElement ? dateEl.value : "";
      if (!raw.trim()) {
        setNotice("Not saved: choose a follow-up date, or use Clear date.", "error");
        return;
      }
      const check = validateIsoDate(raw);
      if (!check.ok) {
        setNotice(`Not saved: ${check.error}`, "error");
        return;
      }
      void sendMutation("/api/edit/followup", {
        id: form.dataset.edFollowup,
        date: check.value,
      });
    }
  }

  /** @param {Event} e */
  function onDocumentInput(e) {
    if (
      e.type === "change" &&
      e.target instanceof HTMLSelectElement &&
      e.target.name === "appId" &&
      e.target.closest("form[data-ed-pick-app]")
    ) {
      pendingPick = e.target.value;
    }
    if (
      e.target instanceof Element &&
      drawer.contains(e.target) &&
      !e.target.closest("form[data-ed-pick-app]")
    ) {
      dirty = true;
      const key = fieldKeyOf(e.target);
      rememberFormBase(e.target);
      if (
        key &&
        (e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement)
      ) {
        draftFields.set(key, e.target.value);
      }
    }
  }

  /** @param {KeyboardEvent} e */
  function onDocumentKeydown(e) {
    if (!isOpen()) return;
    if (e.key === "Escape") {
      if (doc.querySelector("dialog[open]")) return;
      const active = doc.activeElement;
      if (!(active instanceof Node) || (!drawer.contains(active) && active !== toggleBtn)) {
        return;
      }
      e.preventDefault();
      setOpen(false);
      return;
    }
    const target = e.target;
    if (
      target instanceof HTMLElement &&
      target.getAttribute("role") === "tab" &&
      drawer.contains(target) &&
      (e.key === "Home" || e.key === "End")
    ) {
      const keys = EDIT_TABS.map(([k]) => k);
      const nextKey = e.key === "Home" ? keys[0] : keys[keys.length - 1];
      if (!nextKey) return;
      activeTab = nextKey;
      renderDrawer(true);
      const nextTab = drawer.querySelector(`[data-ed-tab="${activeTab}"]`);
      if (nextTab instanceof HTMLElement) nextTab.focus({ preventScroll: true });
      e.preventDefault();
      return;
    }
    if (
      target instanceof HTMLElement &&
      target.getAttribute("role") === "tab" &&
      drawer.contains(target) &&
      (e.key === "ArrowRight" || e.key === "ArrowLeft")
    ) {
      const keys = EDIT_TABS.map(([k]) => k);
      const focusedKey = target.dataset.edTab ?? activeTab;
      const curIdx = Math.max(0, keys.indexOf(focusedKey));
      const nextIdx = (curIdx + (e.key === "ArrowRight" ? 1 : -1) + keys.length) % keys.length;
      const nextKey = keys[nextIdx];
      if (!nextKey) return;
      activeTab = nextKey;
      dirty = false;
      renderDrawer(true);
      const nextTab = drawer.querySelector(`[data-ed-tab="${activeTab}"]`);
      if (nextTab instanceof HTMLElement) nextTab.focus({ preventScroll: true });
      e.preventDefault();
    }
  }

  const onWindowResize = () => {
    applyWidth(drawerWidth);
    syncCoveredInert();
  };

  // Restore saved drawer width on boot
  let savedW = null;
  try {
    savedW = window.localStorage.getItem(DRAWER_WIDTH.key);
  } catch {
    // ignore
  }
  applyWidth(savedW === null ? DRAWER_WIDTH.def : Number(savedW));

  doc.addEventListener("click", onDocumentClick, true);
  doc.addEventListener("submit", onDocumentSubmit, true);
  doc.addEventListener("input", onDocumentInput, true);
  doc.addEventListener("change", onDocumentInput, true);
  doc.addEventListener("keydown", onDocumentKeydown, true);
  window.addEventListener("resize", onWindowResize);

  // Layout sync waits for /api/status editReady so isolated harnesses without /api/edit/* see zero 404s.

  return {
    isOpen,
    setOpen,
    enableLayoutSync: () => {
      if (layoutSyncEnabled) return;
      layoutSyncEnabled = true;
      void loadEditState();
    },
    onRefresh: () => {
      if (!layoutSyncEnabled && !isOpen()) return;
      void loadEditState().then(() => {
        if (!destroyed && isOpen()) {
          const loads = [];
          if (activeTab === "tools") loads.push(loadTools());
          if (activeTab === "row") {
            loads.push(loadApplicationsList());
            if (selectedAppId && !dirty) loads.push(loadApplicationDetail(selectedAppId));
          }
          void Promise.all(loads).then(() => renderDrawer(false));
        }
      });
    },
    destroy: () => {
      destroyed = true;
      if (noticeTimer !== null) window.clearTimeout(noticeTimer);
      doc.removeEventListener("click", onDocumentClick, true);
      doc.removeEventListener("submit", onDocumentSubmit, true);
      doc.removeEventListener("input", onDocumentInput, true);
      doc.removeEventListener("change", onDocumentInput, true);
      doc.removeEventListener("keydown", onDocumentKeydown, true);
      window.removeEventListener("resize", onWindowResize);
      for (const node of Array.from(doc.querySelectorAll("main.content, #rail"))) {
        node.removeAttribute("inert");
      }
      toggleBtn.remove();
      drawer.remove();
      delete doc.documentElement.dataset.edit;
      doc.documentElement.removeAttribute("data-ed-w");
    },
  };
}
