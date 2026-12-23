// @ts-check

/**
 * Line icons for the rail, drawn in code so they follow the accent color.
 * SVG_NS is the SVG namespace name the DOM API requires. It is an identifier,
 * not an address the browser fetches.
 */
export const SVG_NS = "http://www.w3.org/2000/svg";

/** @typedef {"overview" | "applications" | "interviews" | "mail" | "leads" | "ready" | "documents" | "answers" | "learn" | "profile" | "settings"} IconName */

/** @type {Readonly<Record<IconName, readonly string[]>>} */
const ICON_PATHS = Object.freeze({
  overview: ["M4 11l8-6.5 8 6.5v8.5H4z", "M10 19.5v-5h4v5"],
  applications: ["M8 6h12", "M8 12h12", "M8 18h12", "M4 6h.01", "M4 12h.01", "M4 18h.01"],
  interviews: [
    "M7 3v3",
    "M17 3v3",
    "M4 8h16",
    "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z",
    "M8 13h3v3H8z",
  ],
  mail: [
    "M3.5 7.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z",
    "M4 7.5l8 6 8-6",
  ],
  ready: ["M21 3L10 14", "M21 3l-7 18-4-7-7-4 18-7z"],
  documents: [
    "M3.5 6.5a2 2 0 0 1 2-2h4.2l2 2h6.8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z",
    "M8 13h8",
    "M8 16.5h5",
  ],
  answers: ["M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 4V6z", "M9 9h6", "M9 12.5h4"],
  learn: ["M3 9l9-4.5L21 9l-9 4.5z", "M7 11v4.5c1.4 1.3 3 2 5 2s3.6-.7 5-2V11", "M21 9v5"],
  leads: ["M4 13.5l2.5-8h11l2.5 8v6H4z", "M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20"],
  profile: ["M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M5 20a7 7 0 0 1 14 0"],
  settings: ["M4 7h6", "M14 7h6", "M10 5h4v4h-4z", "M4 17h10", "M18 17h2", "M14 15h4v4h-4z"],
});

/**
 * @param {Document} doc
 * @param {IconName} name
 * @returns {SVGSVGElement}
 */
export function createIcon(doc, name) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "rail-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const d of ICON_PATHS[name]) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}
