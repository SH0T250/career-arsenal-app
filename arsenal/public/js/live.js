// @ts-check

/**
 * Browser client for GET /api/events. Keeps the top-bar status chip accurate,
 * reconnects with capped backoff if the local server restarts, and dispatches
 * a window event whenever workspace files change or the user clicks Refresh.
 */

export const LIVE_EVENTS_URL = "/api/events";
export const LIVE_REFRESH_EVENT = "career-arsenal:refresh";

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 8000;

/** @typedef {"connecting" | "live" | "reconnecting"} LiveState */

/**
 * @typedef {object} LiveRefreshDetail
 * @property {"change" | "manual"} reason
 * @property {string} at
 */

/**
 * @typedef {object} LiveUpdatesOptions
 * @property {HTMLElement} statusEl
 * @property {HTMLElement} labelEl
 * @property {HTMLButtonElement} refreshButton
 * @property {Window} [targetWindow]
 * @property {typeof EventSource} [EventSourceCtor]
 */

/**
 * @param {string} raw
 * @returns {string}
 */
function parseTimestamp(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "at" in parsed &&
      typeof parsed.at === "string"
    ) {
      return parsed.at;
    }
  } catch {
    // Fall back to current time if a frame is malformed.
  }
  return new Date().toISOString();
}

/**
 * @param {LiveUpdatesOptions} options
 * @returns {{ close: () => void }}
 */
export function startLiveUpdates(options) {
  const win = options.targetWindow ?? window;
  const SourceCtor = options.EventSourceCtor ?? globalThis.EventSource;

  /** @type {EventSource | null} */
  let source = null;
  /** @type {number | null} */
  let retryTimer = null;
  let retryDelayMs = INITIAL_RETRY_MS;
  let closed = false;

  /**
   * @param {LiveState} state
   * @param {string} text
   */
  const setStatus = (state, text) => {
    options.statusEl.setAttribute("data-state", state);
    options.labelEl.textContent = text;
  };

  /**
   * @param {"change" | "manual"} reason
   * @param {string} at
   */
  const emitRefresh = (reason, at) => {
    options.statusEl.setAttribute("data-last-refresh", at);
    win.dispatchEvent(
      new CustomEvent(LIVE_REFRESH_EVENT, {
        detail: /** @type {LiveRefreshDetail} */ ({ reason, at }),
      }),
    );
  };

  const clearRetry = () => {
    if (retryTimer !== null) {
      win.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const closeSource = () => {
    if (source !== null) {
      source.close();
      source = null;
    }
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_MS);
    retryTimer = win.setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed || typeof SourceCtor !== "function") return;
    closeSource();
    const next = new SourceCtor(LIVE_EVENTS_URL);
    source = next;

    const markLive = () => {
      if (closed || source !== next) return;
      retryDelayMs = INITIAL_RETRY_MS;
      setStatus("live", "Live (local)");
    };

    next.addEventListener("open", markLive);
    next.addEventListener("ready", markLive);
    next.addEventListener("refresh", (/** @type {Event} */ event) => {
      if (closed || source !== next) return;
      markLive();
      const data =
        event instanceof MessageEvent && typeof event.data === "string" ? event.data : "";
      emitRefresh("change", parseTimestamp(data));
    });
    next.addEventListener("error", () => {
      if (closed || source !== next) return;
      setStatus("reconnecting", "Reconnecting");
      closeSource();
      scheduleReconnect();
    });
  };

  const onRefreshClick = () => {
    emitRefresh("manual", new Date().toISOString());
  };

  const onPageHide = () => {
    close();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearRetry();
    closeSource();
    options.refreshButton.removeEventListener("click", onRefreshClick);
    win.removeEventListener("pagehide", onPageHide);
  };

  setStatus("connecting", "Connecting");
  options.refreshButton.addEventListener("click", onRefreshClick);
  win.addEventListener("pagehide", onPageHide);
  connect();

  return { close };
}
