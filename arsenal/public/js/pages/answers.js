// @ts-check

/**
 * Answers page: rules, standing profile answers, saved answers CRUD,
 * Needs your answer queue, plain-English EEO guide, and learned form questions.
 * Strict DOM API only: no HTML strings, no inline styles.
 */

import {
  EEO_GUIDE_ITEMS,
  EEO_HOW_ITEMS,
  computeAnswerCounts,
  filterLearnedQuestions,
  formatSeenWhere,
  formatShortDate,
} from "../answers-model.js";

/** @typedef {import("../answers-model.js").AnswerBankPayload} AnswerBankPayload */
/** @typedef {import("../answers-model.js").AnswerEntry} AnswerEntry */
/** @typedef {import("../answers-model.js").LearnedFilter} LearnedFilter */
/** @typedef {import("../answers-model.js").LearnedQuestion} LearnedQuestion */

/**
 * @typedef {object} AnswersPageOptions
 * @property {(openCount: number) => void} [onOpenCountChange]
 */

/**
 * @typedef {object} AnswersPageController
 * @property {HTMLElement} element
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 */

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
 * @param {Document} doc
 * @param {string} text
 * @param {string} [toneClass]
 * @returns {HTMLSpanElement}
 */
function makeChip(doc, text, toneClass) {
  return el(doc, "span", toneClass ? `ab-chip ${toneClass}` : "ab-chip", text);
}

/**
 * @param {Document} doc
 * @param {string} value
 * @param {string} label
 * @param {string} sub
 * @param {string} toneClass
 * @returns {HTMLDivElement}
 */
function makeKpi(doc, value, label, sub, toneClass) {
  const card = el(doc, "div", `ab-kpi ${toneClass}`);
  card.append(
    el(doc, "div", "ab-kpi-n", value),
    el(doc, "div", "ab-kpi-l", label),
    el(doc, "div", "ab-kpi-s", sub),
  );
  return card;
}

/**
 * @param {Document} doc
 * @param {string} id
 * @param {string} title
 * @param {number | null} count
 * @param {string | null} subtitle
 * @returns {HTMLDivElement}
 */
function makePanelHead(doc, id, title, count, subtitle) {
  const head = el(doc, "div", "ab-panel-h");
  const copy = el(doc, "div", "ab-panel-copy");
  const h2 = el(doc, "h2", "ab-panel-title");
  h2.id = id;
  h2.append(doc.createTextNode(title));
  if (count !== null) {
    h2.append(doc.createTextNode(" "), el(doc, "span", "ab-count", String(count)));
  }
  copy.append(h2);
  if (subtitle !== null) {
    copy.append(el(doc, "p", "ab-panel-sub", subtitle));
  }
  head.append(copy);
  return head;
}

/**
 * @param {Document} doc
 * @param {AnswersPageOptions} [options]
 * @returns {AnswersPageController}
 */
export function mountAnswers(doc, options = {}) {
  const root = el(doc, "section", "ab-page");
  root.setAttribute("aria-labelledby", "abTitle");

  const header = el(doc, "div", "ab-page-h");
  const headerCopy = el(doc, "div", "ab-page-copy");
  const h1 = el(doc, "h1", "ab-title", "Answers");
  h1.id = "abTitle";
  headerCopy.append(
    h1,
    el(
      doc,
      "p",
      "ab-subtitle",
      "The questions every application asks. The agent fills these for you, logs any it can't answer, and learns from the forms you've already sent.",
    ),
  );
  header.append(headerCopy);

  const toast = el(doc, "p", "ab-toast");
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.hidden = true;

  const body = el(doc, "div", "ab-body");
  body.id = "abBody";
  body.append(el(doc, "p", "ab-loading", "Loading answers..."));

  root.append(header, toast, body);

  /** @type {AnswerBankPayload | null} */
  let currentBank = null;
  /** @type {LearnedFilter} */
  let learnedFilter = "open";
  let requestSeq = 0;
  let destroyed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let toastTimer = null;

  /**
   * @param {string} message
   * @param {boolean} [ok]
   */
  function showToast(message, ok = true) {
    if (destroyed) return;
    toast.textContent = message;
    toast.className = ok ? "ab-toast ab-toast--ok" : "ab-toast ab-toast--err";
    toast.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toastTimer = null;
    }, 4500);
  }

  /**
   * Builds the answer field for a queue or saved row. A single-line answer uses a text input.
   * An answer that spans several lines uses a textarea, because a text input silently drops
   * line breaks and would join the lines together when the answer is approved or updated.
   *
   * @param {Document} doc
   * @param {string} value
   * @returns {HTMLInputElement | HTMLTextAreaElement}
   */
  function makeAnswerField(doc, value) {
    if (/[\r\n]/.test(value)) {
      const area = el(doc, "textarea", "ab-textarea");
      area.name = "answer";
      area.defaultValue = value;
      area.value = value;
      area.rows = Math.min(8, Math.max(2, value.split(/\r?\n/).length));
      area.maxLength = 2000;
      area.autocomplete = "off";
      return area;
    }
    const input = el(doc, "input");
    input.type = "text";
    input.name = "answer";
    input.defaultValue = value;
    input.value = value;
    input.maxLength = 2000;
    input.autocomplete = "off";
    return input;
  }

  /**
   * @param {unknown} control
   * @returns {control is HTMLInputElement | HTMLTextAreaElement}
   */
  function isTextControl(control) {
    return control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement;
  }

  /**
   * Captures dirty input values and active focus across forms before re-rendering.
   * @returns {Map<string, { name: string, value: string, focused: boolean }[]>}
   */
  function captureDrafts() {
    /** @type {Map<string, { name: string, value: string, focused: boolean }[]>} */
    const drafts = new Map();
    const forms = body.querySelectorAll("form[data-ab]");
    for (const formNode of forms) {
      if (!(formNode instanceof HTMLFormElement)) continue;
      const key = formNode.getAttribute("data-ab");
      if (!key) continue;
      /** @type {{ name: string, value: string, focused: boolean }[]} */
      const items = [];
      for (const control of formNode.elements) {
        if (!isTextControl(control)) continue;
        if (!control.name) continue;
        if (control.value !== control.defaultValue) {
          items.push({
            name: control.name,
            value: control.value,
            focused: control === doc.activeElement,
          });
        }
      }
      if (items.length > 0) drafts.set(key, items);
    }
    return drafts;
  }

  /**
   * @param {Map<string, { name: string, value: string, focused: boolean }[]>} drafts
   */
  function restoreDrafts(drafts) {
    for (const [key, items] of drafts) {
      const forms = body.querySelectorAll("form[data-ab]");
      /** @type {HTMLFormElement | null} */
      let target = null;
      for (const formNode of forms) {
        if (formNode instanceof HTMLFormElement && formNode.getAttribute("data-ab") === key) {
          target = formNode;
          break;
        }
      }
      if (!target) continue;
      for (const item of items) {
        const control = target.elements.namedItem(item.name);
        if (isTextControl(control)) {
          control.value = item.value;
          if (item.focused) control.focus();
        }
      }
    }
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {string} okMessage
   * @returns {Promise<boolean>}
   */
  async function postAction(payload, okMessage) {
    try {
      const response = await fetch("/api/answers", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify(payload),
      });
      /** @type {{ ok?: boolean, error?: string }} */
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      if (!response.ok || !data.ok) {
        showToast(data.error || "Couldn't save that.", false);
        return false;
      }
      showToast(okMessage, true);
      await loadBank();
      return true;
    } catch {
      showToast("Couldn't reach the local server.", false);
      return false;
    }
  }

  /**
   * @param {AnswerEntry} entry
   * @returns {HTMLLIElement}
   */
  function buildNeedRow(entry) {
    const li = el(doc, "li");
    const form = el(doc, "form", "ab-row");
    form.setAttribute("data-ab", entry.id);

    const qCol = el(doc, "div", "ab-q");
    qCol.append(el(doc, "b", "", entry.question));
    const meta = el(doc, "small");
    meta.append(
      entry.status === "review"
        ? makeChip(doc, "Agent's answer, needs your OK", "ab-chip--warn")
        : makeChip(doc, "Agent couldn't answer", "ab-chip--acc"),
    );
    const seen = formatSeenWhere(entry.where);
    const fallback = formatShortDate(entry.at);
    const whereText = seen || (fallback ? `Logged ${fallback}` : "");
    if (whereText) {
      meta.append(doc.createTextNode(` ${whereText}`));
    }
    qCol.append(meta);

    const input = makeAnswerField(doc, entry.answer || "");
    input.placeholder = "Your answer";
    input.setAttribute("aria-label", `Answer for: ${entry.question}`);

    const btns = el(doc, "div", "ab-btns");
    const submitBtn = el(
      doc,
      "button",
      "ab-btn ab-btn--sm ab-btn--primary",
      entry.status === "review" ? "Approve" : "Save",
    );
    submitBtn.type = "submit";
    const dismissBtn = el(doc, "button", "ab-btn ab-btn--sm ab-btn--ghost", "Dismiss");
    dismissBtn.type = "button";
    dismissBtn.addEventListener("click", () => {
      void postAction({ action: "delete", id: entry.id }, "Removed.");
    });
    btns.append(submitBtn, dismissBtn);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const val = input.value.trim();
      if (!val) {
        showToast("Type an answer first.", false);
        input.focus();
        return;
      }
      submitBtn.disabled = true;
      void postAction(
        { action: "save", id: entry.id, answer: val },
        "Saved. The agent uses it from now on.",
      ).finally(() => {
        submitBtn.disabled = false;
      });
    });

    form.append(qCol, input, btns);
    li.append(form);
    return li;
  }

  /**
   * @param {AnswerEntry} entry
   * @returns {HTMLLIElement}
   */
  function buildSavedRow(entry) {
    const li = el(doc, "li");
    const form = el(doc, "form", "ab-row");
    form.setAttribute("data-ab", entry.id);

    const qCol = el(doc, "div", "ab-q");
    qCol.append(el(doc, "b", "", entry.question));
    const sourceLabel =
      entry.source === "agent" ? "Learned from a form, approved by you" : "Added by you";
    const shortDate = formatShortDate(entry.at);
    qCol.append(el(doc, "small", "", shortDate ? `${sourceLabel} · ${shortDate}` : sourceLabel));

    const input = makeAnswerField(doc, entry.answer);
    input.setAttribute("aria-label", `Answer for: ${entry.question}`);

    const btns = el(doc, "div", "ab-btns");
    const updateBtn = el(doc, "button", "ab-btn ab-btn--sm", "Update");
    updateBtn.type = "submit";
    const deleteBtn = el(doc, "button", "ab-btn ab-btn--sm ab-btn--ghost", "Delete");
    deleteBtn.type = "button";
    deleteBtn.addEventListener("click", () => {
      void postAction({ action: "delete", id: entry.id }, "Removed.");
    });
    btns.append(updateBtn, deleteBtn);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const val = input.value.trim();
      if (!val) {
        showToast("Type an answer first.", false);
        input.focus();
        return;
      }
      updateBtn.disabled = true;
      void postAction(
        { action: "save", id: entry.id, answer: val },
        "Saved. The agent uses it from now on.",
      ).finally(() => {
        updateBtn.disabled = false;
      });
    });

    form.append(qCol, input, btns);
    li.append(form);
    return li;
  }

  /**
   * @param {string} title
   * @param {string} toneClass
   * @param {readonly string[]} items
   * @returns {HTMLDivElement}
   */
  function buildRuleGroup(title, toneClass, items) {
    const group = el(doc, "div", `ab-rule ${toneClass}`);
    group.append(el(doc, "h3", "ab-rule-title", title));
    const ul = el(doc, "ul");
    for (const item of items) {
      ul.append(el(doc, "li", "", item));
    }
    group.append(ul);
    return group;
  }

  /**
   * @param {LearnedQuestion} group
   * @returns {HTMLTableRowElement}
   */
  function buildLearnedRow(group) {
    const tr = el(doc, "tr");

    const tdQ = el(doc, "td", "ab-cell-q");
    tdQ.append(el(doc, "b", "", group.question));
    if (group.wordings.length > 1 || (group.wordings[0] && group.wordings[0] !== group.question)) {
      tdQ.append(
        el(doc, "small", "ab-words", `Asked as: ${group.wordings.slice(0, 3).join(" · ")}`),
      );
    }

    const tdGiven = el(doc, "td", "ab-given");
    if (group.answers.length > 0) {
      const topAnswers = group.answers.slice(0, 3);
      for (let i = 0; i < topAnswers.length; i += 1) {
        const ans = topAnswers[i];
        if (!ans) continue;
        if (i > 0) tdGiven.append(doc.createTextNode(" "));
        const label = ans.count > 1 ? `${ans.answer} ×${ans.count}` : ans.answer;
        tdGiven.append(makeChip(doc, label));
      }
    } else {
      tdGiven.append(el(doc, "span", "ab-none", "Nothing recorded"));
    }

    const tdCount = el(doc, "td", "ab-cell-num", String(group.count));

    const tdStatus = el(doc, "td", "ab-cell-status");
    if (group.covered) {
      tdStatus.append(makeChip(doc, "Answered", "ab-chip--ok"));
    } else if (group.blank > 0) {
      tdStatus.append(makeChip(doc, "Left blank", "ab-chip--warn"));
    } else {
      tdStatus.append(makeChip(doc, "No saved answer", "ab-chip--ghost"));
    }
    if (group.mixed) {
      const mixedChip = makeChip(doc, "Mixed", "ab-chip--warn");
      mixedChip.title = "You gave different answers on different forms";
      tdStatus.append(doc.createTextNode(" "), mixedChip);
    }

    const tdAct = el(doc, "td", "ab-act");
    if (!group.covered) {
      const topAnswer = group.answers[0]?.answer ?? "";
      const useBtn = el(doc, "button", "ab-btn ab-btn--sm", "Save an answer");
      useBtn.type = "button";
      useBtn.addEventListener("click", () => {
        const addForm = doc.getElementById("abAdd");
        if (!(addForm instanceof HTMLFormElement)) return;
        const qInput = addForm.elements.namedItem("question");
        const aInput = addForm.elements.namedItem("answer");
        if (qInput instanceof HTMLInputElement) qInput.value = group.question;
        if (aInput instanceof HTMLInputElement) aInput.value = topAnswer;
        addForm.scrollIntoView({ block: "center" });
        if (aInput instanceof HTMLInputElement) {
          aInput.focus();
          aInput.select();
        }
      });
      tdAct.append(useBtn);
    }
    const hideBtn = el(doc, "button", "ab-btn ab-btn--sm ab-btn--ghost", "Hide");
    hideBtn.type = "button";
    hideBtn.title = "Stop showing this question";
    hideBtn.addEventListener("click", () => {
      void postAction({ action: "hide", key: group.key }, "Hidden from this list.");
    });
    tdAct.append(hideBtn);

    tr.append(tdQ, tdGiven, tdCount, tdStatus, tdAct);
    return tr;
  }

  /** @returns {HTMLElement} */
  function buildEeoGuidePanel() {
    const panel = el(doc, "section", "ab-panel");
    panel.setAttribute("aria-labelledby", "abEeoT");
    panel.append(
      makePanelHead(
        doc,
        "abEeoT",
        "About the EEO questions",
        null,
        "The race, ethnicity, gender, veteran and disability questions at the end of most applications. What they are, why employers ask, and how to answer.",
      ),
    );

    const grid = el(doc, "div", "ab-guide");
    for (const item of EEO_GUIDE_ITEMS) {
      const card = el(doc, "div", "ab-g");
      card.append(el(doc, "h3", "", item.title), el(doc, "p", "", item.body));
      grid.append(card);
    }

    const how = el(doc, "div", "ab-how");
    how.append(el(doc, "h3", "", "How to answer"));
    const ul = el(doc, "ul");
    for (const bullet of EEO_HOW_ITEMS) {
      ul.append(el(doc, "li", "", bullet));
    }
    how.append(ul, el(doc, "p", "ab-hint", "General US rules, not legal advice."));

    panel.append(grid, how);
    return panel;
  }

  function render() {
    if (!currentBank) return;
    const drafts = captureDrafts();
    const bank = currentBank;
    const openEntries = [...bank.needed, ...bank.review];
    const counts = computeAnswerCounts(bank);
    const visibleLearned = filterLearnedQuestions(bank.learned, learnedFilter);

    const frag = doc.createDocumentFragment();

    // 1. 4-tile KPI strip
    const kpis = el(doc, "div", "ab-kpis");
    kpis.append(
      makeKpi(
        doc,
        String(counts.openCount),
        "Need your answer",
        counts.openCount > 0 ? "Answer once, filled every time after" : "Nothing waiting on you",
        "ab-kpi--warn",
      ),
      makeKpi(doc, String(counts.savedCount), "Your answers", "Typed on this page", "ab-kpi--acc"),
      makeKpi(
        doc,
        String(counts.standingCount),
        "From your profile",
        "config/profile.yml",
        "ab-kpi--applied",
      ),
      makeKpi(
        doc,
        String(counts.learnedCount),
        "Seen on forms",
        `${counts.learnedOpenCount} without a saved answer`,
        "ab-kpi--review",
      ),
    );
    frag.append(kpis);

    // 2. Needs your answer panel
    const needPanel = el(doc, "section", "ab-panel");
    needPanel.setAttribute("aria-labelledby", "abNeedT");
    needPanel.append(
      makePanelHead(
        doc,
        "abNeedT",
        "Needs your answer",
        openEntries.length,
        "Questions the agent hit on a form and couldn't answer, or answered from a form you filled and wants you to confirm. Save one and it fills automatically from then on.",
      ),
    );
    if (openEntries.length > 0) {
      const ul = el(doc, "ul", "ab-list");
      for (const entry of openEntries) ul.append(buildNeedRow(entry));
      needPanel.append(ul);
    } else {
      needPanel.append(
        el(
          doc,
          "p",
          "ab-empty",
          "Nothing waiting. When the agent can't answer a question it shows up here.",
        ),
      );
    }
    frag.append(needPanel);

    // 3. Two-column grid: Your answers + Rules
    const twoCol = el(doc, "div", "ab-two-col");

    const minePanel = el(doc, "section", "ab-panel");
    minePanel.setAttribute("aria-labelledby", "abMineT");
    minePanel.append(
      makePanelHead(
        doc,
        "abMineT",
        "Your answers",
        bank.saved.length,
        "Anything you want answered the same way every time. These win over your profile.",
      ),
    );

    const addForm = el(doc, "form", "ab-add");
    addForm.id = "abAdd";
    addForm.setAttribute("data-ab", "new");
    const qInput = el(doc, "input");
    qInput.type = "text";
    qInput.name = "question";
    qInput.placeholder = "Question, e.g. Are you willing to work weekends?";
    qInput.setAttribute("aria-label", "New question");
    // Long learned form questions can be prefilled here, so allow the saved-question limit.
    qInput.maxLength = 4000;
    qInput.autocomplete = "off";
    qInput.required = true;

    const aInput = el(doc, "input");
    aInput.type = "text";
    aInput.name = "answer";
    aInput.placeholder = "Your answer";
    aInput.setAttribute("aria-label", "Answer");
    aInput.maxLength = 2000;
    aInput.autocomplete = "off";
    aInput.required = true;

    const addBtn = el(doc, "button", "ab-btn ab-btn--primary", "Add");
    addBtn.type = "submit";

    addForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const qVal = qInput.value.trim();
      const aVal = aInput.value.trim();
      if (!qVal) {
        showToast("Type the question first.", false);
        qInput.focus();
        return;
      }
      if (!aVal) {
        showToast("Type an answer first.", false);
        aInput.focus();
        return;
      }
      addBtn.disabled = true;
      void postAction(
        { action: "save", question: qVal, answer: aVal },
        "Saved. The agent uses it from now on.",
      )
        .then((ok) => {
          if (ok) {
            const currentAdd = doc.getElementById("abAdd");
            if (currentAdd instanceof HTMLFormElement) {
              const curQ = currentAdd.elements.namedItem("question");
              const curA = currentAdd.elements.namedItem("answer");
              if (
                curQ instanceof HTMLInputElement &&
                curA instanceof HTMLInputElement &&
                curQ.value.trim() === qVal &&
                curA.value.trim() === aVal
              ) {
                currentAdd.reset();
              }
            }
          }
        })
        .finally(() => {
          addBtn.disabled = false;
        });
    });

    addForm.append(qInput, aInput, addBtn);
    minePanel.append(addForm);

    if (bank.saved.length > 0) {
      const ul = el(doc, "ul", "ab-list");
      for (const entry of bank.saved) ul.append(buildSavedRow(entry));
      minePanel.append(ul);
    } else {
      minePanel.append(
        el(
          doc,
          "p",
          "ab-empty",
          "None yet. Add one above, or save one from the lists on this page.",
        ),
      );
    }

    const rulesPanel = el(doc, "section", "ab-panel");
    rulesPanel.setAttribute("aria-labelledby", "abRulesT");
    rulesPanel.append(
      makePanelHead(
        doc,
        "abRulesT",
        "What the agent can and can't do",
        null,
        "On every application form. You always review and click Submit yourself.",
      ),
    );
    const rulesWrap = el(doc, "div", "ab-rules");
    rulesWrap.append(
      buildRuleGroup("Fills for you", "ab-rule--can", bank.rules.can),
      buildRuleGroup("Asks you first", "ab-rule--ask", bank.rules.ask),
      buildRuleGroup("Never", "ab-rule--never", bank.rules.never),
    );
    rulesPanel.append(rulesWrap);

    twoCol.append(minePanel, rulesPanel);
    frag.append(twoCol);

    // 4. Plain-English EEO guide
    frag.append(buildEeoGuidePanel());

    // 5. From your profile (standing answers)
    const standPanel = el(doc, "section", "ab-panel");
    standPanel.setAttribute("aria-labelledby", "abStandT");
    const standHead = makePanelHead(
      doc,
      "abStandT",
      "From your profile",
      bank.standing.length,
      null,
    );
    const standSub = el(doc, "p", "ab-panel-sub");
    standSub.append(
      doc.createTextNode("Already on file in "),
      el(doc, "code", "", "config/profile.yml"),
      doc.createTextNode(". To change one, add it under Your answers; that wins."),
    );
    standHead.firstElementChild?.append(standSub);
    standPanel.append(standHead);

    const standWrap = el(doc, "div", "ab-table-wrap");
    const standTable = el(doc, "table", "ab-table");
    const standThead = el(doc, "thead");
    const standHeadRow = el(doc, "tr");
    standHeadRow.append(el(doc, "th", "", "Question"), el(doc, "th", "", "Answer the agent gives"));
    standThead.append(standHeadRow);
    const standTbody = el(doc, "tbody");
    for (const s of bank.standing) {
      const tr = el(doc, "tr");
      const tdQ = el(doc, "td");
      tdQ.append(doc.createTextNode(s.question));
      if (s.eeo) {
        tdQ.append(doc.createTextNode(" "), makeChip(doc, "EEO", "ab-chip--ghost"));
      }
      const tdA = el(doc, "td", "ab-cell-q", s.answer);
      tr.append(tdQ, tdA);
      standTbody.append(tr);
    }
    standTable.append(standThead, standTbody);
    standWrap.append(standTable);
    standPanel.append(standWrap);
    frag.append(standPanel);

    // 6. Learned from your applications
    const learnPanel = el(doc, "section", "ab-panel");
    learnPanel.setAttribute("aria-labelledby", "abLearnT");
    const learnHead = makePanelHead(
      doc,
      "abLearnT",
      "Learned from your applications",
      visibleLearned.length,
      "Every question recorded on a form you've filled, grouped however it was worded. This list grows on its own with each application.",
    );
    const seg = el(doc, "div", "ab-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Which questions");

    const openBtn = el(doc, "button", "ab-seg-btn", "No answer yet");
    openBtn.type = "button";
    openBtn.setAttribute("aria-pressed", String(learnedFilter === "open"));
    openBtn.addEventListener("click", () => {
      learnedFilter = "open";
      render();
    });

    const allBtn = el(doc, "button", "ab-seg-btn", "All");
    allBtn.type = "button";
    allBtn.setAttribute("aria-pressed", String(learnedFilter === "all"));
    allBtn.addEventListener("click", () => {
      learnedFilter = "all";
      render();
    });

    seg.append(openBtn, allBtn);
    learnHead.append(seg);
    learnPanel.append(learnHead);

    if (visibleLearned.length > 0) {
      const learnWrap = el(doc, "div", "ab-table-wrap");
      const learnTable = el(doc, "table", "ab-table");
      const learnThead = el(doc, "thead");
      const learnHeadRow = el(doc, "tr");
      const actTh = el(doc, "th");
      actTh.append(el(doc, "span", "ab-sr", "Actions"));
      learnHeadRow.append(
        el(doc, "th", "", "Question"),
        el(doc, "th", "", "What you answered"),
        el(doc, "th", "", "Times"),
        el(doc, "th", "", "Status"),
        actTh,
      );
      learnThead.append(learnHeadRow);
      const learnTbody = el(doc, "tbody");
      for (const group of visibleLearned) {
        learnTbody.append(buildLearnedRow(group));
      }
      learnTable.append(learnThead, learnTbody);
      learnWrap.append(learnTable);
      learnPanel.append(learnWrap);
    } else {
      learnPanel.append(
        el(
          doc,
          "p",
          "ab-empty",
          learnedFilter === "open"
            ? "Every question seen so far has an answer."
            : "No recorded form answers yet.",
        ),
      );
    }
    frag.append(learnPanel);

    body.replaceChildren(frag);
    restoreDrafts(drafts);
  }

  async function loadBank() {
    const seq = ++requestSeq;
    /** @type {AnswerBankPayload | null} */
    let next = null;
    try {
      const response = await fetch("/api/answers", { cache: "no-store" });
      if (response.ok) {
        next = await response.json();
      }
    } catch {
      next = null;
    }
    if (destroyed || seq !== requestSeq) return;
    if (!next) {
      if (currentBank) {
        showToast("Couldn't reload answers; showing the last copy.", false);
      } else {
        body.replaceChildren(
          el(doc, "p", "ab-empty", "Couldn't load the answer bank. Is the server running?"),
        );
      }
      return;
    }
    currentBank = next;
    const openCount = next.needed.length + next.review.length;
    options.onOpenCountChange?.(openCount);
    render();
  }

  void loadBank();

  return {
    element: root,
    onRefresh: () => {
      void loadBank();
    },
    destroy: () => {
      destroyed = true;
      if (toastTimer !== null) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
    },
  };
}
