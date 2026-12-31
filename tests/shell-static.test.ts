import { describe, expect, it } from "vitest";
import { publicCodeFiles, publicFiles, readPublic } from "./shell-paths.ts";

/** The SVG namespace name the DOM API needs. An identifier, never fetched. */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

describe("design shell source", () => {
  it("has the expected HTML, CSS and JS files", () => {
    expect(publicCodeFiles()).toEqual([
      "css/action-queue.css",
      "css/answers.css",
      "css/applications.css",
      "css/demo-mode.css",
      "css/documents.css",
      "css/edit-mode.css",
      "css/fonts.css",
      "css/interviews.css",
      "css/leads.css",
      "css/learn.css",
      "css/mail.css",
      "css/overview.css",
      "css/platforms.css",
      "css/prep.css",
      "css/profile.css",
      "css/ready.css",
      "css/scans.css",
      "css/settings.css",
      "css/shell.css",
      "css/targeting.css",
      "css/tokens.css",
      "css/tools.css",
      "css/topbar.css",
      "css/websites.css",
      "index.html",
      "js/action-queue-model.js",
      "js/action-queue.js",
      "js/answers-model.js",
      "js/app.js",
      "js/applications-model.js",
      "js/boot.js",
      "js/demo-mode.js",
      "js/documents-model.js",
      "js/edit-mode.js",
      "js/edit-model.js",
      "js/icons.js",
      "js/interviews-model.js",
      "js/leads-model.js",
      "js/learn-model.js",
      "js/live.js",
      "js/mail-model.js",
      "js/nav.js",
      "js/overview-model.js",
      "js/pages/answers.js",
      "js/pages/applications.js",
      "js/pages/documents.js",
      "js/pages/interviews.js",
      "js/pages/leads.js",
      "js/pages/learn.js",
      "js/pages/mail.js",
      "js/pages/overview.js",
      "js/pages/platforms.js",
      "js/pages/profile.js",
      "js/pages/ready.js",
      "js/pages/scans.js",
      "js/pages/settings.js",
      "js/pages/targeting.js",
      "js/pages/tools.js",
      "js/pages/websites.js",
      "js/platforms-model.js",
      "js/prep-model.js",
      "js/prep-reader.js",
      "js/profile-model.js",
      "js/ready-model.js",
      "js/router.js",
      "js/scans-model.js",
      "js/settings-model.js",
      "js/targeting-model.js",
      "js/tools-model.js",
      "js/topbar-model.js",
      "js/topbar.js",
      "js/websites-model.js",
      "prep.html",
    ]);
  });

  it("has no inline style element or style attribute in the HTML", () => {
    const html = readPublic("index.html");
    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it("has no inline script and no inline event handler in the HTML, and loads boot.js in <head> pre-paint", () => {
    const html = readPublic("index.html");
    const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(html);
    expect(headMatch).not.toBeNull();
    const head = headMatch?.[1] ?? "";
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBe(2);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\ssrc="\/js\/[a-z-]+\.js"/);
      expect((body ?? "").trim()).toBe("");
    }
    const headScripts = [...head.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(headScripts.length).toBe(2);
    const bootAttrs = headScripts[0]?.[1] ?? "";
    const appAttrs = headScripts[1]?.[1] ?? "";
    expect(bootAttrs).toContain('src="/js/boot.js"');
    expect(bootAttrs).not.toMatch(/\b(defer|async|type="module")\b/i);
    expect(appAttrs).toContain('src="/js/app.js"');
    expect(appAttrs).toContain('type="module"');
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
  });

  it("never sets styles or HTML from JavaScript", () => {
    for (const file of publicCodeFiles().filter((name) => name.endsWith(".js"))) {
      const js = readPublic(file);
      expect(js, file).not.toMatch(/\.style\b/);
      expect(js, file).not.toMatch(/setAttribute\(\s*["']style["']/);
      expect(js, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
      expect(js, file).not.toMatch(/\beval\s*\(|new Function\b/);
    }
  });

  it("type-checks every script: each one starts with // @ts-check, with LF or CRLF endings", () => {
    for (const file of publicCodeFiles().filter((name) => name.endsWith(".js"))) {
      expect(readPublic(file), file).toMatch(/^\/\/ @ts-check\r?\n/);
    }
  });

  it("points at no address outside this computer", () => {
    for (const file of publicCodeFiles()) {
      const text = readPublic(file).replaceAll(SVG_NAMESPACE, "");
      expect(text, file).not.toMatch(/https?:\/\//i);
      expect(text, file).not.toMatch(/(?:src|href)\s*=\s*["']\/\//i);
      expect(text, file).not.toMatch(/url\(\s*["']?\/\//i);
      expect(text, file).not.toMatch(/@import/i);
    }
  });

  it("ships only text, fonts and their licenses in the public folder", () => {
    for (const file of publicFiles()) {
      expect(file, file).toMatch(/\.(?:html|css|js|woff2|txt)$/);
    }
  });
});
