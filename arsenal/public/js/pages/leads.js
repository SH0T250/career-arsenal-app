// @ts-check

/**
 * War Room Job leads page: summary KPI tiles, three inbox tabs (Postings,
 * LinkedIn messages, and configurable On-site region), search and filter
 * controls, quick triage actions, and accessible Add/Edit + Region modals.
 * Built with DOM APIs only for strict CSP compliance with zero inline styles.
 */

import {
  DEFAULT_LEAD_TAB,
  LEAD_LANE_LABELS,
  LEAD_STATUS_LABELS,
  classifySourceKind,
  filterMessages,
  filterOnsite,
  filterPostings,
  formatLeadDate,
  hashForLeadTab,
  isValidLeadTab,
  matchesRegionTerms,
  onsiteTabLabel,
  safeExternalUrl,
} from "../leads-model.js";

/** @typedef {import("../leads-model.js").JobLeadRecord} JobLeadRecord */
/** @typedef {import("../leads-model.js").JobLeadsPayload} JobLeadsPayload */
/** @typedef {import("../leads-model.js").LeadKind} LeadKind */
/** @typedef {import("../leads-model.js").LeadLane} LeadLane */
/** @typedef {import("../leads-model.js").LeadRegionConfig} LeadRegionConfig */
/** @typedef {import("../leads-model.js").LeadStatus} LeadStatus */
/** @typedef {import("../leads-model.js").LeadTabId} LeadTabId */
/** @typedef {import("../leads-model.js").MessagesFilter} MessagesFilter */
/** @typedef {import("../leads-model.js").OnsiteSourceFilter} OnsiteSourceFilter */
/** @typedef {import("../leads-model.js").PostingsSort} PostingsSort */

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
 * @param {Response} response
 * @param {string} fallback
 * @returns {Promise<{ message: string; code: string | null }>}
 */
async function readApiError(response, fallback) {
  try {
    const body = /** @type {{ error?: { message?: unknown; code?: unknown } } | null} */ (
      await response.json()
    );
    const message =
      typeof body?.error?.message === "string" && body.error.message.trim()
        ? body.error.message.trim()
        : fallback;
    const code = typeof body?.error?.code === "string" ? body.error.code : null;
    return { message, code };
  } catch {
    return { message: fallback, code: null };
  }
}

/**
 * @param {LeadKind} kind
 * @returns {LeadTabId}
 */
function tabForKind(kind) {
  if (kind === "linkedin_message") return "messages";
  if (kind === "onsite") return "onsite";
  return "postings";
}

/**
 * @param {LeadTabId} tab
 * @returns {LeadKind}
 */
function defaultKindForTab(tab) {
  if (tab === "messages") return "linkedin_message";
  if (tab === "onsite") return "onsite";
  return "posting";
}

/**
 * @param {Document} doc
 * @param {{
 *   initialTab?: LeadTabId;
 *   onNavigateHash?: (hash: string) => void;
 * }} [options]
 */
export function mountLeads(doc, options = {}) {
  const root = el(doc, "div", "page leads-page");
  const liveRegion = el(doc, "p", "sr-only");
  liveRegion.setAttribute("role", "status");
  liveRegion.setAttribute("aria-live", "polite");
  root.append(liveRegion);

  /** @type {LeadTabId} */
  let activeTab = isValidLeadTab(options.initialTab) ? options.initialTab : DEFAULT_LEAD_TAB;
  /** @type {JobLeadsPayload | null} */
  let data = null;
  let loading = true;
  /** @type {string | null} */
  let loadError = null;
  /** @type {string | null} */
  let actionError = null;
  let isMutating = false;
  let destroyed = false;
  let requestSeq = 0;

  // Filter state across tabs.
  let searchQuery = "";
  /** @type {Set<LeadLane>} */
  const activeLanes = new Set(["career_track", "off_target", "unsorted"]);
  let remoteOnly = false;
  let showDismissed = false;
  /** @type {PostingsSort} */
  let postingsSort = "newest";
  /** @type {MessagesFilter} */
  let messagesFilter = "all";
  /** @type {OnsiteSourceFilter} */
  let onsiteSourceFilter = "all";
  let onsiteRegionOnly = true;

  /** @type {{ id: string; version: number; company: string } | null} */
  let pendingDelete = null;

  /** @type {HTMLDialogElement | null} */
  let activeDialog = null;
  /** @type {HTMLElement | null} */
  let dialogTrigger = null;
  /** @type {string | null} */
  let dialogTriggerFocusId = null;
  let pendingRenderAfterDialog = false;

  /** @type {AbortController | null} */
  let currentAbort = null;

  /** @param {string} message */
  function announce(message) {
    liveRegion.textContent = "";
    queueMicrotask(() => {
      if (!destroyed) liveRegion.textContent = message;
    });
  }

  /** @param {string | null} message */
  function setActionError(message) {
    actionError = message;
    render();
  }

  /** @param {string | null} focusId */
  function restoreFocus(focusId) {
    if (dialogTrigger && doc.contains(dialogTrigger)) {
      dialogTrigger.focus();
      return;
    }
    if (focusId) {
      const target = root.querySelector(`[data-focus-id="${CSS.escape(focusId)}"]`);
      if (target instanceof HTMLElement) {
        target.focus();
        return;
      }
    }
    const heading = root.querySelector("h1");
    if (heading instanceof HTMLElement) {
      heading.focus();
    }
  }

  /**
   * @param {{ skipFocus?: boolean }} [opts]
   */
  function closeActiveDialog(opts = {}) {
    if (!activeDialog) return;
    const dlg = activeDialog;
    const focusId = dialogTriggerFocusId;
    activeDialog = null;
    if (dlg.open) dlg.close();
    dlg.remove();
    if (pendingRenderAfterDialog) {
      pendingRenderAfterDialog = false;
      render();
    }
    if (!opts.skipFocus) {
      restoreFocus(focusId);
    }
    dialogTrigger = null;
    dialogTriggerFocusId = null;
  }

  /**
   * @param {HTMLDialogElement} dialog
   * @param {MouseEvent} event
   * @returns {boolean}
   */
  function isOutsideDialogBox(dialog, event) {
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
   * Attaches safe backdrop dismissal: mousedown, mouseup, and click must all land outside the dialog bounds.
   * @param {HTMLDialogElement} dialog
   */
  function wireDialogDismissal(dialog) {
    let pointerDownOnBackdrop = false;
    let pointerUpOnBackdrop = false;
    dialog.addEventListener("mousedown", (event) => {
      pointerDownOnBackdrop = isOutsideDialogBox(dialog, event);
      pointerUpOnBackdrop = false;
    });
    dialog.addEventListener("mouseup", (event) => {
      pointerUpOnBackdrop = isOutsideDialogBox(dialog, event);
    });
    dialog.addEventListener("click", (event) => {
      if (pointerDownOnBackdrop && pointerUpOnBackdrop && isOutsideDialogBox(dialog, event)) {
        closeActiveDialog();
      }
      pointerDownOnBackdrop = false;
      pointerUpOnBackdrop = false;
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeActiveDialog();
    });
  }

  /**
   * @param {{ background: boolean; preserveSearchFocus?: boolean; restoreFocusId?: string | null | undefined }} opts
   */
  async function loadData(opts) {
    if (destroyed) return;
    const seq = ++requestSeq;
    if (currentAbort) currentAbort.abort();
    const abort = new AbortController();
    currentAbort = abort;

    if (!opts.background && data === null) {
      loading = true;
      loadError = null;
      render();
    }

    try {
      const response = await fetch("/api/leads", {
        cache: "no-store",
        signal: abort.signal,
      });
      if (destroyed || seq !== requestSeq) return;
      if (!response.ok) {
        const err = await readApiError(response, "Could not load job leads.");
        loadError = err.message;
        loading = false;
        render();
        return;
      }
      const payload = /** @type {JobLeadsPayload} */ (await response.json());
      if (destroyed || seq !== requestSeq) return;
      data = payload;
      loadError = null;
      loading = false;
      if (!activeDialog) {
        render(opts.preserveSearchFocus === true);
        if (opts.restoreFocusId !== undefined) {
          restoreFocus(opts.restoreFocusId);
        }
      } else {
        pendingRenderAfterDialog = true;
      }
    } catch (error) {
      if (destroyed || seq !== requestSeq) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      loadError = "Could not reach the local server to load job leads.";
      loading = false;
      render();
    }
  }

  /**
   * Quick triage PATCH (status, lane, or unread flag).
   * @param {JobLeadRecord} lead
   * @param {{ status?: LeadStatus; lane?: LeadLane; unread?: boolean }} patch
   * @param {string} successLabel
   */
  async function runTriage(lead, patch, successLabel) {
    if (isMutating || destroyed) return;
    isMutating = true;
    actionError = null;
    try {
      const response = await fetch("/api/leads", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          id: lead.id,
          expectedVersion: lead.version,
          ...patch,
        }),
      });
      if (destroyed) return;
      if (!response.ok) {
        const err = await readApiError(response, "Could not update job lead.");
        if (destroyed) return;
        setActionError(err.message);
        announce(err.message);
        await loadData({ background: false });
        return;
      }
      announce(successLabel);
      await loadData({ background: false, restoreFocusId: `edit:${lead.id}` });
    } catch {
      if (destroyed) return;
      const message = "Could not reach the local server to update the lead.";
      setActionError(message);
      announce(message);
    } finally {
      isMutating = false;
    }
  }

  /**
   * @param {{ id: string; version: number; company: string }} target
   */
  async function confirmDelete(target) {
    if (isMutating || destroyed) return;
    isMutating = true;
    actionError = null;
    try {
      const response = await fetch("/api/leads", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          id: target.id,
          expectedVersion: target.version,
        }),
      });
      if (destroyed) return;
      if (!response.ok) {
        const err = await readApiError(response, "Could not delete job lead.");
        if (destroyed) return;
        pendingDelete = null;
        setActionError(err.message);
        announce(err.message);
        await loadData({ background: false });
        return;
      }
      pendingDelete = null;
      announce(`Deleted ${target.company} lead.`);
      await loadData({ background: false, restoreFocusId: "header-add" });
    } catch {
      if (destroyed) return;
      const message = "Could not reach the local server to delete the lead.";
      setActionError(message);
      announce(message);
    } finally {
      isMutating = false;
    }
  }

  /**
   * Opens the Add / Edit Lead dialog.
   * @param {JobLeadRecord | null} existing
   * @param {HTMLElement | null} trigger
   */
  function openLeadDialog(existing, trigger) {
    closeActiveDialog();
    dialogTrigger = trigger;
    dialogTriggerFocusId = trigger?.dataset.focusId ?? null;

    const dialog = doc.createElement("dialog");
    dialog.className = "ld-dialog";
    dialog.setAttribute("aria-labelledby", "ld-dialog-title");
    wireDialogDismissal(dialog);

    const form = doc.createElement("form");
    form.className = "ld-form";
    form.noValidate = true;

    const head = el(doc, "div", "ld-dialog-head");
    const title = el(doc, "h2", "ld-dialog-title", existing ? "Edit job lead" : "Add job lead");
    title.id = "ld-dialog-title";
    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ld-icon-btn";
    closeBtn.setAttribute("aria-label", "Close dialog");
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => closeActiveDialog());
    head.append(title, closeBtn);

    const errorBanner = el(doc, "p", "ld-form-error");
    errorBanner.hidden = true;
    errorBanner.setAttribute("role", "alert");

    const grid = el(doc, "div", "ld-form-grid");

    /**
     * @param {string} id
     * @param {string} labelText
     * @param {HTMLElement} control
     * @param {boolean} [full]
     */
    function field(id, labelText, control, full = false) {
      const wrap = el(doc, "div", full ? "ld-field ld-field-full" : "ld-field");
      const label = doc.createElement("label");
      label.className = "ld-label";
      label.htmlFor = id;
      label.textContent = labelText;
      control.id = id;
      wrap.append(label, control);
      return wrap;
    }

    const kindSelect = doc.createElement("select");
    kindSelect.className = "ld-input";
    /** @type {readonly [LeadKind, string][]} */
    const kindOpts = [
      ["posting", "Posting"],
      ["linkedin_message", "LinkedIn message"],
      ["onsite", "On-site"],
    ];
    for (const [val, labelText] of kindOpts) {
      const opt = doc.createElement("option");
      opt.value = val;
      opt.textContent = labelText;
      kindSelect.append(opt);
    }
    kindSelect.value = existing ? existing.kind : defaultKindForTab(activeTab);

    const statusSelect = doc.createElement("select");
    statusSelect.className = "ld-input";
    for (const [val, labelText] of Object.entries(LEAD_STATUS_LABELS)) {
      const opt = doc.createElement("option");
      opt.value = val;
      opt.textContent = labelText;
      statusSelect.append(opt);
    }
    statusSelect.value = existing ? existing.status : "new";

    const companyInput = doc.createElement("input");
    companyInput.type = "text";
    companyInput.className = "ld-input";
    companyInput.required = true;
    companyInput.maxLength = 160;
    companyInput.value = existing ? existing.company : "";
    companyInput.placeholder = "Northwind Grid";

    const roleInput = doc.createElement("input");
    roleInput.type = "text";
    roleInput.className = "ld-input";
    roleInput.required = true;
    roleInput.maxLength = 160;
    roleInput.value = existing ? existing.role : "";
    roleInput.placeholder = "Senior Implementation Manager";

    const laneSelect = doc.createElement("select");
    laneSelect.className = "ld-input";
    for (const [val, labelText] of Object.entries(LEAD_LANE_LABELS)) {
      const opt = doc.createElement("option");
      opt.value = val;
      opt.textContent = labelText;
      laneSelect.append(opt);
    }
    laneSelect.value = existing ? existing.lane : "career_track";

    const postedInput = doc.createElement("input");
    postedInput.type = "date";
    postedInput.className = "ld-input";
    postedInput.value = existing?.postedDate ?? "";

    const locationInput = doc.createElement("input");
    locationInput.type = "text";
    locationInput.className = "ld-input";
    locationInput.maxLength = 200;
    locationInput.value = existing ? existing.location : "";
    locationInput.placeholder = "Remote (US) or Denver, CO";

    const regionInput = doc.createElement("input");
    regionInput.type = "text";
    regionInput.className = "ld-input";
    regionInput.maxLength = 120;
    regionInput.value = existing ? existing.region : "";
    regionInput.placeholder = "Colorado";

    const sourceInput = doc.createElement("input");
    sourceInput.type = "text";
    sourceInput.className = "ld-input";
    sourceInput.maxLength = 120;
    sourceInput.value = existing ? existing.source : "";
    sourceInput.placeholder = "Company site, LinkedIn, Indeed";

    const urlInput = doc.createElement("input");
    urlInput.type = "url";
    urlInput.className = "ld-input";
    urlInput.maxLength = 2048;
    urlInput.value = existing?.url ?? "";
    urlInput.placeholder = "company.example/careers/role";

    const senderInput = doc.createElement("input");
    senderInput.type = "text";
    senderInput.className = "ld-input";
    senderInput.maxLength = 120;
    senderInput.value = existing ? existing.senderName : "";
    senderInput.placeholder = "Recruiter name";

    const previewInput = doc.createElement("textarea");
    previewInput.className = "ld-textarea";
    previewInput.rows = 3;
    previewInput.maxLength = 600;
    previewInput.value = existing ? existing.messagePreview : "";
    previewInput.placeholder = "Short message excerpt (stored locally only)";

    const notesInput = doc.createElement("textarea");
    notesInput.className = "ld-textarea";
    notesInput.rows = 3;
    notesInput.maxLength = 4000;
    notesInput.value = existing ? existing.notes : "";
    notesInput.placeholder = "Fit notes, referral context, or next step";

    const checksRow = el(doc, "div", "ld-checks-row ld-field-full");

    /**
     * @param {string} id
     * @param {string} labelText
     * @param {boolean} checked
     */
    function makeCheck(id, labelText, checked) {
      const label = doc.createElement("label");
      label.className = "ld-check-label";
      const box = doc.createElement("input");
      box.type = "checkbox";
      box.id = id;
      box.checked = checked;
      label.append(box, el(doc, "span", "", labelText));
      return { label, box };
    }

    const remoteCheck = makeCheck(
      "ld-f-remote",
      "Remote-friendly",
      existing ? existing.remoteOk : true,
    );
    const unreadCheck = makeCheck(
      "ld-f-unread",
      "Unread message",
      existing ? existing.unread : true,
    );
    const inmailCheck = makeCheck("ld-f-inmail", "InMail", existing ? existing.inmail : false);
    checksRow.append(remoteCheck.label, unreadCheck.label, inmailCheck.label);

    const regionField = field("ld-f-region", "Region tag (for on-site)", regionInput);
    const senderField = field("ld-f-sender", "Sender name", senderInput);
    const previewField = field("ld-f-preview", "Message preview", previewInput, true);

    function syncKindFields() {
      const kind = kindSelect.value;
      const isMsg = kind === "linkedin_message";
      const isOnsite = kind === "onsite";
      senderField.hidden = !isMsg;
      previewField.hidden = !isMsg;
      unreadCheck.label.hidden = !isMsg;
      inmailCheck.label.hidden = !isMsg;
      remoteCheck.label.hidden = isOnsite;
      regionField.hidden = !isOnsite;
    }

    kindSelect.addEventListener("change", syncKindFields);
    syncKindFields();

    grid.append(
      field("ld-f-kind", "Inbox tab", kindSelect),
      field("ld-f-status", "Status", statusSelect),
      field("ld-f-company", "Company *", companyInput),
      field("ld-f-role", "Role *", roleInput),
      field("ld-f-lane", "Track lane", laneSelect),
      field("ld-f-posted", "Posted date", postedInput),
      field("ld-f-location", "Location", locationInput),
      regionField,
      field("ld-f-source", "Source", sourceInput),
      field("ld-f-url", "Link (HTTPS only)", urlInput),
      senderField,
      checksRow,
      previewField,
      field("ld-f-notes", "Notes", notesInput, true),
    );

    const actions = el(doc, "div", "ld-dialog-actions");
    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ld-btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => closeActiveDialog());

    const submitBtn = doc.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "ld-btn ld-btn-primary";
    submitBtn.textContent = existing ? "Save changes" : "Add lead";
    actions.append(cancelBtn, submitBtn);

    form.append(head, errorBanner, grid, actions);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (isMutating) return;
      const company = companyInput.value.trim();
      const role = roleInput.value.trim();
      if (!company) {
        errorBanner.textContent = "Company is required.";
        errorBanner.hidden = false;
        companyInput.focus();
        return;
      }
      if (!role) {
        errorBanner.textContent = "Role is required.";
        errorBanner.hidden = false;
        roleInput.focus();
        return;
      }
      const rawUrl = urlInput.value.trim();
      if (rawUrl && !safeExternalUrl(rawUrl)) {
        errorBanner.textContent =
          "Link must be a valid HTTPS address without embedded credentials.";
        errorBanner.hidden = false;
        urlInput.focus();
        return;
      }

      isMutating = true;
      submitBtn.disabled = true;
      errorBanner.hidden = true;

      const selectedKind = /** @type {LeadKind} */ (kindSelect.value);
      const bodyPayload = {
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        kind: selectedKind,
        company,
        role,
        location: locationInput.value.trim(),
        region: regionInput.value.trim(),
        source: sourceInput.value.trim(),
        url: rawUrl || null,
        status: /** @type {LeadStatus} */ (statusSelect.value),
        lane: /** @type {LeadLane} */ (laneSelect.value),
        remoteOk: selectedKind === "onsite" ? false : remoteCheck.box.checked,
        unread: selectedKind === "linkedin_message" ? unreadCheck.box.checked : false,
        inmail: selectedKind === "linkedin_message" ? inmailCheck.box.checked : false,
        senderName: selectedKind === "linkedin_message" ? senderInput.value.trim() : "",
        messagePreview: selectedKind === "linkedin_message" ? previewInput.value.trim() : "",
        postedDate: postedInput.value.trim() || null,
        notes: notesInput.value,
      };

      try {
        const response = await fetch("/api/leads", {
          method: existing ? "PATCH" : "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Dashboard": "1",
          },
          body: JSON.stringify(bodyPayload),
        });
        if (destroyed) {
          isMutating = false;
          return;
        }
        if (!response.ok) {
          const err = await readApiError(response, "Could not save job lead.");
          if (destroyed) return;
          errorBanner.textContent = err.message;
          errorBanner.hidden = false;
          submitBtn.disabled = false;
          isMutating = false;
          if (err.code === "version_conflict" || err.code === "not_found") {
            await loadData({ background: true });
          }
          return;
        }
        isMutating = false;
        if (destroyed) return;
        const savedFocusId = existing ? `edit:${existing.id}` : dialogTriggerFocusId;
        const stillThisDialog = activeDialog === dialog;
        // Only the dialog that started this save may switch tabs or change the address.
        const nextTab = tabForKind(selectedKind);
        if (stillThisDialog && nextTab !== activeTab) {
          activeTab = nextTab;
          options.onNavigateHash?.(hashForLeadTab(activeTab));
        }
        if (stillThisDialog) closeActiveDialog({ skipFocus: true });
        announce(existing ? `Updated ${company} lead.` : `Added ${company} lead.`);
        await loadData({
          background: !stillThisDialog,
          restoreFocusId: stillThisDialog ? savedFocusId : undefined,
        });
      } catch {
        if (destroyed) {
          isMutating = false;
          return;
        }
        errorBanner.textContent = "Could not reach the local server to save this lead.";
        errorBanner.hidden = false;
        submitBtn.disabled = false;
        isMutating = false;
      }
    });

    dialog.append(form);
    doc.body.append(dialog);
    activeDialog = dialog;
    dialog.showModal();
    companyInput.focus();
  }

  /**
   * Opens the Configure On-site Region dialog.
   * @param {HTMLElement | null} trigger
   */
  function openRegionDialog(trigger) {
    closeActiveDialog();
    dialogTrigger = trigger;
    dialogTriggerFocusId = trigger?.dataset.focusId ?? null;

    const current = data?.regionConfig ?? {
      version: 0,
      label: "",
      terms: "",
      parsedTerms: [],
      updatedAt: null,
    };

    const dialog = doc.createElement("dialog");
    dialog.className = "ld-dialog ld-dialog-compact";
    dialog.setAttribute("aria-labelledby", "ld-region-title");
    wireDialogDismissal(dialog);

    const form = doc.createElement("form");
    form.className = "ld-form";
    form.noValidate = true;

    const head = el(doc, "div", "ld-dialog-head");
    const title = el(doc, "h2", "ld-dialog-title", "Configure on-site region");
    title.id = "ld-region-title";
    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ld-icon-btn";
    closeBtn.setAttribute("aria-label", "Close dialog");
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => closeActiveDialog());
    head.append(title, closeBtn);

    const hint = el(
      doc,
      "p",
      "ld-dialog-hint",
      "Set a region label and comma-separated cities, states, or area names to filter your On-site tab. Leave both blank to show all regions.",
    );

    const errorBanner = el(doc, "p", "ld-form-error");
    errorBanner.hidden = true;
    errorBanner.setAttribute("role", "alert");

    const labelWrap = el(doc, "div", "ld-field");
    const labelLbl = doc.createElement("label");
    labelLbl.className = "ld-label";
    labelLbl.htmlFor = "ld-reg-label";
    labelLbl.textContent = "Region label";
    const labelInput = doc.createElement("input");
    labelInput.type = "text";
    labelInput.id = "ld-reg-label";
    labelInput.className = "ld-input";
    labelInput.maxLength = 60;
    labelInput.value = current.label;
    labelInput.placeholder = "Colorado or Pacific Northwest";
    labelWrap.append(labelLbl, labelInput);

    const termsWrap = el(doc, "div", "ld-field");
    const termsLbl = doc.createElement("label");
    termsLbl.className = "ld-label";
    termsLbl.htmlFor = "ld-reg-terms";
    termsLbl.textContent = "Match terms (comma-separated)";
    const termsInput = doc.createElement("input");
    termsInput.type = "text";
    termsInput.id = "ld-reg-terms";
    termsInput.className = "ld-input";
    termsInput.maxLength = 300;
    termsInput.value = current.terms;
    termsInput.placeholder = "CO, Colorado, Denver, Boulder";
    termsWrap.append(termsLbl, termsInput);

    const actions = el(doc, "div", "ld-dialog-actions");
    const clearBtn = doc.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "ld-btn";
    clearBtn.textContent = "Clear region";
    clearBtn.addEventListener("click", () => {
      labelInput.value = "";
      termsInput.value = "";
    });

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ld-btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => closeActiveDialog());

    const saveBtn = doc.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "ld-btn ld-btn-primary";
    saveBtn.textContent = "Save region";
    actions.append(clearBtn, cancelBtn, saveBtn);

    form.append(head, hint, errorBanner, labelWrap, termsWrap, actions);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (isMutating) return;
      isMutating = true;
      saveBtn.disabled = true;
      errorBanner.hidden = true;
      try {
        const response = await fetch("/api/leads/region", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Dashboard": "1",
          },
          body: JSON.stringify({
            expectedVersion: current.version,
            label: labelInput.value.trim(),
            terms: termsInput.value.trim(),
          }),
        });
        if (destroyed) {
          isMutating = false;
          return;
        }
        if (!response.ok) {
          const err = await readApiError(response, "Could not save region filter.");
          if (destroyed) return;
          errorBanner.textContent = err.message;
          errorBanner.hidden = false;
          saveBtn.disabled = false;
          isMutating = false;
          if (err.code === "version_conflict") {
            await loadData({ background: true });
          }
          return;
        }
        isMutating = false;
        if (destroyed) return;
        const savedRegionFocusId = dialogTriggerFocusId;
        const stillThisDialog = activeDialog === dialog;
        if (stillThisDialog) closeActiveDialog({ skipFocus: true });
        announce("Updated on-site region filter.");
        await loadData({
          background: !stillThisDialog,
          restoreFocusId: stillThisDialog ? savedRegionFocusId : undefined,
        });
      } catch {
        if (destroyed) {
          isMutating = false;
          return;
        }
        errorBanner.textContent = "Could not reach the local server to save the region.";
        errorBanner.hidden = false;
        saveBtn.disabled = false;
        isMutating = false;
      }
    });

    dialog.append(form);
    doc.body.append(dialog);
    activeDialog = dialog;
    dialog.showModal();
    labelInput.focus();
  }

  /**
   * @param {LeadTabId} nextTab
   * @param {boolean} [focusTab]
   */
  function switchTab(nextTab, focusTab = false) {
    if (nextTab === activeTab) return;
    activeTab = nextTab;
    pendingDelete = null;
    options.onNavigateHash?.(hashForLeadTab(activeTab));
    render();
    if (focusTab) {
      const tabEl = root.querySelector(`#ld-tab-${activeTab}`);
      if (tabEl instanceof HTMLElement) tabEl.focus();
    }
  }

  /**
   * @param {JobLeadsPayload} payload
   * @returns {HTMLElement}
   */
  function renderSummary(payload) {
    const grid = el(doc, "section", "ld-summary-grid");
    grid.setAttribute("aria-label", "Job leads summary");
    const { summary, regionConfig } = payload;

    /**
     * @param {string} label
     * @param {string} value
     * @param {string} meta
     * @param {string} [tone]
     */
    function tile(label, value, meta, tone) {
      const card = el(doc, "article", tone ? `ld-kpi ld-kpi-${tone}` : "ld-kpi");
      card.append(
        el(doc, "p", "ld-kpi-label", label),
        el(doc, "p", "ld-kpi-value", value),
        el(doc, "p", "ld-kpi-meta", meta),
      );
      return card;
    }

    const regionMeta = regionConfig.label.trim()
      ? `Matching ${regionConfig.label.trim()}`
      : regionConfig.parsedTerms.length > 0
        ? `Matching ${regionConfig.parsedTerms.join(", ")}`
        : "All regions";

    grid.append(
      tile(
        "Postings",
        String(summary.postingsCount),
        summary.totalActiveCount === 1
          ? "1 active lead total"
          : `${summary.totalActiveCount} active leads total`,
        summary.postingsCount > 0 ? "accent" : undefined,
      ),
      tile(
        "LinkedIn messages",
        String(summary.unreadMessagesCount),
        summary.messagesCount === 1
          ? "Unread of 1 thread"
          : `Unread of ${summary.messagesCount} threads`,
        summary.unreadMessagesCount > 0 ? "gold" : undefined,
      ),
      tile("On-site", String(summary.onsiteMatchingCount), regionMeta),
      tile(
        "Saved to apply",
        String(summary.savedCount),
        summary.reviewingCount === 1
          ? "1 currently reviewing"
          : `${summary.reviewingCount} currently reviewing`,
        summary.savedCount > 0 ? "accent" : undefined,
      ),
    );
    return grid;
  }

  /**
   * @param {JobLeadRecord} lead
   * @returns {HTMLElement}
   */
  function renderLeadCard(lead) {
    const isDismissed = lead.status === "dismissed";
    const card = el(
      doc,
      "article",
      isDismissed
        ? "ld-card ld-card-dismissed"
        : lead.kind === "linkedin_message" && lead.unread
          ? "ld-card ld-card-unread"
          : "ld-card",
    );
    card.dataset.leadId = lead.id;

    const top = el(doc, "div", "ld-card-top");
    const titles = el(doc, "div", "ld-card-titles");

    const titleLine = el(doc, "div", "ld-card-heading");
    const safeUrl = safeExternalUrl(lead.url);
    if (safeUrl) {
      const link = doc.createElement("a");
      link.className = "ld-card-link";
      link.dataset.focusId = `title:${lead.id}`;
      link.href = safeUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = lead.company;
      titleLine.append(link);
    } else {
      titleLine.append(el(doc, "span", "ld-card-company", lead.company));
    }
    titleLine.append(el(doc, "span", "ld-card-role", lead.role));

    const metaParts = [];
    if (lead.kind === "linkedin_message" && lead.senderName) {
      metaParts.push(`From ${lead.senderName}`);
    }
    if (lead.location) metaParts.push(lead.location);
    if (lead.kind === "onsite" && lead.region) metaParts.push(`Region: ${lead.region}`);
    if (lead.source) metaParts.push(lead.source);
    const dateLabel = formatLeadDate(lead.postedDate);
    if (dateLabel) metaParts.push(dateLabel);
    if (lead.remoteOk && lead.kind !== "onsite") metaParts.push("Remote");

    const meta = el(doc, "p", "ld-card-meta", metaParts.join(" | "));
    titles.append(titleLine, meta);

    const chips = el(doc, "div", "ld-chips");
    chips.append(
      el(doc, "span", `ld-chip ld-status-${lead.status}`, LEAD_STATUS_LABELS[lead.status]),
    );
    if (lead.kind === "posting") {
      chips.append(
        el(
          doc,
          "span",
          lead.lane === "career_track" ? "ld-chip ld-chip-accent" : "ld-chip",
          LEAD_LANE_LABELS[lead.lane],
        ),
      );
    }
    if (lead.kind === "linkedin_message") {
      if (lead.unread) chips.append(el(doc, "span", "ld-chip ld-chip-accent", "Unread"));
      if (lead.inmail) chips.append(el(doc, "span", "ld-chip", "InMail"));
    }

    top.append(titles, chips);
    card.append(top);

    if (lead.kind === "linkedin_message" && lead.messagePreview) {
      card.append(el(doc, "p", "ld-card-preview", lead.messagePreview));
    }
    if (lead.notes) {
      card.append(el(doc, "p", "ld-card-notes", lead.notes));
    }

    const actions = el(doc, "div", "ld-card-actions");

    if (lead.kind === "linkedin_message") {
      const readBtn = doc.createElement("button");
      readBtn.type = "button";
      readBtn.className = "ld-btn ld-btn-sm";
      readBtn.dataset.focusId = `read:${lead.id}`;
      readBtn.textContent = lead.unread ? "Mark read" : "Mark unread";
      readBtn.addEventListener("click", () =>
        runTriage(
          lead,
          { unread: !lead.unread },
          lead.unread
            ? `Marked ${lead.company} message as read.`
            : `Marked ${lead.company} message as unread.`,
        ),
      );
      actions.append(readBtn);
    }

    if (lead.status !== "saved" && lead.status !== "applied") {
      const saveBtn = doc.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "ld-btn ld-btn-sm ld-btn-accent";
      saveBtn.dataset.focusId = `save:${lead.id}`;
      saveBtn.textContent = "Save";
      saveBtn.addEventListener("click", () =>
        runTriage(lead, { status: "saved" }, `Saved ${lead.company} lead.`),
      );
      actions.append(saveBtn);
    }

    if (lead.status !== "applied") {
      const appliedBtn = doc.createElement("button");
      appliedBtn.type = "button";
      appliedBtn.className = "ld-btn ld-btn-sm";
      appliedBtn.dataset.focusId = `applied:${lead.id}`;
      appliedBtn.textContent = "Mark applied";
      appliedBtn.addEventListener("click", () =>
        runTriage(lead, { status: "applied" }, `Marked ${lead.company} lead as applied.`),
      );
      actions.append(appliedBtn);
    }

    const dismissBtn = doc.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "ld-btn ld-btn-sm";
    dismissBtn.dataset.focusId = `dismiss:${lead.id}`;
    dismissBtn.textContent = isDismissed ? "Restore" : "Dismiss";
    dismissBtn.addEventListener("click", () =>
      runTriage(
        lead,
        { status: isDismissed ? "new" : "dismissed" },
        isDismissed ? `Restored ${lead.company} lead.` : `Dismissed ${lead.company} lead.`,
      ),
    );
    actions.append(dismissBtn);

    const editBtn = doc.createElement("button");
    editBtn.type = "button";
    editBtn.className = "ld-btn ld-btn-sm";
    editBtn.dataset.focusId = `edit:${lead.id}`;
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openLeadDialog(lead, editBtn));
    actions.append(editBtn);

    const isConfirming = pendingDelete !== null && pendingDelete.id === lead.id;
    if (isConfirming) {
      const confirmBtn = doc.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "ld-btn ld-btn-sm ld-btn-danger";
      confirmBtn.dataset.focusId = `confirm-del:${lead.id}`;
      confirmBtn.textContent = "Confirm delete";
      confirmBtn.addEventListener("click", () => {
        if (pendingDelete) void confirmDelete(pendingDelete);
      });
      const cancelDelBtn = doc.createElement("button");
      cancelDelBtn.type = "button";
      cancelDelBtn.className = "ld-btn ld-btn-sm";
      cancelDelBtn.dataset.focusId = `cancel-del:${lead.id}`;
      cancelDelBtn.textContent = "Cancel";
      cancelDelBtn.addEventListener("click", () => {
        pendingDelete = null;
        render();
        restoreFocus(`del:${lead.id}`);
      });
      actions.append(confirmBtn, cancelDelBtn);
    } else {
      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "ld-btn ld-btn-sm ld-btn-danger-ghost";
      delBtn.dataset.focusId = `del:${lead.id}`;
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => {
        pendingDelete = { id: lead.id, version: lead.version, company: lead.company };
        render();
        restoreFocus(`confirm-del:${lead.id}`);
      });
      actions.append(delBtn);
    }

    if (safeUrl) {
      const extLink = doc.createElement("a");
      extLink.className = "ld-btn ld-btn-sm";
      extLink.dataset.focusId = `link:${lead.id}`;
      extLink.href = safeUrl;
      extLink.target = "_blank";
      extLink.rel = "noopener noreferrer";
      extLink.textContent = "Open link";
      actions.append(extLink);
    }

    card.append(actions);
    return card;
  }

  /**
   * @param {boolean} [restoreSearchFocus]
   */
  function render(restoreSearchFocus = false) {
    const activeEl = doc.activeElement;
    const prevFocusId =
      activeEl instanceof HTMLElement && root.contains(activeEl)
        ? (activeEl.dataset.focusId ?? (activeEl.id ? `#${activeEl.id}` : null))
        : null;
    const searchHadFocus =
      restoreSearchFocus ||
      (activeEl instanceof HTMLInputElement && activeEl.id === "ld-search-input");
    const selStart =
      searchHadFocus && activeEl instanceof HTMLInputElement ? activeEl.selectionStart : null;
    const selEnd =
      searchHadFocus && activeEl instanceof HTMLInputElement ? activeEl.selectionEnd : null;

    const fragment = doc.createDocumentFragment();
    fragment.append(liveRegion);

    // Header
    const header = el(doc, "header", "ld-header");
    const headerText = el(doc, "div", "ld-header-text");
    headerText.append(el(doc, "p", "page-eyebrow", "Inbox"));
    const heading = el(doc, "h1", "page-heading", "Job Leads");
    heading.tabIndex = -1;
    headerText.append(
      heading,
      el(
        doc,
        "p",
        "ld-subtitle",
        "Triage incoming postings, LinkedIn recruiter messages, and on-site roles in your configured region.",
      ),
    );

    const headerActions = el(doc, "div", "ld-header-actions");
    const regionBtn = doc.createElement("button");
    regionBtn.type = "button";
    regionBtn.className = "ld-btn";
    regionBtn.dataset.focusId = "header-region";
    regionBtn.textContent = "Configure region";
    regionBtn.addEventListener("click", () => openRegionDialog(regionBtn));

    const addBtn = doc.createElement("button");
    addBtn.type = "button";
    addBtn.className = "ld-btn ld-btn-primary";
    addBtn.dataset.focusId = "header-add";
    addBtn.textContent = "Add lead";
    addBtn.addEventListener("click", () => openLeadDialog(null, addBtn));

    headerActions.append(regionBtn, addBtn);
    header.append(headerText, headerActions);
    fragment.append(header);

    if (actionError) {
      const banner = el(doc, "div", "ld-error-banner");
      banner.setAttribute("role", "alert");
      banner.append(el(doc, "span", "", actionError));
      const dismissErr = doc.createElement("button");
      dismissErr.type = "button";
      dismissErr.className = "ld-btn ld-btn-sm";
      dismissErr.dataset.focusId = "error-dismiss";
      dismissErr.textContent = "Dismiss";
      dismissErr.addEventListener("click", () => setActionError(null));
      banner.append(dismissErr);
      fragment.append(banner);
    }

    if (loading && data === null) {
      const box = el(doc, "section", "empty-state");
      box.append(
        el(doc, "h2", "empty-state-title", "Loading job leads"),
        el(doc, "p", "empty-state-text", "Reading your local job leads inbox."),
      );
      fragment.append(box);
      root.replaceChildren(fragment);
      return;
    }

    if (loadError && data === null) {
      const box = el(doc, "section", "empty-state");
      box.setAttribute("role", "alert");
      box.append(
        el(doc, "h2", "empty-state-title", "Could not load job leads"),
        el(doc, "p", "empty-state-text", loadError),
      );
      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "ld-btn ld-btn-primary";
      retryBtn.dataset.focusId = "retry";
      retryBtn.textContent = "Try again";
      retryBtn.addEventListener("click", () => void loadData({ background: false }));
      box.append(retryBtn);
      fragment.append(box);
      root.replaceChildren(fragment);
      return;
    }

    const payload = data;
    if (!payload) return;

    fragment.append(renderSummary(payload));

    // Tabs bar
    const tabsBar = el(doc, "div", "ld-tabs");
    tabsBar.setAttribute("role", "tablist");
    tabsBar.setAttribute("aria-label", "Job lead categories");

    /** @type {readonly [LeadTabId, string, string][]} */
    const tabDefs = [
      ["postings", "Postings", String(payload.summary.postingsCount)],
      [
        "messages",
        "LinkedIn messages",
        payload.summary.unreadMessagesCount > 0
          ? `${payload.summary.unreadMessagesCount} unread`
          : String(payload.summary.messagesCount),
      ],
      ["onsite", onsiteTabLabel(payload.regionConfig), String(payload.summary.onsiteMatchingCount)],
    ];

    /** @type {readonly LeadTabId[]} */
    const tabOrder = ["postings", "messages", "onsite"];
    for (const [id, label, countText] of tabDefs) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "ld-tab";
      btn.setAttribute("role", "tab");
      btn.id = `ld-tab-${id}`;
      const isSelected = activeTab === id;
      btn.setAttribute("aria-selected", String(isSelected));
      btn.setAttribute("aria-controls", "ld-tabpanel");
      btn.tabIndex = isSelected ? 0 : -1;
      btn.dataset.leadTab = id;
      btn.append(el(doc, "span", "", label), el(doc, "span", "ld-tab-count", countText));
      btn.addEventListener("click", () => switchTab(id, true));
      btn.addEventListener("keydown", (event) => {
        const idx = tabOrder.indexOf(id);
        if (idx === -1) return;
        /** @type {LeadTabId | undefined} */
        let target;
        if (event.key === "ArrowRight") target = tabOrder[(idx + 1) % tabOrder.length];
        else if (event.key === "ArrowLeft")
          target = tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length];
        else if (event.key === "Home") target = tabOrder[0];
        else if (event.key === "End") target = tabOrder[tabOrder.length - 1];
        if (target) {
          event.preventDefault();
          switchTab(target, true);
        }
      });
      tabsBar.append(btn);
    }
    fragment.append(tabsBar);

    // Controls panel
    const panel = el(doc, "section", "ld-panel");
    panel.id = "ld-tabpanel";
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `ld-tab-${activeTab}`);

    const toolbar = el(doc, "div", "ld-toolbar");
    const searchWrap = el(doc, "div", "ld-search-wrap");
    const searchLabel = doc.createElement("label");
    searchLabel.className = "sr-only";
    searchLabel.htmlFor = "ld-search-input";
    searchLabel.textContent = "Search job leads";
    const searchInput = doc.createElement("input");
    searchInput.type = "search";
    searchInput.id = "ld-search-input";
    searchInput.className = "ld-search-input";
    searchInput.value = searchQuery;
    searchInput.placeholder = "Search company, role, location, or source";
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value;
      render(true);
    });
    searchWrap.append(searchLabel, searchInput);
    toolbar.append(searchWrap);

    const dismissedBtn = doc.createElement("button");
    dismissedBtn.type = "button";
    dismissedBtn.className = "ld-fchip";
    dismissedBtn.dataset.focusId = "chip-dismissed";
    dismissedBtn.setAttribute("aria-pressed", String(showDismissed));
    dismissedBtn.textContent = "Show dismissed";
    dismissedBtn.addEventListener("click", () => {
      showDismissed = !showDismissed;
      render();
    });

    if (activeTab === "postings") {
      const sortWrap = el(doc, "div", "ld-sort-wrap");
      const sortLbl = doc.createElement("label");
      sortLbl.className = "ld-sort-label";
      sortLbl.htmlFor = "ld-sort-select";
      sortLbl.textContent = "Sort";
      const sortSelect = doc.createElement("select");
      sortSelect.id = "ld-sort-select";
      sortSelect.className = "ld-select";
      /** @type {readonly [PostingsSort, string][]} */
      const sortOpts = [
        ["newest", "Newest"],
        ["company", "Company"],
        ["status", "Status"],
      ];
      for (const [val, txt] of sortOpts) {
        const opt = doc.createElement("option");
        opt.value = val;
        opt.textContent = txt;
        sortSelect.append(opt);
      }
      sortSelect.value = postingsSort;
      sortSelect.addEventListener("change", () => {
        postingsSort = /** @type {PostingsSort} */ (sortSelect.value);
        render();
      });
      sortWrap.append(sortLbl, sortSelect);
      toolbar.append(sortWrap);
      panel.append(toolbar);

      // Lane filter chips + Remote toggle
      const chipRow = el(doc, "div", "ld-chip-row");
      const postingsAll = payload.leads.filter(
        (l) => l.kind === "posting" && (showDismissed || l.status !== "dismissed"),
      );
      /** @type {Record<LeadLane, number>} */
      const laneCounts = { career_track: 0, off_target: 0, unsorted: 0 };
      for (const l of postingsAll) laneCounts[l.lane] += 1;

      /** @type {readonly [LeadLane, string][]} */
      const laneDefs = [
        ["career_track", LEAD_LANE_LABELS.career_track],
        ["off_target", LEAD_LANE_LABELS.off_target],
        ["unsorted", LEAD_LANE_LABELS.unsorted],
      ];
      for (const [laneKey, label] of laneDefs) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "ld-fchip";
        chip.dataset.focusId = `chip-lane:${laneKey}`;
        chip.setAttribute("aria-pressed", String(activeLanes.has(laneKey)));
        chip.append(
          el(doc, "span", "", label),
          el(doc, "span", "ld-fchip-n", String(laneCounts[laneKey])),
        );
        chip.addEventListener("click", () => {
          if (activeLanes.has(laneKey)) activeLanes.delete(laneKey);
          else activeLanes.add(laneKey);
          render();
        });
        chipRow.append(chip);
      }

      const remoteBtn = doc.createElement("button");
      remoteBtn.type = "button";
      remoteBtn.className = "ld-fchip";
      remoteBtn.dataset.focusId = "chip-remote";
      remoteBtn.setAttribute("aria-pressed", String(remoteOnly));
      remoteBtn.textContent = "Remote only";
      remoteBtn.addEventListener("click", () => {
        remoteOnly = !remoteOnly;
        render();
      });
      chipRow.append(remoteBtn, dismissedBtn);
      panel.append(chipRow);

      const visible = filterPostings(payload.leads, {
        lanes: activeLanes,
        remoteOnly,
        showDismissed,
        query: searchQuery,
        sort: postingsSort,
      });

      if (visible.length === 0) {
        const empty = el(doc, "div", "ld-empty");
        empty.append(
          el(
            doc,
            "p",
            "ld-empty-title",
            postingsAll.length === 0 ? "No postings yet" : "No postings match these filters",
          ),
          el(
            doc,
            "p",
            "ld-empty-text",
            postingsAll.length === 0
              ? "Add your first job posting to start triaging leads locally."
              : "Try turning on more lanes, clearing Remote only, or clearing your search.",
          ),
        );
        panel.append(empty);
      } else {
        const list = el(doc, "div", "ld-list");
        for (const lead of visible) list.append(renderLeadCard(lead));
        panel.append(list);
      }
    } else if (activeTab === "messages") {
      panel.append(toolbar);
      const privacyNote = el(
        doc,
        "p",
        "ld-privacy-note",
        "Stored locally in SQLite. Message text stays on this computer and is never sent in any outbound request.",
      );
      panel.append(privacyNote);

      const msgsAll = payload.leads.filter(
        (l) => l.kind === "linkedin_message" && (showDismissed || l.status !== "dismissed"),
      );
      const counts = {
        all: msgsAll.length,
        unread: msgsAll.filter((m) => m.unread).length,
        inmail: msgsAll.filter((m) => m.inmail).length,
      };

      const chipRow = el(doc, "div", "ld-chip-row");
      /** @type {readonly [MessagesFilter, string][]} */
      const msgDefs = [
        ["all", "All"],
        ["unread", "Unread"],
        ["inmail", "InMail"],
      ];
      for (const [key, label] of msgDefs) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "ld-fchip";
        chip.dataset.focusId = `chip-messages:${key}`;
        chip.setAttribute("aria-pressed", String(messagesFilter === key));
        chip.append(el(doc, "span", "", label), el(doc, "span", "ld-fchip-n", String(counts[key])));
        chip.addEventListener("click", () => {
          messagesFilter = key;
          render();
        });
        chipRow.append(chip);
      }
      chipRow.append(dismissedBtn);
      panel.append(chipRow);

      const visible = filterMessages(payload.leads, {
        filter: messagesFilter,
        showDismissed,
        query: searchQuery,
      });

      if (visible.length === 0) {
        const empty = el(doc, "div", "ld-empty");
        empty.append(
          el(
            doc,
            "p",
            "ld-empty-title",
            msgsAll.length === 0 ? "No LinkedIn messages yet" : "No messages match these filters",
          ),
          el(
            doc,
            "p",
            "ld-empty-text",
            msgsAll.length === 0
              ? "Log recruiter outreach or InMail threads here to keep follow-ups in one local place."
              : "Switch the message filter or clear your search to see other threads.",
          ),
        );
        panel.append(empty);
      } else {
        const list = el(doc, "div", "ld-list");
        for (const lead of visible) list.append(renderLeadCard(lead));
        panel.append(list);
      }
    } else {
      panel.append(toolbar);

      // Region banner
      const regionBar = el(doc, "div", "ld-region-bar");
      const regionInfo = el(doc, "div", "ld-region-info");
      const hasTerms = payload.regionConfig.parsedTerms.length > 0;
      const regionTitle = payload.regionConfig.label.trim()
        ? `Active region: ${payload.regionConfig.label.trim()}`
        : hasTerms
          ? "Active region filter"
          : "Region filter: All regions";
      const regionDetail = hasTerms
        ? `Matching terms: ${payload.regionConfig.parsedTerms.join(", ")}`
        : "No region terms set yet. Configure cities or states to focus your on-site list.";
      regionInfo.append(
        el(doc, "p", "ld-region-title", regionTitle),
        el(doc, "p", "ld-region-terms", regionDetail),
      );

      const regionActions = el(doc, "div", "ld-region-actions");
      if (hasTerms) {
        const regToggle = doc.createElement("button");
        regToggle.type = "button";
        regToggle.className = "ld-fchip";
        regToggle.dataset.focusId = "chip-region-only";
        regToggle.setAttribute("aria-pressed", String(onsiteRegionOnly));
        regToggle.textContent = "Only matching region";
        regToggle.addEventListener("click", () => {
          onsiteRegionOnly = !onsiteRegionOnly;
          render();
        });
        regionActions.append(regToggle);
      }
      const editRegionBtn = doc.createElement("button");
      editRegionBtn.type = "button";
      editRegionBtn.className = "ld-btn ld-btn-sm";
      editRegionBtn.dataset.focusId = "inline-region";
      editRegionBtn.textContent = "Edit region";
      editRegionBtn.addEventListener("click", () => openRegionDialog(editRegionBtn));
      regionActions.append(editRegionBtn);
      regionBar.append(regionInfo, regionActions);
      panel.append(regionBar);

      const onsiteBase = payload.leads.filter((l) => {
        if (l.kind !== "onsite") return false;
        if (!showDismissed && l.status === "dismissed") return false;
        if (
          onsiteRegionOnly &&
          hasTerms &&
          !matchesRegionTerms(l.location, l.region, payload.regionConfig.parsedTerms)
        ) {
          return false;
        }
        return true;
      });
      const srcCounts = { all: onsiteBase.length, company: 0, boards: 0, other: 0 };
      for (const l of onsiteBase) srcCounts[classifySourceKind(l.source, l.url)] += 1;

      const chipRow = el(doc, "div", "ld-chip-row");
      /** @type {readonly [OnsiteSourceFilter, string][]} */
      const srcDefs = [
        ["all", "All sources"],
        ["company", "Company sites"],
        ["boards", "Job boards"],
        ["other", "Other"],
      ];
      for (const [key, label] of srcDefs) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "ld-fchip";
        chip.dataset.focusId = `chip-source:${key}`;
        chip.setAttribute("aria-pressed", String(onsiteSourceFilter === key));
        chip.append(
          el(doc, "span", "", label),
          el(doc, "span", "ld-fchip-n", String(srcCounts[key])),
        );
        chip.addEventListener("click", () => {
          onsiteSourceFilter = key;
          render();
        });
        chipRow.append(chip);
      }
      chipRow.append(dismissedBtn);
      panel.append(chipRow);

      const visible = filterOnsite(
        payload.leads,
        {
          sourceFilter: onsiteSourceFilter,
          regionOnly: onsiteRegionOnly && hasTerms,
          showDismissed,
          query: searchQuery,
        },
        payload.regionConfig.parsedTerms,
      );

      if (visible.length === 0) {
        const empty = el(doc, "div", "ld-empty");
        empty.append(
          el(
            doc,
            "p",
            "ld-empty-title",
            onsiteBase.length === 0 ? "No on-site roles in this region" : "No on-site leads match",
          ),
          el(
            doc,
            "p",
            "ld-empty-text",
            onsiteBase.length === 0
              ? "Add an on-site role or adjust your region filter terms to broaden the area."
              : "Switch the source filter or clear your search to see other on-site leads.",
          ),
        );
        panel.append(empty);
      } else {
        const list = el(doc, "div", "ld-list");
        for (const lead of visible) list.append(renderLeadCard(lead));
        panel.append(list);
      }
    }

    fragment.append(panel);
    root.replaceChildren(fragment);

    if (searchHadFocus) {
      const nextSearch = root.querySelector("#ld-search-input");
      if (nextSearch instanceof HTMLInputElement) {
        nextSearch.focus();
        if (selStart !== null && selEnd !== null) {
          nextSearch.setSelectionRange(selStart, selEnd);
        }
      }
    } else if (prevFocusId) {
      if (prevFocusId.startsWith("#")) {
        const byId = root.querySelector(prevFocusId);
        if (byId instanceof HTMLElement) byId.focus();
      } else {
        restoreFocus(prevFocusId);
      }
    }
  }

  void loadData({ background: false });

  return {
    element: root,
    /** @param {LeadTabId | null} nextTab */
    onRoute(nextTab) {
      const resolved = isValidLeadTab(nextTab) ? nextTab : DEFAULT_LEAD_TAB;
      if (resolved !== activeTab) {
        activeTab = resolved;
        pendingDelete = null;
        render();
      }
    },
    onRefresh() {
      void loadData({ background: true });
    },
    destroy() {
      destroyed = true;
      if (currentAbort) currentAbort.abort();
      closeActiveDialog();
    },
  };
}
