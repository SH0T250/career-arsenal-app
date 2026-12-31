// @ts-check

/**
 * Shows the Demo Mode chip when the server reports that it runs the throwaway
 * demo workspace. Any failure leaves the chip hidden, so a normal workspace
 * never shows it.
 */

/**
 * @param {Document} doc
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<boolean>} true when the chip was shown
 */
export async function showDemoModeChip(doc, fetchImpl) {
  const chip = doc.getElementById("demo-mode-chip");
  if (!chip) return false;
  const fetchFn = fetchImpl ?? window.fetch.bind(window);
  try {
    const res = await fetchFn("/api/demo", { cache: "no-store" });
    if (!res.ok) return false;
    const data = await res.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const obj = /** @type {Record<string, unknown>} */ (data);
    if (obj.ok !== true || obj.demo !== true) return false;
    chip.hidden = false;
    return true;
  } catch {
    return false;
  }
}
