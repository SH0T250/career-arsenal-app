// @ts-check

/**
 * War Room Email sweep page.
 * Matches the Career Arsenal dashboard #mail view (4 KPI tiles, 5 filter tabs,
 * grouped action items, live tracker confirmation joins, recruiter outreach,
 * gig platforms, and stacked mobile rows) with full local SQLite persistence.
 */

import {
  DEFAULT_MAIL_TAB,
  MAIL_CONFIRM_META,
  MAIL_OUTREACH_META,
  MAIL_REPLY_META,
  MAIL_TAB_LABELS,
  MAIL_TABS,
  actionGroup,
  buildConfirmationRows,
  filterMailList,
  formatLabelsFooter,
  hashForMailTab,
  isValidMailTab,
  labelLimitError,
  parseLabelsText,
  relativeDay,
  serializeLabelsText,
  shortDate,
  sortMailActions,
  sortMailGig,
  sortMailOutreach,
  sortMailReplies,
} from "../mail-model.js";
import { hashForApplication } from "../router.js";

/** @typedef {import("../mail-model.js").MailTabId} MailTabId */
/** @typedef {import("../mail-model.js").MailItemKind} MailItemKind */
/** @typedef {import("../mail-model.js").MailItem} MailItem */
/** @typedef {import("../mail-model.js").MailAppRef} MailAppRef */
/** @typedef {import("../mail-model.js").MailPayload} MailPayload */
/** @typedef {import("../mail-model.js").ConfirmationRow} ConfirmationRow */

/**
 * @typedef {object} MailMountOptions
 * @property {MailTabId} [initialTab]
 * @property {(hash: string) => void} [onNavigateHash]
 */

/**
 * @typedef {object} MailController
 * @property {HTMLElement} element
 * @property {(tab: MailTabId | null) => void} onRoute
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 */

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
 * @param {Document} doc
 * @param {string} label
 * @param {"acc" | "ok" | "warn" | "ghost"} tone
 * @returns {HTMLElement}
 */
function createChip(doc, label, tone) {
  const span = el(doc, "span", "mail-chip", label);
  span.dataset.tone = tone;
  return span;
}

/**
 * @param {Document} doc
 * @param {string} label
 * @param {string} className
 * @param {string} [focusKey]
 * @returns {HTMLButtonElement}
 */
function createButton(doc, label, className, focusKey) {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  if (focusKey) btn.dataset.focusKey = focusKey;
  return btn;
}

/**
 * @param {HTMLDialogElement} dialog
 * @param {MouseEvent} event
 * @returns {boolean}
 */
function isBackdropClick(dialog, event) {
  if (event.target !== dialog) return false;
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

/**
 * @param {Response} res
 * @returns {Promise<string>}
 */
async function readErrorMessage(res) {
  try {
    const body = /** @type {{ error?: { message?: unknown }; message?: unknown }} */ (
      await res.json()
    );
    if (typeof body?.error?.message === "string" && body.error.message.trim()) {
      return body.error.message;
    }
    if (typeof body?.message === "string" && body.message.trim()) {
      return body.message;
    }
  } catch {
    // ignore JSON parse failures
  }
  return `Request failed (${res.status}).`;
}

/**
 * @param {Document} doc
 * @param {MailMountOptions} [options]
 * @returns {MailController}
 */
export function mountMail(doc, options = {}) {
  let alive = true;
  /** @type {MailTabId} */
  let activeTab = isValidMailTab(options.initialTab) ? options.initialTab : DEFAULT_MAIL_TAB;
  let searchQuery = "";
  let showDone = false;
  /** @type {MailPayload | null} */
  let payload = null;
  let loading = true;
  let loadError = "";
  let requestSeq = 0;
  /** @type {AbortController | null} */
  let inflightFetch = null;
  /** @type {Set<string>} */
  const expandedDetails = new Set();
  /** @type {HTMLElement | null} */
  let returnFocusEl = null;

  const root = el(doc, "section", "mail-page");
  root.setAttribute("aria-labelledby", "mail-page-title");

  // Header
  const header = el(doc, "header", "mail-header");
  const headerCopy = el(doc, "div", "mail-header-copy");
  const titleEl = el(doc, "h1", "mail-title", "Email Sweep");
  titleEl.id = "mail-page-title";
  const subtitleEl = el(doc, "p", "mail-subtitle", "Loading email sweep log...");
  headerCopy.append(titleEl, subtitleEl);

  const headerActions = el(doc, "div", "mail-header-actions");
  const addBtn = createButton(doc, "+ Add item", "mail-btn primary", "header:add");
  const logSweepBtn = createButton(doc, "Log sweep", "mail-btn", "header:sweep");
  headerActions.append(addBtn, logSweepBtn);
  header.append(headerCopy, headerActions);

  // 4 KPI tiles
  const kpiGrid = el(doc, "div", "mail-kpis");
  kpiGrid.setAttribute("role", "group");
  kpiGrid.setAttribute("aria-label", "Email sweep summary");

  // Main panel
  const panel = el(doc, "section", "mail-panel");
  panel.setAttribute("aria-label", "Email sweep log");

  const toolbar = el(doc, "div", "mail-toolbar");
  const tabsEl = el(doc, "div", "mail-tabs");
  tabsEl.setAttribute("role", "group");
  tabsEl.setAttribute("aria-label", "Email sweep sections");

  const toolsEl = el(doc, "div", "mail-tools");
  const searchInput = doc.createElement("input");
  searchInput.type = "search";
  searchInput.className = "mail-search";
  searchInput.placeholder = "Search email sweep...";
  searchInput.setAttribute("aria-label", "Search email sweep");
  searchInput.dataset.focusKey = "toolbar:search";

  const doneLabel = doc.createElement("label");
  doneLabel.className = "mail-toggle";
  const doneCheck = doc.createElement("input");
  doneCheck.type = "checkbox";
  doneCheck.dataset.focusKey = "toolbar:show-done";
  const doneText = el(doc, "span", "", "Show done");
  doneLabel.append(doneCheck, doneText);

  toolsEl.append(searchInput, doneLabel);
  toolbar.append(tabsEl, toolsEl);

  const statusLine = el(doc, "p", "mail-status-line");
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");

  const bodyHost = el(doc, "div", "mail-body");
  const footEl = el(doc, "p", "mail-foot");

  panel.append(toolbar, statusLine, bodyHost, footEl);
  root.append(header, kpiGrid, panel);

  // --- Dialog 1: Add / Edit item ---
  const itemDialog = doc.createElement("dialog");
  itemDialog.className = "mail-dialog";
  itemDialog.setAttribute("aria-labelledby", "mail-item-dlg-title");

  const itemForm = doc.createElement("form");
  itemForm.className = "mail-dialog-form";
  itemForm.noValidate = true;

  const itemDlgTitle = el(doc, "h2", "mail-dialog-title", "Add email sweep item");
  itemDlgTitle.id = "mail-item-dlg-title";

  const itemGrid = el(doc, "div", "mail-form-grid");

  /**
   * @param {string} id
   * @param {string} labelText
   * @param {HTMLElement} control
   * @param {boolean} [full]
   * @returns {{ wrap: HTMLElement; label: HTMLLabelElement }}
   */
  function makeField(id, labelText, control, full = false) {
    const wrap = el(doc, "div", full ? "mail-field full" : "mail-field");
    const label = doc.createElement("label");
    label.htmlFor = id;
    label.textContent = labelText;
    control.id = id;
    wrap.append(label, control);
    return { wrap, label };
  }

  const kindSelect = doc.createElement("select");
  /** @type {readonly [MailItemKind, string][]} */
  const kindOptions = [
    ["action", "Needs action"],
    ["reply", "Reply"],
    ["confirmation", "Application confirmation"],
    ["outreach", "Recruiter outreach"],
    ["gig", "Gig platform"],
  ];
  for (const [val, text] of kindOptions) {
    const opt = doc.createElement("option");
    opt.value = val;
    opt.textContent = text;
    kindSelect.append(opt);
  }
  const kindField = makeField("mail-f-kind", "Section", kindSelect);

  const dateInput = doc.createElement("input");
  dateInput.type = "date";
  const dateField = makeField("mail-f-date", "Due date", dateInput);

  const whoInput = doc.createElement("input");
  whoInput.type = "text";
  whoInput.maxLength = 140;
  const whoField = makeField("mail-f-who", "Who", whoInput);

  const appNumInput = doc.createElement("input");
  appNumInput.type = "number";
  appNumInput.min = "1";
  appNumInput.step = "1";
  appNumInput.placeholder = "Optional #";
  const appNumField = makeField("mail-f-appnum", "Application #", appNumInput);

  const replyKindSelect = doc.createElement("select");
  /** @type {readonly [string, string][]} */
  const replyKindOptions = [
    ["interview", "Interview"],
    ["recruiter", "Recruiter"],
    ["rejection", "Rejected"],
    ["other", "Reply"],
  ];
  for (const [val, text] of replyKindOptions) {
    const opt = doc.createElement("option");
    opt.value = val;
    opt.textContent = text;
    replyKindSelect.append(opt);
  }
  const replyKindField = makeField("mail-f-replykind", "Result", replyKindSelect);

  const confirmStateSelect = doc.createElement("select");
  /** @type {readonly [string, string][]} */
  const confirmStateOptions = [
    ["ok", "Found"],
    ["gap", "Not found"],
  ];
  for (const [val, text] of confirmStateOptions) {
    const opt = doc.createElement("option");
    opt.value = val;
    opt.textContent = text;
    confirmStateSelect.append(opt);
  }
  const confirmStateField = makeField(
    "mail-f-confirmstate",
    "Confirmation status",
    confirmStateSelect,
  );

  const outreachStateSelect = doc.createElement("select");
  /** @type {readonly [string, string][]} */
  const outreachStateOptions = [
    ["awaiting_you", "Waiting on you"],
    ["replied", "You replied"],
    ["you_sent", "You wrote first"],
    ["none", "No reply seen"],
  ];
  for (const [val, text] of outreachStateOptions) {
    const opt = doc.createElement("option");
    opt.value = val;
    opt.textContent = text;
    outreachStateSelect.append(opt);
  }
  const outreachStateField = makeField("mail-f-outreachstate", "Status", outreachStateSelect);

  const firmInput = doc.createElement("input");
  firmInput.type = "text";
  firmInput.maxLength = 140;
  const firmField = makeField("mail-f-firm", "Firm", firmInput);

  const roleInput = doc.createElement("input");
  roleInput.type = "text";
  roleInput.maxLength = 180;
  const roleField = makeField("mail-f-role", "Role", roleInput);

  const channelInput = doc.createElement("input");
  channelInput.type = "text";
  channelInput.maxLength = 60;
  channelInput.placeholder = "Email, LinkedIn, Phone";
  const channelField = makeField("mail-f-channel", "Via", channelInput);

  const titleInput = doc.createElement("input");
  titleInput.type = "text";
  titleInput.maxLength = 400;
  const titleField = makeField("mail-f-title", "What to do", titleInput, true);

  const detailInput = doc.createElement("textarea");
  detailInput.maxLength = 2000;
  const detailField = makeField("mail-f-detail", "Details", detailInput, true);

  itemGrid.append(
    kindField.wrap,
    dateField.wrap,
    whoField.wrap,
    appNumField.wrap,
    replyKindField.wrap,
    confirmStateField.wrap,
    outreachStateField.wrap,
    firmField.wrap,
    roleField.wrap,
    channelField.wrap,
    titleField.wrap,
    detailField.wrap,
  );

  const itemError = el(doc, "p", "mail-form-error");
  itemError.setAttribute("role", "alert");

  const itemDlgActions = el(doc, "div", "mail-dialog-actions");
  const itemCancelBtn = createButton(doc, "Cancel", "mail-btn");
  const itemSaveBtn = doc.createElement("button");
  itemSaveBtn.type = "submit";
  itemSaveBtn.className = "mail-btn primary";
  itemSaveBtn.textContent = "Save item";
  itemDlgActions.append(itemCancelBtn, itemSaveBtn);

  itemForm.append(itemDlgTitle, itemGrid, itemError, itemDlgActions);
  itemDialog.append(itemForm);

  // --- Dialog 2: Log sweep metadata ---
  const metaDialog = doc.createElement("dialog");
  metaDialog.className = "mail-dialog";
  metaDialog.setAttribute("aria-labelledby", "mail-meta-dlg-title");

  const metaForm = doc.createElement("form");
  metaForm.className = "mail-dialog-form";
  metaForm.noValidate = true;

  const metaDlgTitle = el(doc, "h2", "mail-dialog-title", "Log email sweep");
  metaDlgTitle.id = "mail-meta-dlg-title";
  const metaDlgDesc = el(
    doc,
    "p",
    "mail-dialog-desc",
    "Record when you last swept your inbox and optional mailbox label counts.",
  );

  const metaGrid = el(doc, "div", "mail-form-grid");
  const scannedInput = doc.createElement("input");
  scannedInput.type = "date";
  const scannedField = makeField("mail-m-scanned", "Last sweep date", scannedInput, true);

  const labelsInput = doc.createElement("input");
  labelsInput.type = "text";
  labelsInput.placeholder = "Action: 3, Replies: 4, Confirmations: 5";
  const labelsField = makeField("mail-m-labels", "Mailbox labels (optional)", labelsInput, true);
  labelsField.wrap.append(el(doc, "p", "mail-field-hint", "Comma-separated Name: count pairs."));

  const metaNotesInput = doc.createElement("textarea");
  metaNotesInput.maxLength = 1000;
  metaNotesInput.placeholder = "Optional notes about this sweep...";
  const metaNotesField = makeField("mail-m-notes", "Notes (optional)", metaNotesInput, true);

  metaGrid.append(scannedField.wrap, labelsField.wrap, metaNotesField.wrap);

  const metaError = el(doc, "p", "mail-form-error");
  metaError.setAttribute("role", "alert");

  const metaDlgActions = el(doc, "div", "mail-dialog-actions");
  const metaCancelBtn = createButton(doc, "Cancel", "mail-btn");
  const metaSaveBtn = doc.createElement("button");
  metaSaveBtn.type = "submit";
  metaSaveBtn.className = "mail-btn primary";
  metaSaveBtn.textContent = "Save sweep";
  metaDlgActions.append(metaCancelBtn, metaSaveBtn);

  metaForm.append(metaDlgTitle, metaDlgDesc, metaGrid, metaError, metaDlgActions);
  metaDialog.append(metaForm);

  // --- Dialog 3: Confirm delete ---
  const deleteDialog = doc.createElement("dialog");
  deleteDialog.className = "mail-dialog";
  deleteDialog.setAttribute("aria-labelledby", "mail-del-dlg-title");

  const deleteForm = doc.createElement("form");
  deleteForm.className = "mail-dialog-form";
  const deleteTitle = el(doc, "h2", "mail-dialog-title", "Delete email sweep item");
  deleteTitle.id = "mail-del-dlg-title";
  const deleteDesc = el(doc, "p", "mail-dialog-desc", "");
  const deleteError = el(doc, "p", "mail-form-error");
  deleteError.setAttribute("role", "alert");
  const deleteActions = el(doc, "div", "mail-dialog-actions");
  const deleteCancelBtn = createButton(doc, "Cancel", "mail-btn");
  const deleteConfirmBtn = doc.createElement("button");
  deleteConfirmBtn.type = "submit";
  deleteConfirmBtn.className = "mail-btn danger";
  deleteConfirmBtn.textContent = "Delete";
  deleteActions.append(deleteCancelBtn, deleteConfirmBtn);
  deleteForm.append(deleteTitle, deleteDesc, deleteError, deleteActions);
  deleteDialog.append(deleteForm);

  root.append(itemDialog, metaDialog, deleteDialog);

  /** @type {MailItem | null} */
  let editingItem = null;
  /** @type {MailItem | null} */
  let deletingItem = null;
  let metaEditingVersion = 1;
  let dialogSessionId = 0;
  let itemSaving = false;
  let metaSaving = false;
  let deleteSaving = false;
  /** @type {string[]} */
  let deleteFallbackKeys = ["header:add"];
  /** @type {readonly string[]} */
  let pendingFocusFallbacks = [];

  /**
   * @param {string} message
   * @param {"info" | "error"} [tone]
   */
  function announce(message, tone = "info") {
    statusLine.textContent = message;
    if (tone === "error") {
      statusLine.dataset.tone = "error";
    } else {
      delete statusLine.dataset.tone;
    }
  }

  /** @param {MailItemKind} kind */
  function syncItemFormVisibility(kind) {
    const isAction = kind === "action";
    const isReply = kind === "reply";
    const isConfirm = kind === "confirmation";
    const isOutreach = kind === "outreach";
    const isGig = kind === "gig";

    dateField.wrap.hidden = isGig;
    dateField.label.textContent = isAction
      ? "Due date (optional)"
      : isOutreach
        ? "Last contact date"
        : "Date";

    whoField.wrap.hidden = false;
    whoField.label.textContent = isAction
      ? "Who"
      : isReply
        ? "Company"
        : isConfirm
          ? "Sender (optional)"
          : isOutreach
            ? "Recruiter"
            : "Platform";

    appNumField.wrap.hidden = isOutreach || isGig;
    appNumField.label.textContent = isConfirm ? "Application #" : "Application # (optional)";
    appNumInput.placeholder = isConfirm ? "Required #" : "Optional #";

    replyKindField.wrap.hidden = !isReply;
    confirmStateField.wrap.hidden = !isConfirm;
    outreachStateField.wrap.hidden = !isOutreach;
    firmField.wrap.hidden = !isOutreach;
    roleField.wrap.hidden = !isOutreach;
    channelField.wrap.hidden = !isOutreach;

    titleField.wrap.hidden = isConfirm || isOutreach;
    titleField.label.textContent = isAction ? "What to do" : isReply ? "What they said" : "Note";

    detailField.wrap.hidden = isGig;
    detailField.label.textContent = isReply
      ? "Next step"
      : isConfirm
        ? "Confirmation note"
        : "Details";
  }

  kindSelect.addEventListener("change", () => {
    syncItemFormVisibility(/** @type {MailItemKind} */ (kindSelect.value));
  });

  /**
   * @param {HTMLElement | null} trigger
   * @param {{ item?: MailItem | null; defaultKind?: MailItemKind; defaultAppNum?: number | null; defaultConfirmState?: "ok" | "gap" }} [opts]
   */
  function openItemDialog(trigger, opts = {}) {
    dialogSessionId += 1;
    returnFocusEl = trigger;
    editingItem = opts.item ?? null;
    itemError.textContent = "";
    itemSaving = false;
    itemSaveBtn.disabled = false;

    const kind =
      editingItem?.kind ??
      opts.defaultKind ??
      (activeTab === "replies"
        ? "reply"
        : activeTab === "confirm"
          ? "confirmation"
          : activeTab === "outreach"
            ? "outreach"
            : activeTab === "gig"
              ? "gig"
              : "action");

    itemDlgTitle.textContent = editingItem ? "Edit email sweep item" : "Add email sweep item";
    itemSaveBtn.textContent = editingItem ? "Save changes" : "Add item";
    kindSelect.value = kind;
    dateInput.value = editingItem?.eventDate ?? "";
    whoInput.value = editingItem?.who ?? "";
    appNumInput.value =
      editingItem?.appNum != null
        ? String(editingItem.appNum)
        : opts.defaultAppNum != null
          ? String(opts.defaultAppNum)
          : "";
    replyKindSelect.value = editingItem?.replyKind || "interview";
    confirmStateSelect.value = editingItem?.confirmState || opts.defaultConfirmState || "ok";
    outreachStateSelect.value = editingItem?.outreachState || "awaiting_you";
    firmInput.value = editingItem?.firm ?? "";
    roleInput.value = editingItem?.role ?? "";
    channelInput.value = editingItem?.channel ?? "";
    titleInput.value = editingItem?.title ?? "";
    detailInput.value = editingItem?.detail ?? "";

    syncItemFormVisibility(kind);
    if (!itemDialog.open) itemDialog.showModal();
    whoInput.focus();
  }

  /** @param {HTMLElement | null} trigger */
  function openMetaDialog(trigger) {
    if (!payload) return;
    dialogSessionId += 1;
    metaEditingVersion = payload.meta.version;
    returnFocusEl = trigger;
    metaError.textContent = "";
    metaSaving = false;
    metaSaveBtn.disabled = false;
    scannedInput.value = payload.meta.scannedAt
      ? payload.meta.scannedAt.slice(0, 10)
      : payload.today;
    labelsInput.value = serializeLabelsText(payload.meta.labels);
    metaNotesInput.value = payload.meta.notes;
    if (!metaDialog.open) metaDialog.showModal();
    scannedInput.focus();
  }

  /**
   * @param {HTMLElement | null} trigger
   * @param {MailItem} item
   */
  function openDeleteDialog(trigger, item) {
    dialogSessionId += 1;
    returnFocusEl = trigger;
    deletingItem = item;
    // Record neighboring rows now, while the row is still on the page. A live
    // refresh could remove it before the delete response arrives.
    deleteFallbackKeys = neighborFocusKeysAfterDelete(trigger, item.id);
    deleteError.textContent = "";
    deleteSaving = false;
    deleteConfirmBtn.disabled = false;
    const label = item.who || (item.appNum ? `Application #${item.appNum}` : item.id);
    deleteDesc.textContent = `Remove "${label}" from your email sweep log? This cannot be undone.`;
    if (!deleteDialog.open) deleteDialog.showModal();
    deleteCancelBtn.focus();
  }

  /**
   * Focus keys to try after a delete removes the row that held the Delete button:
   * the next row's Delete button, then the previous row's, then + Add. This keeps
   * keyboard focus near the deleted row instead of jumping up to Search.
   * @param {HTMLElement | null} trigger
   * @param {string} itemId
   * @returns {string[]}
   */
  function neighborFocusKeysAfterDelete(trigger, itemId) {
    /** @type {string[]} */
    const keys = [];
    const row = trigger?.closest("tr, li") ?? null;
    if (row) {
      // A Delete button for the same record (the twin row of a shared tracker
      // number) disappears in the same delete, so skip it.
      /** @param {Element} candidate */
      const survivingDeleteKey = (candidate) => {
        const btn = candidate.querySelector('[data-focus-key^="del:"]');
        const key = btn instanceof HTMLElement ? btn.dataset.focusKey : undefined;
        if (!key || key === `del:${itemId}` || key.startsWith(`del:${itemId}:`)) return undefined;
        return key;
      };
      let sibling = row.nextElementSibling;
      while (sibling) {
        const key = survivingDeleteKey(sibling);
        if (key) {
          keys.push(key);
          break;
        }
        sibling = sibling.nextElementSibling;
      }
      if (keys.length === 0) {
        sibling = row.previousElementSibling;
        while (sibling) {
          const key = survivingDeleteKey(sibling);
          if (key) {
            keys.push(key);
            break;
          }
          sibling = sibling.previousElementSibling;
        }
      }
    }
    keys.push("header:add");
    return keys;
  }

  function restoreTriggerFocus() {
    dialogSessionId += 1;
    if (!alive) return;
    const target = returnFocusEl;
    returnFocusEl = null;
    if (target && target.isConnected) {
      target.focus({ preventScroll: true });
      return;
    }
    const key = target?.dataset.focusKey;
    if (key) {
      const replacement = root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
      if (replacement instanceof HTMLElement) {
        replacement.focus({ preventScroll: true });
        return;
      }
    }
    addBtn.focus({ preventScroll: true });
  }

  for (const dlg of [itemDialog, metaDialog, deleteDialog]) {
    dlg.addEventListener("close", () => {
      // After a successful delete the row is gone. If a live refresh already
      // removed it before the response, go straight to a recorded neighbor
      // instead of + Add at the top of the page.
      if (
        dlg === deleteDialog &&
        deletingItem === null &&
        returnFocusEl &&
        !returnFocusEl.isConnected
      ) {
        dialogSessionId += 1;
        returnFocusEl = null;
        for (const key of deleteFallbackKeys) {
          const match = root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
          if (match instanceof HTMLElement && !match.hidden) {
            match.focus({ preventScroll: true });
            break;
          }
        }
        return;
      }
      restoreTriggerFocus();
    });
    dlg.addEventListener("click", (event) => {
      if (isBackdropClick(dlg, event)) dlg.close();
    });
  }

  itemCancelBtn.addEventListener("click", () => itemDialog.close());
  metaCancelBtn.addEventListener("click", () => metaDialog.close());
  deleteCancelBtn.addEventListener("click", () => deleteDialog.close());

  addBtn.addEventListener("click", () => openItemDialog(addBtn));
  logSweepBtn.addEventListener("click", () => openMetaDialog(logSweepBtn));

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderBodyOnly();
  });

  doneCheck.addEventListener("change", () => {
    showDone = doneCheck.checked;
    renderBodyOnly();
  });

  itemForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (itemSaving) return;

    const kind = /** @type {MailItemKind} */ (kindSelect.value);
    const body = {
      kind,
      eventDate: dateInput.value.trim() || null,
      who: whoInput.value.trim(),
      appNum: appNumInput.value.trim() ? Number(appNumInput.value.trim()) : null,
      firm: firmInput.value.trim(),
      role: roleInput.value.trim(),
      channel: channelInput.value.trim(),
      title: titleInput.value.trim(),
      detail: detailInput.value.trim(),
      replyKind: kind === "reply" ? replyKindSelect.value : "",
      outreachState: kind === "outreach" ? outreachStateSelect.value : "",
      confirmState: kind === "confirmation" ? confirmStateSelect.value : "",
      done: editingItem ? editingItem.done : false,
    };

    const session = dialogSessionId;
    itemError.textContent = "";
    itemSaving = true;
    itemSaveBtn.disabled = true;

    try {
      const method = editingItem ? "PATCH" : "POST";
      const reqBody = editingItem
        ? { ...body, id: editingItem.id, expectedVersion: editingItem.version }
        : body;
      const res = await fetch("/api/mail", {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify(reqBody),
      });
      if (!alive || session !== dialogSessionId) return;
      if (!res.ok) {
        itemError.textContent = await readErrorMessage(res);
        itemSaving = false;
        itemSaveBtn.disabled = false;
        return;
      }
      const savedKind = kind;
      const wasEdit = editingItem !== null;
      editingItem = null;
      itemDialog.close();
      announce(wasEdit ? "Email sweep item updated." : "Email sweep item added.");
      // Switch to the tab matching the newly created item if needed.
      if (!wasEdit) {
        const targetTab =
          savedKind === "reply"
            ? "replies"
            : savedKind === "confirmation"
              ? "confirm"
              : savedKind === "outreach"
                ? "outreach"
                : savedKind === "gig"
                  ? "gig"
                  : "action";
        if (targetTab !== activeTab) {
          selectTab(targetTab);
        }
      }
      await loadData();
    } catch {
      if (!alive || session !== dialogSessionId) return;
      itemError.textContent = "Could not reach the local server. Try again.";
      itemSaving = false;
      itemSaveBtn.disabled = false;
    }
  });

  metaForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (metaSaving || !payload) return;

    const parsedLabels = parseLabelsText(labelsInput.value);
    if (parsedLabels.error) {
      metaError.textContent = parsedLabels.error;
      return;
    }
    const limitError = labelLimitError(parsedLabels.labels);
    if (limitError) {
      metaError.textContent = limitError;
      return;
    }

    const session = dialogSessionId;
    metaError.textContent = "";
    metaSaving = true;
    metaSaveBtn.disabled = true;

    try {
      const res = await fetch("/api/mail/meta", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          expectedVersion: metaEditingVersion,
          scannedAt: scannedInput.value.trim() || null,
          labels: parsedLabels.labels,
          notes: metaNotesInput.value.trim(),
        }),
      });
      if (!alive || session !== dialogSessionId) return;
      if (!res.ok) {
        metaError.textContent = await readErrorMessage(res);
        metaSaving = false;
        metaSaveBtn.disabled = false;
        return;
      }
      metaDialog.close();
      announce("Email sweep timestamp saved.");
      await loadData();
    } catch {
      if (!alive || session !== dialogSessionId) return;
      metaError.textContent = "Could not reach the local server. Try again.";
      metaSaving = false;
      metaSaveBtn.disabled = false;
    }
  });

  deleteForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (deleteSaving || !deletingItem) return;

    const session = dialogSessionId;
    deleteError.textContent = "";
    deleteSaving = true;
    deleteConfirmBtn.disabled = true;

    try {
      const res = await fetch("/api/mail", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          id: deletingItem.id,
          expectedVersion: deletingItem.version,
        }),
      });
      if (!alive || session !== dialogSessionId) return;
      if (!res.ok) {
        deleteError.textContent = await readErrorMessage(res);
        deleteSaving = false;
        deleteConfirmBtn.disabled = false;
        return;
      }
      deletingItem = null;
      deleteDialog.close();
      pendingFocusFallbacks = deleteFallbackKeys;
      announce("Email sweep item deleted.");
      await loadData();
    } catch {
      if (!alive || session !== dialogSessionId) return;
      deleteError.textContent = "Could not reach the local server. Try again.";
      deleteSaving = false;
      deleteConfirmBtn.disabled = false;
    }
  });

  /**
   * @param {MailItem} item
   * @param {Record<string, unknown>} patch
   * @param {string} successMessage
   * @param {HTMLButtonElement} [triggerBtn]
   * @param {readonly string[]} [fallbackKeys]
   */
  async function runQuickTriage(item, patch, successMessage, triggerBtn, fallbackKeys = []) {
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await fetch("/api/mail", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          id: item.id,
          expectedVersion: item.version,
          ...patch,
        }),
      });
      if (!alive) return;
      if (!res.ok) {
        if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false;
        announce(await readErrorMessage(res), "error");
        return;
      }
      pendingFocusFallbacks = fallbackKeys;
      announce(successMessage);
      await loadData();
    } catch {
      if (!alive) return;
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false;
      announce("Could not reach the local server. Try again.", "error");
    }
  }

  /**
   * @param {ConfirmationRow} row
   * @param {"ok" | "gap"} nextState
   * @param {HTMLButtonElement} [triggerBtn]
   */
  async function setConfirmationState(row, nextState, triggerBtn) {
    if (!payload) return;
    const fallbacks = [
      nextState === "ok" ? `confirm-gap:${row.appNum}` : `confirm-ok:${row.appNum}`,
      "toolbar:search",
    ];
    if (row.item) {
      const generatedOk = "Confirmed during email sweep.";
      const generatedGap = "No confirmation email found during sweep.";
      const patch =
        row.item.detail === generatedOk || row.item.detail === generatedGap
          ? { confirmState: nextState, detail: nextState === "ok" ? generatedOk : generatedGap }
          : { confirmState: nextState };
      await runQuickTriage(
        row.item,
        patch,
        nextState === "ok"
          ? `Marked application #${row.appNum} as confirmed.`
          : `Marked application #${row.appNum} as missing confirmation.`,
        triggerBtn,
        fallbacks,
      );
      return;
    }
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await fetch("/api/mail", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          kind: "confirmation",
          appNum: row.appNum,
          eventDate: payload.today,
          who: "",
          confirmState: nextState,
          detail:
            nextState === "ok"
              ? "Confirmed during email sweep."
              : "No confirmation email found during sweep.",
        }),
      });
      if (!alive) return;
      if (!res.ok) {
        if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false;
        announce(await readErrorMessage(res), "error");
        return;
      }
      pendingFocusFallbacks = fallbacks;
      announce(
        nextState === "ok"
          ? `Marked application #${row.appNum} as confirmed.`
          : `Marked application #${row.appNum} as missing confirmation.`,
      );
      await loadData();
    } catch {
      if (!alive) return;
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false;
      announce("Could not reach the local server. Try again.", "error");
    }
  }

  /** @param {MailTabId} nextTab */
  function selectTab(nextTab) {
    if (!isValidMailTab(nextTab)) return;
    const focusKey = captureFocusKey();
    activeTab = nextTab;
    const targetHash = hashForMailTab(nextTab);
    if (options.onNavigateHash && window.location.hash !== targetHash) {
      options.onNavigateHash(targetHash);
    }
    renderTabs();
    renderBodyOnly(false);
    restoreFocusKey(focusKey ?? `tab:${nextTab}`);
  }

  /** @returns {string | null} */
  function captureFocusKey() {
    const active = doc.activeElement;
    if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
    if (itemDialog.open || metaDialog.open || deleteDialog.open) return null;
    return active.dataset.focusKey ?? null;
  }

  /**
   * @param {string | null} focusKey
   * @param {readonly string[]} [fallbacks]
   */
  function restoreFocusKey(focusKey, fallbacks = []) {
    if (!alive) return;
    if (itemDialog.open || metaDialog.open || deleteDialog.open) return;
    const active = doc.activeElement;
    if (active && active !== doc.body && !root.contains(active)) return;
    const candidates = focusKey ? [focusKey, ...fallbacks] : [...fallbacks];
    for (const key of candidates) {
      const match = root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
      if (match instanceof HTMLElement && !match.hidden) {
        match.focus({ preventScroll: true });
        return;
      }
    }
  }

  function renderHeader() {
    if (loading && !payload) {
      subtitleEl.textContent = "Loading email sweep log...";
      return;
    }
    if (loadError && !payload) {
      subtitleEl.textContent = "Could not load the email sweep log.";
      return;
    }
    if (payload?.meta.scannedAt) {
      subtitleEl.textContent = `Last email sweep ${shortDate(payload.meta.scannedAt)}. Track action items, replies, application confirmations, recruiter outreach, and gig platforms.`;
    } else {
      subtitleEl.textContent = "No email sweep logged yet. Log a sweep or add an email item below.";
    }
  }

  function renderKpis() {
    kpiGrid.replaceChildren();
    if (!payload) return;
    const s = payload.summary;
    const tiles = [
      {
        value: String(s.needsAction),
        label: "Needs action",
        sub: s.overdueAction > 0 ? `${s.overdueAction} past due` : "things waiting on you",
        tone: "review",
      },
      {
        value: String(s.recruitersWaiting),
        label: "Recruiters waiting",
        sub: `of ${s.recruitersTotal} who reached out`,
        tone: "neutral",
      },
      {
        value: `${s.confirmedOk}/${s.confirmedTotal}`,
        label: "Confirmed by email",
        sub: "applications with a confirmation",
        tone: "interview",
      },
      {
        value: String(s.confirmationGaps),
        label: "No confirmation found",
        sub:
          s.confirmationUnscanned > 0
            ? `${s.confirmationUnscanned} more not scanned yet`
            : "all applications checked",
        tone: s.confirmationGaps > 0 ? "warn" : "neutral",
      },
    ];

    for (const tile of tiles) {
      const card = el(doc, "article", "mail-kpi");
      card.dataset.tone = tile.tone;
      card.append(
        el(doc, "p", "mail-kpi-value", tile.value),
        el(doc, "p", "mail-kpi-label", tile.label),
        el(doc, "p", "mail-kpi-sub", tile.sub),
      );
      kpiGrid.append(card);
    }
  }

  function renderTabs() {
    tabsEl.replaceChildren();
    const s = payload?.summary;
    const confirmRows = payload ? buildConfirmationRows(payload.items, payload.applications) : [];
    /** @type {Record<MailTabId, number>} */
    const counts = {
      action: s ? s.needsAction : 0,
      replies: s ? s.repliesTotal : 0,
      confirm: confirmRows.length,
      outreach: s ? s.recruitersTotal : 0,
      gig: s ? s.gigTotal : 0,
    };

    for (const tab of MAIL_TABS) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "mail-tab";
      btn.dataset.mailTab = tab;
      btn.dataset.focusKey = `tab:${tab}`;
      btn.setAttribute("aria-pressed", String(activeTab === tab));
      btn.append(
        doc.createTextNode(`${MAIL_TAB_LABELS[tab]} `),
        el(doc, "span", "mail-tab-count", String(counts[tab])),
      );
      btn.addEventListener("click", () => selectTab(tab));
      tabsEl.append(btn);
    }

    doneLabel.hidden = activeTab !== "action";
  }

  /**
   * @param {readonly string[]} headers
   * @param {readonly HTMLTableRowElement[]} rows
   * @param {string} emptyText
   * @returns {HTMLElement}
   */
  function buildTable(headers, rows, emptyText) {
    if (rows.length === 0) {
      return el(doc, "p", "mail-empty", emptyText);
    }
    const wrap = el(doc, "div", "mail-table-wrap");
    const table = doc.createElement("table");
    table.className = "mail-table";

    const thead = doc.createElement("thead");
    const headTr = doc.createElement("tr");
    for (const heading of headers) {
      const th = doc.createElement("th");
      th.scope = "col";
      th.textContent = heading;
      headTr.append(th);
    }
    thead.append(headTr);

    const tbody = doc.createElement("tbody");
    for (const tr of rows) {
      if (!tr.classList.contains("mail-group")) {
        const cells = Array.from(tr.cells);
        for (let i = 0; i < cells.length; i += 1) {
          const td = cells[i];
          const label = headers[i];
          if (td && label) td.setAttribute("data-label", label);
        }
      }
      tbody.append(tr);
    }

    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  /**
   * @param {Map<number, MailAppRef>} appByNum
   * @param {number | null} appNum
   * @returns {HTMLElement | null}
   */
  /**
   * @param {Map<number, MailAppRef>} appByNum
   * @param {number | null} appNum
   * @param {string} rowId
   * @returns {HTMLElement | null}
   */
  function buildAppLink(appByNum, appNum, rowId) {
    if (appNum === null) return null;
    const app = appByNum.get(appNum);
    if (!app) {
      return el(doc, "span", "mail-app-link", `#${appNum}`);
    }
    const link = doc.createElement("a");
    link.className = "mail-app-link";
    link.href = hashForApplication(app.id);
    link.textContent = `#${app.num}`;
    link.title = `Open application #${app.num}: ${app.company}`;
    link.dataset.focusKey = `app-link:${rowId}`;
    return link;
  }

  /**
   * @param {string} id
   * @param {string} text
   * @returns {HTMLElement}
   */
  function buildDetailCell(id, text) {
    const td = doc.createElement("td");
    td.className = "mail-todo";
    if (text.length <= 160) {
      td.textContent = text;
      return td;
    }
    const isOpen = expandedDetails.has(id);
    const body = el(doc, "div", isOpen ? "mail-clamp open" : "mail-clamp", text);
    const toggle = createButton(
      doc,
      isOpen ? "Show less" : "Show more",
      "mail-link-btn",
      `clamp:${id}`,
    );
    toggle.setAttribute("aria-expanded", String(isOpen));
    toggle.addEventListener("click", () => {
      const next = !expandedDetails.has(id);
      if (next) expandedDetails.add(id);
      else expandedDetails.delete(id);
      body.classList.toggle("open", next);
      toggle.textContent = next ? "Show less" : "Show more";
      toggle.setAttribute("aria-expanded", String(next));
    });
    td.append(body, toggle);
    return td;
  }

  /** @param {boolean} [manageFocus] */
  function renderBodyOnly(manageFocus = true) {
    const focusKey = manageFocus ? captureFocusKey() : null;
    bodyHost.replaceChildren();

    if (loading && !payload) {
      bodyHost.append(el(doc, "p", "mail-empty", "Loading email sweep log..."));
      return;
    }
    if (loadError && !payload) {
      bodyHost.append(el(doc, "p", "mail-empty", loadError));
      return;
    }
    if (!payload) return;

    /** @type {Map<number, MailAppRef>} */
    const appByNum = new Map();
    for (const app of payload.applications) {
      appByNum.set(app.num, app);
    }

    if (activeTab === "action") {
      const sorted = sortMailActions(payload.items, payload.today, showDone);
      const filtered = filterMailList(sorted, searchQuery, (a) => [
        a.who,
        a.title,
        a.detail,
        a.eventDate,
        a.appNum,
      ]);
      /** @type {HTMLTableRowElement[]} */
      const rows = [];
      let currentGroup = "";

      for (let idx = 0; idx < filtered.length; idx += 1) {
        const item = filtered[idx];
        if (!item) continue;
        const group = actionGroup(item, payload.today);
        if (group.label !== currentGroup) {
          currentGroup = group.label;
          const grpTr = doc.createElement("tr");
          grpTr.className = "mail-group";
          const grpTd = doc.createElement("td");
          grpTd.colSpan = 5;
          grpTd.textContent = currentGroup;
          grpTr.append(grpTd);
          rows.push(grpTr);
        }

        const tr = doc.createElement("tr");
        tr.className = item.done ? "mail-row mail-row-done" : "mail-row";

        const dueTd = doc.createElement("td");
        if (item.done) {
          dueTd.append(createChip(doc, "Done", "ok"));
        } else if (!item.eventDate) {
          dueTd.append(createChip(doc, "Open", "ghost"));
        } else if (item.eventDate < payload.today) {
          dueTd.append(createChip(doc, shortDate(item.eventDate), "warn"));
        } else {
          dueTd.append(
            createChip(
              doc,
              relativeDay(item.eventDate, payload.today),
              item.eventDate === payload.today ? "warn" : "acc",
            ),
          );
        }

        const whoTd = doc.createElement("td");
        whoTd.className = "mail-co";
        whoTd.textContent = item.who;
        const link = buildAppLink(appByNum, item.appNum, item.id);
        if (link) whoTd.append(link);

        const whatTd = doc.createElement("td");
        whatTd.className = "mail-todo";
        whatTd.textContent = item.title;

        const detailTd = buildDetailCell(item.id, item.detail);

        const actTd = doc.createElement("td");
        const actWrap = el(doc, "div", "mail-row-actions");
        const doneBtn = createButton(
          doc,
          item.done ? "Reopen" : "Done",
          "mail-btn sm",
          `triage:${item.id}`,
        );
        doneBtn.addEventListener("click", () => {
          const neighbor = filtered[idx + 1] ?? filtered[idx - 1];
          const fallbacks = neighbor
            ? [`triage:${neighbor.id}`, "toolbar:search"]
            : ["toolbar:search"];
          void runQuickTriage(
            item,
            { done: !item.done },
            item.done ? "Action item reopened." : "Action item marked done.",
            doneBtn,
            fallbacks,
          );
        });
        const editBtn = createButton(doc, "Edit", "mail-btn sm", `edit:${item.id}`);
        editBtn.addEventListener("click", () => openItemDialog(editBtn, { item }));
        const delBtn = createButton(doc, "Delete", "mail-btn sm danger", `del:${item.id}`);
        delBtn.addEventListener("click", () => openDeleteDialog(delBtn, item));
        actWrap.append(doneBtn, editBtn, delBtn);
        actTd.append(actWrap);

        tr.append(dueTd, whoTd, whatTd, detailTd, actTd);
        rows.push(tr);
      }

      bodyHost.append(
        buildTable(
          ["Due", "Who", "What to do", "Details", "Actions"],
          rows,
          searchQuery.trim()
            ? "No action items match your search."
            : "Nothing is waiting on you in email.",
        ),
      );
    } else if (activeTab === "replies") {
      const sorted = sortMailReplies(payload.items);
      const filtered = filterMailList(sorted, searchQuery, (x) => [
        x.who,
        x.title,
        x.detail,
        x.replyKind,
        x.eventDate,
        x.appNum,
      ]);

      const rows = filtered.map((item) => {
        const tr = doc.createElement("tr");
        tr.className = "mail-row";

        const dateTd = doc.createElement("td");
        dateTd.textContent = shortDate(item.eventDate);

        const kindTd = doc.createElement("td");
        const meta = MAIL_REPLY_META[item.replyKind || "other"] ?? MAIL_REPLY_META.other;
        kindTd.append(createChip(doc, meta.label, meta.tone));

        const coTd = doc.createElement("td");
        coTd.className = "mail-co";
        coTd.textContent = item.who;
        const link = buildAppLink(appByNum, item.appNum, item.id);
        if (link) coTd.append(link);

        const saidTd = doc.createElement("td");
        saidTd.className = "mail-todo";
        saidTd.textContent = item.title;

        const nextTd = buildDetailCell(item.id, item.detail);

        const actTd = doc.createElement("td");
        const actWrap = el(doc, "div", "mail-row-actions");
        const editBtn = createButton(doc, "Edit", "mail-btn sm", `edit:${item.id}`);
        editBtn.addEventListener("click", () => openItemDialog(editBtn, { item }));
        const delBtn = createButton(doc, "Delete", "mail-btn sm danger", `del:${item.id}`);
        delBtn.addEventListener("click", () => openDeleteDialog(delBtn, item));
        actWrap.append(editBtn, delBtn);
        actTd.append(actWrap);

        tr.append(dateTd, kindTd, coTd, saidTd, nextTd, actTd);
        return tr;
      });

      bodyHost.append(
        buildTable(
          ["Date", "Result", "Company", "What they said", "Next", "Actions"],
          rows,
          searchQuery.trim() ? "No replies match your search." : "No replies logged.",
        ),
      );
    } else if (activeTab === "confirm") {
      const confirmRows = buildConfirmationRows(payload.items, payload.applications);
      const filtered = filterMailList(confirmRows, searchQuery, (row) => [
        row.appNum,
        row.app?.company,
        row.app?.role,
        row.app?.statusLabel,
        row.detail,
        MAIL_CONFIRM_META[row.state].label,
      ]);

      const rows = filtered.map((row) => {
        const tr = doc.createElement("tr");
        tr.className = "mail-row";

        const numTd = doc.createElement("td");
        numTd.textContent = String(row.appNum);

        const coTd = doc.createElement("td");
        coTd.className = "mail-co";
        if (row.app) {
          const link = doc.createElement("a");
          link.className = "mail-app-link";
          link.href = hashForApplication(row.app.id);
          link.textContent = row.app.company;
          link.dataset.focusKey = `confirm-app:${row.app.num}`;
          coTd.append(link);
        } else {
          coTd.textContent = row.item?.who || `Application #${row.appNum}`;
        }

        const roleTd = doc.createElement("td");
        roleTd.className = "mail-todo";
        roleTd.textContent = row.app?.role ?? "";

        const statusTd = doc.createElement("td");
        statusTd.textContent = row.app?.statusLabel ?? "Logged";

        const confTd = doc.createElement("td");
        confTd.className = "mail-todo";
        const confWrap = el(doc, "div", "mail-confirm-cell");
        const meta = MAIL_CONFIRM_META[row.state];
        confWrap.append(createChip(doc, meta.label, meta.tone));
        if (row.detail) {
          confWrap.append(el(doc, "span", "", row.detail));
        }
        confTd.append(confWrap);

        const actTd = doc.createElement("td");
        const actWrap = el(doc, "div", "mail-row-actions");
        if (!row.duplicateNum && row.state !== "ok") {
          const okBtn = createButton(doc, "Mark found", "mail-btn sm", `confirm-ok:${row.appNum}`);
          okBtn.addEventListener("click", () => {
            void setConfirmationState(row, "ok", okBtn);
          });
          actWrap.append(okBtn);
        }
        if (!row.duplicateNum && row.state !== "gap") {
          const gapBtn = createButton(doc, "Mark gap", "mail-btn sm", `confirm-gap:${row.appNum}`);
          gapBtn.addEventListener("click", () => {
            void setConfirmationState(row, "gap", gapBtn);
          });
          actWrap.append(gapBtn);
        }
        if (row.item) {
          const existing = row.item;
          // Key by tracker number, company, and role rather than the application id,
          // because the id changes when a duplicate tracker number becomes unique.
          const rowKey = row.app
            ? `:${row.app.num}:${encodeURIComponent(row.app.company)}:${encodeURIComponent(row.app.role)}`
            : "";
          const editBtn = createButton(doc, "Edit", "mail-btn sm", `edit:${existing.id}${rowKey}`);
          editBtn.addEventListener("click", () => openItemDialog(editBtn, { item: existing }));
          const delBtn = createButton(
            doc,
            "Delete",
            "mail-btn sm danger",
            `del:${existing.id}${rowKey}`,
          );
          delBtn.addEventListener("click", () => openDeleteDialog(delBtn, existing));
          actWrap.append(editBtn, delBtn);
        }
        actTd.append(actWrap);

        tr.append(numTd, coTd, roleTd, statusTd, confTd, actTd);
        return tr;
      });

      bodyHost.append(
        buildTable(
          ["#", "Company", "Role", "Status", "Confirmation email", "Actions"],
          rows,
          searchQuery.trim()
            ? "No applications match your search."
            : "No tracked applications to confirm yet.",
        ),
      );
      bodyHost.append(
        el(
          doc,
          "p",
          "mail-note",
          "Not found means no matching email turned up in your inbox. That is not proof the application failed: some systems send nothing or use another address.",
        ),
      );
    } else if (activeTab === "outreach") {
      const sorted = sortMailOutreach(payload.items);
      const filtered = filterMailList(sorted, searchQuery, (o) => [
        o.who,
        o.firm,
        o.role,
        o.channel,
        o.outreachState,
        o.eventDate,
      ]);

      const rows = filtered.map((item) => {
        const tr = doc.createElement("tr");
        tr.className = "mail-row";

        const dateTd = doc.createElement("td");
        dateTd.textContent = shortDate(item.eventDate);

        const recTd = doc.createElement("td");
        recTd.className = "mail-co";
        recTd.textContent = item.who;

        const firmTd = doc.createElement("td");
        firmTd.className = "mail-todo";
        firmTd.textContent = item.firm;

        const roleTd = doc.createElement("td");
        roleTd.className = "mail-todo";
        roleTd.textContent = item.role;

        const viaTd = doc.createElement("td");
        viaTd.textContent = item.channel;

        const stateTd = doc.createElement("td");
        const stateKey = item.outreachState || "none";
        const meta = MAIL_OUTREACH_META[stateKey] ?? MAIL_OUTREACH_META.none;
        stateTd.append(createChip(doc, meta.label, meta.tone));

        const actTd = doc.createElement("td");
        const actWrap = el(doc, "div", "mail-row-actions");
        const nextState = stateKey === "replied" ? "awaiting_you" : "replied";
        const toggleBtn = createButton(
          doc,
          stateKey === "replied" ? "Mark waiting" : "Mark replied",
          "mail-btn sm",
          `outreach:${item.id}`,
        );
        toggleBtn.addEventListener("click", () => {
          void runQuickTriage(
            item,
            { outreachState: nextState },
            nextState === "replied"
              ? "Recruiter marked as replied."
              : "Recruiter marked as waiting on you.",
            toggleBtn,
            [`outreach:${item.id}`, "toolbar:search"],
          );
        });
        const editBtn = createButton(doc, "Edit", "mail-btn sm", `edit:${item.id}`);
        editBtn.addEventListener("click", () => openItemDialog(editBtn, { item }));
        const delBtn = createButton(doc, "Delete", "mail-btn sm danger", `del:${item.id}`);
        delBtn.addEventListener("click", () => openDeleteDialog(delBtn, item));
        actWrap.append(toggleBtn, editBtn, delBtn);
        actTd.append(actWrap);

        tr.append(dateTd, recTd, firmTd, roleTd, viaTd, stateTd, actTd);
        return tr;
      });

      bodyHost.append(
        buildTable(
          ["Last contact", "Recruiter", "Firm", "Role", "Via", "Status", "Actions"],
          rows,
          searchQuery.trim()
            ? "No recruiter outreach matches your search."
            : "No recruiter outreach logged.",
        ),
      );
      bodyHost.append(
        el(
          doc,
          "p",
          "mail-note",
          "No reply seen only means email shows no back-and-forth. A reply sent inside LinkedIn would not appear here.",
        ),
      );
    } else {
      const sorted = sortMailGig(payload.items);
      const filtered = filterMailList(sorted, searchQuery, (g) => [g.who, g.title, g.detail]);

      const rows = filtered.map((item) => {
        const tr = doc.createElement("tr");
        tr.className = "mail-row";

        const platTd = doc.createElement("td");
        platTd.className = "mail-co";
        platTd.textContent = item.who;

        const noteTd = buildDetailCell(item.id, item.title);

        const updTd = doc.createElement("td");
        updTd.textContent = shortDate(item.eventDate || item.updatedAt);

        const actTd = doc.createElement("td");
        const actWrap = el(doc, "div", "mail-row-actions");
        const editBtn = createButton(doc, "Edit", "mail-btn sm", `edit:${item.id}`);
        editBtn.addEventListener("click", () => openItemDialog(editBtn, { item }));
        const delBtn = createButton(doc, "Delete", "mail-btn sm danger", `del:${item.id}`);
        delBtn.addEventListener("click", () => openDeleteDialog(delBtn, item));
        actWrap.append(editBtn, delBtn);
        actTd.append(actWrap);

        tr.append(platTd, noteTd, updTd, actTd);
        return tr;
      });

      bodyHost.append(
        buildTable(
          ["Platform", "Note", "Updated", "Actions"],
          rows,
          searchQuery.trim()
            ? "No gig platform entries match your search."
            : "No gig-platform mail logged.",
        ),
      );
    }

    footEl.textContent = formatLabelsFooter(payload.meta.labels);
    if (manageFocus) {
      const fallbacks = pendingFocusFallbacks;
      pendingFocusFallbacks = [];
      restoreFocusKey(focusKey, fallbacks);
    }
  }

  function renderAll() {
    const focusKey = captureFocusKey();
    const fallbacks = pendingFocusFallbacks;
    pendingFocusFallbacks = [];
    renderHeader();
    renderKpis();
    renderTabs();
    renderBodyOnly(false);
    restoreFocusKey(focusKey, fallbacks);
  }

  async function loadData() {
    const seq = ++requestSeq;
    if (inflightFetch) inflightFetch.abort();
    const ac = new AbortController();
    inflightFetch = ac;

    try {
      const res = await fetch("/api/mail", { signal: ac.signal });
      if (!alive || seq !== requestSeq) return;
      if (!res.ok) {
        loadError = await readErrorMessage(res);
        loading = false;
        renderAll();
        return;
      }
      payload = /** @type {MailPayload} */ (await res.json());
      loadError = "";
      loading = false;
      renderAll();
    } catch (error) {
      if (!alive || seq !== requestSeq) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      loadError = "Could not load the email sweep log from the local server.";
      loading = false;
      renderAll();
    }
  }

  renderAll();
  void loadData();

  return {
    element: root,
    onRoute(tab) {
      const next = isValidMailTab(tab) ? tab : DEFAULT_MAIL_TAB;
      if (next !== activeTab) {
        activeTab = next;
        renderTabs();
        renderBodyOnly();
      }
    },
    onRefresh() {
      void loadData();
    },
    destroy() {
      alive = false;
      if (inflightFetch) {
        inflightFetch.abort();
        inflightFetch = null;
      }
    },
  };
}
