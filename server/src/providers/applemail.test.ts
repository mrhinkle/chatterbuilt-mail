import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAppleMailBridge } from "../applemail/bridge.js";
import { ToolError } from "../errors.js";
import { AppleMailProvider, DraftBook, appleMailAccountId, baseSubject, evaluate } from "./applemail.js";
import { FakeMailApp, type FakeAccount } from "./applemail-fake.js";
import { mailError, osascriptRunner, recipientLines } from "./applemail-script.js";
import { imapMessageId, imapThreadId } from "./imap-identity.js";

const UUID = "F4AE755A-1111-2222-3333-444455556666";
const ACCT = appleMailAccountId(UUID);
const NOW = new Date("2026-12-10T15:00:00Z");

function mail(lines: Record<string, string>, body: string): string {
  return [...Object.entries(lines).map(([k, v]) => `${k}: ${v}`), "", body].join("\r\n");
}

const DANA_1 = mail({
  From: "Dana Ruiz <dana@acme.example>",
  To: "mark@icloud.example",
  Subject: "Sponsorship for the spring summit",
  Date: "Tue, 01 Dec 2026 14:00:00 +0000",
  "Message-ID": "<A1@acme.example>",
}, "Hi Mark, can we talk about the Gold tier?");
const MARK_REPLY = mail({
  From: "Mark <mark@icloud.example>",
  To: "Dana Ruiz <dana@acme.example>",
  Subject: "Re: Sponsorship for the spring summit",
  Date: "Wed, 02 Dec 2026 10:00:00 +0000",
  "Message-ID": "<s1@icloud.example>",
  "In-Reply-To": "<A1@acme.example>",
  References: "<A1@acme.example>",
}, "Sure. Tuesday works.");
const DANA_2 = mail({
  From: "Dana Ruiz <dana@acme.example>",
  To: "mark@icloud.example",
  Cc: "Lee Park <lee@venue.example>",
  Subject: "Re: Sponsorship for the spring summit",
  Date: "Thu, 03 Dec 2026 09:00:00 +0000",
  "Message-ID": "<a2@acme.example>",
  "In-Reply-To": "<s1@icloud.example>",
  References: "<A1@acme.example> <s1@icloud.example>",
}, "Great, adding Lee from the venue.");
const WEEKLY = mail({
  From: "Weekly Byte <news@weekly.example>",
  To: "mark@icloud.example",
  Subject: "Weekly Byte",
  Date: "Fri, 04 Dec 2026 08:00:00 +0000",
  "Message-ID": "<w1@weekly.example>",
  "List-Id": "<weekly.example>",
}, "This week in AI.");
const LEE = mail({
  From: "Lee Park <lee@venue.example>",
  To: "mark@icloud.example",
  Subject: "Venue walkthrough",
  Date: "Fri, 20 Nov 2026 08:00:00 +0000",
  "Message-ID": "<l1@venue.example>",
}, "Tuesday at 10?");
const CONTRACT = mail({
  From: "Legal <legal@acme.example>",
  To: "mark@icloud.example",
  Subject: "Acme contract",
  Date: "Wed, 25 Nov 2026 08:00:00 +0000",
  "Message-ID": "<c1@acme.example>",
  "Content-Type": 'multipart/mixed; boundary="b1"',
}, '--b1\r\nContent-Type: text/plain\r\n\r\nSigned copy attached.\r\n--b1\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="acme-msa.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0=\r\n--b1--');

function world(): { app: FakeMailApp; provider: AppleMailProvider; ids: Record<string, number> } {
  const account: FakeAccount = {
    uuid: UUID,
    name: "iCloud",
    emails: ["Mark@iCloud.example", "mark@me.example"],
    enabled: true,
    boxes: [
      { path: "INBOX", role: "INBOX", messages: [] },
      { path: "Sent Messages", role: "SENT", messages: [] },
      { path: "Drafts", role: "DRAFT", messages: [] },
      { path: "Deleted Messages", role: "TRASH", messages: [] },
      { path: "Junk", role: "SPAM", messages: [] },
      { path: "Archive", role: null, messages: [] },
      { path: "Notes", role: null, messages: [] },
      { path: "Projects", role: null, messages: [] },
      { path: "Projects/Acme", role: null, messages: [] },
    ],
  };
  const off: FakeAccount = { uuid: "0000AAAA-0000", name: "Old", emails: ["old@example.com"], enabled: false, boxes: [] };
  const app = new FakeMailApp([account, off]);
  const ids = {
    dana1: app.add("iCloud", "INBOX", DANA_1),
    reply: app.add("iCloud", "Sent Messages", MARK_REPLY, { read: true }),
    dana2: app.add("iCloud", "INBOX", DANA_2),
    weekly: app.add("iCloud", "INBOX", WEEKLY, { read: true }),
    lee: app.add("iCloud", "Archive", LEE, { read: true }),
    contract: app.add("iCloud", "Projects/Acme", CONTRACT, { read: true }),
  };
  const provider = new AppleMailProvider({ runner: app, drafts: new DraftBook(), now: () => NOW });
  return { app, provider, ids };
}

const THREAD = imapThreadId(ACCT, "", "", "<a1@acme.example>", "");
const msgId = (header: string) => imapMessageId(ACCT, header, "");

async function ready() {
  const w = world();
  await w.provider.refreshAccounts();
  return w;
}

describe("Apple Mail provider: reading", () => {
  it("lists enabled accounts with a stable id and lowercase addresses", async () => {
    const { provider } = await ready();
    expect(provider.listAccounts()).toEqual([{ id: ACCT, email: "mark@icloud.example", label: "iCloud", kind: "applemail" }]);
  });

  it("lists the inbox as threads, newest first, with Mail's flags as labels", async () => {
    const { provider } = await ready();
    const page = await provider.searchPage(ACCT, "", 25, undefined, "summary");
    expect(page.hits.map((hit) => hit.newest?.subject)).toEqual(["Weekly Byte", "Re: Sponsorship for the spring summit"]);
    const thread = page.hits[1];
    expect(thread?.id).toBe(THREAD);
    expect(thread?.messageCount).toBe(2);
    expect(thread?.newest?.labelIds).toEqual(["INBOX", "UNREAD"]);
    expect(thread?.newest?.ccRecipients).toEqual(["Lee Park <lee@venue.example>"]);
    expect(thread?.newest?.snippet).toBe("Great, adding Lee from the venue.");
    expect(thread?.viewUrl).toBe("message://%3ca2%40acme.example%3e");
    expect(page.hits[0]?.newest?.labelIds).toEqual(["INBOX"]);
    expect(page.resultCountEstimate).toBe(3);
  });

  it("reads text previews only for the top rows of a page", async () => {
    const { app } = await ready();
    const lean = new AppleMailProvider({ runner: app, now: () => NOW, previewRows: 1 });
    await lean.refreshAccounts();
    const page = await lean.searchPage(ACCT, "", 25, undefined, "summary");
    expect(page.hits.map((hit) => hit.snippet)).toEqual(["This week in AI.", ""]);
    const previews = app.calls.filter((call) => call.op === "peek" && call.args.preview !== 0);
    expect(previews.flatMap((call) => (call.args.refs as Array<{ ids: number[] }>).flatMap((ref) => ref.ids))).toHaveLength(1);
  });

  it("answers the operators the page sends", async () => {
    const { provider } = await ready();
    const subjects = async (query: string) => (await provider.searchPage(ACCT, query, 25, undefined, "summary")).hits.map((hit) => hit.newest?.subject);
    expect(await subjects("from:dana@acme.example")).toEqual(["Re: Sponsorship for the spring summit"]);
    expect(await subjects("cc:lee@venue.example")).toEqual(["Re: Sponsorship for the spring summit"]);
    expect(await subjects("is:unread")).toEqual(["Re: Sponsorship for the spring summit"]);
    expect(await subjects("list:weekly.example")).toEqual(["Weekly Byte"]);
    expect(await subjects("in:sent to:dana@acme.example")).toEqual(["Re: Sponsorship for the spring summit"]);
    expect(await subjects("label:projects-acme")).toEqual(["Acme contract"]);
    expect(await subjects('label:"Projects/Acme"')).toEqual(["Acme contract"]);
    expect(await subjects("has:attachment")).toEqual(["Acme contract"]);
    expect(await subjects("filename:msa")).toEqual(["Acme contract"]);
    expect(await subjects("in:archive")).toEqual(["Venue walkthrough"]);
    expect(await subjects("walkthrough")).toEqual(["Venue walkthrough"]);
    expect(await subjects("in:trash")).toEqual([]);
    expect(await subjects("(from:lee OR from:legal) older_than:7d")).toEqual(["Acme contract", "Venue walkthrough"]);
    expect(await subjects("from:dana -is:unread")).toEqual([]);
  });

  it("pages by thread", async () => {
    const { provider } = await ready();
    const first = await provider.searchPage(ACCT, "", 1, undefined, "summary");
    expect(first.hits.map((hit) => hit.newest?.subject)).toEqual(["Weekly Byte"]);
    expect(first.nextPageToken).not.toBeNull();
    const second = await provider.searchPage(ACCT, "", 1, first.nextPageToken ?? undefined, "summary");
    expect(second.hits.map((hit) => hit.newest?.subject)).toEqual(["Re: Sponsorship for the spring summit"]);
    expect(second.hits[0]?.messageCount).toBe(2);
    expect(second.nextPageToken).toBeNull();
  });

  it("opens a thread across Inbox and Sent, oldest first, with bodies", async () => {
    const { provider } = await ready();
    const thread = await provider.getThread(ACCT, THREAD);
    expect(thread?.messages.map((m) => m.subject)).toEqual([
      "Sponsorship for the spring summit",
      "Re: Sponsorship for the spring summit",
      "Re: Sponsorship for the spring summit",
    ]);
    expect(thread?.messages.map((m) => m.labelIds)).toEqual([["INBOX", "UNREAD"], ["SENT"], ["INBOX", "UNREAD"]]);
    expect(thread?.messages[1]?.plaintextBody?.trim()).toBe("Sure. Tuesday works.");
    expect(thread?.messages[2]?.references).toBe("<A1@acme.example> <s1@icloud.example>");
    expect(thread?.messages[0]?.raw).toBeTruthy();
  });

  it("opens a thread it has never listed, from the Message-ID in its id", async () => {
    const { app } = await ready();
    const fresh = new AppleMailProvider({ runner: app, now: () => NOW });
    await fresh.refreshAccounts();
    const thread = await fresh.getThread(ACCT, THREAD);
    expect(thread?.messageCount).toBe(3);
  });

  it("returns null for a thread Mail doesn't have", async () => {
    const { provider } = await ready();
    expect(await provider.getThread(ACCT, imapThreadId(ACCT, "", "", "<nope@x.example>", ""))).toBeNull();
  });

  it("returns a message's source as base64url", async () => {
    const { provider } = await ready();
    const raw = await provider.getMessageRaw(ACCT, msgId("<w1@weekly.example>"));
    expect(Buffer.from(raw?.raw ?? "", "base64url").toString("utf8")).toContain("List-Id: <weekly.example>");
  });

  it("lists folders as labels, without Apple Notes or role folders", async () => {
    const { provider } = await ready();
    const labels = await provider.listLabels(ACCT);
    expect(labels.filter((label) => label.labelType === "USER").map((label) => label.name)).toEqual(["Projects", "Projects/Acme"]);
    expect(labels.map((label) => label.labelId)).toContain("ARCHIVE");
  });

  it("lists send-as addresses", async () => {
    const { provider } = await ready();
    expect((await provider.listSendAs(ACCT)).map((row) => [row.email, row.isDefault])).toEqual([["mark@icloud.example", true], ["mark@me.example", false]]);
  });
});

describe("Apple Mail provider: organizing", () => {
  it("archives a thread: inbox copies move to Archive, Sent stays", async () => {
    const { app, provider } = await ready();
    await provider.unlabelThread(ACCT, THREAD, ["INBOX"]);
    expect(app.box("iCloud", "INBOX").messages.map((m) => m.raw)).toEqual([WEEKLY]);
    expect(app.box("iCloud", "Archive").messages).toHaveLength(3);
    expect(app.box("iCloud", "Sent Messages").messages).toHaveLength(1);
  });

  it("snoozes into a dated folder and wakes back to the inbox, unread", async () => {
    const { app, provider } = await ready();
    await provider.modifyThread(ACCT, THREAD, ["CB/Snooze/2026-12-11"], ["INBOX"]);
    expect(app.box("iCloud", "CB/Snooze/2026-12-11").messages).toHaveLength(2);
    expect(app.box("iCloud", "Sent Messages").messages).toHaveLength(1);
    const asleep = await provider.searchPage(ACCT, "label:cb-snooze-2026-12-11", 25, undefined, "ids");
    expect(asleep.hits.map((hit) => hit.id)).toEqual([THREAD]);
    await provider.unlabelThread(ACCT, THREAD, ["UNREAD"]);
    await provider.modifyThread(ACCT, THREAD, ["INBOX", "UNREAD"], ["CB/Snooze/2026-12-11"]);
    expect(app.box("iCloud", "CB/Snooze/2026-12-11").messages).toHaveLength(0);
    const inbox = app.box("iCloud", "INBOX").messages;
    expect(inbox).toHaveLength(3);
    expect(inbox.filter((m) => m.raw !== WEEKLY).every((m) => !m.read)).toBe(true);
  });

  it("stars and marks read on every copy", async () => {
    const { app, provider } = await ready();
    await provider.labelThread(ACCT, THREAD, ["STARRED"]);
    await provider.unlabelThread(ACCT, THREAD, ["UNREAD"]);
    const all = [...app.box("iCloud", "INBOX").messages, ...app.box("iCloud", "Sent Messages").messages].filter((m) => m.raw !== WEEKLY);
    expect(all.every((m) => m.flagged && m.read)).toBe(true);
    expect(app.calls.filter((call) => call.op === "move" || call.op === "copy")).toEqual([]);
  });

  it("moves an archived thread out of Archive when it gets a folder", async () => {
    const { app, provider } = await ready();
    const lee = imapThreadId(ACCT, "", "", "<l1@venue.example>", "");
    await provider.labelThread(ACCT, lee, ["Projects"]);
    expect(app.box("iCloud", "Archive").messages).toHaveLength(0);
    expect(app.box("iCloud", "Projects").messages).toHaveLength(1);
  });

  it("trashes every message on the thread", async () => {
    const { app, provider } = await ready();
    await provider.labelThread(ACCT, THREAD, ["TRASH"]);
    expect(app.box("iCloud", "Deleted Messages").messages).toHaveLength(3);
    expect(app.box("iCloud", "Sent Messages").messages).toHaveLength(0);
  });

  it("creates a nested folder once", async () => {
    const { app, provider } = await ready();
    expect(await provider.createLabel(ACCT, "Clients/ Acme /")).toEqual({ labelId: "Clients/Acme", name: "Clients/Acme", labelType: "USER" });
    await provider.createLabel(ACCT, "Clients/Acme");
    expect(app.calls.filter((call) => call.op === "mkdir")).toHaveLength(1);
    await expect(provider.createLabel(ACCT, "Notes/Private")).rejects.toThrow(ToolError);
  });

  it("refuses filters", async () => {
    const { provider } = await ready();
    expect(await provider.listFilters()).toEqual([]);
    await expect(provider.createFilter(ACCT, { from: "a", to: "", subject: "", query: "", hasAttachment: false }, { addLabelIds: [], removeLabelIds: ["INBOX"], skipInbox: true })).rejects.toThrow("Filters aren't available");
  });

  it("says not found for a thread that is gone", async () => {
    const { provider } = await ready();
    await expect(provider.modifyThread(ACCT, imapThreadId(ACCT, "", "", "<gone@x.example>", ""), [], ["INBOX"])).rejects.toThrow("404");
  });
});

describe("Apple Mail provider: a Gmail account in Mail", () => {
  const GMAIL_UUID = "72385597-477F-491F-B712-829A112E3332";
  const GACCT = appleMailAccountId(GMAIL_UUID);
  async function gmailWorld() {
    const app = new FakeMailApp([{
      uuid: GMAIL_UUID,
      name: "Van Versus Dog",
      emails: ["vanversusdog@gmail.example"],
      enabled: true,
      boxes: [
        { path: "INBOX", role: "INBOX", messages: [] },
        { path: "[Gmail]", role: null, messages: [] },
        { path: "[Gmail]/All Mail", role: null, messages: [] },
        { path: "[Gmail]/Sent Mail", role: "SENT", messages: [] },
        { path: "[Gmail]/Drafts", role: "DRAFT", messages: [] },
        { path: "[Gmail]/Trash", role: "TRASH", messages: [] },
        { path: "[Gmail]/Spam", role: "SPAM", messages: [] },
        { path: "[Gmail]/Important", role: null, messages: [] },
        { path: "[Gmail]/Starred", role: null, messages: [] },
        { path: "Vet", role: null, messages: [] },
      ],
    }]);
    app.add("Van Versus Dog", "INBOX", WEEKLY);
    app.add("Van Versus Dog", "[Gmail]/All Mail", WEEKLY);
    app.add("Van Versus Dog", "[Gmail]/All Mail", LEE, { read: true });
    const provider = new AppleMailProvider({ runner: app, now: () => NOW });
    await provider.refreshAccounts();
    return { app, provider };
  }

  it("uses All Mail as the archive and hides Gmail's own folders", async () => {
    const { provider } = await gmailWorld();
    const labels = await provider.listLabels(GACCT);
    expect(labels.filter((label) => label.labelType === "USER").map((label) => label.name)).toEqual(["Vet"]);
    const archived = await provider.searchPage(GACCT, "in:archive", 25, undefined, "summary");
    expect(archived.hits.map((hit) => hit.newest?.subject)).toEqual(["Weekly Byte", "Venue walkthrough"]);
  });

  it("counts an inbox message and its All Mail copy once", async () => {
    const { provider } = await gmailWorld();
    const page = await provider.searchPage(GACCT, "from:news@weekly.example", 25, undefined, "summary");
    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]?.messageCount).toBe(1);
  });

  it("archives by moving the inbox copy to All Mail, never by making an Archive label", async () => {
    const { app, provider } = await gmailWorld();
    await provider.unlabelThread(GACCT, imapThreadId(GACCT, "", "", "<w1@weekly.example>", ""), ["INBOX"]);
    expect(app.box("Van Versus Dog", "INBOX").messages).toHaveLength(0);
    expect(app.calls.some((call) => call.op === "mkdir")).toBe(false);
    expect(app.calls.find((call) => call.op === "move")?.args.dest).toBe("[Gmail]/All Mail");
  });

  it("files an archived message by copying it, so it stays in All Mail", async () => {
    const { app, provider } = await gmailWorld();
    await provider.labelThread(GACCT, imapThreadId(GACCT, "", "", "<l1@venue.example>", ""), ["Vet"]);
    expect(app.box("Van Versus Dog", "[Gmail]/All Mail").messages.some((m) => m.raw === LEE)).toBe(true);
    expect(app.box("Van Versus Dog", "Vet").messages).toHaveLength(1);
  });
});

describe("Apple Mail provider: drafts and sending", () => {
  it("saves a reply draft, keeps its id through an update, and sends it with the quote", async () => {
    const { app, provider } = await ready();
    const draft = await provider.createDraft(ACCT, { to: ["Dana Ruiz <dana@acme.example>"], cc: [], bcc: [], subject: "", body: "Tuesday at 10 works.", replyToMessageId: msgId("<a2@acme.example>") });
    expect(draft.id).toMatch(/^d\d+$/);
    expect(draft.threadId).toBe(THREAD);
    expect(app.composed[0]).toMatchObject({ mode: "draft", account: "iCloud", subject: "Re: Sponsorship for the spring summit", to: ["Dana Ruiz <dana@acme.example>"] });

    const updated = await provider.updateDraft(ACCT, draft.id, { to: [], cc: [], bcc: [], subject: "", body: "Tuesday at 11 works.", present: { to: false, cc: false, bcc: false, subject: false, body: true, htmlBody: false } });
    expect(updated.id).toBe(draft.id);
    expect(app.box("iCloud", "Drafts").messages).toHaveLength(1);
    const reread = await provider.getDraft(ACCT, draft.id);
    expect(reread?.plaintextBody?.trim()).toBe("Tuesday at 11 works.");
    expect(reread?.toRecipients).toEqual(["Dana Ruiz <dana@acme.example>"]);
    expect(reread?.threadId).toBe(THREAD);

    await provider.sendMessage(ACCT, { draftId: draft.id, to: [], cc: [], bcc: [], subject: "", body: "" });
    const sent = app.composed.at(-1);
    expect(sent?.mode).toBe("send");
    expect(sent?.body).toContain("Tuesday at 11 works.");
    expect(sent?.body).toContain("\"Dana Ruiz\" <dana@acme.example> wrote:\n> Great, adding Lee from the venue.");
    expect(app.box("iCloud", "Drafts").messages).toHaveLength(0);
    expect(await provider.getDraft(ACCT, draft.id)).toBeNull();
  });

  it("lists drafts with the bridge's ids", async () => {
    const { provider } = await ready();
    const draft = await provider.createDraft(ACCT, { to: ["lee@venue.example"], cc: [], bcc: [], subject: "Load-in", body: "What time?" });
    const list = await provider.listDraftMeta(ACCT);
    expect(list.map((row) => [row.id, row.subject, row.threadId])).toEqual([[draft.id, "Load-in", ""]]);
  });

  it("tells the caller when Mail saved a draft it couldn't confirm", async () => {
    const { app, provider } = await ready();
    app.unconfirmedDraft = true;
    await expect(provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "x", body: "y" })).rejects.toThrow("Check Drafts in Mail");
  });

  it("replies to all as a new message with the right people and the quote", async () => {
    const { app, provider } = await ready();
    const sent = await provider.reply(ACCT, { messageId: msgId("<a2@acme.example>"), body: "Thanks, both.", replyAll: true, cc: [], bcc: [], includeSignature: false });
    expect(sent.threadId).toBe(THREAD);
    expect(app.composed[0]).toMatchObject({
      mode: "send",
      subject: "Re: Sponsorship for the spring summit",
      to: ["\"Dana Ruiz\" <dana@acme.example>"],
      cc: ["Lee Park <lee@venue.example>"],
    });
    expect(app.composed[0]?.body).toMatch(/^Thanks, both\.\n\nOn .+, "Dana Ruiz" <dana@acme\.example> wrote:\n> Great/);
  });

  it("answers your own sent message to its recipients", async () => {
    const { app, provider } = await ready();
    await provider.reply(ACCT, { messageId: msgId("<s1@icloud.example>"), body: "Following up.", replyAll: false, cc: [], bcc: [], includeSignature: false });
    expect(app.composed[0]?.to).toEqual(["Dana Ruiz <dana@acme.example>"]);
  });

  it("forwards without attachments and refuses one that has them", async () => {
    const { app, provider } = await ready();
    await provider.forward(ACCT, { messageId: msgId("<w1@weekly.example>"), to: ["team@peripety.example"], includeSignature: false });
    expect(app.composed[0]).toMatchObject({ subject: "Fwd: Weekly Byte", to: ["team@peripety.example"] });
    expect(app.composed[0]?.body).toContain("---------- Forwarded message ----------\nFrom: \"Weekly Byte\" <news@weekly.example>");
    await expect(provider.forward(ACCT, { messageId: msgId("<c1@acme.example>"), to: ["x@y.example"], includeSignature: false })).rejects.toThrow("has attachments");
  });

  it("refuses new attachments and foreign send-as addresses, and sends from an alias", async () => {
    const { app, provider } = await ready();
    const file = [{ filename: "a.txt", mimeType: "text/plain", content: "aGk=" }];
    await expect(provider.sendMessage(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "s", body: "b", attachments: file })).rejects.toThrow("Attachments aren't available");
    await expect(provider.sendMessage(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "s", body: "b", fromEmail: "boss@corp.example" })).rejects.toThrow("not available");
    await provider.sendMessage(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "s", body: "b", fromEmail: "Mark <MARK@me.example>" });
    expect(app.composed).toHaveLength(1);
    expect(app.composed[0]?.from).toBe("mark@me.example");
  });
});

describe("Apple Mail helpers", () => {
  it("evaluates a query three ways until the fields it needs are loaded", () => {
    const row = { path: "INBOX", id: 1, date: "2026-12-03T09:00:00.000Z", read: false };
    expect(evaluate({ seen: false }, row)).toBe(true);
    expect(evaluate({ to: "lee" }, row)).toBeNull();
    expect(evaluate({ and: [{ seen: true }, { to: "lee" }] }, row)).toBe(false);
    expect(evaluate({ or: [{ seen: false }, { to: "lee" }] }, row)).toBe(true);
    expect(evaluate({ not: { to: "lee" } }, row)).toBeNull();
    expect(evaluate({ to: "lee" }, { ...row, headers: "To: mark@icloud.example\nCc: Lee Park <lee@venue.example>" })).toBe(false);
    expect(evaluate({ cc: "lee" }, { ...row, headers: "Cc: Lee Park\n <lee@venue.example>" })).toBe(true);
    expect(evaluate({ since: "2026-12-04" }, row)).toBe(false);
  });

  it("strips reply and forward prefixes for the thread lookup", () => {
    expect(baseSubject("Re: RE: Fwd: AW: Plans")).toBe("Plans");
    expect(baseSubject("Re[2]: Plans")).toBe("Plans");
  });

  it("maps Mail's errors to the contract's codes", () => {
    expect(mailError(-1743, "").code).toBe("needs_reauth");
    expect(mailError(0, "execution error: Mail got an error: Application isn't running. (-600)")).toMatchObject({ code: "upstream_error", retryable: true });
    expect(mailError(-404, "no such mailbox").message).toContain("404");
    expect(mailError(-2700, "boom").message).toBe("Mail couldn't do that.");
  });
});

describe("osascript runner", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const dir = () => {
    const made = mkdtempSync(join(tmpdir(), "cbm-am-"));
    dirs.push(made);
    return made;
  };

  it("passes JSON in as one argument and reads JSON back", async () => {
    const seen: string[][] = [];
    const runner = osascriptRunner(dir(), async (args) => {
      seen.push(args);
      return `${JSON.stringify({ ok: [{ path: "INBOX", count: 2, role: "INBOX" }] })}\n`;
    });
    expect(await runner.mailboxes("iCloud \"quoted\"")).toEqual([{ path: "INBOX", count: 2, role: "INBOX" }]);
    expect(seen[0]?.slice(0, 2)).toEqual(["-l", "JavaScript"]);
    expect(JSON.parse(seen[0]?.[3] ?? "{}")).toEqual({ op: "mailboxes", account: "iCloud \"quoted\"" });
  });

  it("turns a script error and a refused Automation permission into contract errors", async () => {
    const scripted = osascriptRunner(dir(), async () => JSON.stringify({ error: "no such mailbox", number: -404 }));
    await expect(scripted.scan("iCloud", "Nope", [])).rejects.toThrow("404");
    const refused = osascriptRunner(dir(), async () => {
      throw Object.assign(new Error("exit 1"), { stderr: "execution error: Not authorized to send Apple events to Mail. (-1743)\n" });
    });
    await expect(refused.accounts()).rejects.toMatchObject({ code: "needs_reauth" });
  });

  it("passes compose values as arguments and reads the draft id", async () => {
    const seen: string[][] = [];
    const replies = ["draft:4521", "draft:ambiguous", "sent", "draft:"];
    const runner = osascriptRunner(dir(), async (args) => {
      seen.push(args);
      return `${replies.shift()}\n`;
    });
    const input = { mode: "draft" as const, account: "iCloud", from: "", subject: "Say \"hi\"", body: "Line 1\nLine 2", to: ["a@b.example", "c@d.example"], cc: [], bcc: [] };
    expect(await runner.compose(input)).toEqual({ draftId: 4521, ambiguous: false });
    expect(seen[0]?.slice(1)).toEqual(["draft", "iCloud", "", "Say \"hi\"", "Line 1\nLine 2", "a@b.example\nc@d.example", "", ""]);
    expect(recipientLines(["\"Dana Ruiz\" <dana@acme.example>", "Lee Park <lee@venue.example>", "bare@x.example", "not an address"])).toBe("dana@acme.example\tDana Ruiz\nlee@venue.example\tLee Park\nbare@x.example");
    expect(await runner.compose(input)).toEqual({ draftId: null, ambiguous: true });
    expect(await runner.compose({ ...input, mode: "send" })).toEqual({ sent: true });
    expect(await runner.compose(input)).toEqual({ draftId: null, ambiguous: false });
  });
});

describe("Apple Mail bridge", () => {
  it("serves the hosted server's tools for Mail's accounts", async () => {
    const { app } = world();
    const dataDir = mkdtempSync(join(tmpdir(), "cbm-bridge-"));
    const bridge = await openAppleMailBridge({ runner: app, dataDir, logSink: () => {} });
    try {
      const reg = bridge.runtime.registry;
      const accounts = await reg.call("list_accounts", {}) as { accounts: Array<Record<string, unknown>> };
      expect(accounts.accounts).toEqual([{ id: ACCT, email: "mark@icloud.example", label: "iCloud", kind: "applemail", capabilities: { filters: false, sendAs: true, labels: "folders" } }]);
      const list = await reg.call("search_threads", { account: ACCT, query: "is:unread" }) as { threads: Array<{ id: string; acct: string; messages: Array<{ subject: string }> }> };
      expect(list.threads.map((t) => [t.id, t.acct, t.messages[0]?.subject])).toEqual([[THREAD, ACCT, "Re: Sponsorship for the spring summit"]]);
      const thread = await reg.call("get_thread", { account: ACCT, threadId: THREAD }) as { messages: unknown[] };
      expect(thread.messages).toHaveLength(3);
      await expect(reg.call("create_filter", { account: ACCT, criteria: { from: "x" }, action: { skipInbox: true } })).rejects.toThrow("Filters aren't available");
      await reg.call("label_thread", { account: ACCT, threadId: THREAD, labelIds: ["STARRED"] });
      expect(app.box("iCloud", "INBOX").messages.filter((m) => m.flagged)).toHaveLength(2);
    } finally {
      await bridge.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
