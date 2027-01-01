// @ts-check

/**
 * Ready to Send page: review teed-up application packets, save Approve / Skip / Hold
 * decisions locally, run Approve All with inline confirm and selective Undo, view
 * reply drafts with highlighted blanks, and track Career Costs.
 * Nothing on this page sends email, submits forms externally, or calls outside servers.
 */

import {
  approveAllButtonState,
  formatCountsSummary,
  formatIsoDate,
  formatMoney,
  formatApproveAllResult,
  formatUndoResult,
  nextDecisionValue,
} from "../ready-model.js";

/** @typedef {import("../ready-model.js").ReadyDecision} ReadyDecision */

/**
 * @typedef {object} ReadyFileRef
 * @property {string} name
 * @property {string} url
 * @property {boolean} exists
 */

/**
 * @typedef {object} ReadyPacketCard
 * @property {number} row
 * @property {string} packetId
 * @property {number} version
 * @property {"db" | "file"} source
 * @property {string} signature
 * @property {string} company
 * @property {string} role
 * @property {string} location
 * @property {string} pay
 * @property {number | null} fit
 * @property {string} reason
 * @property {string} applyUrl
 * @property {string} applyLabel
 * @property {ReadyFileRef | null} resume
 * @property {ReadyFileRef | null} cover
 * @property {string} coverNote
 * @property {boolean} needsCover
 * @property {string[]} notes
 * @property {"" | ReadyDecision} decision
 * @property {string} decidedAt
 * @property {boolean} held
 */

/**
 * @typedef {object} ReadyReplyDraft
 * @property {string} title
 * @property {string} channel
 * @property {string} threadUrl
 * @property {{ text: string; blank: boolean }[]} parts
 * @property {number} blanks
 * @property {{ label: string; file: ReadyFileRef }[]} attachments
 * @property {true} notSent
 */

/**
 * @typedef {object} ReadyCareerCostItem
 * @property {string} id
 * @property {"db" | "file"} source
 * @property {string} service
 * @property {string} plan
 * @property {number} amount
 * @property {number} tax
 * @property {string} lastCharge
 * @property {string} nextCharge
 * @property {"stated" | "estimate"} nextChargeKind
 * @property {number} nextAmount
 * @property {"stated" | "estimate"} nextAmountKind
 * @property {"monthly" | "annual"} cycle
 * @property {"career" | "tools"} category
 * @property {string} notes
 * @property {string} sourceDate
 * @property {boolean} soonest
 */

/**
 * @typedef {object} ReadyPayload
 * @property {string} updated
 * @property {string} title
 * @property {ReadyPacketCard[]} ready
 * @property {ReadyPacketCard[]} held
 * @property {ReadyReplyDraft | null} replyDraft
 * @property {{ row: number; company: string }[]} rebuild
 * @property {{ ready: number; approved: number; pending: number; approvable: number; incompletePending: number; held: number }} counts
 * @property {{
 *   updated: string;
 *   notes: string;
 *   monthlyTotal: number;
 *   annualMonthly: number;
 *   monthlyEquivalent: number;
 *   soonest: { service: string; plan: string; nextCharge: string; nextAmount: number; nextChargeKind: "stated" | "estimate" } | null;
 *   items: ReadyCareerCostItem[];
 * }} careerCosts
 * @property {{ updated: string; note: string; items: { name: string; firm: string; role: string; location: string; pay: string; date: string; kind: "interview" | "recruiter"; note: string }[] }} recruiters
 * @property {{ updated: string; source: string; tools: { name: string; result: string; note: string }[]; needsUser: { id: string; title: string; detail: string; required: boolean }[]; failing: number }} toolHealth
 * @property {{ canUndo: boolean; count: number; batchId?: string }} undoState
 */

/**
 * @typedef {{ kind: "decision"; row: number; decision: ReadyDecision } | { kind: "remove"; row: number } | { kind: "approve-all" }} FocusTarget
 */

/** @type {Record<ReadyDecision, string>} */
const DECISION_LABELS = {
  approve: "Approve",
  skip: "Skip",
  hold: "Hold",
};

/** @type {readonly ReadyDecision[]} */
const DECISION_ORDER = ["approve", "skip", "hold"];

/**
 * @param {unknown} body
 * @param {string} fallback
 * @returns {string}
 */
function extractErrorMessage(body, fallback) {
  if (body && typeof body === "object") {
    const rec = /** @type {Record<string, unknown>} */ (body);
    if (typeof rec.error === "string" && rec.error.trim()) return rec.error.trim();
    if (rec.error && typeof rec.error === "object") {
      const errObj = /** @type {Record<string, unknown>} */ (rec.error);
      if (typeof errObj.message === "string" && errObj.message.trim()) return errObj.message.trim();
    }
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
  }
  return fallback;
}

/**
 * @param {Document} doc
 * @param {string} tag
 * @param {Record<string, string | boolean | null | undefined>} [attrs]
 * @param {...(Node | string | null | false | undefined)} kids
 * @returns {HTMLElement}
 */
function el(doc, tag, attrs = {}, ...kids) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === "class") node.className = String(v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids) {
    if (kid == null || kid === false) continue;
    node.append(typeof kid === "string" ? doc.createTextNode(kid) : kid);
  }
  return node;
}

/**
 * @param {string} url
 * @param {"POST" | "DELETE"} method
 * @param {unknown} body
 * @returns {Promise<Response>}
 */
function apiWrite(url, method, body) {
  return fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
    },
    body: JSON.stringify(body ?? {}),
  });
}

/**
 * @param {Document} doc
 * @returns {{ element: HTMLElement; onRefresh: () => void; destroy: () => void }}
 */
export function mountReady(doc) {
  const root = el(doc, "section", { class: "ready-page", "aria-labelledby": "ready-heading" });

  // Top header row
  const titleEl = el(doc, "h1", { id: "ready-heading", class: "ready-title" }, "Ready to Send");
  const countsEl = el(doc, "p", {
    id: "ready-counts",
    class: "ready-counts",
    "aria-live": "polite",
  });
  const headerLeft = el(doc, "div", { class: "ready-header-left" }, titleEl, countsEl);

  const addPacketBtn = /** @type {HTMLButtonElement} */ (
    el(
      doc,
      "button",
      {
        type: "button",
        class: "ready-btn",
        id: "ready-add-toggle",
        "aria-expanded": "false",
        "aria-controls": "ready-composer",
      },
      "Add packet",
    )
  );
  const approveAllBtn = /** @type {HTMLButtonElement} */ (
    el(
      doc,
      "button",
      { type: "button", class: "ready-approve-btn", id: "ready-approve-all", hidden: true },
      "Approve All",
    )
  );
  const approveNote = el(doc, "span", {
    id: "ready-approve-note",
    class: "ready-approve-note",
    role: "status",
    "aria-live": "polite",
  });
  const undoBtn = /** @type {HTMLButtonElement} */ (
    el(
      doc,
      "button",
      { type: "button", class: "ready-undo-link", id: "ready-undo-btn", hidden: true },
      "Undo",
    )
  );
  const approveWrap = el(
    doc,
    "span",
    { class: "ready-approve-wrap" },
    approveAllBtn,
    approveNote,
    undoBtn,
  );
  const headerActions = el(
    doc,
    "div",
    { class: "ready-header-actions" },
    addPacketBtn,
    approveWrap,
  );
  const header = el(doc, "header", { class: "ready-header" }, headerLeft, headerActions);

  // Safety banner
  const safeBanner = el(
    doc,
    "p",
    { class: "ready-safe", id: "ready-safe" },
    "Nothing is sent or submitted from this page. Open each file, read it, then apply yourself. Your Approve / Skip / Hold choice is saved here only.",
  );

  // KPI strip
  const kpiReadyVal = el(doc, "p", { class: "ready-kpi-value", id: "ready-kpi-ready" }, "0");
  const kpiApprovedVal = el(doc, "p", { class: "ready-kpi-value", id: "ready-kpi-approved" }, "0");
  const kpiPendingVal = el(doc, "p", { class: "ready-kpi-value", id: "ready-kpi-pending" }, "0");
  const kpiHeldVal = el(doc, "p", { class: "ready-kpi-value", id: "ready-kpi-held" }, "0");
  const kpiGrid = el(
    doc,
    "div",
    { class: "ready-kpi-grid", "aria-label": "Queue summary" },
    el(
      doc,
      "div",
      { class: "ready-kpi" },
      el(doc, "p", { class: "ready-kpi-label" }, "Ready"),
      kpiReadyVal,
    ),
    el(
      doc,
      "div",
      { class: "ready-kpi" },
      el(doc, "p", { class: "ready-kpi-label" }, "Approved"),
      kpiApprovedVal,
    ),
    el(
      doc,
      "div",
      { class: "ready-kpi" },
      el(doc, "p", { class: "ready-kpi-label" }, "Undecided"),
      kpiPendingVal,
    ),
    el(
      doc,
      "div",
      { class: "ready-kpi" },
      el(doc, "p", { class: "ready-kpi-label" }, "Held or skipped"),
      kpiHeldVal,
    ),
  );

  // Inline Add Packet composer
  const composerError = el(doc, "p", { class: "ready-form-error", role: "alert" });
  const inputCompany = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-company",
      type: "text",
      required: true,
      maxlength: "80",
      placeholder: "Northwind Labs",
    })
  );
  const inputRole = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-role",
      type: "text",
      required: true,
      maxlength: "120",
      placeholder: "Platform Engineer",
    })
  );
  const inputLocation = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-location",
      type: "text",
      maxlength: "80",
      placeholder: "Remote (US)",
    })
  );
  const inputPay = /** @type {HTMLInputElement} */ (
    el(doc, "input", { id: "rp-pay", type: "text", maxlength: "80", placeholder: "$110k-$130k" })
  );
  const inputFit = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-fit",
      type: "number",
      min: "0",
      max: "5",
      step: "0.1",
      placeholder: "4.4",
    })
  );
  const inputApplyUrl = /** @type {HTMLInputElement} */ (
    el(doc, "input", { id: "rp-url", type: "url", maxlength: "500", placeholder: "Apply page URL" })
  );
  const inputResume = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-resume",
      type: "text",
      maxlength: "170",
      placeholder: "northwind-resume.pdf",
    })
  );
  const inputCover = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-cover",
      type: "text",
      maxlength: "170",
      placeholder: "northwind-cover.pdf",
    })
  );
  const inputReason = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      id: "rp-reason",
      type: "text",
      maxlength: "300",
      placeholder: "Strong domain match and clear scope.",
    })
  );

  const composerSaveBtn = /** @type {HTMLButtonElement} */ (
    el(doc, "button", { type: "submit", class: "ready-btn is-primary" }, "Save packet")
  );
  const composerCancelBtn = /** @type {HTMLButtonElement} */ (
    el(doc, "button", { type: "button", class: "ready-btn is-ghost" }, "Cancel")
  );

  const composerForm = /** @type {HTMLFormElement} */ (
    el(
      doc,
      "form",
      { id: "ready-composer", class: "ready-composer", hidden: true },
      el(doc, "h2", { class: "ready-composer-title" }, "Add application packet"),
      el(
        doc,
        "div",
        { class: "ready-form-grid" },
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-company" }, "Company"),
          inputCompany,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-role" }, "Role"),
          inputRole,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-location" }, "Location"),
          inputLocation,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-pay" }, "Pay"),
          inputPay,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-fit" }, "Fit score (0 to 5)"),
          inputFit,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-url" }, "Apply link (https)"),
          inputApplyUrl,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-resume" }, "Resume file name"),
          inputResume,
        ),
        el(
          doc,
          "div",
          { class: "ready-field" },
          el(doc, "label", { for: "rp-cover" }, "Cover letter file name"),
          inputCover,
        ),
        el(
          doc,
          "div",
          { class: "ready-field ready-field-wide" },
          el(doc, "label", { for: "rp-reason" }, "Why this role fits"),
          inputReason,
        ),
      ),
      composerError,
      el(doc, "div", { class: "ready-form-actions" }, composerSaveBtn, composerCancelBtn),
    )
  );

  // Content sections
  const readyList = el(doc, "section", {
    id: "ready-list",
    class: "ready-list",
    "aria-label": "Ready to send packets",
  });
  const replySection = el(doc, "section", { id: "ready-reply", "aria-label": "Reply draft" });
  const costsSection = el(doc, "section", { id: "ready-costs", "aria-label": "Career costs" });

  const heldSum = el(doc, "summary", { id: "ready-held-sum" });
  const heldBody = el(doc, "div", { id: "ready-held", class: "ready-details-body" });
  const heldBox = el(
    doc,
    "details",
    { id: "ready-held-box", class: "ready-details", hidden: true },
    heldSum,
    heldBody,
  );

  const recruitersSum = el(doc, "summary", { id: "ready-recruiters-sum" });
  const recruitersNote = el(doc, "p", { id: "ready-recruiters-note", class: "ready-foot" });
  const recruitersBody = el(doc, "div", { id: "ready-recruiters", class: "ready-details-body" });
  const recruitersBox = el(
    doc,
    "details",
    { id: "ready-recruiters-box", class: "ready-details", hidden: true },
    recruitersSum,
    recruitersNote,
    recruitersBody,
  );

  const healthSum = el(doc, "summary", { id: "ready-health-sum" });
  const healthBody = el(doc, "div", { id: "ready-health", class: "ready-details-body" });
  const healthBox = el(
    doc,
    "details",
    { id: "ready-health-box", class: "ready-details", hidden: true },
    healthSum,
    healthBody,
  );

  const rebuildFoot = el(doc, "p", { id: "ready-rebuild", class: "ready-foot" });
  const stampFoot = el(doc, "p", { id: "ready-stamp", class: "ready-foot" });

  root.append(
    header,
    safeBanner,
    kpiGrid,
    composerForm,
    readyList,
    replySection,
    costsSection,
    heldBox,
    recruitersBox,
    healthBox,
    rebuildFoot,
    stampFoot,
  );

  // State
  /** @type {ReadyPayload | null} */
  let lastPayload = null;
  let confirmingApproveAll = false;
  /** @type {number[]} */
  /** @type {{ row: number; signature: string }[]} */
  let confirmApprovePackets = [];
  /** @type {number[]} */
  let confirmEligibleRows = [];
  let confirmApprovable = 0;
  /** @type {number | null} */
  let confirmTimer = null;
  /** @type {number | null} */
  let noteTimer = null;
  /** @type {number | null} */
  let pendingDeleteRow = null;
  /** @type {FocusTarget | null} */
  let restoreFocusTarget = null;
  let destroyed = false;
  let loadSeq = 0;

  /**
   * @param {string} text
   * @param {boolean} [showUndo]
   */
  function setApproveNote(text, showUndo) {
    if (noteTimer !== null) {
      window.clearTimeout(noteTimer);
      noteTimer = null;
    }
    approveNote.textContent = text;
    if (showUndo !== undefined) {
      undoBtn.hidden = !showUndo;
    }
  }

  // Keep the detailed Approve All result across live refreshes while the same
  // batch, with the same number of undoable packets, can still be undone.
  /** @type {{ text: string; count: number; batchId: string } | null} */
  let approveAllResult = null;
  /** @type {string | undefined} */
  let displayedUndoBatch = undefined;
  let approvingAll = false;

  /** @param {{ count: number; batchId?: string }} state */
  function undoNote(state) {
    if (
      approveAllResult &&
      approveAllResult.count === state.count &&
      approveAllResult.batchId === state.batchId
    ) {
      return approveAllResult.text;
    }
    approveAllResult = null;
    return `Approve All changed ${state.count}.`;
  }

  function syncUndoBanner() {
    if (!lastPayload || confirmingApproveAll) return;
    if (lastPayload.undoState.canUndo) {
      displayedUndoBatch = lastPayload.undoState.batchId;
      if (!approveNote.textContent || undoBtn.hidden === false) {
        approveNote.textContent = undoNote(lastPayload.undoState);
      }
      undoBtn.hidden = false;
    } else {
      approveAllResult = null;
      displayedUndoBatch = undefined;
      if (!undoBtn.hidden) {
        undoBtn.hidden = true;
        approveNote.textContent = "";
      }
    }
  }

  /** @param {ReadyPayload["undoState"]} state */
  function showUndoState(state) {
    if (state.canUndo) {
      displayedUndoBatch = state.batchId;
      setApproveNote(undoNote(state), true);
    } else {
      displayedUndoBatch = undefined;
      approveAllResult = null;
      setApproveNote("", false);
    }
  }

  function syncApproveAll() {
    if (!lastPayload) return;
    const st = approveAllButtonState(lastPayload.counts, confirmingApproveAll, confirmApprovable);
    approveAllBtn.hidden = st.hidden;
    approveAllBtn.disabled = st.disabled || approvingAll;
    approveAllBtn.textContent = st.label;
    approveAllBtn.title = st.title;
    approveAllBtn.classList.toggle("is-confirming", confirmingApproveAll && !st.disabled);
  }

  function cancelApproveConfirm() {
    if (!confirmingApproveAll) return;
    confirmingApproveAll = false;
    confirmApprovePackets = [];
    confirmEligibleRows = [];
    confirmApprovable = 0;
    if (confirmTimer !== null) {
      window.clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    if (lastPayload?.undoState.canUndo) {
      displayedUndoBatch = lastPayload.undoState.batchId;
      setApproveNote(undoNote(lastPayload.undoState), true);
    } else {
      displayedUndoBatch = undefined;
      setApproveNote("", false);
    }
    syncApproveAll();
  }

  /**
   * @param {FocusTarget | null} target
   */
  function applyFocusTarget(target) {
    if (!target || destroyed) return;
    if (target.kind === "approve-all" && !approveAllBtn.hidden && !approveAllBtn.disabled) {
      approveAllBtn.focus();
      return;
    }
    if (target.kind === "decision") {
      const btn = root.querySelector(
        `.ready-card[data-row="${target.row}"] button[data-decision="${target.decision}"]`,
      );
      if (btn instanceof HTMLElement) {
        if (heldBox.contains(btn) && !heldBox.hasAttribute("open")) {
          heldSum.focus();
        } else {
          btn.focus();
        }
        return;
      }
    }
    if (target.kind === "remove") {
      const btn = root.querySelector(
        `.ready-card[data-row="${target.row}"] button[data-remove="1"]`,
      );
      if (btn instanceof HTMLElement) btn.focus();
    }
  }

  /**
   * @param {number} row
   * @param {"" | ReadyDecision} current
   * @param {ReadyDecision} clicked
   */
  async function handleDecide(row, current, clicked) {
    const next = nextDecisionValue(current, clicked);
    restoreFocusTarget = { kind: "decision", row, decision: clicked };
    // Send the identity of the packet shown on this card so a stale tab cannot decide a replacement.
    const shown = lastPayload
      ? [...lastPayload.ready, ...lastPayload.held].find((c) => c.row === row)
      : undefined;
    if (!shown) {
      setApproveNote("This packet is no longer in the queue. Refreshing.");
      await load();
      return;
    }
    try {
      const res = await apiWrite("/api/ready/decision", "POST", {
        row,
        decision: next,
        packetId: shown.packetId,
        signature: shown.signature,
      });
      const body = /** @type {unknown} */ (await res.json().catch(() => null));
      if (!res.ok) {
        const message = extractErrorMessage(body, "Could not save decision.");
        await load();
        setApproveNote(message);
        return;
      }
      await load();
    } catch {
      setApproveNote("Could not save decision. Check that the server is running.");
    }
  }

  /**
   * @param {number} row
   * @param {number} version
   * @param {string} packetId
   */
  async function handleDeletePacket(row, version, packetId) {
    if (pendingDeleteRow !== row) {
      pendingDeleteRow = row;
      restoreFocusTarget = { kind: "remove", row };
      if (lastPayload) render(lastPayload);
      return;
    }
    pendingDeleteRow = null;
    try {
      const res = await apiWrite("/api/ready/packet", "DELETE", { row, version, packetId });
      const body = /** @type {unknown} */ (await res.json().catch(() => null));
      if (!res.ok) {
        const message = extractErrorMessage(body, "Could not remove packet.");
        await load();
        setApproveNote(message);
        return;
      }
      await load();
    } catch {
      setApproveNote("Could not remove packet.");
    }
  }

  async function handleApproveAll() {
    if (!lastPayload || approvingAll) return;
    const approvable = lastPayload.counts.approvable;
    if (approvable <= 0) return;
    if (!confirmingApproveAll) {
      confirmingApproveAll = true;
      // Send every reviewed row; the server approves the complete ones and skips the rest.
      // Only packets that are approvable right now, bound to the signature shown on screen.
      const pendingNow = lastPayload.ready.filter((c) => c.decision !== "approve");
      // Every reviewed pending packet, bound to its signature, plus which of them were approvable.
      confirmApprovePackets = pendingNow.map((c) => ({ row: c.row, signature: c.signature }));
      confirmEligibleRows = pendingNow.filter((c) => !c.needsCover).map((c) => c.row);
      confirmApprovable = approvable;
      setApproveNote(
        lastPayload.counts.incompletePending > 0
          ? "Skip and Hold stay as they are. Packets that still need a cover letter are skipped."
          : "Skip and Hold stay as they are.",
        false,
      );
      syncApproveAll();
      if (confirmTimer !== null) window.clearTimeout(confirmTimer);
      confirmTimer = window.setTimeout(() => {
        if (!destroyed) cancelApproveConfirm();
      }, 6000);
      return;
    }
    const packetsToApprove = [...confirmApprovePackets];
    const eligibleRows = [...confirmEligibleRows];
    confirmingApproveAll = false;
    confirmApprovePackets = [];
    confirmEligibleRows = [];
    confirmApprovable = 0;
    if (confirmTimer !== null) {
      window.clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    approvingAll = true;
    approveAllBtn.disabled = true;
    try {
      const res = await apiWrite("/api/ready/approve-all", "POST", {
        packets: packetsToApprove,
        eligible: eligibleRows,
      });
      const out =
        /** @type {{ ok?: boolean; count?: number; skippedCount?: number; canUndo?: boolean; batchId?: string; error?: unknown }} */ (
          await res.json().catch(() => ({}))
        );
      if (!res.ok || !out.ok) {
        setApproveNote(`Could not approve: ${extractErrorMessage(out, "error")}`);
        await load();
        return;
      }
      await loadCurrent();
      if (destroyed) return;
      const count = Number(out.count ?? 0);
      const skipped = Number(out.skippedCount ?? 0);
      const result = formatApproveAllResult(count, skipped);
      const state = lastPayload?.undoState;

      if (count === 0) {
        // Show immediate feedback without attaching it to an earlier batch.
        if (state) {
          if (
            approveAllResult &&
            (!state.canUndo ||
              approveAllResult.batchId !== state.batchId ||
              approveAllResult.count !== state.count)
          ) {
            approveAllResult = null;
          }
          displayedUndoBatch = state.canUndo ? state.batchId : undefined;
          setApproveNote(result, state.canUndo);
        } else {
          approveAllResult = null;
          displayedUndoBatch = undefined;
          setApproveNote(result, false);
        }
        return;
      }

      if (state) {
        // The queue read after the approval response is the current saved state.
        if (state.canUndo && out.batchId !== undefined && state.batchId === out.batchId) {
          approveAllResult = { text: result, count, batchId: out.batchId };
        }
        if (state.canUndo && state.batchId === out.batchId && state.count !== count) {
          showUndoState(state);
        } else if (state.canUndo && state.batchId === out.batchId) {
          displayedUndoBatch = state.batchId;
          setApproveNote(result, true);
        } else {
          showUndoState(state);
        }
        return;
      }

      // The refresh failed; retain the approved batch so Undo still targets it.
      approveAllResult =
        out.canUndo && out.batchId !== undefined
          ? { text: result, count, batchId: out.batchId }
          : null;
      displayedUndoBatch = out.canUndo ? out.batchId : undefined;
      setApproveNote(result, Boolean(out.canUndo));
    } catch {
      setApproveNote("Could not approve. Is the local server running?");
      await load();
    } finally {
      approvingAll = false;
      if (!destroyed) syncApproveAll();
    }
  }

  async function handleUndoApproveAll() {
    if (displayedUndoBatch === undefined) {
      undoBtn.hidden = true;
      await loadCurrent();
      if (!destroyed) syncUndoBanner();
      return;
    }
    if (approvingAll) return;
    try {
      const res = await apiWrite("/api/ready/approve-all/undo", "POST", {
        batchId: displayedUndoBatch,
      });
      const out =
        /** @type {{ ok?: boolean; restored?: number[]; kept?: number[]; error?: unknown }} */ (
          await res.json().catch(() => ({}))
        );
      await loadCurrent();
      if (destroyed) return;
      if (confirmingApproveAll) {
        // Preserve the confirmation message; canceling shows the current Undo state.
        displayedUndoBatch = undefined;
        undoBtn.hidden = true;
        return;
      }
      if (!res.ok || !out.ok) {
        setApproveNote(extractErrorMessage(out, "Nothing to undo."));
        return;
      }
      const restored = Array.isArray(out.restored) ? out.restored.length : 0;
      const kept = Array.isArray(out.kept) ? out.kept.length : 0;
      if (!approveAllBtn.hidden && !approveAllBtn.disabled) approveAllBtn.focus();
      if (lastPayload?.undoState.canUndo) {
        // Another tab approved a new batch while this Undo was completing.
        showUndoState(lastPayload.undoState);
        return;
      }
      displayedUndoBatch = undefined;
      approveAllResult = null;
      setApproveNote(formatUndoResult(restored, kept), false);
      noteTimer = window.setTimeout(() => {
        noteTimer = null;
        if (destroyed) return;
        if (confirmingApproveAll) return;
        if (lastPayload?.undoState.canUndo) showUndoState(lastPayload.undoState);
        else setApproveNote("", false);
      }, 6000);
    } catch {
      setApproveNote("Could not undo Approve All.");
    }
  }

  /**
   * @param {ReadyFileRef | null} ref
   * @param {string} label
   * @param {string} fallbackText
   * @param {boolean} [warn]
   * @returns {HTMLElement}
   */
  function fileButton(ref, label, fallbackText, warn = false) {
    if (!ref) {
      return el(
        doc,
        "span",
        { class: warn ? "ready-btn is-warn" : "ready-btn is-off" },
        fallbackText,
      );
    }
    if (!ref.exists) {
      return el(
        doc,
        "span",
        { class: warn ? "ready-btn is-warn" : "ready-btn is-off", title: ref.name },
        warn ? `${label} (file missing). Cover letter still needed.` : `${label} (file missing)`,
      );
    }
    return el(
      doc,
      "a",
      { class: "ready-btn", href: ref.url, target: "_blank", rel: "noopener noreferrer" },
      label,
    );
  }

  /**
   * @param {ReadyPacketCard} c
   * @param {number} index
   * @returns {HTMLElement}
   */
  function renderPacketCard(c, index) {
    const segButtons = DECISION_ORDER.map((d) => {
      const btn = el(
        doc,
        "button",
        {
          type: "button",
          "data-decision": d,
          "aria-pressed": String(c.decision === d),
        },
        DECISION_LABELS[d],
      );
      btn.addEventListener("click", () => {
        void handleDecide(c.row, c.decision, d);
      });
      return btn;
    });
    const seg = el(
      doc,
      "div",
      { class: "ready-seg", role: "group", "aria-label": `Decision for ${c.company}` },
      ...segButtons,
    );

    const statusBadge =
      c.decision === "approve"
        ? el(doc, "span", { class: "ready-badge is-ok" }, "Approved")
        : c.decision === "hold"
          ? el(doc, "span", { class: "ready-badge" }, "On hold")
          : c.decision === "skip"
            ? el(doc, "span", { class: "ready-badge" }, "Skipped")
            : null;

    const fitBox =
      c.fit !== null
        ? el(
            doc,
            "div",
            {
              class: `ready-fit${c.fit < 4 ? " is-low" : ""}`,
              title: "Fit score out of 5. Under 4.0 means review carefully.",
            },
            el(doc, "b", {}, c.fit.toFixed(1)),
            el(doc, "small", {}, "Fit"),
          )
        : null;

    const metaParts = [c.location, c.pay, `row ${c.row}`].filter(Boolean).join(" | ");

    const applyEl = c.applyUrl
      ? el(
          doc,
          "a",
          {
            class: "ready-btn is-primary",
            href: c.applyUrl,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          `${c.applyLabel} \u2197`,
        )
      : el(doc, "span", { class: "ready-btn is-off" }, "No apply link");

    const removeBtn =
      c.source === "db"
        ? (() => {
            const b = el(
              doc,
              "button",
              { type: "button", class: "ready-btn is-ghost", "data-remove": "1" },
              pendingDeleteRow === c.row ? "Confirm remove" : "Remove",
            );
            b.addEventListener("click", () => {
              void handleDeletePacket(c.row, c.version, c.packetId);
            });
            return b;
          })()
        : null;

    const notesList = c.notes.length
      ? el(doc, "ul", { class: "ready-notes" }, ...c.notes.map((n) => el(doc, "li", {}, n)))
      : null;

    const cardClasses = [
      "ready-card",
      c.decision === "approve" ? "is-approved" : "",
      c.held ? "is-held" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return el(
      doc,
      "article",
      { class: cardClasses, "data-row": String(c.row) },
      el(
        doc,
        "div",
        { class: "ready-card-top" },
        c.held
          ? null
          : el(doc, "div", { class: "ready-rank", title: "Order to apply in" }, String(index + 1)),
        el(
          doc,
          "div",
          { class: "ready-who" },
          el(doc, "h2", {}, c.company, statusBadge),
          el(doc, "p", { class: "ready-role" }, c.role),
          el(doc, "p", { class: "ready-meta" }, metaParts),
        ),
        fitBox,
      ),
      c.reason ? el(doc, "p", { class: "ready-reason" }, c.reason) : null,
      notesList,
      el(
        doc,
        "div",
        { class: "ready-actions" },
        fileButton(
          c.resume,
          c.resume && /\.docx$/i.test(c.resume.name) ? "Resume DOCX" : "Resume PDF",
          "No resume",
        ),
        fileButton(
          c.cover,
          c.cover && /\.docx$/i.test(c.cover.name) ? "Cover letter DOCX" : "Cover letter PDF",
          c.coverNote,
          c.needsCover,
        ),
        applyEl,
        removeBtn,
        seg,
      ),
    );
  }

  /**
   * @param {ReadyReplyDraft} r
   * @returns {HTMLElement}
   */
  function renderReplyDraft(r) {
    const fullText = r.parts.map((p) => p.text).join("");
    const copyBtn = el(doc, "button", { type: "button", class: "ready-btn" }, "Copy draft");
    copyBtn.addEventListener("click", () => {
      if (!navigator.clipboard) return;
      void navigator.clipboard.writeText(fullText).then(
        () => {
          if (destroyed) return;
          copyBtn.textContent = "Copied";
          window.setTimeout(() => {
            if (!destroyed) copyBtn.textContent = "Copy draft";
          }, 1500);
        },
        () => {
          if (!destroyed) copyBtn.textContent = "Copy failed";
        },
      );
    });

    const draftNodes = r.parts.map((p) =>
      p.blank ? el(doc, "mark", { class: "ready-blank" }, p.text) : doc.createTextNode(p.text),
    );

    const attachmentNodes = r.attachments.map((a) =>
      a.file.exists
        ? el(
            doc,
            "a",
            { class: "ready-btn", href: a.file.url, target: "_blank", rel: "noopener noreferrer" },
            a.label,
          )
        : el(doc, "span", { class: "ready-btn is-off" }, `${a.label} (missing)`),
    );

    const blankWord = r.blanks === 1 ? "blank" : "blanks";
    const metaText = [r.channel, `${r.blanks} ${blankWord} to fill (highlighted)`]
      .filter(Boolean)
      .join(" | ");

    return el(
      doc,
      "article",
      { class: "ready-card" },
      el(
        doc,
        "h2",
        { class: "ready-composer-title" },
        r.title,
        " ",
        el(doc, "span", { class: "ready-badge" }, "NOT SENT"),
      ),
      el(doc, "p", { class: "ready-meta" }, metaText),
      el(doc, "div", { class: "ready-draft-body" }, ...draftNodes),
      el(
        doc,
        "div",
        { class: "ready-actions" },
        copyBtn,
        ...attachmentNodes,
        r.threadUrl
          ? el(
              doc,
              "a",
              {
                class: "ready-btn is-primary",
                href: r.threadUrl,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              "Open thread \u2197",
            )
          : null,
      ),
    );
  }

  /**
   * @param {ReadyPayload["careerCosts"]} d
   * @returns {HTMLElement}
   */
  function renderCareerCosts(d) {
    const soon = d.soonest;
    const head = el(
      doc,
      "div",
      { class: "ready-costs-head" },
      el(
        doc,
        "div",
        {},
        el(doc, "h2", {}, "Career costs"),
        el(
          doc,
          "p",
          { class: "ready-meta" },
          "Job-search and career subscriptions. Nothing here cancels or changes a plan.",
        ),
      ),
      el(
        doc,
        "div",
        {
          class: "ready-fit",
          title: "Expected monthly total of active monthly plans, using the next charge amount.",
        },
        el(doc, "b", {}, `$${formatMoney(d.monthlyTotal)}`),
        el(doc, "small", {}, "Per month"),
      ),
    );

    const soonLine = soon
      ? el(
          doc,
          "p",
          { class: "ready-costs-soon" },
          "Soonest renewal: ",
          el(doc, "b", {}, soon.plan ? `${soon.service}: ${soon.plan}` : soon.service),
          " on ",
          el(doc, "b", {}, formatIsoDate(soon.nextCharge)),
          ` ($${formatMoney(soon.nextAmount)})`,
          soon.nextChargeKind === "estimate" ? " (estimate)" : "",
        )
      : null;

    const rows = d.items.map((it) =>
      el(
        doc,
        "tr",
        { class: it.soonest ? "is-soonest" : "" },
        el(doc, "td", {}, it.service),
        el(doc, "td", {}, it.plan),
        el(
          doc,
          "td",
          {},
          formatIsoDate(it.nextCharge),
          it.nextChargeKind === "estimate"
            ? el(doc, "span", { class: "ready-est" }, " estimate")
            : null,
        ),
        el(doc, "td", {}, `$${formatMoney(it.nextAmount)}${it.cycle === "annual" ? "/yr" : ""}`),
        el(doc, "td", {}, it.category),
      ),
    );

    const table = el(
      doc,
      "div",
      { class: "ready-table-wrap" },
      el(
        doc,
        "table",
        { class: "ready-table" },
        el(
          doc,
          "thead",
          {},
          el(
            doc,
            "tr",
            {},
            el(doc, "th", {}, "Service"),
            el(doc, "th", {}, "Plan"),
            el(doc, "th", {}, "Next charge"),
            el(doc, "th", {}, "Amount"),
            el(doc, "th", {}, "Category"),
          ),
        ),
        el(doc, "tbody", {}, ...rows),
      ),
    );

    const extra = d.annualMonthly
      ? el(
          doc,
          "p",
          { class: "ready-foot" },
          `Plus $${formatMoney(d.annualMonthly)}/month equivalent from annual items. Combined monthly equivalent: $${formatMoney(d.monthlyEquivalent)}.`,
        )
      : null;

    return el(doc, "article", { class: "ready-card" }, head, soonLine, table, extra);
  }

  /** @returns {FocusTarget | null} */
  function captureActiveFocus() {
    const active = doc.activeElement;
    if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
    if (active === approveAllBtn) return { kind: "approve-all" };
    const cardEl = active.closest(".ready-card[data-row]");
    if (!cardEl) return null;
    const row = Number(cardEl.getAttribute("data-row"));
    if (!Number.isInteger(row)) return null;
    const dec = active.getAttribute("data-decision");
    if (dec === "approve" || dec === "skip" || dec === "hold") {
      return { kind: "decision", row, decision: dec };
    }
    if (active.getAttribute("data-remove") === "1") {
      return { kind: "remove", row };
    }
    return null;
  }

  /**
   * @param {ReadyPayload} d
   */
  function render(d) {
    const activeFocus = restoreFocusTarget ?? captureActiveFocus();
    restoreFocusTarget = null;
    lastPayload = d;
    syncApproveAll();

    countsEl.textContent = formatCountsSummary(d.counts);
    kpiReadyVal.textContent = String(d.counts.ready);
    kpiApprovedVal.textContent = String(d.counts.approved);
    kpiPendingVal.textContent = String(d.counts.pending);
    kpiHeldVal.textContent = String(d.counts.held);

    if (d.ready.length > 0) {
      readyList.replaceChildren(...d.ready.map((c, idx) => renderPacketCard(c, idx)));
    } else {
      readyList.replaceChildren(
        el(doc, "p", { class: "ready-empty" }, "No packets are ready right now."),
      );
    }

    if (d.replyDraft) {
      replySection.replaceChildren(renderReplyDraft(d.replyDraft));
    } else {
      replySection.replaceChildren();
    }

    if (d.careerCosts.items.length > 0) {
      costsSection.replaceChildren(renderCareerCosts(d.careerCosts));
    } else {
      costsSection.replaceChildren();
    }

    heldBox.hidden = d.held.length === 0;
    heldSum.textContent = `On hold or skipped (${d.held.length}). Not on your ready list.`;
    heldBody.replaceChildren(...d.held.map((c, idx) => renderPacketCard(c, idx)));

    const rec = d.recruiters;
    recruitersBox.hidden = rec.items.length === 0;
    recruitersSum.textContent = rec.items.length
      ? `Recruiters waiting (${rec.items.length}). Info only; no draft yet.`
      : "";
    recruitersNote.textContent = rec.note || "";
    recruitersBody.replaceChildren(
      ...rec.items.map((r) =>
        el(
          doc,
          "div",
          { class: "ready-rec-row" },
          el(
            doc,
            "div",
            { class: "ready-who" },
            el(
              doc,
              "b",
              {},
              r.name,
              " ",
              el(
                doc,
                "span",
                { class: "ready-badge" },
                r.kind === "interview" ? "Interview" : "Recruiter",
              ),
            ),
            el(doc, "p", { class: "ready-role" }, [r.firm, r.role].filter(Boolean).join(" | ")),
            el(
              doc,
              "p",
              { class: "ready-meta" },
              [r.location, r.pay, r.date].filter(Boolean).join(" | "),
            ),
            r.note ? el(doc, "p", { class: "ready-meta" }, r.note) : null,
          ),
        ),
      ),
    );

    const th = d.toolHealth;
    healthBox.hidden = th.tools.length === 0;
    healthSum.textContent = th.tools.length ? `Tool health (${th.failing} need attention).` : "";
    healthBody.replaceChildren(
      ...th.tools.map((t) =>
        el(
          doc,
          "div",
          { class: "ready-health-row" },
          el(doc, "span", { class: `ready-dot is-${t.result}` }, t.result),
          el(
            doc,
            "div",
            {},
            el(doc, "b", {}, t.name),
            t.note ? el(doc, "p", { class: "ready-meta" }, t.note) : null,
          ),
        ),
      ),
    );

    rebuildFoot.textContent = d.rebuild.length
      ? `Older packets need rebuild before use: ${d.rebuild.map((x) => `${x.row} ${x.company}`).join(", ")}.`
      : "";
    stampFoot.textContent = d.updated ? `Queue updated ${d.updated}.` : "";

    syncUndoBanner();

    applyFocusTarget(activeFocus);
  }

  /** @type {Promise<void> | null} */
  let latestLoad = null;

  function load() {
    latestLoad = loadQueue();
    return latestLoad;
  }

  // If a live refresh supersedes this load, wait until the newest load has rendered.
  async function loadCurrent() {
    let pending = load();
    await pending;
    while (latestLoad !== null && latestLoad !== pending) {
      pending = latestLoad;
      await pending;
    }
  }

  async function loadQueue() {
    const seq = ++loadSeq;
    try {
      const res = await fetch("/api/ready", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load ready queue.");
      const data = /** @type {ReadyPayload} */ (await res.json());
      if (destroyed || seq !== loadSeq) return;
      render(data);
    } catch {
      if (destroyed || seq !== loadSeq) return;
      lastPayload = null;
      confirmingApproveAll = false;
      confirmApprovePackets = [];
      confirmEligibleRows = [];
      confirmApprovable = 0;
      approveAllBtn.disabled = true;
      approveAllBtn.hidden = true;
      readyList.replaceChildren(
        el(
          doc,
          "p",
          { class: "ready-empty" },
          "Could not read the queue. Is the local server running?",
        ),
      );
    }
  }

  // Event wiring
  addPacketBtn.addEventListener("click", () => {
    const nextOpen = composerForm.hidden;
    composerForm.hidden = !nextOpen;
    addPacketBtn.setAttribute("aria-expanded", String(nextOpen));
    composerError.textContent = "";
    if (nextOpen) inputCompany.focus();
  });

  composerCancelBtn.addEventListener("click", () => {
    composerForm.hidden = true;
    addPacketBtn.setAttribute("aria-expanded", "false");
    composerError.textContent = "";
    composerForm.reset();
  });

  composerForm.addEventListener("submit", (event) => {
    event.preventDefault();
    composerError.textContent = "";
    const company = inputCompany.value.trim();
    const role = inputRole.value.trim();
    if (!company || !role) {
      composerError.textContent = "Company and role are required.";
      return;
    }
    const fitRaw = inputFit.value.trim();
    const fit = fitRaw === "" ? null : Number(fitRaw);
    if (fit !== null && (!Number.isFinite(fit) || fit < 0 || fit > 5)) {
      composerError.textContent = "Fit score must be between 0 and 5.";
      return;
    }
    composerSaveBtn.disabled = true;
    void apiWrite("/api/ready/packet", "POST", {
      company,
      role,
      location: inputLocation.value.trim(),
      pay: inputPay.value.trim(),
      fit,
      applyUrl: inputApplyUrl.value.trim(),
      resume: inputResume.value.trim(),
      cover: inputCover.value.trim(),
      reason: inputReason.value.trim(),
    })
      .then(async (res) => {
        const body = /** @type {{ ok?: boolean; error?: unknown; message?: unknown }} */ (
          await res.json().catch(() => ({}))
        );
        if (!res.ok || !body.ok) {
          composerError.textContent = extractErrorMessage(body, "Could not save packet.");
          return;
        }
        composerForm.reset();
        composerForm.hidden = true;
        addPacketBtn.setAttribute("aria-expanded", "false");
        await load();
      })
      .catch(() => {
        composerError.textContent = "Could not save packet. Is the local server running?";
      })
      .finally(() => {
        composerSaveBtn.disabled = false;
      });
  });

  approveAllBtn.addEventListener("click", () => {
    void handleApproveAll();
  });

  undoBtn.addEventListener("click", () => {
    void handleUndoApproveAll();
  });

  /** @param {KeyboardEvent} e */
  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      cancelApproveConfirm();
      if (pendingDeleteRow !== null) {
        pendingDeleteRow = null;
        if (lastPayload) render(lastPayload);
      }
    }
  };

  /** @param {MouseEvent} e */
  const onDocClick = (e) => {
    if (
      confirmingApproveAll &&
      e.target instanceof Element &&
      !e.target.closest("#ready-approve-all")
    ) {
      cancelApproveConfirm();
    }
  };

  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("click", onDocClick);

  void load();

  return {
    element: root,
    onRefresh: () => {
      void load();
    },
    destroy: () => {
      destroyed = true;
      if (confirmTimer !== null) window.clearTimeout(confirmTimer);
      if (noteTimer !== null) window.clearTimeout(noteTimer);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("click", onDocClick);
    },
  };
}
