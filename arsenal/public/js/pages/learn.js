// @ts-check

/**
 * Learn page: Up next banner, Learning paths accordion with checkable steps,
 * Skill gaps from evaluated postings, Certifications shortlist with filter
 * pills and status dropdowns, and searchable Awesome lists index.
 * Strict DOM API only: no HTML strings, no inline styles.
 */

import {
  CERT_FILTERS,
  CERT_KIND,
  CERT_STATUS,
  KIND_LABEL,
  defaultOpenTopicId,
  filterAwesomeLists,
  filterCerts,
  formatShortDate,
  formatTime12,
  safeExternalHref,
} from "../learn-model.js";

/** @typedef {import("../learn-model.js").AwesomeIndexPayload} AwesomeIndexPayload */
/** @typedef {import("../learn-model.js").CertFilter} CertFilter */
/** @typedef {import("../learn-model.js").LearnCert} LearnCert */
/** @typedef {import("../learn-model.js").LearnPayload} LearnPayload */
/** @typedef {import("../learn-model.js").LearnSkillGap} LearnSkillGap */
/** @typedef {import("../learn-model.js").LearnTopic} LearnTopic */

/**
 * @typedef {object} LearnPageController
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
 * @param {string} href
 * @param {string} text
 * @param {string} [className]
 * @returns {HTMLAnchorElement}
 */
function extLink(doc, href, text, className) {
  const a = el(doc, "a", className, text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

/**
 * @param {Document} doc
 * @param {string} text
 * @param {string} [tone]
 * @returns {HTMLSpanElement}
 */
function makeChip(doc, text, tone) {
  return el(doc, "span", tone ? `ln-chip ln-chip-${tone}` : "ln-chip", text);
}

/**
 * Mounts the Learn page and returns its controller.
 * @param {Document} doc
 * @returns {LearnPageController}
 */
export function mountLearn(doc) {
  const section = el(doc, "section", "ln-page");
  section.setAttribute("aria-labelledby", "lnTitle");

  const header = el(doc, "header", "ln-page-h");
  const titleWrap = el(doc, "div");
  const h1 = el(doc, "h1", undefined, "Learn");
  h1.id = "lnTitle";
  const subtitle = el(
    doc,
    "p",
    "ln-page-sub",
    "What your target jobs keep asking for that your CV doesn't show yet, a step-by-step path for each, and the certifications worth getting.",
  );
  titleWrap.append(h1, subtitle);
  header.append(titleWrap);

  const toastBar = el(doc, "p", "ln-toast");
  toastBar.setAttribute("role", "status");
  toastBar.setAttribute("aria-live", "polite");
  toastBar.hidden = true;

  const body = el(doc, "div", "ln-body");
  body.id = "lnBody";
  body.append(el(doc, "p", "ln-loading", "Loading..."));

  section.append(header, toastBar, body);

  let destroyed = false;
  let learnSeq = 0;
  /** @type {LearnPayload | null} */
  let learnData = null;
  /** @type {AwesomeIndexPayload | null} */
  let awesomeData = null;
  /** @type {{ certs: CertFilter; q: string; open: string | null }} */
  const state = { certs: "all", q: "", open: null };
  /** @type {ReturnType<typeof setTimeout> | null} */
  let toastTimer = null;

  /**
   * @param {string} msg
   * @param {boolean} [ok]
   */
  function showToast(msg, ok = true) {
    if (destroyed) return;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastBar.textContent = msg;
    toastBar.className = ok ? "ln-toast ln-toast-ok" : "ln-toast ln-toast-err";
    toastBar.hidden = false;
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (!destroyed) toastBar.hidden = true;
    }, 3600);
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {string} [okMsg]
   * @returns {Promise<boolean>}
   */
  async function learnAction(payload, okMsg) {
    try {
      const response = await fetch("/api/learn", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify(payload),
      });
      /** @type {{ ok?: boolean; error?: unknown }} */
      const json = await response.json().catch(() => ({}));
      if (!response.ok || !json.ok) {
        const errMsg =
          typeof json.error === "string"
            ? json.error
            : json.error &&
                typeof json.error === "object" &&
                "message" in json.error &&
                typeof json.error.message === "string"
              ? json.error.message
              : "Couldn't save that.";
        showToast(errMsg, false);
        if (learnData) renderLearn();
        return false;
      }
      if (okMsg) showToast(okMsg, true);
      await loadLearn();
      return true;
    } catch {
      showToast("Couldn't reach the server.", false);
      if (learnData) renderLearn();
      return false;
    }
  }

  /** @param {HTMLElement} container */
  function renderAwesomeInto(container) {
    container.replaceChildren();
    if (!awesomeData || awesomeData.loading) {
      container.append(el(doc, "p", "ln-empty", "Loading the index..."));
      return;
    }
    if (!awesomeData.lists.length) {
      container.append(el(doc, "p", "ln-empty", awesomeData.error || "The index is empty."));
      return;
    }
    const { totalHits, shown, isFiltered } = filterAwesomeLists(awesomeData.lists, state.q, 40);
    const metaText = [
      isFiltered
        ? `${totalHits} match${totalHits === 1 ? "" : "es"} of ${awesomeData.lists.length} lists`
        : `Learn, Business and Work sections of ${awesomeData.lists.length} lists`,
      awesomeData.stale ? "offline copy" : "",
      totalHits > shown.length ? `showing ${shown.length}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    container.append(el(doc, "p", "ln-awmeta", metaText));

    if (!shown.length) {
      container.append(el(doc, "p", "ln-empty", "No lists match. Try a broader word."));
      return;
    }

    const ul = el(doc, "ul", "ln-aw");
    for (const item of shown) {
      const li = el(doc, "li");
      const safeUrl = safeExternalHref(item.url);
      if (safeUrl) {
        li.append(extLink(doc, safeUrl, item.name));
      } else {
        li.append(el(doc, "span", "ln-aw-name", item.name));
      }
      li.append(makeChip(doc, item.section, "ghost"));
      if (item.desc) {
        li.append(el(doc, "small", undefined, item.desc));
      }
      ul.append(li);
    }
    container.append(ul);
  }

  /**
   * @param {LearnTopic} t
   * @returns {HTMLLIElement}
   */
  function buildTopicItem(t) {
    const isOpen = state.open === t.id;
    const li = el(doc, "li", isOpen ? "ln-topic open" : "ln-topic");

    const toggleBtn = el(doc, "button", "ln-th");
    toggleBtn.id = `ln-th-${t.id}`;
    toggleBtn.type = "button";
    toggleBtn.setAttribute("aria-expanded", String(isOpen));
    toggleBtn.addEventListener("click", () => {
      state.open = state.open === t.id ? "" : t.id;
      renderLearn();
    });

    const left = el(doc, "span");
    left.append(el(doc, "b", undefined, t.name));
    if (t.why) left.append(el(doc, "small", undefined, t.why));

    const countText = t.steps.length ? `${t.doneCount} of ${t.steps.length}` : "No path yet";
    const countSpan = el(doc, "span", "ln-count", countText);
    toggleBtn.append(left, countSpan);
    li.append(toggleBtn);

    if (isOpen) {
      const tb = el(doc, "div", "ln-tb");
      if (t.steps.length) {
        const ol = el(doc, "ol", "ln-steps");
        for (const s of t.steps) {
          const stepLi = el(doc, "li", s.done ? "done" : undefined);
          const label = el(doc, "label");
          const cb = doc.createElement("input");
          cb.id = `ln-step-${t.id}-${s.id}`;
          cb.type = "checkbox";
          cb.checked = Boolean(s.done);
          cb.addEventListener("change", () => {
            void learnAction({ action: "toggleStep", topic: t.id, step: s.id, done: cb.checked });
          });
          label.append(cb, el(doc, "span", undefined, s.title));
          stepLi.append(label);
          stepLi.append(el(doc, "span", "ln-kind", KIND_LABEL[s.kind] || "Step"));
          const safeUrl = safeExternalHref(s.url);
          if (safeUrl) {
            stepLi.append(extLink(doc, safeUrl, "Open", "ln-open"));
          }
          if (s.done) {
            const doneDate = formatShortDate(s.done);
            stepLi.append(el(doc, "small", undefined, doneDate ? `Done ${doneDate}` : "Done"));
          }
          ol.append(stepLi);
        }
        tb.append(ol);
      } else {
        tb.append(
          el(
            doc,
            "p",
            "ln-wait",
            `No steps yet. Ask the agent "build my learning path for ${t.name}" and it fills this in.`,
          ),
        );
      }

      const footer = el(doc, "div", "ln-tf");
      const removeBtn = el(doc, "button", "ln-btn ln-btn-sm ln-btn-ghost", "Remove topic");
      removeBtn.type = "button";
      removeBtn.addEventListener("click", () => {
        void learnAction({ action: "removeTopic", topic: t.id }, "Topic removed.");
      });
      footer.append(removeBtn);
      tb.append(footer);
      li.append(tb);
    }

    return li;
  }

  /**
   * @param {LearnSkillGap} g
   * @returns {HTMLLIElement}
   */
  function buildGapItem(g) {
    const li = el(doc, "li");
    const left = el(doc, "span");
    left.append(el(doc, "b", undefined, g.skill));
    left.append(el(doc, "small", undefined, `In ${g.postings} of your evaluated postings`));
    li.append(left);

    if (g.onPath) {
      li.append(makeChip(doc, "On your path", "ok"));
    } else {
      const btn = el(doc, "button", "ln-btn ln-btn-sm", "Start a path");
      btn.type = "button";
      btn.addEventListener("click", () => {
        void learnAction(
          {
            action: "addTopic",
            name: g.skill,
            why: `Asked for in ${g.postings} of your evaluated postings`,
          },
          "Added. Ask the agent to build its path.",
        );
      });
      li.append(btn);
    }
    return li;
  }

  /**
   * @param {LearnCert} c
   * @returns {HTMLTableRowElement}
   */
  function buildCertRow(c) {
    const tr = el(doc, "tr", c.status === "passed" ? "ln-passed" : undefined);
    const kindInfo = CERT_KIND[c.kind] || ["ghost", c.kind];
    const [tone, label] = kindInfo;

    const tdName = el(doc, "td", "ln-todo");
    const b = el(doc, "b");
    const safeUrl = safeExternalHref(c.url);
    if (safeUrl) {
      b.append(extLink(doc, safeUrl, c.name));
    } else {
      b.textContent = c.name;
    }
    tdName.append(b);
    if (c.issuer) tdName.append(el(doc, "small", "ln-words", c.issuer));

    const tdType = el(doc, "td");
    tdType.append(makeChip(doc, label, tone));
    if (c.cost) tdType.append(el(doc, "small", "ln-words", c.cost));

    const tdFit = el(doc, "td", "ln-todo");
    tdFit.append(doc.createTextNode(c.fit));
    const detail = [c.format, c.plan].filter(Boolean).join(" ");
    if (detail) tdFit.append(el(doc, "small", "ln-words", detail));

    const tdStatus = el(doc, "td");
    const select = doc.createElement("select");
    select.id = `ln-cert-${c.id}`;
    select.setAttribute("aria-label", `Status for ${c.name}`);
    for (const [val, text] of CERT_STATUS) {
      const opt = doc.createElement("option");
      opt.value = val;
      opt.textContent = text;
      if (val === c.status) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener("change", () => {
      void learnAction({ action: "certStatus", id: c.id, status: select.value }, "Status saved.");
    });
    tdStatus.append(select);

    tr.append(tdName, tdType, tdFit, tdStatus);
    return tr;
  }

  function renderLearn() {
    if (destroyed || !learnData) return;
    const L = learnData;

    // Preserve active input draft and focus across re-renders / live refreshes.
    const existingAddInput = /** @type {HTMLInputElement | null} */ (
      body.querySelector("#lnAddName")
    );
    const draftName = existingAddInput ? existingAddInput.value : "";
    const activeEl = doc.activeElement;
    const focusId = activeEl instanceof HTMLElement ? activeEl.id : "";
    const selectionStart = activeEl instanceof HTMLInputElement ? activeEl.selectionStart : null;
    const selectionEnd = activeEl instanceof HTMLInputElement ? activeEl.selectionEnd : null;

    const frag = doc.createDocumentFragment();

    // 1. Up next banner
    if (L.next) {
      const nx = L.next;
      const nextPanel = el(doc, "section", "ln-panel ln-next");
      nextPanel.setAttribute("aria-labelledby", "lnNextT");

      const left = el(doc, "div");
      const h2 = el(doc, "h2", undefined, "Up next");
      h2.id = "lnNextT";
      if (L.study) {
        const studyText = `Tonight ${formatTime12(L.study.start)} to ${formatTime12(L.study.end)}`;
        h2.append(doc.createTextNode(" "), el(doc, "span", "ln-when", studyText));
      }
      const p = el(doc, "p");
      p.append(el(doc, "b", undefined, nx.title));
      p.append(
        doc.createTextNode(" "),
        el(doc, "span", "ln-sub", `${nx.topicName} | ${KIND_LABEL[nx.kind] || "Step"}`),
      );
      left.append(h2, p);

      const btns = el(doc, "div", "ln-page-btns");
      const safeUrl = safeExternalHref(nx.url);
      if (safeUrl) {
        btns.append(extLink(doc, safeUrl, "Open", "ln-btn"));
      }
      const markDoneBtn = el(doc, "button", "ln-btn ln-btn-primary", "Mark done");
      markDoneBtn.type = "button";
      markDoneBtn.addEventListener("click", () => {
        void learnAction(
          { action: "toggleStep", topic: nx.topic, step: nx.id, done: true },
          "Nice. Step marked done.",
        );
      });
      btns.append(markDoneBtn);
      nextPanel.append(left, btns);
      frag.append(nextPanel);
    }

    // 2. Two-column grid: Learning paths + Skill gaps
    const twoCol = el(doc, "div", "ln-two-col");

    // 2a. Learning paths panel
    const pathPanel = el(doc, "section", "ln-panel");
    pathPanel.setAttribute("aria-labelledby", "lnPathT");
    const pathH = el(doc, "div", "ln-panel-h");
    const pathHText = el(doc, "div");
    const pathTitle = el(doc, "h2");
    pathTitle.id = "lnPathT";
    pathTitle.append(
      doc.createTextNode("Learning paths "),
      el(doc, "span", "ln-badge-count", String(L.topics.length)),
    );
    pathHText.append(
      pathTitle,
      el(
        doc,
        "p",
        undefined,
        "Free resources first, then a project, then the exam. Tick steps as you finish them.",
      ),
    );
    pathH.append(pathHText);
    pathPanel.append(pathH);

    if (L.topics.length) {
      const ul = el(doc, "ul", "ln-topics");
      for (const t of L.topics) ul.append(buildTopicItem(t));
      pathPanel.append(ul);
    } else {
      pathPanel.append(
        el(
          doc,
          "p",
          "ln-empty",
          "No topics yet. Start one from your skill gaps, or add your own below.",
        ),
      );
    }

    const addForm = el(doc, "form", "ln-add");
    addForm.id = "lnAdd";
    const addInput = doc.createElement("input");
    addInput.id = "lnAddName";
    addInput.name = "name";
    addInput.type = "text";
    addInput.placeholder = "Add a topic, e.g. Primavera P6";
    addInput.setAttribute("aria-label", "New topic");
    addInput.maxLength = 80;
    addInput.autocomplete = "off";
    addInput.required = true;
    addInput.value = draftName;

    const addBtn = el(doc, "button", "ln-btn", "Add topic");
    addBtn.type = "submit";
    addForm.append(addInput, addBtn);
    addForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = addInput.value.trim();
      if (!name) return;
      void learnAction(
        { action: "addTopic", name },
        "Added. Ask the agent to build its path.",
      ).then((ok) => {
        if (ok && !destroyed) {
          const current = /** @type {HTMLInputElement | null} */ (body.querySelector("#lnAddName"));
          if (current && current.value.trim() === name) current.value = "";
        }
      });
    });
    pathPanel.append(addForm);

    // 2b. Skill gaps panel
    const gapPanel = el(doc, "section", "ln-panel");
    gapPanel.setAttribute("aria-labelledby", "lnGapT");
    const gapH = el(doc, "div", "ln-panel-h");
    const gapHText = el(doc, "div");
    const gapTitle = el(doc, "h2", undefined, "Skill gaps in your postings");
    gapTitle.id = "lnGapT";
    gapHText.append(
      gapTitle,
      el(
        doc,
        "p",
        undefined,
        "Skills your evaluated jobs asked for that your CV and profile don't list. Counted from every report.",
      ),
    );
    gapH.append(gapHText);
    gapPanel.append(gapH);

    if (L.gaps.length) {
      const gapUl = el(doc, "ul", "ln-gaps");
      for (const g of L.gaps) gapUl.append(buildGapItem(g));
      gapPanel.append(gapUl);
    } else {
      gapPanel.append(
        el(doc, "p", "ln-empty", "No gaps found yet. This fills in as jobs get evaluated."),
      );
    }

    twoCol.append(pathPanel, gapPanel);
    frag.append(twoCol);

    // 3. Certifications panel
    const certPanel = el(doc, "section", "ln-panel");
    certPanel.setAttribute("aria-labelledby", "lnCertT");
    const certH = el(doc, "div", "ln-panel-h");
    const certHText = el(doc, "div");
    const certTitle = el(doc, "h2");
    certTitle.id = "lnCertT";
    certTitle.append(
      doc.createTextNode("Certifications "),
      el(doc, "span", "ln-badge-count", String(L.certs.length)),
    );
    const checkedLabel = formatShortDate(L.certsChecked) || "recently";
    certHText.append(
      certTitle,
      el(
        doc,
        "p",
        undefined,
        `Picked for your target roles and the gaps above, best fit first. Prices checked ${checkedLabel}; confirm on the official page before you pay.`,
      ),
    );

    const seg = el(doc, "div", "ln-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Which certifications");
    for (const [val, label] of CERT_FILTERS) {
      const btn = el(doc, "button", undefined, label);
      btn.id = `ln-cf-${val}`;
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(state.certs === val));
      btn.addEventListener("click", () => {
        state.certs = val;
        renderLearn();
      });
      seg.append(btn);
    }
    certH.append(certHText, seg);
    certPanel.append(certH);

    const visibleCerts = filterCerts(L.certs, state.certs);
    if (!L.certs.length) {
      certPanel.append(
        el(
          doc,
          "p",
          "ln-empty",
          "No certifications loaded yet. Add data/certifications.json to track your shortlist here.",
        ),
      );
    } else if (!visibleCerts.length) {
      certPanel.append(el(doc, "p", "ln-empty", "No certifications match this filter."));
    } else {
      const wrap = el(doc, "div", "ln-table-wrap");
      const table = el(doc, "table", "ln-certs");
      const thead = el(doc, "thead");
      const headRow = el(doc, "tr");
      for (const col of ["Certification", "Type and cost", "Why it fits you", "Status"]) {
        headRow.append(el(doc, "th", undefined, col));
      }
      thead.append(headRow);
      const tbody = el(doc, "tbody");
      for (const c of visibleCerts) tbody.append(buildCertRow(c));
      table.append(thead, tbody);
      wrap.append(table);
      certPanel.append(wrap);
    }
    frag.append(certPanel);

    // 4. Awesome lists panel
    const awPanel = el(doc, "section", "ln-panel");
    awPanel.setAttribute("aria-labelledby", "lnAwT");
    const awH = el(doc, "div", "ln-panel-h");
    const awHText = el(doc, "div");
    const awTitle = el(doc, "h2", undefined, "Awesome lists");
    awTitle.id = "lnAwT";
    const awSub = el(doc, "p");
    awSub.id = "lnAwSub";
    const awSourceUrl = safeExternalHref(awesomeData?.source);
    awSub.append(
      doc.createTextNode("The "),
      awSourceUrl
        ? extLink(doc, awSourceUrl, "sindresorhus/awesome")
        : el(doc, "strong", undefined, "sindresorhus/awesome"),
      doc.createTextNode(
        " index: hand-picked lists of tools, courses and guides on hundreds of topics. Search it to find resources for any path.",
      ),
    );
    awHText.append(awTitle, awSub);
    awH.append(awHText);
    awPanel.append(awH);

    const toolbar = el(doc, "div", "ln-toolbar");
    const searchInput = doc.createElement("input");
    searchInput.type = "search";
    searchInput.id = "lnQ";
    searchInput.className = "ln-q";
    searchInput.placeholder = "Search lists, e.g. analytics, machine learning, courses";
    searchInput.setAttribute("aria-label", "Search awesome lists");
    searchInput.autocomplete = "off";
    searchInput.value = state.q;
    toolbar.append(searchInput);
    awPanel.append(toolbar);

    const awHost = el(doc, "div");
    awHost.id = "lnAw";
    renderAwesomeInto(awHost);
    searchInput.addEventListener("input", () => {
      state.q = searchInput.value;
      renderAwesomeInto(awHost);
    });
    awPanel.append(awHost);
    frag.append(awPanel);

    body.replaceChildren(frag);

    if (focusId) {
      const target = doc.getElementById(focusId);
      if (target instanceof HTMLElement) {
        target.focus();
        if (
          target instanceof HTMLInputElement &&
          selectionStart !== null &&
          selectionEnd !== null
        ) {
          try {
            target.setSelectionRange(selectionStart, selectionEnd);
          } catch {
            // Input types that do not support selection ranges ignore this safely.
          }
        }
      }
    }
  }

  async function loadAwesome() {
    if (awesomeData) return;
    awesomeData = { at: null, lists: [], loading: true };
    try {
      const res = await fetch("/api/learn/index");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      awesomeData = /** @type {AwesomeIndexPayload} */ (await res.json());
    } catch {
      awesomeData = { at: null, lists: [], error: "Couldn't load the awesome index." };
    }
    if (destroyed) return;
    const awSub = body.querySelector("#lnAwSub");
    const awSourceUrl = safeExternalHref(awesomeData?.source);
    if (awSub instanceof HTMLElement && awSourceUrl) {
      awSub.replaceChildren(
        doc.createTextNode("The "),
        extLink(doc, awSourceUrl, "sindresorhus/awesome"),
        doc.createTextNode(
          " index: hand-picked lists of tools, courses and guides on hundreds of topics. Search it to find resources for any path.",
        ),
      );
    }
    const awHost = body.querySelector("#lnAw");
    if (awHost instanceof HTMLElement) renderAwesomeInto(awHost);
  }

  async function loadLearn() {
    const seq = ++learnSeq;
    /** @type {LearnPayload | null} */
    let next = null;
    try {
      const res = await fetch("/api/learn");
      if (res.ok) next = /** @type {LearnPayload} */ (await res.json());
    } catch {
      // Handled below.
    }
    if (destroyed || seq !== learnSeq) return;
    if (!next) {
      if (learnData) {
        showToast("Couldn't reload the Learn page; showing the last copy.", false);
      } else {
        body.replaceChildren(
          el(doc, "p", "ln-empty", "Couldn't load the Learn page. Is the server running?"),
        );
      }
      return;
    }
    learnData = next;
    if (state.open === null || (state.open && !next.topics.some((t) => t.id === state.open))) {
      state.open = defaultOpenTopicId(next.topics);
    }
    renderLearn();
    void loadAwesome();
  }

  void loadLearn();

  return {
    element: section,
    onRefresh: () => {
      void loadLearn();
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
