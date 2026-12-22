import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAIL_TAB,
  MAIL_TABS,
  actionGroup,
  buildConfirmationRows,
  filterMailList,
  formatLabelsFooter,
  hashForMailTab,
  isAppliedFamilyApp,
  isValidMailTab,
  labelLimitError,
  parseLabelsText,
  relativeDay,
  serializeLabelsText,
  shortDate,
  sortMailActions,
  sortMailGig,
  sortMailOutreach,
  sortMailReplies,
  type MailAppRef,
  type MailItem,
} from "../arsenal/public/js/mail-model.js";

function makeItem(overrides: Partial<MailItem> = {}): MailItem {
  return {
    id: "mail_1",
    version: 1,
    kind: "action",
    appNum: null,
    eventDate: "2026-12-22",
    who: "Northwind Grid",
    firm: "",
    role: "",
    channel: "",
    title: "Reply to scheduling email",
    detail: "Send two time slots for panel.",
    replyKind: "",
    outreachState: "",
    confirmState: "",
    done: false,
    createdAt: "2026-12-21T10:00:00.000Z",
    updatedAt: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

describe("mail-model", () => {
  it("validates tabs and builds canonical hashes", () => {
    expect(DEFAULT_MAIL_TAB).toBe("action");
    expect(MAIL_TABS).toEqual(["action", "replies", "confirm", "outreach", "gig"]);
    expect(isValidMailTab("action")).toBe(true);
    expect(isValidMailTab("confirm")).toBe(true);
    expect(isValidMailTab("unknown")).toBe(false);
    expect(isValidMailTab(null)).toBe(false);

    expect(hashForMailTab("action")).toBe("#mail");
    expect(hashForMailTab("replies")).toBe("#mail/replies");
    expect(hashForMailTab("confirm")).toBe("#mail/confirm");
    expect(hashForMailTab("outreach")).toBe("#mail/outreach");
    expect(hashForMailTab("gig")).toBe("#mail/gig");
  });

  it("formats short dates and relative days", () => {
    expect(shortDate("2026-12-21")).toBe("Dec 21");
    expect(shortDate("2026-01-05T14:30:00.000Z")).toBe("Jan 5");
    expect(shortDate(null)).toBe("");
    expect(relativeDay("2026-12-21", "2026-12-21")).toBe("Today");
    expect(relativeDay("2026-12-22", "2026-12-21")).toBe("Tomorrow");
    expect(relativeDay("2026-12-25", "2026-12-21")).toBe("In 4 days");
    expect(relativeDay("2027-01-05", "2026-12-21")).toBe("Jan 5");
  });

  it("groups and sorts action items matching Coming up, No date, Past due, Done", () => {
    const today = "2026-12-21";
    const items: MailItem[] = [
      makeItem({ id: "done1", eventDate: "2026-12-22", done: true }),
      makeItem({ id: "pastOld", eventDate: "2026-12-10" }),
      makeItem({ id: "pastRecent", eventDate: "2026-12-19" }),
      makeItem({ id: "nodate", eventDate: null }),
      makeItem({ id: "soonLate", eventDate: "2026-12-24" }),
      makeItem({ id: "soonEarly", eventDate: "2026-12-21" }),
      makeItem({ id: "reply1", kind: "reply", eventDate: "2026-12-21" }),
    ];

    expect(actionGroup(items[5]!, today).label).toBe("Coming up");
    expect(actionGroup(items[3]!, today).label).toBe("No date");
    expect(actionGroup(items[2]!, today).label).toBe("Past due");
    expect(actionGroup(items[0]!, today).label).toBe("Done");

    const openSorted = sortMailActions(items, today, false);
    expect(openSorted.map((x) => x.id)).toEqual([
      "soonEarly",
      "soonLate",
      "nodate",
      "pastRecent",
      "pastOld",
    ]);

    const allSorted = sortMailActions(items, today, true);
    expect(allSorted.map((x) => x.id)).toEqual([
      "soonEarly",
      "soonLate",
      "nodate",
      "pastRecent",
      "pastOld",
      "done1",
    ]);
  });

  it("sorts replies, outreach, and gig entries", () => {
    const items: MailItem[] = [
      makeItem({ id: "r1", kind: "reply", eventDate: "2026-12-18" }),
      makeItem({ id: "r2", kind: "reply", eventDate: "2026-12-21" }),
      makeItem({ id: "o1", kind: "outreach", eventDate: "2026-12-15", who: "Alex" }),
      makeItem({ id: "o2", kind: "outreach", eventDate: "2026-12-20", who: "Sam" }),
      makeItem({ id: "g1", kind: "gig", who: "Upwork", title: "Profile approved" }),
      makeItem({ id: "g2", kind: "gig", who: "Mercor", title: "Contract active" }),
    ];

    expect(sortMailReplies(items).map((x) => x.id)).toEqual(["r2", "r1"]);
    expect(sortMailOutreach(items).map((x) => x.id)).toEqual(["o2", "o1"]);
    expect(sortMailGig(items).map((x) => x.id)).toEqual(["g2", "g1"]);
  });

  it("joins confirmations with applied-family applications and sorts gaps, unscanned, ok", () => {
    const apps: MailAppRef[] = [
      {
        id: "1",
        num: 1,
        company: "Northwind Grid",
        role: "Platform Engineer",
        statusId: "applied",
        statusLabel: "Applied",
        appliedDate: "2026-12-18",
        date: "2026-12-18",
      },
      {
        id: "2",
        num: 2,
        company: "Redwood Field Tech",
        role: "Data Engineer",
        statusId: "interview",
        statusLabel: "Interview",
        appliedDate: "2026-12-19",
        date: "2026-12-19",
      },
      {
        id: "3",
        num: 3,
        company: "Harborline Logistics",
        role: "Product Analyst",
        statusId: "applied",
        statusLabel: "Applied",
        appliedDate: "2026-12-20",
        date: "2026-12-20",
      },
      {
        id: "4",
        num: 4,
        company: "Draft Co",
        role: "Evaluated Role",
        statusId: "evaluated",
        statusLabel: "Evaluated",
        appliedDate: null,
        date: "2026-12-20",
      },
    ];

    expect(isAppliedFamilyApp(apps[0]!)).toBe(true);
    expect(isAppliedFamilyApp(apps[3]!)).toBe(false);

    const items: MailItem[] = [
      makeItem({
        id: "c1",
        kind: "confirmation",
        appNum: 1,
        confirmState: "ok",
        eventDate: "2026-12-18",
        who: "jobs@example.com",
        detail: "",
      }),
      makeItem({
        id: "c2",
        kind: "confirmation",
        appNum: 2,
        confirmState: "gap",
        eventDate: "2026-12-19",
        who: "",
        detail: "No confirmation in inbox",
      }),
    ];

    const rows = buildConfirmationRows(items, apps);
    expect(rows.map((r) => [r.appNum, r.state])).toEqual([
      [2, "gap"],
      [3, "new"],
      [1, "ok"],
    ]);
    expect(rows[2]?.detail).toBe("Dec 18 · jobs@example.com");
  });

  it("shows a saved confirmation on duplicate app numbers without emitting an extra orphan row", () => {
    const apps: MailAppRef[] = [
      {
        id: "10a",
        num: 10,
        company: "Northwind Grid",
        role: "Implementation Lead",
        statusId: "applied",
        statusLabel: "Applied",
        appliedDate: "2026-12-18",
        date: "2026-12-18",
      },
      {
        id: "10b",
        num: 10,
        company: "Harborline Logistics",
        role: "Operations Lead",
        statusId: "applied",
        statusLabel: "Applied",
        appliedDate: "2026-12-19",
        date: "2026-12-19",
      },
    ];
    const items: MailItem[] = [
      makeItem({
        id: "dup-c1",
        kind: "confirmation",
        appNum: 10,
        confirmState: "ok",
        eventDate: "2026-12-19",
        who: "jobs@example.com",
        detail: "Confirmation received",
      }),
    ];

    const rows = buildConfirmationRows(items, apps);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.duplicateNum && r.state === "ok" && r.item?.id === "dup-c1")).toBe(
      true,
    );
    expect(rows.every((r) => r.detail.includes("Duplicate tracker number"))).toBe(true);
    expect(rows.every((r) => r.app !== null)).toBe(true);
  });

  it("keeps duplicate app numbers without a saved confirmation marked as not scanned", () => {
    const apps: MailAppRef[] = ["10a", "10b"].map((id) => ({
      id,
      num: 10,
      company: "Northwind Grid",
      role: "Implementation Lead",
      statusId: "applied",
      statusLabel: "Applied",
      appliedDate: "2026-12-18",
      date: "2026-12-18",
    }));
    const rows = buildConfirmationRows([], apps);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.duplicateNum && r.state === "new" && r.item === null)).toBe(true);
  });

  it("warns when mailbox labels exceed 20 labels or a 60 character name", () => {
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ["Label " + i, i]));
    expect(labelLimitError(twenty)).toBeNull();
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => ["Label " + i, i]));
    expect(labelLimitError(many)).toBe("Use 20 mailbox labels or fewer (you entered 21).");
    expect(labelLimitError({ ["x".repeat(60)]: 1 })).toBeNull();
    expect(labelLimitError({ ["x".repeat(61)]: 1 })).toContain("60 characters or fewer");
  });

  it("filters lists and formats/parses mailbox labels", () => {
    const list = [
      { who: "Northwind Grid", title: "Send references" },
      { who: "Harborline Logistics", title: "Confirm panel time" },
    ];
    expect(filterMailList(list, "harbor", (x) => [x.who, x.title])).toHaveLength(1);
    expect(filterMailList(list, "", (x) => [x.who, x.title])).toHaveLength(2);

    expect(formatLabelsFooter({ Action: 3, Replies: 4 })).toBe(
      "Mailbox labels as of the last sweep: Action 3 · Replies 4.",
    );
    expect(formatLabelsFooter({})).toBe("");

    const parsed = parseLabelsText("Action: 3, Replies: 4");
    expect(parsed).toEqual({ labels: { Action: 3, Replies: 4 }, error: null });
    expect(serializeLabelsText(parsed.labels)).toBe("Action: 3, Replies: 4");

    expect(parseLabelsText("BadEntry").error).toContain("Name: count");
    expect(parseLabelsText("Action: -1").error).toContain("non-negative");
  });
});
