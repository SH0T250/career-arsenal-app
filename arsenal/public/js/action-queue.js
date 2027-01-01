// @ts-check

/**
 * Persistent Action Queue strip shown above the active page.
 * Mirrors the live War Room strip: expanded on War Room desktop (> 900px),
 * collapsed to a one-line peek on other pages and narrow viewports.
 * Pure DOM API, zero HTML strings, zero inline styles (strict CSP).
 */

import {
  AUTO_RULE_LABELS,
  clampDetail,
  defaultActionQueueOpen,
  formatItemMeta,
  formatPeekSummary,
  formatShortDate,
  safeActionLink,
  shouldClampDetail,
} from "./action-queue-model.js";

/** @typedef {import("./action-queue-model.js").ActionQueueAutoRule} ActionQueueAutoRule */
/** @typedef {import("./action-queue-model.js").ActionQueueOpenItem} ActionQueueOpenItem */
/** @typedef {import("./action-queue-model.js").ActionQueueDoneItem} ActionQueueDoneItem */
/** @typedef {import("./action-queue-model.js").ActionQueuePayload} ActionQueuePayload */

/**
 * @typedef {object} ActionQueueController
 * @property {HTMLElement} element
 * @property {(pageId: string) => void} onPageChange
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 */

/**
 * @typedef {{ kind: "done" | "restore" | "more" | "link"; id: string; index: number }} FocusAnchor
 */

/**
 * @param {Document} doc
 * @param {{ initialPage?: string; fetchImpl?: typeof fetch; windowRef?: Window }} [options]
 * @returns {ActionQueueController}
 */
export function mountActionQueue(doc, options = {}) {
  const win = options.windowRef ?? window;
  const fetchFn = options.fetchImpl ?? win.fetch.bind(win);

  let currentPage = options.initialPage ?? "overview";
  /** @type {boolean | null} */
  let userOpen = null;
  let addFormOpen = false;
  let busy = false;
  // Set when the user moves keyboard focus while a save is pending, so the
  // finished save does not pull focus back to where the save started.
  let focusMovedWhileBusy = false;
  let loaded = false;
  let routeUnavailable = false;
  let destroyed = false;
  let requestSeq = 0;

  /** @type {ActionQueuePayload | null} */
  let payload = null;
  /** @type {FocusAnchor | "summary" | null} */
  let pendingFocus = null;
  // True while a save is pending, the user moved focus away from where it
  // started, and that focus later dropped to the page body (for example the
  // user clicked blank space). The finished save must not pull focus back then.
  let focusLeftToBodyWhileBusy = false;
  // True while render() rebuilds the strip. Removing or hiding a focused control
  // fires focusout, and that must not count as the user leaving focus.
  let redrawing = false;
  // True while an Add is saving. Only an Add in flight treats focus inside the
  // Add form as part of its own flow; during Check off or Restore the form is
  // just another place the user moved focus to.
  let addSavePending = false;
  // The error from an Add that failed while the form was hidden (for example the
  // user clicked Hide while it saved). Reopening + Add shows it again.
  let hiddenAddError = "";
  /** @type {Set<string>} */
  const expandedDetails = new Set();

  // Root section
  const section = doc.createElement("section");
  section.className = "aq-panel";
  section.id = "action-queue";
  section.setAttribute("aria-labelledby", "aq-title");
  section.hidden = true;

  // Header
  const header = doc.createElement("div");
  header.className = "aq-head";

  const headMain = doc.createElement("div");
  headMain.className = "aq-head-main";

  const heading = doc.createElement("h2");
  heading.className = "aq-title";
  heading.id = "aq-title";
  heading.append(doc.createTextNode("Action Queue "));

  const countBadge = doc.createElement("span");
  countBadge.className = "aq-count";
  countBadge.id = "aq-count";
  countBadge.textContent = "0";
  heading.append(countBadge);

  const desc = doc.createElement("p");
  desc.className = "aq-desc";
  desc.id = "aq-desc";
  desc.textContent = "Things only you can unblock: a key, a yes, a login.";

  const peek = doc.createElement("p");
  peek.className = "aq-peek";
  peek.id = "aq-peek";
  peek.hidden = true;

  headMain.append(heading, desc, peek);

  const headActions = doc.createElement("div");
  headActions.className = "aq-head-actions";

  const addButton = doc.createElement("button");
  addButton.type = "button";
  addButton.className = "aq-btn aq-add-btn";
  addButton.id = "aq-add-toggle";
  addButton.textContent = "+ Add";
  addButton.setAttribute("aria-expanded", "false");
  addButton.setAttribute("aria-controls", "aq-add-form");

  const toggleButton = doc.createElement("button");
  toggleButton.type = "button";
  toggleButton.className = "aq-btn";
  toggleButton.id = "aq-toggle";
  toggleButton.textContent = "Hide";
  toggleButton.setAttribute("aria-expanded", "true");
  toggleButton.setAttribute("aria-controls", "aq-rows aq-done");

  headActions.append(addButton, toggleButton);
  header.append(headMain, headActions);

  // Live status / feedback line
  const feedback = doc.createElement("p");
  feedback.className = "aq-feedback";
  feedback.id = "aq-feedback";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  feedback.hidden = true;

  // Cap notice when more than 20 open items exist
  const capNote = doc.createElement("p");
  capNote.className = "aq-cap-note";
  capNote.id = "aq-cap-note";
  capNote.hidden = true;

  // Inline Add Form (collapsed by default)
  const addForm = doc.createElement("form");
  addForm.className = "aq-form";
  addForm.id = "aq-add-form";
  addForm.hidden = true;

  const formGrid = doc.createElement("div");
  formGrid.className = "aq-form-grid";

  /**
   * @param {string} id
   * @param {string} labelText
   * @param {HTMLElement} control
   * @param {boolean} [wide]
   */
  function makeField(id, labelText, control, wide = false) {
    const wrap = doc.createElement("div");
    wrap.className = wide ? "aq-field aq-field-wide" : "aq-field";
    const label = doc.createElement("label");
    label.className = "aq-label";
    label.setAttribute("for", id);
    label.textContent = labelText;
    control.id = id;
    wrap.append(label, control);
    return wrap;
  }

  const titleInput = doc.createElement("input");
  titleInput.type = "text";
  titleInput.className = "aq-input";
  titleInput.name = "title";
  titleInput.required = true;
  titleInput.maxLength = 120;
  titleInput.placeholder = "What needs your go-ahead or key?";

  const byInput = doc.createElement("input");
  byInput.type = "text";
  byInput.className = "aq-input";
  byInput.name = "by";
  byInput.maxLength = 40;
  byInput.placeholder = "e.g. Ops or Self";

  const linkInput = doc.createElement("input");
  linkInput.type = "text";
  linkInput.className = "aq-input";
  linkInput.name = "link";
  linkInput.maxLength = 500;
  linkInput.placeholder = "#mail or an https link (optional)";

  const autoSelect = doc.createElement("select");
  autoSelect.className = "aq-input";
  autoSelect.name = "autoRule";
  /** @type {readonly [ActionQueueAutoRule, string][]} */
  const ruleOptions = [
    ["", "Manual check-off"],
    ["mail-sweep", "Auto-close while Email Sweep is <= 72 hours old"],
  ];
  for (const [val, text] of ruleOptions) {
    const opt = doc.createElement("option");
    opt.value = val;
    opt.textContent = text;
    autoSelect.append(opt);
  }

  const detailInput = doc.createElement("textarea");
  detailInput.className = "aq-input aq-textarea";
  detailInput.name = "detail";
  detailInput.rows = 2;
  detailInput.maxLength = 400;
  detailInput.placeholder = "Short context so you can unblock it in seconds.";

  formGrid.append(
    makeField("aq-in-title", "Title", titleInput, true),
    makeField("aq-in-by", "Added by", byInput),
    makeField("aq-in-link", "Link", linkInput),
    makeField("aq-in-auto", "Auto-close rule", autoSelect, true),
    makeField("aq-in-detail", "Details", detailInput, true),
  );

  const formActions = doc.createElement("div");
  formActions.className = "aq-form-actions";

  const formError = doc.createElement("p");
  formError.className = "aq-form-error";
  formError.setAttribute("role", "alert");
  formError.hidden = true;

  const saveBtn = doc.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "aq-btn aq-btn-primary";
  saveBtn.textContent = "Add item";

  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "aq-btn";
  cancelBtn.textContent = "Cancel";

  formActions.append(formError, cancelBtn, saveBtn);
  addForm.append(formGrid, formActions);

  // Open items list
  const openList = doc.createElement("ul");
  openList.className = "aq-list";
  openList.id = "aq-rows";

  // Completed items collapsible section
  const doneBox = doc.createElement("details");
  doneBox.className = "aq-done";
  doneBox.id = "aq-done";
  doneBox.hidden = true;

  const doneSummary = doc.createElement("summary");
  doneSummary.className = "aq-done-summary";
  const doneList = doc.createElement("ul");
  doneList.className = "aq-list";
  doneBox.append(doneSummary, doneList);

  section.append(header, feedback, addForm, capNote, openList, doneBox);

  /**
   * @param {string} message
   * @param {boolean} [isError]
   */
  function showFeedback(message, isError = false) {
    feedback.textContent = message;
    feedback.classList.toggle("is-error", isError);
    feedback.hidden = !message;
  }

  /** @returns {boolean} */
  function isExpanded() {
    if (userOpen !== null) return userOpen;
    return defaultActionQueueOpen(currentPage, win.innerWidth);
  }

  /**
   * Captures which list item control currently holds keyboard focus so a DOM
   * redraw can put focus right back on the same item or its nearest neighbor.
   * @returns {FocusAnchor | "summary" | null}
   */
  function captureListFocus() {
    const active = doc.activeElement;
    if (!(active instanceof HTMLElement)) return null;
    // The Completed summary is not a list control, but collapsing the strip hides
    // it too, so record it and move focus to Show all when that happens.
    if (active === doneSummary) return "summary";
    if (!openList.contains(active) && !doneList.contains(active)) return null;

    const doneId = active.getAttribute("data-aq-done");
    if (doneId) {
      const list = [...openList.querySelectorAll("[data-aq-done]")];
      return { kind: "done", id: doneId, index: list.indexOf(active) };
    }
    const restoreId = active.getAttribute("data-aq-restore");
    if (restoreId) {
      const list = [...doneList.querySelectorAll("[data-aq-restore]")];
      return { kind: "restore", id: restoreId, index: list.indexOf(active) };
    }
    const moreId = active.getAttribute("data-aq-more");
    if (moreId) {
      const list = [...openList.querySelectorAll("[data-aq-more]")];
      return { kind: "more", id: moreId, index: list.indexOf(active) };
    }
    const linkId = active.getAttribute("data-aq-link");
    if (linkId) {
      const list = [...openList.querySelectorAll("[data-aq-link]")];
      return { kind: "link", id: linkId, index: list.indexOf(active) };
    }
    return null;
  }

  /**
   * True when keyboard focus is nowhere in particular (on the page body), which
   * happens when a redraw or a disabled button dropped it. If the user moved
   * focus to another control while a save was pending, it must stay there.
   * @returns {boolean}
   */
  function focusIsUnclaimed() {
    const active = doc.activeElement;
    return !active || active === doc.body || active === doc.documentElement;
  }

  /**
   * Called right before the reload that follows a save. If the user moved focus
   * while the save was pending, follow where focus is now: another list control
   * is restored after the redraw, and anything outside the list is left alone.
   */
  function settleFocusAfterSave() {
    // If focus already dropped to the page body, keep the control recorded by an
    // earlier redraw instead of forgetting where the user moved.
    if (!focusMovedWhileBusy || focusIsUnclaimed()) return;
    const anchor = captureListFocus();
    // The Completed summary is tracked so a collapse during the save can still
    // move focus to Show all. Save restores ignore it.
    pendingFocus = anchor;
  }

  /** Clears the pending-save focus flag once the save has fully finished. */
  function finishSaveFocus() {
    focusMovedWhileBusy = false;
    focusLeftToBodyWhileBusy = false;
  }

  /** Locks the Add form fields while a save is pending so typed edits are not lost. */
  /** @param {boolean} locked */
  function setAddFormLocked(locked) {
    for (const field of [titleInput, byInput, linkInput, detailInput]) field.readOnly = locked;
    autoSelect.disabled = locked;
  }

  /**
   * @param {FocusAnchor | "summary" | null} anchor
   */
  function restoreListFocus(anchor) {
    if (!anchor) return;
    if (anchor === "summary") {
      // Only matters when the strip collapsed and hid the Completed summary. A
      // hidden summary can keep focus in Chromium, so move it unless the user
      // focused some other control.
      const active = doc.activeElement;
      const summaryStillHoldsFocus = active === doneSummary;
      if (!isExpanded() && (focusIsUnclaimed() || summaryStillHoldsFocus)) {
        toggleButton.focus({ preventScroll: true });
      }
      return;
    }
    if (!focusIsUnclaimed()) return;
    // The strip collapsed (for example the window narrowed below desktop width)
    // and hid the list. Put focus on the visible Show all button instead of
    // trying to focus a control inside the hidden list.
    if (!isExpanded()) {
      toggleButton.focus({ preventScroll: true });
      return;
    }
    const attr = `data-aq-${anchor.kind}`;
    const container = anchor.kind === "restore" ? doneList : openList;
    const candidates = [...container.querySelectorAll(`[${attr}]`)].filter(
      (el) => el instanceof HTMLElement,
    );
    const exact = candidates.find((el) => el.getAttribute(attr) === anchor.id);
    if (exact instanceof HTMLElement && !exact.hidden) {
      exact.focus({ preventScroll: true });
      return;
    }
    // Item moved or was removed: focus the next item at the same index or previous one.
    if (candidates.length > 0) {
      const clampedIdx = Math.min(Math.max(0, anchor.index), candidates.length - 1);
      const fallback = candidates[clampedIdx];
      if (fallback instanceof HTMLElement) {
        fallback.focus({ preventScroll: true });
        return;
      }
    }
    if (anchor.kind === "restore" && !doneBox.hidden) {
      doneSummary.focus({ preventScroll: true });
      return;
    }
    toggleButton.focus({ preventScroll: true });
  }

  /** @param {ActionQueueOpenItem} item */
  function buildOpenItem(item) {
    const li = doc.createElement("li");
    li.className = "aq-card";

    const mainCol = doc.createElement("div");
    mainCol.className = "aq-card-main";

    const titleEl = doc.createElement("b");
    titleEl.className = "aq-card-title";
    const safeHref = safeActionLink(item.link);
    if (safeHref) {
      const link = doc.createElement("a");
      link.href = safeHref;
      link.textContent = item.title;
      link.setAttribute("data-aq-link", item.id);
      if (!safeHref.startsWith("#")) {
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      titleEl.append(link);
    } else {
      titleEl.textContent = item.title;
    }
    mainCol.append(titleEl);

    if (item.detail) {
      const detailId = `aq-detail-${item.id}`;
      const detailEl = doc.createElement("small");
      detailEl.className = "aq-card-detail";
      detailEl.id = detailId;
      const clampable = shouldClampDetail(item.detail);
      const isDetailOpen = expandedDetails.has(item.id);
      detailEl.textContent = clampable && !isDetailOpen ? clampDetail(item.detail) : item.detail;
      mainCol.append(detailEl);

      if (clampable) {
        const moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "aq-more-btn";
        moreBtn.textContent = isDetailOpen ? "Show less" : "Show more";
        moreBtn.setAttribute("aria-expanded", String(isDetailOpen));
        moreBtn.setAttribute("aria-controls", detailId);
        moreBtn.setAttribute("data-aq-more", item.id);
        moreBtn.addEventListener("click", () => {
          // Update in place so keyboard focus stays right on this button.
          const nextOpen = !expandedDetails.has(item.id);
          if (nextOpen) expandedDetails.add(item.id);
          else expandedDetails.delete(item.id);
          detailEl.textContent = nextOpen ? item.detail : clampDetail(item.detail);
          moreBtn.textContent = nextOpen ? "Show less" : "Show more";
          moreBtn.setAttribute("aria-expanded", String(nextOpen));
        });
        mainCol.append(moreBtn);
      }
    }

    if (item.autoRule) {
      const ruleChip = doc.createElement("span");
      ruleChip.className = "aq-chip aq-chip-auto";
      ruleChip.textContent = AUTO_RULE_LABELS[item.autoRule];
      mainCol.append(ruleChip);
    }

    const sideCol = doc.createElement("div");
    sideCol.className = "aq-side";

    const metaText = formatItemMeta(item);
    if (metaText) {
      const metaChip = doc.createElement("span");
      metaChip.className = "aq-chip";
      metaChip.textContent = metaText;
      sideCol.append(metaChip);
    }

    const checkBtn = doc.createElement("button");
    checkBtn.type = "button";
    checkBtn.className = "aq-btn aq-check";
    checkBtn.textContent = "Check off";
    checkBtn.title = "Check this off. You can restore it from Completed.";
    checkBtn.setAttribute("aria-label", `Check off ${item.title}`);
    checkBtn.disabled = busy;
    checkBtn.setAttribute("data-aq-done", item.id);
    checkBtn.addEventListener("click", () => {
      void toggleItemDone(item.id, true, item.version);
    });
    sideCol.append(checkBtn);

    li.append(mainCol, sideCol);
    return li;
  }

  /** @param {ActionQueueDoneItem} item */
  function buildDoneItem(item) {
    const li = doc.createElement("li");
    li.className = "aq-card aq-card-done";

    const mainCol = doc.createElement("div");
    mainCol.className = "aq-card-main";

    const titleEl = doc.createElement("b");
    titleEl.className = "aq-card-title";
    titleEl.textContent = item.title;
    mainCol.append(titleEl);

    const shortDone = formatShortDate(item.doneAt);
    if (shortDone) {
      const meta = doc.createElement("small");
      meta.className = "aq-card-detail";
      meta.textContent = `Checked off ${shortDone}`;
      mainCol.append(meta);
    }

    const sideCol = doc.createElement("div");
    sideCol.className = "aq-side";

    const restoreBtn = doc.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "aq-btn aq-check";
    restoreBtn.textContent = "Restore";
    restoreBtn.setAttribute("aria-label", `Restore ${item.title}`);
    restoreBtn.disabled = busy;
    restoreBtn.setAttribute("data-aq-restore", item.id);
    restoreBtn.addEventListener("click", () => {
      void toggleItemDone(item.id, false, item.version);
    });
    sideCol.append(restoreBtn);

    li.append(mainCol, sideCol);
    return li;
  }

  function render() {
    if (destroyed) return;
    redrawing = true;
    try {
      renderStrip();
    } finally {
      redrawing = false;
    }
  }

  function renderStrip() {
    section.hidden = routeUnavailable || !loaded;
    if (section.hidden) return;

    // A redraw while a save is pending can destroy the control the user moved to
    // (for example during the reload that follows the save). Record it first.
    if (busy) settleFocusAfterSave();
    // While a save is pending, put focus back right away on the list control the
    // user moved to, unless that control is a button the save has disabled.
    // If the window narrows while the Completed summary has focus, move focus to
    // Show all immediately. Hiding the summary can otherwise drop focus after
    // this redraw, and the app would mistake that for the user clearing focus.
    const busyAnchor =
      busy &&
      pendingFocus &&
      !focusLeftToBodyWhileBusy &&
      (pendingFocus === "summary"
        ? !isExpanded() && !addFormOpen
        : pendingFocus.kind === "more" || pendingFocus.kind === "link")
        ? pendingFocus
        : null;
    const focusAnchor = busy
      ? busyAnchor
      : focusLeftToBodyWhileBusy && focusIsUnclaimed()
        ? null
        : (pendingFocus ?? captureListFocus());
    if (!busy) pendingFocus = null;
    const items = payload?.items ?? [];
    const doneItems = payload?.done ?? [];
    const open = isExpanded() || addFormOpen;

    section.classList.toggle("is-closed", !open);

    countBadge.textContent = String(payload?.counts.totalOpen ?? items.length);
    desc.hidden = !open;
    peek.hidden = open;
    peek.textContent = formatPeekSummary(
      items,
      doneItems.length,
      payload?.counts.totalOpen ?? items.length,
    );

    toggleButton.textContent = open ? "Hide" : "Show all";
    toggleButton.setAttribute("aria-expanded", String(open));

    // Keep + Add reachable in all states (including empty queue or collapsed strip).
    addButton.hidden = false;
    addButton.setAttribute("aria-expanded", String(addFormOpen));
    addForm.hidden = !addFormOpen;

    const isCapped = Boolean(payload?.counts.capped);
    capNote.hidden = !open || !isCapped;
    if (isCapped && payload) {
      capNote.textContent = `Showing ${items.length} of ${payload.counts.totalOpen} open items.`;
    }

    openList.hidden = !open;
    openList.replaceChildren();
    if (items.length === 0) {
      const emptyLi = doc.createElement("li");
      emptyLi.className = "aq-card aq-empty";
      emptyLi.textContent = "Nothing open. Nice.";
      openList.append(emptyLi);
    } else {
      for (const item of items) {
        openList.append(buildOpenItem(item));
      }
    }

    const wasDoneOpen = doneBox.open;
    doneBox.hidden = !open || doneItems.length === 0;
    doneSummary.textContent = `Completed (${doneItems.length})`;
    doneList.replaceChildren();
    for (const item of doneItems) {
      doneList.append(buildDoneItem(item));
    }
    doneBox.open = wasDoneOpen;

    restoreListFocus(focusAnchor);
  }

  async function load() {
    const seq = ++requestSeq;
    try {
      const res = await fetchFn("/api/action-queue", {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (destroyed || seq !== requestSeq) return;
      if (res.status === 404) {
        routeUnavailable = true;
        loaded = false;
        payload = null;
        render();
        return;
      }
      if (!res.ok) {
        if (payload !== null) showFeedback("Could not refresh Action Queue.", true);
        return;
      }
      /** @type {ActionQueuePayload} */
      const data = await res.json();
      if (destroyed || seq !== requestSeq) return;
      routeUnavailable = false;
      loaded = true;
      payload = data;
      render();
    } catch {
      if (destroyed || seq !== requestSeq) return;
      if (payload !== null) showFeedback("The local server did not answer.", true);
    }
  }

  /**
   * @param {string} id
   * @param {boolean} done
   * @param {number} version
   */
  async function toggleItemDone(id, done, version) {
    if (busy || destroyed) return;
    pendingFocus = captureListFocus();
    busy = true;
    focusMovedWhileBusy = false;
    focusLeftToBodyWhileBusy = false;
    for (const btn of section.querySelectorAll(".aq-check")) {
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
    }
    try {
      const res = await fetchFn("/api/action-queue/check", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({ id, done, version }),
      });
      const out = /** @type {{ ok?: boolean; label?: string; message?: string }} */ (
        await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }))
      );
      if (destroyed) return;
      if (res.ok && out.ok) {
        showFeedback(out.label ? `${out.label}.` : done ? "Checked off." : "Restored.", false);
        settleFocusAfterSave();
        await load();
        return;
      }
      showFeedback(out.message ? `Not saved: ${out.message}` : "Could not update item.", true);
    } catch {
      if (!destroyed) showFeedback("The local server did not answer.", true);
    } finally {
      // A failed save redraws too, so follow focus the user moved while it was pending.
      settleFocusAfterSave();
      busy = false;
      if (!destroyed) render();
      finishSaveFocus();
    }
  }

  toggleButton.addEventListener("click", () => {
    const nextOpen = !isExpanded();
    userOpen = nextOpen;
    if (!nextOpen) addFormOpen = false;
    render();
    // Hiding the strip while a list control or the Add form had focus would drop
    // focus to the page body, so keep it on the toggle button.
    if (!nextOpen && focusIsUnclaimed()) toggleButton.focus({ preventScroll: true });
  });

  addButton.addEventListener("click", () => {
    // Keep the form as it is while a save is pending, so a late response
    // cannot close or reset a form the user reopened.
    if (busy) return;
    addFormOpen = !addFormOpen;
    if (addFormOpen) {
      userOpen = true;
      // Show the error from an Add that failed while the form was hidden, and
      // clear the copy shown in the strip status line.
      formError.textContent = hiddenAddError;
      formError.hidden = !hiddenAddError;
      if (hiddenAddError) showFeedback("");
      hiddenAddError = "";
    }
    render();
    if (addFormOpen) titleInput.focus();
  });

  cancelBtn.addEventListener("click", () => {
    addFormOpen = false;
    formError.hidden = true;
    formError.textContent = "";
    hiddenAddError = "";
    addForm.reset();
    render();
    addButton.focus();
  });

  addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy || destroyed) return;
    const title = titleInput.value.trim();
    const detail = detailInput.value.trim();
    const by = byInput.value.trim();
    const link = linkInput.value.trim();
    const autoRule = /** @type {ActionQueueAutoRule} */ (autoSelect.value);

    if (!title) {
      formError.textContent = "Title is required.";
      formError.hidden = false;
      titleInput.focus();
      return;
    }
    if (link && !safeActionLink(link)) {
      formError.textContent = "Link must be a #page hash or an https URL without credentials.";
      formError.hidden = false;
      linkInput.focus();
      return;
    }

    formError.hidden = true;
    formError.textContent = "";
    hiddenAddError = "";
    busy = true;
    addSavePending = true;
    focusMovedWhileBusy = false;
    focusLeftToBodyWhileBusy = false;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    setAddFormLocked(true);

    void (async () => {
      try {
        const res = await fetchFn("/api/action-queue", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Dashboard": "1",
          },
          body: JSON.stringify({ title, detail, by, link, autoRule }),
        });
        const out =
          /** @type {{ ok?: boolean; item?: { id?: string; title?: string }; message?: string }} */ (
            await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }))
          );
        if (destroyed) return;
        if (res.ok && out.ok) {
          addForm.reset();
          addFormOpen = false;
          showFeedback(`Added: ${out.item?.title ?? title}.`, false);
          settleFocusAfterSave();
          await load();
          busy = false;
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
          setAddFormLocked(false);
          render();
          // Put focus back on + Add unless the user already moved it elsewhere.
          // A closed form can keep focus on its now hidden field, so treat that as
          // unclaimed and hand focus back to + Add.
          const activeAfterAdd = doc.activeElement;
          const focusLeftInForm =
            activeAfterAdd instanceof HTMLElement && addForm.contains(activeAfterAdd);
          if (
            (focusIsUnclaimed() || focusLeftInForm) &&
            !focusMovedWhileBusy &&
            !focusLeftToBodyWhileBusy
          ) {
            addButton.focus({ preventScroll: true });
          }
          finishSaveFocus();
          return;
        }
        showAddError(out.message ?? "Could not add item.");
      } catch {
        if (!destroyed) showAddError("The local server did not answer.");
      } finally {
        addSavePending = false;
        if (busy) {
          // A failed Add redraws too, so follow focus the user moved while it was pending.
          settleFocusAfterSave();
          busy = false;
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
          setAddFormLocked(false);
          render();
        }
        finishSaveFocus();
      }
    })();
  });

  /**
   * Shows an Add error in the form. If the form is hidden (the strip was hidden
   * or the form closed while the Add saved), the error is also shown in the
   * strip status line and kept so reopening + Add shows it with the draft.
   * @param {string} message
   */
  function showAddError(message) {
    formError.textContent = message;
    formError.hidden = false;
    if (!addFormOpen || !isExpanded()) {
      hiddenAddError = message;
      showFeedback(`Not added: ${message} Open + Add to fix it and try again.`, true);
    }
  }

  const onFocusIn = (/** @type {FocusEvent} */ event) => {
    if (!busy) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target === doc.body) return;
    // Focus inside the Add form still belongs to the Add flow, so a successful
    // Add can hand focus back to + Add after the form closes.
    // Remember the Completed summary while a save is pending, even if the strip
    // collapses and hides it before the next redraw records focus.
    if (target === doneSummary) pendingFocus = "summary";
    if (addForm.contains(target) && addSavePending) {
      // Focus came back into the Add form, so the Add flow owns it again.
      focusMovedWhileBusy = false;
      focusLeftToBodyWhileBusy = false;
      return;
    }
    focusMovedWhileBusy = true;
    focusLeftToBodyWhileBusy = false;
  };
  const onFocusOut = (/** @type {FocusEvent} */ event) => {
    if (!busy || redrawing) return;
    // relatedTarget is null when focus drops to the page body, such as a click
    // on blank space. A redraw that removes the focused control fires no focusout.
    if (event.relatedTarget !== null) return;
    const target = event.target;
    // Disabling the focused button while it saves also drops focus to the body.
    // That is not the user clearing focus.
    if (target instanceof HTMLButtonElement && target.disabled) return;
    // Switching to another window or app also drops focus with no relatedTarget.
    // That is not a click on blank space.
    if (!doc.hasFocus()) return;
    if (addForm.contains(/** @type {Node} */ (target))) {
      // Leaving the Add form for blank space while an Add saves means the user
      // cleared focus, even if focus came back into the form after visiting
      // another control. During Check off or Restore, it counts once the user
      // had already moved focus away from where the save started.
      if (addSavePending || focusMovedWhileBusy) {
        focusMovedWhileBusy = true;
        focusLeftToBodyWhileBusy = true;
      }
      return;
    }
    if (focusMovedWhileBusy) focusLeftToBodyWhileBusy = true;
  };
  doc.addEventListener("focusin", onFocusIn);
  doc.addEventListener("focusout", onFocusOut);

  const onResize = () => {
    if (userOpen === null) render();
  };
  win.addEventListener("resize", onResize);

  void load();

  return {
    element: section,
    onPageChange: (pageId) => {
      currentPage = pageId;
      render();
    },
    onRefresh: () => {
      void load();
    },
    destroy: () => {
      destroyed = true;
      win.removeEventListener("resize", onResize);
      doc.removeEventListener("focusin", onFocusIn);
      doc.removeEventListener("focusout", onFocusOut);
    },
  };
}
