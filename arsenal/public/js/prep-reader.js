// @ts-check
import {
  formatChecklistProgress,
  formatPrepTimestamp,
  parseInlineTokens,
  parseMarkdownBlocks,
  parsePrepDetailResponse,
  prepDownloadUrl,
} from "./prep-model.js";

/** @type {import("./prep-model.js").PrepPackDetail | null} */
let currentPack = null;
let busy = false;
let editingMarkdown = false;
let notesDraft = "";
let markdownDraft = "";

const crumbEl = document.querySelector('[data-testid="prep-crumb"]');
const actionsEl = document.querySelector('[data-testid="prep-top-actions"]');
const tocEl = document.querySelector('[data-testid="prep-toc"]');
const liveEl = document.querySelector('[data-testid="prep-live"]');
const bannerEl = document.querySelector('[data-testid="prep-banner"]');
const workbenchEl = document.querySelector('[data-testid="prep-workbench"]');
const packEl = document.querySelector('[data-testid="prep-pack"]');

const params = new URLSearchParams(window.location.search);
const applicationId = (params.get("id") || "").trim();

/** @param {string} msg */
function announce(msg) {
  if (liveEl) liveEl.textContent = msg;
}

/** @param {string} msg @param {"info" | "success" | "error"} [tone] */
function showBanner(msg, tone = "info") {
  if (!(bannerEl instanceof HTMLElement)) return;
  bannerEl.hidden = false;
  bannerEl.className = tone === "info" ? "prep-banner" : `prep-banner ${tone}`;
  bannerEl.textContent = msg;
  announce(msg);
}

function clearBanner() {
  if (!(bannerEl instanceof HTMLElement)) return;
  bannerEl.hidden = true;
  bannerEl.textContent = "";
}

/** @param {HTMLElement} parent @param {string} text */
function appendInline(parent, text) {
  const tokens = parseInlineTokens(text);
  for (const tok of tokens) {
    if (tok.type === "code") {
      const code = document.createElement("code");
      code.textContent = tok.text;
      parent.appendChild(code);
    } else if (tok.type === "strong") {
      const strong = document.createElement("strong");
      strong.textContent = tok.text;
      parent.appendChild(strong);
    } else if (tok.type === "em") {
      const em = document.createElement("em");
      em.textContent = tok.text;
      parent.appendChild(em);
    } else if (tok.type === "link" && tok.href) {
      const a = document.createElement("a");
      a.href = tok.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = tok.text;
      parent.appendChild(a);
    } else {
      parent.appendChild(document.createTextNode(tok.text));
    }
  }
}

/** @param {string} markdown */
function renderMarkdown(markdown) {
  if (!packEl) return;
  packEl.replaceChildren();
  const blocks = parseMarkdownBlocks(markdown);
  for (const block of blocks) {
    if (block.type === "heading") {
      const level = Number(block.level) || 2;
      const tag = level === 1 ? "h1" : level === 2 ? "h2" : level === 3 ? "h3" : "h4";
      const h = document.createElement(tag);
      if (typeof block.id === "string" && block.id) h.id = block.id;
      appendInline(h, String(block.text ?? ""));
      packEl.appendChild(h);
    } else if (block.type === "paragraph") {
      const p = document.createElement("p");
      const lines = Array.isArray(block.lines) ? block.lines : [];
      lines.forEach((line, idx) => {
        if (idx > 0) p.appendChild(document.createElement("br"));
        appendInline(p, String(line));
      });
      packEl.appendChild(p);
    } else if (block.type === "list") {
      const listEl = document.createElement(block.ordered ? "ol" : "ul");
      const items = Array.isArray(block.items) ? block.items : [];
      for (const item of items) {
        const li = document.createElement("li");
        if (typeof item.checked === "boolean") {
          li.className = "chk";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.disabled = true;
          cb.checked = item.checked;
          li.appendChild(cb);
          const span = document.createElement("span");
          appendInline(span, String(item.text ?? ""));
          li.appendChild(span);
        } else {
          appendInline(li, String(item.text ?? ""));
        }
        listEl.appendChild(li);
      }
      packEl.appendChild(listEl);
    } else if (block.type === "table") {
      const wrap = document.createElement("div");
      wrap.className = "prep-tw";
      const table = document.createElement("table");
      if (Array.isArray(block.headers)) {
        const thead = document.createElement("thead");
        const tr = document.createElement("tr");
        for (const h of block.headers) {
          const th = document.createElement("th");
          appendInline(th, String(h));
          tr.appendChild(th);
        }
        thead.appendChild(tr);
        table.appendChild(thead);
      }
      const tbody = document.createElement("tbody");
      const rows = Array.isArray(block.rows) ? block.rows : [];
      for (const row of rows) {
        const tr = document.createElement("tr");
        for (const cell of row) {
          const td = document.createElement("td");
          appendInline(td, String(cell));
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      packEl.appendChild(wrap);
    } else if (block.type === "blockquote") {
      const bq = document.createElement("blockquote");
      appendInline(bq, String(block.text ?? ""));
      packEl.appendChild(bq);
    } else if (block.type === "codeblock") {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = String(block.text ?? "");
      pre.appendChild(code);
      packEl.appendChild(pre);
    } else if (block.type === "hr") {
      packEl.appendChild(document.createElement("hr"));
    }
  }
}

/** @param {import("./prep-model.js").PrepPackDetail} pack */
function renderTopBar(pack) {
  document.title = `${pack.company} - Interview Prep Pack | Career Arsenal`;
  if (crumbEl) crumbEl.textContent = `${pack.company} - ${pack.role}`;
  if (!actionsEl) return;
  actionsEl.replaceChildren();

  const printBtn = document.createElement("button");
  printBtn.type = "button";
  printBtn.className = "prep-btn";
  printBtn.textContent = "Print or save PDF";
  printBtn.addEventListener("click", () => window.print());
  actionsEl.appendChild(printBtn);

  const dlLink = document.createElement("a");
  dlLink.className = "prep-btn";
  dlLink.href = prepDownloadUrl(pack.applicationId);
  dlLink.textContent = "Download Markdown";
  dlLink.setAttribute("data-testid", "prep-download-link");
  actionsEl.appendChild(dlLink);

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "prep-btn";
  editBtn.textContent = editingMarkdown ? "Close editor" : "Edit Markdown";
  editBtn.disabled = busy || pack.version < 1;
  editBtn.setAttribute("data-testid", "prep-toggle-markdown");
  editBtn.addEventListener("click", () => {
    editingMarkdown = !editingMarkdown;
    if (editingMarkdown && currentPack) markdownDraft = currentPack.markdown;
    if (currentPack) renderAll(currentPack);
  });
  actionsEl.appendChild(editBtn);

  const rebuildBtn = document.createElement("button");
  rebuildBtn.type = "button";
  rebuildBtn.className = "prep-btn primary";
  rebuildBtn.textContent = busy ? "Rebuilding..." : "Rebuild pack";
  rebuildBtn.disabled = busy;
  rebuildBtn.setAttribute("data-testid", "prep-rebuild-btn");
  rebuildBtn.addEventListener("click", () => void triggerBuild(true));
  actionsEl.appendChild(rebuildBtn);
}

/** @param {import("./prep-model.js").PrepPackDetail} pack */
function renderToc(pack) {
  if (!tocEl) return;
  tocEl.replaceChildren();
  if (pack.toc.length === 0) return;
  const heading = document.createElement("div");
  heading.className = "prep-toc-heading";
  heading.textContent = "Sections";
  tocEl.appendChild(heading);

  for (const item of pack.toc) {
    const a = document.createElement("a");
    a.href = `#${item.id}`;
    if (item.level === 3) a.className = "sub";
    a.textContent = item.text;
    tocEl.appendChild(a);
  }
}

/** @param {import("./prep-model.js").PrepPackDetail} pack */
function renderWorkbench(pack) {
  if (!(workbenchEl instanceof HTMLElement)) return;
  workbenchEl.hidden = false;
  workbenchEl.replaceChildren();

  // Status + Checklist card
  const checkCard = document.createElement("div");
  checkCard.className = "prep-card";

  const head = document.createElement("div");
  head.className = "prep-card-head";
  const title = document.createElement("h2");
  title.className = "prep-card-title";
  title.textContent = "Prep checklist";
  head.appendChild(title);

  const doneCount = pack.checklist.filter((c) => c.done).length;
  const progressChip = document.createElement("span");
  progressChip.className =
    doneCount === pack.checklist.length && pack.checklist.length > 0
      ? "prep-chip good"
      : "prep-chip";
  progressChip.textContent = formatChecklistProgress(doneCount, pack.checklist.length);
  progressChip.setAttribute("data-testid", "prep-checklist-progress");
  head.appendChild(progressChip);
  checkCard.appendChild(head);

  const metaRow = document.createElement("div");
  metaRow.className = "prep-meta-row";
  const builtSpan = document.createElement("span");
  builtSpan.textContent = `Updated ${formatPrepTimestamp(pack.updatedAt || pack.builtAt)}`;
  metaRow.appendChild(builtSpan);
  if (pack.backupCount > 0) {
    const bChip = document.createElement("span");
    bChip.className = "prep-chip";
    bChip.textContent = `${pack.backupCount} ${pack.backupCount === 1 ? "backup" : "backups"}`;
    metaRow.appendChild(bChip);
  }
  for (const src of pack.sources) {
    const chip = document.createElement("span");
    chip.className = "prep-chip";
    chip.textContent = src;
    metaRow.appendChild(chip);
  }
  checkCard.appendChild(metaRow);

  const list = document.createElement("ul");
  list.className = "prep-checklist";
  for (const item of pack.checklist) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    label.className = item.done ? "prep-check-item done" : "prep-check-item";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = item.done;
    cb.disabled = busy || pack.version < 1;
    cb.setAttribute("data-prep-check", item.id);
    cb.addEventListener("change", () => {
      const next = pack.checklist.map((c) =>
        c.id === item.id ? { ...c, done: cb.checked } : { ...c },
      );
      void patchPack({ checklist: next }, "Checklist updated.");
    });
    const textSpan = document.createElement("span");
    textSpan.textContent = item.label;
    label.appendChild(cb);
    label.appendChild(textSpan);
    li.appendChild(label);
    list.appendChild(li);
  }
  checkCard.appendChild(list);
  workbenchEl.appendChild(checkCard);

  // Personal notes card
  const notesCard = document.createElement("div");
  notesCard.className = "prep-card";
  const notesHead = document.createElement("div");
  notesHead.className = "prep-card-head";
  const notesTitle = document.createElement("h2");
  notesTitle.className = "prep-card-title";
  notesTitle.textContent = "Personal prep notes";
  notesHead.appendChild(notesTitle);
  notesCard.appendChild(notesHead);

  const notesArea = document.createElement("textarea");
  notesArea.className = "prep-textarea";
  notesArea.placeholder =
    "Capture interviewer names, custom talking points, or follow-up reminders. Notes carry forward when you rebuild.";
  notesArea.value = notesDraft;
  notesArea.disabled = busy || pack.version < 1;
  notesArea.setAttribute("aria-label", "Personal prep notes");
  notesArea.setAttribute("data-testid", "prep-notes-input");
  notesArea.addEventListener("input", () => {
    notesDraft = notesArea.value;
  });
  notesCard.appendChild(notesArea);

  const notesActs = document.createElement("div");
  notesActs.className = "prep-card-actions";
  const saveNotesBtn = document.createElement("button");
  saveNotesBtn.type = "button";
  saveNotesBtn.className = "prep-btn primary";
  saveNotesBtn.textContent = "Save notes";
  saveNotesBtn.disabled = busy || pack.version < 1;
  saveNotesBtn.setAttribute("data-testid", "prep-save-notes");
  saveNotesBtn.addEventListener("click", () => {
    void patchPack({ customNotes: notesDraft }, "Personal prep notes saved.");
  });
  notesActs.appendChild(saveNotesBtn);
  notesCard.appendChild(notesActs);
  workbenchEl.appendChild(notesCard);

  // Optional direct Markdown editor card
  if (editingMarkdown) {
    const mdCard = document.createElement("div");
    mdCard.className = "prep-card";
    const mdHead = document.createElement("div");
    mdHead.className = "prep-card-head";
    const mdTitle = document.createElement("h2");
    mdTitle.className = "prep-card-title";
    mdTitle.textContent = `Edit Markdown (${pack.fileRel})`;
    mdHead.appendChild(mdTitle);
    mdCard.appendChild(mdHead);

    const mdArea = document.createElement("textarea");
    mdArea.className = "prep-textarea mono";
    mdArea.value = markdownDraft;
    mdArea.disabled = busy;
    mdArea.setAttribute("aria-label", "Prep pack Markdown");
    mdArea.setAttribute("data-testid", "prep-markdown-input");
    mdArea.addEventListener("input", () => {
      markdownDraft = mdArea.value;
    });
    mdCard.appendChild(mdArea);

    const mdActs = document.createElement("div");
    mdActs.className = "prep-card-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "prep-btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => {
      editingMarkdown = false;
      if (currentPack) renderAll(currentPack);
    });
    const saveMdBtn = document.createElement("button");
    saveMdBtn.type = "button";
    saveMdBtn.className = "prep-btn primary";
    saveMdBtn.textContent = "Save Markdown";
    saveMdBtn.disabled = busy;
    saveMdBtn.setAttribute("data-testid", "prep-save-markdown");
    saveMdBtn.addEventListener("click", () => {
      void patchPack({ markdown: markdownDraft }, "Markdown saved and previous copy backed up.");
    });
    mdActs.appendChild(cancelBtn);
    mdActs.appendChild(saveMdBtn);
    mdCard.appendChild(mdActs);
    workbenchEl.appendChild(mdCard);
  }
}

/** @param {import("./prep-model.js").PrepPackDetail} pack */
function renderAll(pack) {
  renderTopBar(pack);
  renderToc(pack);
  renderWorkbench(pack);
  renderMarkdown(pack.markdown);
}

function renderNotBuilt() {
  if (actionsEl) actionsEl.replaceChildren();
  if (tocEl) tocEl.replaceChildren();
  if (workbenchEl instanceof HTMLElement) workbenchEl.hidden = true;
  if (!packEl) return;
  packEl.replaceChildren();

  const box = document.createElement("div");
  box.className = "prep-empty";
  const h1 = document.createElement("h1");
  h1.textContent = "No prep pack built for this application yet";
  const p = document.createElement("p");
  p.className = "prep-muted";
  p.textContent =
    "Build a local Interview Prep Pack from your tracker row, scheduled interviews, archived job description, evaluation report, story bank, and saved answers.";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "prep-btn primary";
  btn.textContent = busy ? "Building..." : "Build prep pack";
  btn.disabled = busy;
  btn.setAttribute("data-testid", "prep-empty-build");
  btn.addEventListener("click", () => void triggerBuild(false));
  box.appendChild(h1);
  box.appendChild(p);
  box.appendChild(btn);
  packEl.appendChild(box);
}

/** @param {boolean} isRebuild */
async function triggerBuild(isRebuild) {
  if (!applicationId || busy) return;
  busy = true;
  clearBanner();
  if (currentPack) renderAll(currentPack);
  else renderNotBuilt();

  try {
    const res = await fetch("/api/prep/build", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dashboard": "1",
      },
      body: JSON.stringify({ applicationId, preserveNotes: true }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || "Could not build the prep pack.";
      showBanner(msg, "error");
      return;
    }
    const parsed = parsePrepDetailResponse(data);
    if (!parsed) {
      showBanner("Server returned an unexpected prep pack response.", "error");
      return;
    }
    currentPack = parsed;
    notesDraft = parsed.customNotes;
    markdownDraft = parsed.markdown;
    editingMarkdown = false;
    showBanner(
      isRebuild ? "Prep pack rebuilt and previous copy backed up." : "Prep pack built.",
      "success",
    );
  } catch {
    showBanner("Network error while building the prep pack.", "error");
  } finally {
    busy = false;
    if (currentPack) renderAll(currentPack);
    else renderNotBuilt();
  }
}

/**
 * @param {{ checklist?: import("./prep-model.js").PrepChecklistItem[], customNotes?: string, markdown?: string }} fields
 * @param {string} successMessage
 */
async function patchPack(fields, successMessage) {
  if (!currentPack || busy) return;
  busy = true;
  clearBanner();
  renderAll(currentPack);

  try {
    const res = await fetch("/api/prep/pack", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Dashboard": "1",
      },
      body: JSON.stringify({
        applicationId: currentPack.applicationId,
        expectedVersion: currentPack.version,
        ...fields,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || "Could not save your prep pack changes.";
      showBanner(msg, "error");
      return;
    }
    const parsed = parsePrepDetailResponse(data);
    if (!parsed) {
      showBanner("Server returned an unexpected prep pack response.", "error");
      return;
    }
    currentPack = parsed;
    notesDraft = parsed.customNotes;
    markdownDraft = parsed.markdown;
    if (fields.markdown !== undefined) editingMarkdown = false;
    showBanner(successMessage, "success");
  } catch {
    showBanner("Network error while saving changes.", "error");
  } finally {
    busy = false;
    if (currentPack) renderAll(currentPack);
  }
}

async function init() {
  if (!applicationId) {
    showBanner("Open a prep pack from the Interviews or Applications page.", "error");
    if (packEl) packEl.replaceChildren();
    return;
  }
  try {
    const res = await fetch(`/api/prep/pack?applicationId=${encodeURIComponent(applicationId)}`, {
      cache: "no-store",
    });
    if (res.status === 404) {
      renderNotBuilt();
      return;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      showBanner(data?.error?.message || "Could not load this prep pack.", "error");
      if (packEl) packEl.replaceChildren();
      return;
    }
    const parsed = parsePrepDetailResponse(data);
    if (!parsed) {
      showBanner("Prep pack payload could not be read.", "error");
      if (packEl) packEl.replaceChildren();
      return;
    }
    currentPack = parsed;
    notesDraft = parsed.customNotes;
    markdownDraft = parsed.markdown;
    renderAll(parsed);
  } catch {
    showBanner("Could not reach the local server.", "error");
  }
}

void init();
