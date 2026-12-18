// @ts-check

/**
 * Browser client for GET /api/events. Coordinates one shared EventSource across
 * same-origin tabs via BroadcastChannel + navigator.locks (avoiding HTTP/1.1
 * per-origin connection saturation), handles bfcache pause/resume, reconciles
 * missed changes on reconnect or tab handoff using the server's lastChangeAt,
 * and avoids redundant live-region writes.
 */

export const LIVE_EVENTS_URL = "/api/events";
export const LIVE_REFRESH_EVENT = "career-arsenal:refresh";
const LIVE_CHANNEL_NAME = "career-arsenal-live";
const LIVE_LOCK_NAME = "career-arsenal-live-leader";

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 8000;

/** @typedef {"connecting" | "live" | "reconnecting" | "offline"} LiveState */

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
 * @param {string} raw
 * @returns {string | null}
 */
function parseReadyLastChange(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "lastChangeAt" in parsed &&
      typeof parsed.lastChangeAt === "string"
    ) {
      return parsed.lastChangeAt;
    }
  } catch {
    // Ignore malformed frames.
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {value is LiveState}
 */
function isLiveState(value) {
  return (
    value === "connecting" || value === "live" || value === "reconnecting" || value === "offline"
  );
}

/**
 * @param {LiveUpdatesOptions} options
 * @returns {{ close: () => void }}
 */
export function startLiveUpdates(options) {
  const win = options.targetWindow ?? window;
  const SourceCtor = options.EventSourceCtor ?? globalThis.EventSource;
  const canShareTabs =
    options.EventSourceCtor === undefined &&
    typeof globalThis.BroadcastChannel === "function" &&
    typeof win.navigator?.locks?.request === "function";

  /** @type {EventSource | null} */
  let source = null;
  /** @type {BroadcastChannel | null} */
  let channel = null;
  /** @type {AbortController | null} */
  let lockAbort = null;
  /** @type {(() => void) | null} */
  let releaseLeader = null;
  /** @type {number | null} */
  let retryTimer = null;
  let retryDelayMs = INITIAL_RETRY_MS;
  let isLeader = false;
  let wasFollower = false;
  let hadDisconnect = false;
  let needsBfcacheRefresh = false;
  let paused = false;
  let closed = false;
  /** @type {LiveState | null} */
  let currentState = null;
  /** @type {string | null} */
  let currentText = null;
  /** @type {string | null} */
  let lastSeenChangeAt = null;

  /**
   * @param {LiveState} state
   * @param {string} text
   * @param {boolean} [broadcast]
   */
  const setStatus = (state, text, broadcast = false) => {
    if (state !== currentState) {
      currentState = state;
      options.statusEl.setAttribute("data-state", state);
    }
    if (text !== currentText) {
      currentText = text;
      options.labelEl.textContent = text;
    }
    if (broadcast && isLeader && channel !== null) {
      channel.postMessage({ type: "status", state, text });
    }
  };

  /**
   * @param {"change" | "manual"} reason
   * @param {string} at
   * @param {boolean} [broadcast]
   */
  const emitRefresh = (reason, at, broadcast = false) => {
    if (reason === "change") {
      if (at === lastSeenChangeAt) return;
      lastSeenChangeAt = at;
    }
    options.statusEl.setAttribute("data-last-refresh", at);
    win.dispatchEvent(
      new CustomEvent(LIVE_REFRESH_EVENT, {
        detail: /** @type {LiveRefreshDetail} */ ({ reason, at }),
      }),
    );
    if (broadcast && isLeader && channel !== null) {
      channel.postMessage({ type: "refresh", at });
    }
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
    if (closed || paused || retryTimer !== null) return;
    if (canShareTabs && !isLeader) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_MS);
    retryTimer = win.setTimeout(() => {
      retryTimer = null;
      connectSource();
    }, delay);
  };

  const connectSource = () => {
    if (closed || paused) return;
    if (typeof SourceCtor !== "function") {
      setStatus("offline", "Offline", true);
      return;
    }
    closeSource();
    const next = new SourceCtor(LIVE_EVENTS_URL);
    source = next;

    next.addEventListener("open", () => {
      if (closed || paused || source !== next) return;
      retryDelayMs = INITIAL_RETRY_MS;
      setStatus("live", "Live (local)", true);
    });

    next.addEventListener("ready", (/** @type {Event} */ event) => {
      if (closed || paused || source !== next) return;
      retryDelayMs = INITIAL_RETRY_MS;
      setStatus("live", "Live (local)", true);
      const raw = event instanceof MessageEvent && typeof event.data === "string" ? event.data : "";
      const serverLastChangeAt = parseReadyLastChange(raw);
      const missedDuringHandoff =
        wasFollower && serverLastChangeAt !== null && serverLastChangeAt !== lastSeenChangeAt;
      wasFollower = false;
      if (hadDisconnect || needsBfcacheRefresh || missedDuringHandoff) {
        const broadcastCatchUp = hadDisconnect || missedDuringHandoff;
        hadDisconnect = false;
        needsBfcacheRefresh = false;
        emitRefresh("change", serverLastChangeAt ?? new Date().toISOString(), broadcastCatchUp);
      } else if (serverLastChangeAt !== null) {
        lastSeenChangeAt = serverLastChangeAt;
      }
    });

    next.addEventListener("refresh", (/** @type {Event} */ event) => {
      if (closed || paused || source !== next) return;
      retryDelayMs = INITIAL_RETRY_MS;
      setStatus("live", "Live (local)", true);
      const data =
        event instanceof MessageEvent && typeof event.data === "string" ? event.data : "";
      emitRefresh("change", parseTimestamp(data), true);
    });

    next.addEventListener("error", () => {
      if (closed || paused || source !== next) return;
      hadDisconnect = true;
      setStatus("reconnecting", "Reconnecting", true);
      closeSource();
      scheduleReconnect();
    });
  };

  const releaseLeadership = () => {
    if (lockAbort !== null) {
      lockAbort.abort();
      lockAbort = null;
    }
    isLeader = false;
    if (releaseLeader !== null) {
      const done = releaseLeader;
      releaseLeader = null;
      done();
    }
  };

  const startSession = () => {
    if (closed) return;
    paused = false;
    if (typeof SourceCtor !== "function") {
      setStatus("offline", "Offline");
      return;
    }
    setStatus("connecting", "Connecting");

    if (!canShareTabs) {
      isLeader = true;
      connectSource();
      return;
    }

    const ch = new globalThis.BroadcastChannel(LIVE_CHANNEL_NAME);
    channel = ch;
    ch.addEventListener("message", (/** @type {MessageEvent<unknown>} */ event) => {
      if (closed || paused || channel !== ch) return;
      const msg = event.data;
      if (msg === null || typeof msg !== "object") return;
      const type = "type" in msg ? msg.type : null;
      if (type === "hello") {
        if (isLeader && currentState !== null && currentText !== null) {
          ch.postMessage({ type: "status", state: currentState, text: currentText });
        }
        return;
      }
      if (isLeader) return;
      if (
        type === "status" &&
        "state" in msg &&
        isLiveState(msg.state) &&
        "text" in msg &&
        typeof msg.text === "string"
      ) {
        wasFollower = true;
        if (msg.state === "reconnecting") hadDisconnect = true;
        setStatus(msg.state, msg.text);
        if (msg.state === "live" && needsBfcacheRefresh) {
          needsBfcacheRefresh = false;
          emitRefresh("change", new Date().toISOString());
        }
        return;
      }
      if (type === "refresh" && "at" in msg && typeof msg.at === "string") {
        wasFollower = true;
        hadDisconnect = false;
        needsBfcacheRefresh = false;
        setStatus("live", "Live (local)");
        emitRefresh("change", msg.at);
      }
    });

    // Ask any current leader for its status immediately.
    ch.postMessage({ type: "hello" });

    const abort = new AbortController();
    lockAbort = abort;
    win.navigator.locks
      .request(
        LIVE_LOCK_NAME,
        { signal: abort.signal },
        () =>
          new Promise((resolve) => {
            if (closed || paused || abort.signal.aborted) {
              resolve(undefined);
              return;
            }
            isLeader = true;
            releaseLeader = () => resolve(undefined);
            connectSource();
          }),
      )
      .catch(() => {
        // If Web Locks were denied (not intentionally aborted), fall back to a per-tab stream.
        if (closed || paused || abort.signal.aborted) return;
        isLeader = true;
        connectSource();
      });
  };

  const pauseSession = () => {
    if (paused) return;
    paused = true;
    clearRetry();
    closeSource();
    releaseLeadership();
    if (channel !== null) {
      channel.close();
      channel = null;
    }
    setStatus("connecting", "Connecting");
  };

  const onRefreshClick = () => {
    emitRefresh("manual", new Date().toISOString());
  };

  const onPageHide = () => {
    if (closed) return;
    pauseSession();
  };

  /** @param {PageTransitionEvent} event */
  const onPageShow = (event) => {
    if (closed || !event.persisted) return;
    needsBfcacheRefresh = true;
    startSession();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    pauseSession();
    options.refreshButton.removeEventListener("click", onRefreshClick);
    win.removeEventListener("pagehide", onPageHide);
    win.removeEventListener("pageshow", onPageShow);
  };

  options.refreshButton.addEventListener("click", onRefreshClick);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("pageshow", onPageShow);
  startSession();

  return { close };
}
