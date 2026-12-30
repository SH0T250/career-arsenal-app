// @ts-check

/**
 * War Room Interviews page: summary KPI tiles, two-week calendar,
 * Upcoming / Follow-ups / Past and closed lists, and an accessible Add/Edit dialog.
 * Every element is built with DOM APIs and textContent (zero raw HTML strings, zero inline styles).
 */

import {
  OUTCOME_OPTIONS,
  ROUND_SUGGESTIONS,
  formatCalendarHeader,
  formatFollowUpReason,
  formatOutcomeLabel,
  formatShortDate,
  formatTimeLabel,
  parseInterviewsPayload,
  validateInterviewForm,
} from "../interviews-model.js";
import { formatChecklistProgress, parsePrepSummaryMap, prepReaderUrl } from "../prep-model.js";
import { hashForApplication } from "../router.js";

/** @typedef {import("../interviews-model.js").InterviewsPayload} InterviewsPayload */
/** @typedef {import("../interviews-model.js").InterviewRecord} InterviewRecord */
/** @typedef {import("../interviews-model.js").FollowUpItem} FollowUpItem */
/** @typedef {import("../interviews-model.js").CalendarDay} CalendarDay */
/** @typedef {import("../interviews-model.js").LinkedApplicationSummary} LinkedApplicationSummary */

/**
 * @typedef {object} InterviewsController
 * @property {HTMLElement} element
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
 * @param {string} href
 * @param {string} label
 * @param {string} className
 * @returns {HTMLAnchorElement}
 */
function externalLink(doc, href, label, className) {
  const link = doc.createElement("a");
  link.className = className;
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  return link;
}

/**
 * Reads an API error message safely from a failed response.
 * @param {Response} response
 * @param {string} fallback
 * @returns {Promise<{ code: string; message: string }>}
 */
async function readApiError(response, fallback) {
  try {
    const body = /** @type {unknown} */ (await response.json());
    if (body !== null && typeof body === "object") {
      const err = Reflect.get(body, "error");
      if (err !== null && typeof err === "object") {
        const code = Reflect.get(err, "code");
        const message = Reflect.get(err, "message");
        if (typeof message === "string" && message.trim() !== "") {
          return {
            code: typeof code === "string" ? code : "request_failed",
            message,
          };
        }
      }
    }
  } catch {
    // Ignore non-JSON error responses.
  }
  return { code: "request_failed", message: fallback };
}

/**
 * Mounts the War Room Interviews page.
 * @param {Document} doc
 * @returns {InterviewsController}
 */
export function mountInterviews(doc) {
  const root = el(doc, "section", "interviews-page");
  root.setAttribute("aria-labelledby", "interviews-heading");

  const header = el(doc, "header", "interviews-header");
  const titleWrap = el(doc, "div", "interviews-title-wrap");
  const heading = el(doc, "h1", "interviews-heading", "Interviews");
  heading.id = "interviews-heading";
  heading.tabIndex = -1;
  const subtitle = el(
    doc,
    "p",
    "interviews-subtitle",
    "Track upcoming rounds, your two-week schedule, and follow-ups.",
  );
  titleWrap.append(heading, subtitle);

  const addButton = doc.createElement("button");
  addButton.type = "button";
  addButton.className = "iv-btn iv-btn-primary";
  addButton.textContent = "Add interview";
  addButton.dataset.focusId = "header-add";
  header.append(titleWrap, addButton);

  const statusLive = el(doc, "p", "sr-only");
  statusLive.setAttribute("role", "status");
  statusLive.setAttribute("aria-live", "polite");

  const actionErrorBanner = el(doc, "div", "iv-action-error");
  actionErrorBanner.setAttribute("role", "alert");
  actionErrorBanner.hidden = true;
  const actionErrorText = el(doc, "p", "iv-action-error-text");
  const actionErrorDismiss = doc.createElement("button");
  actionErrorDismiss.type = "button";
  actionErrorDismiss.className = "iv-btn iv-btn-secondary iv-btn-sm";
  actionErrorDismiss.textContent = "Dismiss";
  actionErrorDismiss.addEventListener("click", () => {
    actionErrorBanner.hidden = true;
    actionErrorText.textContent = "";
  });
  actionErrorBanner.append(actionErrorText, actionErrorDismiss);

  const bodyHost = el(doc, "div", "interviews-body");
  root.append(header, statusLive, actionErrorBanner, bodyHost);

  // Accessible modal dialog for Add / Edit.
  const dialog = doc.createElement("dialog");
  dialog.className = "iv-dialog";
  dialog.setAttribute("aria-labelledby", "iv-dialog-title");
  root.append(dialog);

  /** @type {InterviewsPayload | null} */
  let currentPayload = null;
  /** @type {Record<string, import("../prep-model.js").PrepPackSummary>} */
  let prepByAppId = {};
  /** @type {string | null} */
  let buildingPrepAppId = null;
  /** @type {boolean | null} */
  let prepEnabled = null;
  /** @type {AbortController | null} */
  let loadController = null;
  let loadSeq = 0;
  let destroyed = false;
  let isMutating = false;
  /** @type {{ cardKey: string; id: string; version: number } | null} */
  let pendingDelete = null;
  /** @type {string | null} */
  let dialogReturnFocusId = null;
  /** @type {InterviewRecord | null} */
  let editingRecord = null;
  /** @type {string} */
  let lastAutoFilledAppId = "";

  // Dialog form elements built once and reused across open calls.
  const dialogForm = doc.createElement("form");
  dialogForm.className = "iv-form";
  dialogForm.noValidate = true;

  const dialogHeader = el(doc, "div", "iv-dialog-header");
  const dialogTitle = el(doc, "h2", "iv-dialog-title", "Add interview");
  dialogTitle.id = "iv-dialog-title";
  const dialogCloseBtn = doc.createElement("button");
  dialogCloseBtn.type = "button";
  dialogCloseBtn.className = "iv-icon-close";
  dialogCloseBtn.setAttribute("aria-label", "Close dialog");
  dialogCloseBtn.textContent = "Close";
  dialogHeader.append(dialogTitle, dialogCloseBtn);

  const dialogError = el(doc, "p", "iv-form-error");
  dialogError.setAttribute("role", "alert");
  dialogError.hidden = true;

  const formGrid = el(doc, "div", "iv-form-grid");

  /**
   * @param {string} id
   * @param {string} labelText
   * @param {HTMLElement} control
   * @param {boolean} [fullWidth]
   * @returns {HTMLElement}
   */
  function fieldRow(id, labelText, control, fullWidth = false) {
    const wrap = el(doc, "div", fullWidth ? "iv-field iv-field-full" : "iv-field");
    const label = doc.createElement("label");
    label.className = "iv-label";
    label.htmlFor = id;
    label.textContent = labelText;
    control.id = id;
    wrap.append(label, control);
    return wrap;
  }

  const appSelect = doc.createElement("select");
  appSelect.className = "iv-input";
  appSelect.name = "applicationId";

  const companyInput = doc.createElement("input");
  companyInput.type = "text";
  companyInput.className = "iv-input";
  companyInput.name = "company";
  companyInput.required = true;
  companyInput.maxLength = 160;
  companyInput.placeholder = "Northwind Labs";

  const roleInput = doc.createElement("input");
  roleInput.type = "text";
  roleInput.className = "iv-input";
  roleInput.name = "role";
  roleInput.required = true;
  roleInput.maxLength = 160;
  roleInput.placeholder = "Senior Project Manager";

  const roundInput = doc.createElement("input");
  roundInput.type = "text";
  roundInput.className = "iv-input";
  roundInput.name = "round";
  roundInput.required = true;
  roundInput.maxLength = 120;
  roundInput.setAttribute("list", "iv-round-suggestions");
  roundInput.placeholder = "Hiring Manager";

  const roundDatalist = doc.createElement("datalist");
  roundDatalist.id = "iv-round-suggestions";
  for (const suggestion of ROUND_SUGGESTIONS) {
    const opt = doc.createElement("option");
    opt.value = suggestion;
    roundDatalist.append(opt);
  }

  const dateInput = doc.createElement("input");
  dateInput.type = "date";
  dateInput.className = "iv-input";
  dateInput.name = "interviewDate";
  dateInput.required = true;

  const timeInput = doc.createElement("input");
  timeInput.type = "time";
  timeInput.className = "iv-input";
  timeInput.name = "interviewTime";

  const durationInput = doc.createElement("input");
  durationInput.type = "number";
  durationInput.className = "iv-input";
  durationInput.name = "durationMinutes";
  durationInput.min = "5";
  durationInput.max = "480";
  durationInput.step = "5";
  durationInput.placeholder = "45";

  const locationInput = doc.createElement("input");
  locationInput.type = "text";
  locationInput.className = "iv-input";
  locationInput.name = "location";
  locationInput.maxLength = 200;
  locationInput.placeholder = "Remote (Video)";

  const outcomeSelect = doc.createElement("select");
  outcomeSelect.className = "iv-input";
  outcomeSelect.name = "outcome";
  for (const optDef of OUTCOME_OPTIONS) {
    const opt = doc.createElement("option");
    opt.value = optDef.id;
    opt.textContent = optDef.label;
    outcomeSelect.append(opt);
  }

  const followUpInput = doc.createElement("input");
  followUpInput.type = "date";
  followUpInput.className = "iv-input";
  followUpInput.name = "followUpDate";

  const calendarUrlInput = doc.createElement("input");
  calendarUrlInput.type = "url";
  calendarUrlInput.className = "iv-input";
  calendarUrlInput.name = "calendarUrl";
  calendarUrlInput.maxLength = 2048;
  calendarUrlInput.placeholder = "Full https link to calendar event";

  const meetingUrlInput = doc.createElement("input");
  meetingUrlInput.type = "url";
  meetingUrlInput.className = "iv-input";
  meetingUrlInput.name = "meetingUrl";
  meetingUrlInput.maxLength = 2048;
  meetingUrlInput.placeholder = "Full https link to video meeting";

  const notesInput = doc.createElement("textarea");
  notesInput.className = "iv-input iv-textarea";
  notesInput.name = "notes";
  notesInput.rows = 4;
  notesInput.maxLength = 4000;
  notesInput.placeholder = "Interviewer names, prep reminders, or questions to ask.";

  formGrid.append(
    fieldRow("iv-field-app", "Linked application (optional)", appSelect, true),
    fieldRow("iv-field-company", "Company", companyInput),
    fieldRow("iv-field-role", "Role", roleInput),
    fieldRow("iv-field-round", "Round", roundInput),
    fieldRow("iv-field-outcome", "Outcome", outcomeSelect),
    fieldRow("iv-field-date", "Date", dateInput),
    fieldRow("iv-field-time", "Time (optional)", timeInput),
    fieldRow("iv-field-duration", "Duration in minutes (optional)", durationInput),
    fieldRow("iv-field-followup", "Follow-up date (optional)", followUpInput),
    fieldRow("iv-field-location", "Location (optional)", locationInput, true),
    fieldRow("iv-field-cal-url", "Calendar link (https only, optional)", calendarUrlInput, true),
    fieldRow("iv-field-meet-url", "Meeting link (https only, optional)", meetingUrlInput, true),
    fieldRow("iv-field-notes", "Notes (optional)", notesInput, true),
  );

  const dialogFooter = el(doc, "div", "iv-dialog-footer");
  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "iv-btn iv-btn-secondary";
  cancelBtn.textContent = "Cancel";
  const saveBtn = doc.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "iv-btn iv-btn-primary";
  saveBtn.textContent = "Save interview";
  dialogFooter.append(cancelBtn, saveBtn);

  dialogForm.append(dialogHeader, dialogError, formGrid, roundDatalist, dialogFooter);
  dialog.append(dialogForm);

  /** @param {string} message */
  function announce(message) {
    statusLive.textContent = message;
  }

  /** @param {string | null} message */
  function setActionError(message) {
    if (message) {
      actionErrorText.textContent = message;
      actionErrorBanner.hidden = false;
    } else {
      actionErrorText.textContent = "";
      actionErrorBanner.hidden = true;
    }
  }

  /** @param {string | null} message */
  function setDialogError(message) {
    if (message) {
      dialogError.textContent = message;
      dialogError.hidden = false;
    } else {
      dialogError.textContent = "";
      dialogError.hidden = true;
    }
  }

  /**
   * Finds and focuses a control inside root by its stable data-focus-id,
   * falling back to the page heading when requested.
   * @param {string | null} focusId
   * @param {boolean} [fallbackHeading]
   */
  function restoreFocusById(focusId, fallbackHeading = false) {
    if (focusId) {
      const candidates = root.querySelectorAll("[data-focus-id]");
      for (const node of candidates) {
        if (node instanceof HTMLElement && node.dataset.focusId === focusId) {
          node.focus();
          return;
        }
      }
    }
    if (fallbackHeading) {
      heading.focus();
    }
  }

  /** @param {LinkedApplicationSummary[]} applications @param {string} selectedId */
  function populateApplicationSelect(applications, selectedId) {
    appSelect.replaceChildren();
    const noneOpt = doc.createElement("option");
    noneOpt.value = "";
    noneOpt.textContent = "None (standalone interview)";
    appSelect.append(noneOpt);
    let foundSelected = selectedId === "";
    for (const app of applications) {
      const opt = doc.createElement("option");
      opt.value = app.id;
      opt.textContent = `#${app.num} ${app.company} - ${app.role}`;
      appSelect.append(opt);
      if (app.id === selectedId) foundSelected = true;
    }
    if (!foundSelected && selectedId !== "") {
      const missingOpt = doc.createElement("option");
      missingOpt.value = selectedId;
      missingOpt.textContent = `Linked row (${selectedId})`;
      appSelect.append(missingOpt);
    }
    appSelect.value = selectedId;
  }

  appSelect.addEventListener("change", () => {
    const selectedId = appSelect.value;
    const apps = currentPayload?.applications ?? [];
    const previousApp = apps.find((a) => a.id === lastAutoFilledAppId) ?? null;
    const nextApp = apps.find((a) => a.id === selectedId) ?? null;
    if (nextApp) {
      const companyWasAuto =
        companyInput.value.trim() === "" ||
        (previousApp !== null && companyInput.value.trim() === previousApp.company);
      const roleWasAuto =
        roleInput.value.trim() === "" ||
        (previousApp !== null && roleInput.value.trim() === previousApp.role);
      if (companyWasAuto) companyInput.value = nextApp.company;
      if (roleWasAuto) roleInput.value = nextApp.role;
      lastAutoFilledAppId = nextApp.id;
    }
  });

  /** @param {boolean} [restoreFocus] */
  function closeDialog(restoreFocus = true) {
    if (dialog.open) dialog.close();
    editingRecord = null;
    setDialogError(null);
    const focusId = dialogReturnFocusId;
    dialogReturnFocusId = null;
    if (restoreFocus) restoreFocusById(focusId, true);
  }

  /**
   * @param {InterviewRecord | null} record
   * @param {HTMLElement | null} opener
   * @param {string} [prefillDate]
   */
  function openDialog(record, opener, prefillDate) {
    editingRecord = record;
    dialogReturnFocusId = opener?.dataset.focusId ?? null;
    lastAutoFilledAppId = record?.applicationId ?? "";
    setDialogError(null);

    const applications = currentPayload?.applications ?? [];
    populateApplicationSelect(applications, record?.applicationId ?? "");

    if (record) {
      dialogTitle.textContent = "Edit interview";
      saveBtn.textContent = "Save changes";
      companyInput.value = record.company;
      roleInput.value = record.role;
      roundInput.value = record.round;
      dateInput.value = record.interviewDate;
      timeInput.value = record.interviewTime ?? "";
      durationInput.value = record.durationMinutes === null ? "" : String(record.durationMinutes);
      locationInput.value = record.location;
      outcomeSelect.value = record.outcome;
      followUpInput.value = record.followUpDate ?? "";
      calendarUrlInput.value = record.calendarUrl ?? "";
      meetingUrlInput.value = record.meetingUrl ?? "";
      notesInput.value = record.notes;
    } else {
      dialogTitle.textContent = "Add interview";
      saveBtn.textContent = "Add interview";
      companyInput.value = "";
      roleInput.value = "";
      roundInput.value = "";
      dateInput.value = prefillDate ?? currentPayload?.today ?? "";
      timeInput.value = "";
      durationInput.value = "";
      locationInput.value = "";
      outcomeSelect.value = "scheduled";
      followUpInput.value = "";
      calendarUrlInput.value = "";
      meetingUrlInput.value = "";
      notesInput.value = "";
    }

    if (!dialog.open) {
      dialog.showModal();
    }
    companyInput.focus();
  }

  addButton.addEventListener("click", () => openDialog(null, addButton));
  dialogCloseBtn.addEventListener("click", () => closeDialog(true));
  cancelBtn.addEventListener("click", () => closeDialog(true));
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!isMutating) closeDialog(true);
  });
  let pointerDownOnBackdrop = false;
  dialog.addEventListener("pointerdown", (event) => {
    pointerDownOnBackdrop = event.target === dialog;
  });
  dialog.addEventListener("click", (event) => {
    const startedOnBackdrop = pointerDownOnBackdrop;
    pointerDownOnBackdrop = false;
    if (startedOnBackdrop && event.target === dialog && !isMutating) closeDialog(true);
  });

  dialogForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (isMutating || destroyed) return;
    if (durationInput.validity.badInput) {
      setDialogError("Duration must be a whole number between 5 and 480 minutes.");
      durationInput.focus();
      return;
    }

    const checked = validateInterviewForm({
      applicationId: appSelect.value,
      company: companyInput.value,
      role: roleInput.value,
      round: roundInput.value,
      interviewDate: dateInput.value,
      interviewTime: timeInput.value,
      durationMinutes: durationInput.value,
      location: locationInput.value,
      calendarUrl: calendarUrlInput.value,
      meetingUrl: meetingUrlInput.value,
      outcome: outcomeSelect.value,
      followUpDate: followUpInput.value,
      notes: notesInput.value,
    });

    if (!checked.ok) {
      setDialogError(checked.message);
      return;
    }

    setDialogError(null);
    setActionError(null);
    isMutating = true;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    dialogCloseBtn.disabled = true;

    const target = editingRecord;
    const isEdit = target !== null;
    const body =
      target !== null
        ? {
            ...checked.payload,
            id: target.id,
            expectedVersion: target.version,
          }
        : checked.payload;

    try {
      const response = await fetch("/api/interviews", {
        method: isEdit ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const err = await readApiError(response, "Could not save interview.");
        if ((response.status === 409 || response.status === 404) && target !== null) {
          await loadData({ background: true });
          const latest = currentPayload?.interviews.find((item) => item.id === target.id) ?? null;
          if (latest !== null) {
            editingRecord = latest;
            setDialogError(
              "This interview changed in another tab. Review your draft and click Save changes again to overwrite, or Cancel to discard.",
            );
          } else {
            editingRecord = null;
            dialogTitle.textContent = "Add interview";
            saveBtn.textContent = "Add interview";
            setDialogError(
              "This interview was deleted in another tab. Click Add interview to save a new copy, or Cancel to close.",
            );
          }
          return;
        }
        setDialogError(err.message);
        return;
      }
      const focusAfter = dialogReturnFocusId;
      announce(isEdit ? "Interview updated." : "Interview added.");
      closeDialog(false);
      await loadData({ background: false, focusId: focusAfter, fallbackHeading: true });
    } catch {
      setDialogError("Could not reach the local server. Try again.");
    } finally {
      isMutating = false;
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
      dialogCloseBtn.disabled = false;
    }
  });

  /** @param {string} applicationId @param {string} focusId @param {number} [expectedVersion] */
  async function buildPrepPack(applicationId, focusId, expectedVersion) {
    if (destroyed || buildingPrepAppId !== null) return;
    buildingPrepAppId = applicationId;
    setActionError("");
    const fallbackFocusId = focusId.replace(/^prep-open:/, "prep-build:");
    if (currentPayload) renderPayload(currentPayload, fallbackFocusId, false);
    let succeeded = false;
    try {
      const response = await fetch("/api/prep/build", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
          Accept: "application/json",
        },
        body: JSON.stringify({
          applicationId,
          preserveNotes: true,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        }),
      });
      if (destroyed) return;
      if (!response.ok) {
        const err = await readApiError(response, "Could not build the interview prep pack.");
        setActionError(err.message);
        if (response.status === 409) await loadData({ background: true });
        return;
      }
      succeeded = true;
      announce("Interview prep pack ready.");
      await loadData({ background: true, focusId });
    } catch {
      if (!destroyed) setActionError("Could not reach the local server to build the prep pack.");
    } finally {
      buildingPrepAppId = null;
      if (!destroyed && currentPayload) {
        renderPayload(currentPayload, succeeded ? focusId : fallbackFocusId, false);
      }
    }
  }

  /**
   * @param {InterviewRecord} record
   * @param {number} expectedVersion
   */
  async function confirmDelete(record, expectedVersion) {
    if (isMutating || destroyed) return;
    isMutating = true;
    setActionError(null);
    try {
      const response = await fetch("/api/interviews", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          id: record.id,
          expectedVersion,
        }),
      });
      if (!response.ok) {
        const err = await readApiError(response, "Could not delete interview.");
        pendingDelete = null;
        setActionError(err.message);
        announce(err.message);
        await loadData({ background: false });
        return;
      }
      pendingDelete = null;
      announce(`Deleted ${record.company} interview.`);
      await loadData({ background: false, fallbackHeading: true });
    } catch {
      const message = "Could not reach the local server to delete the interview.";
      setActionError(message);
      announce(message);
    } finally {
      isMutating = false;
    }
  }

  /**
   * @param {InterviewsPayload} payload
   * @returns {HTMLElement}
   */
  function renderSummary(payload) {
    const grid = el(doc, "section", "iv-summary-grid");
    grid.setAttribute("aria-label", "Interview summary");

    const { summary } = payload;

    /**
     * @param {string} label
     * @param {string} value
     * @param {string} meta
     * @param {string} [tone]
     */
    function tile(label, value, meta, tone) {
      const card = el(doc, "article", tone ? `iv-kpi iv-kpi-${tone}` : "iv-kpi");
      card.append(
        el(doc, "p", "iv-kpi-label", label),
        el(doc, "p", "iv-kpi-value", value),
        el(doc, "p", "iv-kpi-meta", meta),
      );
      return card;
    }

    const next = summary.nextInterview;
    const nextValue = next ? next.company : "None";
    const nextMeta = next
      ? `${next.round} on ${formatShortDate(next.interviewDate)}${next.interviewTime ? ` at ${formatTimeLabel(next.interviewTime)}` : ""}`
      : "No upcoming rounds scheduled";

    const followUpMeta =
      summary.followUpDueCount === 0
        ? "No follow-ups due"
        : summary.followUpDueCount === 1
          ? "1 follow-up due"
          : `${summary.followUpDueCount} follow-ups due`;

    grid.append(
      tile(
        "Upcoming",
        String(summary.upcomingCount),
        summary.upcomingCount === 1 ? "Scheduled round" : "Scheduled rounds",
        summary.upcomingCount > 0 ? "accent" : undefined,
      ),
      tile("Next 7 days", String(summary.nextSevenDaysCount), "Today through next 6 days"),
      tile("Next interview", nextValue, nextMeta, next ? "accent" : undefined),
      tile(
        "Awaiting outcome",
        String(summary.awaitingOutcomeCount),
        followUpMeta,
        summary.awaitingOutcomeCount > 0 ? "gold" : undefined,
      ),
    );
    return grid;
  }

  /**
   * @param {CalendarDay[]} days
   * @returns {HTMLElement}
   */
  function renderCalendar(days) {
    const section = el(doc, "section", "iv-panel");
    section.setAttribute("aria-labelledby", "iv-calendar-heading");

    const panelHeader = el(doc, "div", "iv-panel-header");
    const panelTitle = el(doc, "h2", "iv-panel-title", "Two-week schedule");
    panelTitle.id = "iv-calendar-heading";
    const panelHint = el(
      doc,
      "p",
      "iv-panel-hint",
      "Click any chip to edit or a day header to add.",
    );
    panelHeader.append(panelTitle, panelHint);

    const grid = el(doc, "div", "iv-calendar-grid");
    for (const day of days) {
      const cell = el(doc, "div", day.isToday ? "iv-cal-day iv-cal-day-today" : "iv-cal-day");
      cell.dataset.date = day.date;

      const info = formatCalendarHeader(day.date);
      const visibleDateLabel = day.isToday
        ? `${info.month} ${info.dayNum} (Today)`
        : `${info.month} ${info.dayNum}`;
      const dayBtn = doc.createElement("button");
      dayBtn.type = "button";
      dayBtn.className = "iv-cal-day-head";
      dayBtn.dataset.focusId = `cal-day:${day.date}`;
      dayBtn.setAttribute("aria-label", `${info.weekday} ${visibleDateLabel}, add interview`);
      const wk = el(doc, "span", "iv-cal-weekday", info.weekday);
      const num = el(doc, "span", "iv-cal-date", visibleDateLabel);
      dayBtn.append(wk, num);
      dayBtn.addEventListener("click", () => openDialog(null, dayBtn, day.date));
      cell.append(dayBtn);

      const events = el(doc, "div", "iv-cal-events");
      for (const item of day.interviews) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "iv-cal-chip iv-cal-chip-interview";
        chip.dataset.focusId = `cal-iv:${day.date}:${item.id}`;
        const timePart = item.interviewTime ? `${formatTimeLabel(item.interviewTime)} ` : "";
        chip.textContent = `${timePart}${item.company}`;
        chip.title = `${item.company} - ${item.round}`;
        chip.addEventListener("click", () => openDialog(item, chip));
        events.append(chip);
      }
      for (const followUp of day.followUps) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "iv-cal-chip iv-cal-chip-followup";
        chip.dataset.focusId = `cal-fu:${day.date}:${followUp.interview.id}`;
        chip.textContent = `Follow-up: ${followUp.interview.company}`;
        chip.addEventListener("click", () => openDialog(followUp.interview, chip));
        events.append(chip);
      }
      if (day.interviews.length === 0 && day.followUps.length === 0) {
        events.append(el(doc, "span", "iv-cal-empty", "Open"));
      }
      cell.append(events);
      grid.append(cell);
    }

    section.append(panelHeader, grid);
    return section;
  }

  /**
   * @param {InterviewRecord} record
   * @param {string} sectionKey
   * @param {{ followUp?: FollowUpItem }} [extra]
   * @returns {HTMLElement}
   */
  function renderInterviewCard(record, sectionKey, extra = {}) {
    const cardKey = `${sectionKey}:${record.id}`;
    const card = el(doc, "article", "iv-card");
    card.dataset.interviewId = record.id;
    card.dataset.cardKey = cardKey;

    const top = el(doc, "div", "iv-card-top");
    const main = el(doc, "div", "iv-card-main");

    const titleLine = el(doc, "div", "iv-card-title-row");
    titleLine.append(
      el(doc, "h3", "iv-card-company", record.company),
      el(doc, "span", "iv-pill iv-pill-round", record.round),
      el(
        doc,
        "span",
        `iv-pill iv-pill-outcome iv-outcome-${record.outcome}`,
        formatOutcomeLabel(record.outcome),
      ),
    );
    if (extra.followUp) {
      titleLine.append(
        el(
          doc,
          "span",
          extra.followUp.overdue ? "iv-pill iv-pill-overdue" : "iv-pill iv-pill-followup",
          extra.followUp.overdue
            ? `Overdue (${formatShortDate(extra.followUp.dueDate)})`
            : `Follow-up ${formatShortDate(extra.followUp.dueDate)}`,
        ),
      );
    }

    const roleLine = el(doc, "p", "iv-card-role", record.role);
    main.append(titleLine, roleLine);

    const whenBits = [formatShortDate(record.interviewDate)];
    if (record.interviewTime) whenBits.push(formatTimeLabel(record.interviewTime));
    if (record.durationMinutes !== null) whenBits.push(`${record.durationMinutes} min`);
    if (record.location) whenBits.push(record.location);
    main.append(el(doc, "p", "iv-card-meta", whenBits.join(" | ")));

    if (extra.followUp) {
      main.append(
        el(doc, "p", "iv-card-followup-note", formatFollowUpReason(extra.followUp.reason)),
      );
    }

    if (record.linkedApplication) {
      const appLink = doc.createElement("a");
      appLink.className = "iv-app-link";
      appLink.dataset.focusId = `app-link:${cardKey}`;
      appLink.href = hashForApplication(record.linkedApplication.id);
      appLink.textContent = `Linked application #${record.linkedApplication.num} (${record.linkedApplication.status})`;
      main.append(appLink);
    }

    if (record.notes) {
      main.append(el(doc, "p", "iv-card-notes", record.notes));
    }

    top.append(main);
    card.append(top);

    const actions = el(doc, "div", "iv-card-actions");
    if (record.meetingUrl) {
      const meetLink = externalLink(
        doc,
        record.meetingUrl,
        "Join meeting",
        "iv-btn iv-btn-primary iv-btn-sm",
      );
      meetLink.dataset.focusId = `meet-link:${cardKey}`;
      actions.append(meetLink);
    }
    if (record.calendarUrl) {
      const calLink = externalLink(
        doc,
        record.calendarUrl,
        "Open in Calendar",
        "iv-btn iv-btn-secondary iv-btn-sm",
      );
      calLink.dataset.focusId = `cal-link:${cardKey}`;
      actions.append(calLink);
    }

    if (prepEnabled === true && record.applicationId) {
      const appId = record.applicationId;
      // One application can have several interviews, and one interview can appear in several lists.
      const prepTestKey = `${appId}-${sectionKey}-${record.id}`;
      const summary = prepByAppId[appId] ?? null;
      const isBuilding = buildingPrepAppId === appId;
      if (summary && summary.ready) {
        const openPackLink = doc.createElement("a");
        openPackLink.href = prepReaderUrl(appId);
        openPackLink.target = "_blank";
        openPackLink.rel = "noopener noreferrer";
        openPackLink.className = "iv-btn iv-btn-primary iv-btn-sm";
        openPackLink.dataset.focusId = `prep-open:${cardKey}`;
        openPackLink.setAttribute("data-testid", `iv-open-prep-${prepTestKey}`);
        openPackLink.textContent = "Open prep pack";
        actions.append(openPackLink);

        const rebuildBtn = doc.createElement("button");
        rebuildBtn.type = "button";
        rebuildBtn.className = "iv-btn iv-btn-secondary iv-btn-sm";
        rebuildBtn.dataset.focusId = `prep-build:${cardKey}`;
        rebuildBtn.setAttribute("data-testid", `iv-rebuild-prep-${prepTestKey}`);
        rebuildBtn.disabled = isBuilding;
        rebuildBtn.textContent = isBuilding ? "Rebuilding..." : "Rebuild pack";
        rebuildBtn.addEventListener("click", () => {
          void buildPrepPack(appId, `prep-open:${cardKey}`, summary.version);
        });
        actions.append(rebuildBtn);

        if (summary.checklistTotal > 0) {
          const progChip = el(
            doc,
            "span",
            "iv-prep-chip",
            formatChecklistProgress(summary.checklistDone, summary.checklistTotal),
          );
          progChip.setAttribute("data-testid", `iv-prep-progress-${prepTestKey}`);
          actions.append(progChip);
        }
      } else {
        const buildBtn = doc.createElement("button");
        buildBtn.type = "button";
        buildBtn.className = "iv-btn iv-btn-secondary iv-btn-sm";
        buildBtn.dataset.focusId = `prep-build:${cardKey}`;
        buildBtn.setAttribute("data-testid", `iv-build-prep-${prepTestKey}`);
        buildBtn.disabled = isBuilding;
        buildBtn.textContent = isBuilding ? "Building..." : "Build prep pack";
        buildBtn.addEventListener("click", () => {
          void buildPrepPack(appId, `prep-open:${cardKey}`, summary?.version ?? 0);
        });
        actions.append(buildBtn);
      }
    }

    const editBtn = doc.createElement("button");
    editBtn.type = "button";
    editBtn.className = "iv-btn iv-btn-secondary iv-btn-sm";
    editBtn.dataset.focusId = `edit:${cardKey}`;
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openDialog(record, editBtn));
    actions.append(editBtn);

    const isArmed =
      pendingDelete !== null &&
      pendingDelete.cardKey === cardKey &&
      pendingDelete.version === record.version;

    if (isArmed && pendingDelete !== null) {
      const armedVersion = pendingDelete.version;
      const confirmBtn = doc.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "iv-btn iv-btn-danger iv-btn-sm";
      confirmBtn.dataset.focusId = `confirm-del:${cardKey}`;
      confirmBtn.textContent = "Confirm delete";
      confirmBtn.addEventListener("click", () => {
        void confirmDelete(record, armedVersion);
      });

      const cancelDeleteBtn = doc.createElement("button");
      cancelDeleteBtn.type = "button";
      cancelDeleteBtn.className = "iv-btn iv-btn-secondary iv-btn-sm";
      cancelDeleteBtn.dataset.focusId = `cancel-del:${cardKey}`;
      cancelDeleteBtn.textContent = "Cancel";
      cancelDeleteBtn.addEventListener("click", () => {
        pendingDelete = null;
        if (currentPayload) renderPayload(currentPayload, `delete:${cardKey}`, false);
      });

      actions.append(confirmBtn, cancelDeleteBtn);
    } else {
      const deleteBtn = doc.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "iv-btn iv-btn-ghost iv-btn-sm";
      deleteBtn.dataset.focusId = `delete:${cardKey}`;
      deleteBtn.textContent = "Delete";
      deleteBtn.addEventListener("click", () => {
        pendingDelete = { cardKey, id: record.id, version: record.version };
        if (currentPayload) renderPayload(currentPayload, `confirm-del:${cardKey}`, false);
      });
      actions.append(deleteBtn);
    }

    card.append(actions);
    return card;
  }

  /**
   * @param {string} id
   * @param {string} title
   * @param {number} count
   * @param {HTMLElement[]} cards
   * @param {string} emptyText
   * @returns {HTMLElement}
   */
  function renderListSection(id, title, count, cards, emptyText) {
    const section = el(doc, "section", "iv-panel");
    section.setAttribute("aria-labelledby", id);

    const panelHeader = el(doc, "div", "iv-panel-header");
    const panelTitle = el(doc, "h2", "iv-panel-title", `${title} (${count})`);
    panelTitle.id = id;
    panelHeader.append(panelTitle);

    section.append(panelHeader);
    if (cards.length === 0) {
      section.append(el(doc, "p", "iv-empty-copy", emptyText));
    } else {
      const stack = el(doc, "div", "iv-card-list");
      stack.append(...cards);
      section.append(stack);
    }
    return section;
  }

  /**
   * @param {InterviewsPayload} payload
   * @param {string | null} [explicitFocusId]
   * @param {boolean} [fallbackHeading]
   */
  function renderPayload(payload, explicitFocusId = null, fallbackHeading = false) {
    const active = doc.activeElement;
    const focusInsideBody =
      !dialog.open && active instanceof HTMLElement && bodyHost.contains(active);
    const preservedFocusId =
      explicitFocusId ?? (focusInsideBody ? (active.dataset.focusId ?? null) : null);

    const fragment = doc.createDocumentFragment();
    fragment.append(renderSummary(payload));
    fragment.append(renderCalendar(payload.calendarDays));

    if (payload.interviews.length === 0) {
      const emptyPanel = el(doc, "section", "iv-panel iv-empty-hero");
      emptyPanel.append(
        el(doc, "h2", "iv-panel-title", "No interviews tracked yet"),
        el(
          doc,
          "p",
          "iv-empty-copy",
          "Add your first interview to populate the two-week schedule, meeting links, and follow-up reminders.",
        ),
      );
      const cta = doc.createElement("button");
      cta.type = "button";
      cta.className = "iv-btn iv-btn-primary";
      cta.dataset.focusId = "empty-add";
      cta.textContent = "Add your first interview";
      cta.addEventListener("click", () => openDialog(null, cta));
      emptyPanel.append(cta);
      fragment.append(emptyPanel);
    } else {
      const listsWrap = el(doc, "div", "iv-lists-stack");
      listsWrap.append(
        renderListSection(
          "iv-upcoming-heading",
          "Upcoming",
          payload.upcoming.length,
          payload.upcoming.map((item) => renderInterviewCard(item, "upcoming")),
          "No upcoming interviews scheduled.",
        ),
        renderListSection(
          "iv-followups-heading",
          "Follow-ups",
          payload.followUps.length,
          payload.followUps.map((item) =>
            renderInterviewCard(item.interview, "followups", { followUp: item }),
          ),
          "All caught up. No follow-ups or pending outcomes.",
        ),
        renderListSection(
          "iv-past-heading",
          "Past and closed",
          payload.past.length,
          payload.past.map((item) => renderInterviewCard(item, "past")),
          "No past or closed interviews recorded yet.",
        ),
      );
      fragment.append(listsWrap);
    }

    bodyHost.replaceChildren(fragment);

    if (!dialog.open && (explicitFocusId !== null || focusInsideBody || fallbackHeading)) {
      restoreFocusById(preservedFocusId, fallbackHeading || focusInsideBody);
    }
  }

  function renderLoading() {
    const panel = el(doc, "section", "iv-panel");
    panel.append(el(doc, "p", "iv-empty-copy", "Loading interviews..."));
    bodyHost.replaceChildren(panel);
  }

  /** @param {string} message */
  function renderError(message) {
    const panel = el(doc, "section", "iv-panel iv-error-panel");
    panel.setAttribute("role", "alert");
    panel.append(
      el(doc, "h2", "iv-panel-title", "Could not load interviews"),
      el(doc, "p", "iv-empty-copy", message),
    );
    const retryBtn = doc.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "iv-btn iv-btn-secondary";
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", () => {
      void loadData({ background: false });
    });
    panel.append(retryBtn);
    bodyHost.replaceChildren(panel);
  }

  /** @param {{ background: boolean; focusId?: string | null; fallbackHeading?: boolean }} options */
  async function loadData(options) {
    if (destroyed) return;
    if (loadController) loadController.abort();
    const controller = new AbortController();
    loadController = controller;
    const seq = ++loadSeq;

    if (!options.background && currentPayload === null) {
      renderLoading();
    }

    try {
      const response = await fetch("/api/interviews", {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (prepEnabled === null) {
        const stRes = await fetch("/api/status", {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        }).catch(() => null);
        if (stRes && stRes.ok) {
          const stData = await stRes.json().catch(() => null);
          prepEnabled = stData?.prepReady === true;
        }
      }
      if (prepEnabled) {
        const prepResponse = await fetch("/api/prep", {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        }).catch(() => null);
        if (prepResponse && prepResponse.ok) {
          const rawPrep = await prepResponse.json().catch(() => null);
          if (!destroyed && seq === loadSeq) {
            prepByAppId = parsePrepSummaryMap(rawPrep);
          }
        }
      }
      if (destroyed || seq !== loadSeq) return;
      if (!response.ok) {
        if (!options.background || currentPayload === null) {
          const err = await readApiError(response, "The local server returned an error.");
          renderError(err.message);
        }
        return;
      }
      const raw = /** @type {unknown} */ (await response.json());
      if (destroyed || seq !== loadSeq) return;
      const parsed = parseInterviewsPayload(raw);
      if (parsed === null) {
        if (!options.background || currentPayload === null) {
          renderError("The server returned an unexpected interviews response.");
        }
        return;
      }
      currentPayload = parsed;
      // Clear any armed delete if the interview was removed or edited in another tab.
      if (pendingDelete !== null) {
        const match = parsed.interviews.find((item) => item.id === pendingDelete?.id) ?? null;
        if (match === null || match.version !== pendingDelete.version) {
          pendingDelete = null;
          announce("Interview changed in another tab; delete confirmation cancelled.");
        }
      }
      renderPayload(parsed, options.focusId ?? null, options.fallbackHeading ?? false);
      if (!dialog.open) {
        populateApplicationSelect(parsed.applications, "");
      }
    } catch (error) {
      if (destroyed || seq !== loadSeq) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (!options.background || currentPayload === null) {
        renderError("Could not reach the local server.");
      }
    }
  }

  void loadData({ background: false });

  return {
    element: root,
    onRefresh: () => {
      if (!destroyed) void loadData({ background: true });
    },
    destroy: () => {
      destroyed = true;
      if (loadController) {
        loadController.abort();
        loadController = null;
      }
      if (dialog.open) dialog.close();
    },
  };
}
