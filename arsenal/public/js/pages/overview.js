// @ts-check

/**
 * The Overview page. Empty for now: live data arrives in a later pull request.
 *
 * @param {Document} doc
 * @returns {HTMLElement}
 */
export function renderOverview(doc) {
  const section = doc.createElement("section");
  section.className = "page";
  section.setAttribute("aria-labelledby", "overview-heading");

  const eyebrow = doc.createElement("p");
  eyebrow.className = "page-eyebrow";
  eyebrow.textContent = "Command center";

  const heading = doc.createElement("h1");
  heading.className = "page-heading";
  heading.id = "overview-heading";
  heading.textContent = "Overview";

  const card = doc.createElement("div");
  card.className = "empty-state";
  card.setAttribute("data-testid", "overview-empty");

  const title = doc.createElement("h2");
  title.className = "empty-state-title";
  title.textContent = "War Room standing by";

  const text = doc.createElement("p");
  text.className = "empty-state-text";
  text.textContent =
    "Your pipeline summary, follow-ups, and next actions will show up here in a later update.";

  const hint = doc.createElement("p");
  hint.className = "empty-state-hint";
  hint.textContent = "Runs on this computer only.";

  card.append(title, text, hint);
  section.append(eyebrow, heading, card);
  return section;
}
