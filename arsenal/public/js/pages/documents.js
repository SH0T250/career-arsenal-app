// @ts-check

/**
 * Documents page: mirrors the live dashboard packet folder browser.
 * Built exclusively with DOM APIs and textContent (no raw HTML strings, no inline
 * styles) to satisfy the strict Content-Security-Policy.
 */

import {
  compactFiles,
  countDocumentsByFilter,
  DOC_FILTERS,
  DOC_PAGE_SIZE,
  DOC_SORTS,
  filterAndSortDocuments,
  formatMoreLabel,
  formatPartialSyncMessage,
  formatShortDate,
  safeExternalUrl,
  stageClassFor,
} from "../documents-model.js";
import { hashForApplication } from "../router.js";

/** @typedef {import("../documents-model.js").DocEntry} DocEntry */
/** @typedef {import("../documents-model.js").DocFilterId} DocFilterId */
/** @typedef {import("../documents-model.js").DocSortId} DocSortId */

/**
 * @typedef {object} DocumentsPayload
 * @property {true} ok
 * @property {boolean} configured
 * @property {string | null} dir
 * @property {string} staging
 * @property {boolean} mirrorExists
 * @property {{ all: number; applied: number; staged: number; prep: number }} counts
 * @property {DocEntry[]} entries
 */

/**
 * @param {Document} doc
 * @param {string} tag
 * @param {{ className?: string; text?: string; attrs?: Record<string, string> }} [opts]
 * @returns {HTMLElement}
 */
function el(doc, tag, opts = {}) {
  const node = doc.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.text !== undefined) node.textContent = opts.text;
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      node.setAttribute(k, v);
    }
  }
  return node;
}

/**
 * @param {Document} doc
 * @returns {{ element: HTMLElement; onRefresh: () => void; destroy: () => void }}
 */
export function mountDocuments(doc) {
  let destroyed = false;
  let requestSeq = 0;
  /** @type {DocumentsPayload | null} */
  let payload = null;
  let loadError = "";
  let loading = true;
  let syncing = false;

  /** @type {DocFilterId} */
  let activeFilter = "all";
  /** @type {DocSortId} */
  let activeSort = "recent";
  let searchQuery = "";
  let visibleLimit = DOC_PAGE_SIZE;

  /** @type {ReturnType<typeof setTimeout> | null} */
  let toastTimer = null;

  const root = el(doc, "section", {
    className: "doc-page",
    attrs: { "aria-labelledby": "doc-heading" },
  });

  // Header
  const header = el(doc, "div", { className: "doc-page-h" });
  const headingWrap = el(doc, "div");
  const heading = el(doc, "h1", { attrs: { id: "doc-heading" } });
  heading.append("Documents ");
  const countBadge = el(doc, "span", {
    className: "doc-count",
    text: "0",
    attrs: { id: "doc-count" },
  });
  heading.append(countBadge);

  const subtitle = el(doc, "p", {
    className: "doc-subtitle",
    text: "Tailored resumes, cover letters, job descriptions, evaluation reports, and interview prep, per job.",
    attrs: { id: "doc-path" },
  });
  headingWrap.append(heading, subtitle);

  const headerBtns = el(doc, "div", { className: "doc-page-btns" });
  const syncBtn = /** @type {HTMLButtonElement} */ (
    el(doc, "button", {
      className: "doc-btn",
      text: "Sync folder",
      attrs: { type: "button", id: "doc-sync-btn", "data-testid": "doc-sync-btn" },
    })
  );
  syncBtn.hidden = true;

  const openRootBtn = /** @type {HTMLButtonElement} */ (
    el(doc, "button", {
      className: "doc-btn",
      text: "Open folder",
      attrs: { type: "button", id: "doc-open-root", "data-testid": "doc-open-root" },
    })
  );
  openRootBtn.disabled = true;

  headerBtns.append(syncBtn, openRootBtn);
  header.append(headingWrap, headerBtns);

  // Toast
  const toastEl = el(doc, "p", {
    className: "doc-toast",
    attrs: { role: "status", "aria-live": "polite", id: "doc-toast" },
  });
  toastEl.hidden = true;

  // Panel
  const panel = el(doc, "section", { className: "doc-panel" });
  const toolbar = el(doc, "div", { className: "doc-toolbar" });
  const filterGroup = el(doc, "div", {
    className: "doc-chips",
    attrs: { id: "doc-filter", role: "group", "aria-label": "Which roles" },
  });

  const controls = el(doc, "div", { className: "doc-controls" });
  const searchInput = /** @type {HTMLInputElement} */ (
    el(doc, "input", {
      className: "doc-search",
      attrs: {
        type: "search",
        id: "doc-search",
        placeholder: "Search company, role, file",
        "aria-label": "Search documents",
      },
    })
  );

  const sortSelect = /** @type {HTMLSelectElement} */ (
    el(doc, "select", {
      className: "doc-sort",
      attrs: { id: "doc-sort", "aria-label": "Sort documents" },
    })
  );
  for (const opt of DOC_SORTS) {
    const option = doc.createElement("option");
    option.value = opt.id;
    option.textContent = opt.label;
    sortSelect.append(option);
  }
  controls.append(searchInput, sortSelect);
  toolbar.append(filterGroup, controls);

  const bodyHost = el(doc, "div", { attrs: { id: "doc-body" } });
  const moreBtn = /** @type {HTMLButtonElement} */ (
    el(doc, "button", {
      className: "doc-more",
      attrs: { type: "button", id: "doc-more" },
    })
  );
  moreBtn.hidden = true;

  panel.append(toolbar, bodyHost, moreBtn);
  root.append(header, toastEl, panel);

  /**
   * @param {string} message
   * @param {"ok" | "error"} tone
   */
  function showToast(message, tone) {
    toastEl.textContent = message;
    toastEl.setAttribute("data-tone", tone);
    toastEl.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(
      () => {
        toastEl.hidden = true;
      },
      tone === "ok" ? 4000 : 7000,
    );
  }

  /**
   * @param {string} rel
   * @param {"folder" | "file"} kind
   */
  async function openInOs(rel, kind) {
    const endpoint = kind === "file" ? "/api/open-file" : "/api/open-folder";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({ rel }),
      });
      const data = /** @type {{ ok?: boolean; error?: { message?: string } }} */ (
        await response.json().catch(() => ({}))
      );
      if (destroyed) return;
      if (response.ok && data.ok) {
        showToast(
          kind === "folder" ? "Opened folder on this computer." : "Opened file on this computer.",
          "ok",
        );
      } else {
        showToast(
          data.error?.message ||
            (response.status === 501
              ? "Opening folders and files is not supported on this platform."
              : "Could not open the requested item."),
          "error",
        );
      }
    } catch {
      if (!destroyed) showToast("Could not reach the local server.", "error");
    }
  }

  async function runSync() {
    if (syncing) return;
    syncing = true;
    syncBtn.disabled = true;
    syncBtn.textContent = "Syncing...";
    try {
      const response = await fetch("/api/documents/sync", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({ dryRun: false }),
      });
      const data =
        /** @type {{ ok?: boolean; actions?: string[]; errors?: string[]; error?: { message?: string } }} */ (
          await response.json().catch(() => ({}))
        );
      if (destroyed) return;
      if (response.ok && data.ok) {
        const count = Array.isArray(data.actions) ? data.actions.length : 0;
        showToast(
          count > 0
            ? `Synced ${count} packet update${count === 1 ? "" : "s"}.`
            : "Packet folder is already up to date.",
          "ok",
        );
        await fetchDocuments();
      } else if (
        response.status === 207 ||
        (Array.isArray(data.errors) && data.errors.length > 0)
      ) {
        showToast(formatPartialSyncMessage(data.actions, data.errors), "error");
        await fetchDocuments();
      } else {
        showToast(data.error?.message || "Could not sync the packet folder.", "error");
      }
    } catch {
      if (!destroyed) showToast("Could not reach the local server.", "error");
    } finally {
      if (!destroyed) {
        syncing = false;
        syncBtn.disabled = false;
        syncBtn.textContent = "Sync folder";
      }
    }
  }

  /** @param {DocumentsPayload} data */
  function renderSubtitle(data) {
    subtitle.replaceChildren();
    if (!data.configured || !data.dir) {
      subtitle.textContent =
        "Tailored resumes, cover letters, job descriptions, evaluation reports, and interview prep, per job.";
      return;
    }
    subtitle.append("Pulled from your packet folder: ");
    subtitle.append(el(doc, "code", { text: data.dir }));
    subtitle.append(
      ". Applied roles sit in their company folder; roles not applied to yet sit under ",
    );
    subtitle.append(el(doc, "code", { text: data.staging }));
    subtitle.append(".");
  }

  /** @param {DocEntry} entry */
  function buildCard(entry) {
    const card = el(doc, "article", {
      className: "doc-card",
      attrs: { "data-testid": `doc-card-${entry.num}` },
    });

    const head = el(doc, "div", { className: "doc-h" });
    const titleBox = el(doc, "div");
    titleBox.append(el(doc, "b", { text: entry.company }));
    titleBox.append(el(doc, "small", { text: entry.role }));
    const stage = el(doc, "span", {
      className: `doc-stage ${stageClassFor(entry.status, entry.statusId)}`,
      text: entry.status,
    });
    head.append(titleBox, stage);

    const stagingPrefix = entry.staged && payload ? `${payload.staging} / ` : "";
    const meta = el(doc, "div", {
      className: "doc-meta",
      attrs: { title: entry.rel },
    });
    meta.textContent = `#${entry.num} · ${formatShortDate(entry.activityDate)} · ${stagingPrefix}${entry.folder}`;

    const filesWrap = el(doc, "div", { className: "doc-files" });
    const visibleFiles = compactFiles(entry.files);
    const listToShow = visibleFiles.length > 0 ? visibleFiles : entry.files;
    for (const file of listToShow) {
      const link = el(doc, "a", {
        className: `doc-file f-${file.kind}`,
        attrs: {
          href: file.url,
          target: "_blank",
          rel: "noopener noreferrer",
          title: `Open ${file.name}`,
          "data-file-kind": file.kind,
        },
      });
      link.append(el(doc, "b", { text: file.label }));
      link.append(el(doc, "small", { text: file.name }));
      filesWrap.append(link);
    }

    const acts = el(doc, "div", { className: "doc-acts" });
    const openBtn = /** @type {HTMLButtonElement} */ (
      el(doc, "button", {
        className: "doc-btn sm",
        text: "Open folder",
        attrs: {
          type: "button",
          "data-open-folder": entry.rel,
        },
      })
    );
    openBtn.addEventListener("click", () => {
      void openInOs(entry.rel, "folder");
    });

    const detailsLink = el(doc, "a", {
      className: "doc-btn sm",
      text: "Role details",
      attrs: { href: hashForApplication(entry.id) },
    });

    acts.append(openBtn, detailsLink);
    const safePosting = safeExternalUrl(entry.url);
    if (safePosting) {
      acts.append(
        el(doc, "a", {
          className: "doc-btn sm",
          text: "Posting",
          attrs: {
            href: safePosting,
            target: "_blank",
            rel: "noopener noreferrer",
          },
        }),
      );
    }

    card.append(head, meta, filesWrap, acts);
    return card;
  }

  function render() {
    const activeEl = doc.activeElement;
    const focusedFilter =
      activeEl instanceof HTMLElement && activeEl.hasAttribute("data-doc-filter")
        ? activeEl.getAttribute("data-doc-filter")
        : null;

    if (loading) {
      countBadge.textContent = "0";
      openRootBtn.disabled = true;
      syncBtn.hidden = true;
      toolbar.hidden = true;
      moreBtn.hidden = true;
      const box = el(doc, "div", { className: "doc-empty" });
      box.append(el(doc, "p", { text: "Loading documents..." }));
      bodyHost.replaceChildren(box);
      return;
    }

    if (loadError || !payload) {
      countBadge.textContent = "0";
      openRootBtn.disabled = true;
      syncBtn.hidden = true;
      toolbar.hidden = true;
      moreBtn.hidden = true;
      const box = el(doc, "div", { className: "doc-empty" });
      box.append(el(doc, "h2", { text: "Could not load documents" }));
      box.append(
        el(doc, "p", {
          text: loadError || "The local server did not return a valid document list.",
        }),
      );
      bodyHost.replaceChildren(box);
      return;
    }

    renderSubtitle(payload);

    if (!payload.configured) {
      countBadge.textContent = "0";
      openRootBtn.disabled = true;
      syncBtn.hidden = true;
      toolbar.hidden = true;
      moreBtn.hidden = true;

      const box = el(doc, "div", {
        className: "doc-empty",
        attrs: { "data-testid": "doc-unconfigured" },
      });
      box.append(el(doc, "h2", { text: "No packet folder is configured yet" }));
      const hint = el(doc, "p");
      hint.append("Set ");
      hint.append(el(doc, "code", { text: "packet_mirror.dir" }));
      hint.append(" in ");
      hint.append(el(doc, "code", { text: "config/profile.yml" }));
      hint.append(
        " to mirror tailored resumes, cover letters, job descriptions, evaluation reports, and interview prep into per-company folders.",
      );
      box.append(hint);
      bodyHost.replaceChildren(box);
      return;
    }

    if (!payload.mirrorExists) {
      countBadge.textContent = "0";
      openRootBtn.disabled = true;
      syncBtn.hidden = true;
      toolbar.hidden = true;
      moreBtn.hidden = true;

      const box = el(doc, "div", {
        className: "doc-empty",
        attrs: { "data-testid": "doc-missing-dir" },
      });
      box.append(el(doc, "h2", { text: "Packet folder was not found" }));
      const hint = el(doc, "p");
      hint.append("The configured folder ");
      hint.append(el(doc, "code", { text: payload.dir || "" }));
      hint.append(" does not exist on disk yet. Create it, then refresh or sync.");
      box.append(hint);
      bodyHost.replaceChildren(box);
      return;
    }

    openRootBtn.disabled = false;
    syncBtn.hidden = false;
    toolbar.hidden = false;

    const counts = countDocumentsByFilter(payload.entries);
    filterGroup.replaceChildren();
    for (const def of DOC_FILTERS) {
      const btn = /** @type {HTMLButtonElement} */ (
        el(doc, "button", {
          className: "doc-fchip",
          attrs: {
            type: "button",
            "data-doc-filter": def.id,
            "aria-pressed": String(activeFilter === def.id),
          },
        })
      );
      btn.append(`${def.label} `);
      btn.append(el(doc, "span", { text: String(counts[def.id]) }));
      btn.addEventListener("click", () => {
        activeFilter = def.id;
        visibleLimit = DOC_PAGE_SIZE;
        render();
      });
      filterGroup.append(btn);
    }

    if (focusedFilter) {
      const restored = filterGroup.querySelector(`[data-doc-filter="${focusedFilter}"]`);
      if (restored instanceof HTMLElement) restored.focus();
    }

    const filtered = filterAndSortDocuments(payload.entries, {
      show: activeFilter,
      sort: activeSort,
      query: searchQuery,
    });

    countBadge.textContent = String(filtered.length);

    if (filtered.length === 0) {
      moreBtn.hidden = true;
      const box = el(doc, "div", {
        className: "doc-empty",
        attrs: { "data-testid": "doc-empty" },
      });
      box.append(
        el(doc, "p", {
          text:
            payload.entries.length === 0
              ? "No mirrored packets yet. Run Sync folder after generating tailored packets."
              : "No documents match. Clear the search or pick another filter.",
        }),
      );
      bodyHost.replaceChildren(box);
      return;
    }

    const grid = el(doc, "div", {
      className: "doc-grid",
      attrs: { id: "doc-grid" },
    });
    for (const entry of filtered.slice(0, visibleLimit)) {
      grid.append(buildCard(entry));
    }
    bodyHost.replaceChildren(grid);

    if (filtered.length > visibleLimit) {
      moreBtn.hidden = false;
      moreBtn.textContent = formatMoreLabel(filtered.length, visibleLimit);
      moreBtn.setAttribute("data-mode", "more");
    } else if (visibleLimit > DOC_PAGE_SIZE && filtered.length > DOC_PAGE_SIZE) {
      moreBtn.hidden = false;
      moreBtn.textContent = "Show less";
      moreBtn.setAttribute("data-mode", "less");
    } else {
      moreBtn.hidden = true;
    }
  }

  async function fetchDocuments() {
    const seq = ++requestSeq;
    try {
      const response = await fetch("/api/documents", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = /** @type {DocumentsPayload} */ (await response.json());
      if (destroyed || seq !== requestSeq) return;
      payload = data;
      loadError = "";
      loading = false;
      render();
    } catch {
      if (destroyed || seq !== requestSeq) return;
      loadError = "Could not load documents from the local server.";
      loading = false;
      render();
    }
  }

  openRootBtn.addEventListener("click", () => {
    void openInOs("", "folder");
  });

  syncBtn.addEventListener("click", () => {
    void runSync();
  });

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    visibleLimit = DOC_PAGE_SIZE;
    render();
  });

  sortSelect.addEventListener("change", () => {
    const next = sortSelect.value;
    if (next === "recent" || next === "company") {
      activeSort = next;
      visibleLimit = DOC_PAGE_SIZE;
      render();
    }
  });

  moreBtn.addEventListener("click", () => {
    if (moreBtn.getAttribute("data-mode") === "less") {
      visibleLimit = DOC_PAGE_SIZE;
    } else {
      visibleLimit += DOC_PAGE_SIZE;
    }
    render();
  });

  render();
  void fetchDocuments();

  return {
    element: root,
    onRefresh: () => {
      void fetchDocuments();
    },
    destroy: () => {
      destroyed = true;
      if (toastTimer !== null) clearTimeout(toastTimer);
    },
  };
}
