// @ts-check

/**
 * Pre-paint accent loader. Runs synchronously from <head> before the body is
 * parsed so the saved accent is on <html> before the first paint, with no
 * flash of the default color. Loaded as a normal external script so it works
 * under the strict script-src 'self' Content-Security-Policy.
 *
 * Keep STORAGE_KEY, MAX_BYTES, DEFAULT_ACCENT and VALID_ACCENTS aligned with
 * settings-model.js; tests/settings-model.test.ts checks that they match.
 */
(() => {
  const STORAGE_KEY = "career-arsenal.settings";
  const MAX_BYTES = 512;
  const DEFAULT_ACCENT = "mint";
  const VALID_ACCENTS = ["mint", "ice", "amber", "silver", "red", "blue"];

  let accent = DEFAULT_ACCENT;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (typeof raw === "string" && raw.length > 0 && raw.length <= MAX_BYTES) {
      const parsed = JSON.parse(raw);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, "accent") &&
        typeof parsed.accent === "string" &&
        VALID_ACCENTS.includes(parsed.accent)
      ) {
        accent = parsed.accent;
      }
    }
  } catch {
    accent = DEFAULT_ACCENT;
  }
  document.documentElement.setAttribute("data-accent", accent);
})();
