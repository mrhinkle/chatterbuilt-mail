import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAppleMailBridge } from "../applemail/bridge.js";
import { ToolError } from "../errors.js";
import { Repo } from "../store/repo.js";
import { AppleMailProvider, DraftBook, appleMailAccountId, baseSubject, evaluate, scopedId } from "./applemail.js";
import { FakeMailApp, type FakeAccount } from "./applemail-fake.js";
import { execFailure, MAIL_ANSWER_TOO_BIG, mailError, osascriptRunner, recipientLines } from "./applemail-script.js";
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

const THREAD = scopedId(ACCT, imapThreadId(ACCT, "", "", "<a1@acme.example>", ""));
const msgId = (header: string) => scopedId(ACCT, imapMessageId(ACCT, header, ""));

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
    expect(app.composed[0]).toMatchObject({ mode: "draft", account: UUID, subject: "Re: Sponsorship for the spring summit", to: ["Dana Ruiz <dana@acme.example>"] });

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

  it("passes compose values as arguments, the body in a private file it removes, and reads the draft id", async () => {
    const seen: string[][] = [];
    const bodies: string[] = [];
    const replies = ["draft:4521", "draft:ambiguous", "sent", "draft:", "error:drafts"];
    const runner = osascriptRunner(dir(), async (args) => {
      seen.push(args);
      const file = args[5] as string;
      bodies.push(readFileSync(file, "utf8"));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      return `${replies.shift()}\n`;
    });
    const input = { mode: "draft" as const, account: "UUID-1", from: "", subject: "Say \"hi\"", body: "Line 1\nLine 2", to: ["a@b.example", "c@d.example"], cc: [], bcc: [] };
    expect(await runner.compose(input)).toEqual({ draftId: 4521, ambiguous: false });
    expect(seen[0]?.slice(1, 5)).toEqual(["draft", "UUID-1", "", "Say \"hi\""]);
    expect(seen[0]?.slice(6)).toEqual(["a@b.example\nc@d.example", "", ""]);
    expect(bodies[0]).toBe("Line 1\nLine 2");
    expect(existsSync(seen[0]?.[5] as string)).toBe(false);
    expect(await runner.compose(input)).toEqual({ draftId: null, ambiguous: true });
    expect(await runner.compose({ ...input, mode: "send" })).toEqual({ sent: true });
    expect(await runner.compose(input)).toEqual({ draftId: null, ambiguous: false });
    // Drafts couldn't be read first, so the script saved nothing.
    await expect(runner.compose(input)).rejects.toThrow("nothing was saved");
  });

  it("keeps each recipient separate, and refuses a bad address before Mail sees it", async () => {
    expect(recipientLines(["\"Dana Ruiz\" <dana@acme.example>", "Lee Park <lee@venue.example>", "bare@x.example"])).toBe("dana@acme.example\tDana Ruiz\nlee@venue.example\tLee Park\nbare@x.example");
    // A folded name stays one person. A comma inside quotes is part of the name.
    expect(recipientLines(["Dana\r\n Ruiz <dana@acme.example>", "\"Ruiz, Dana\" <dana@acme.example>, lee@venue.example"])).toBe("dana@acme.example\tDana Ruiz\ndana@acme.example\tRuiz, Dana\nlee@venue.example");
    expect(recipientLines(["undisclosed-recipients:;", "a@b.example"])).toBe("a@b.example");
    expect(() => recipientLines(["not an address"])).toThrow("doesn't look right");
    expect(() => recipientLines(["Dana <dana@acme.example\nEve <eve@x.example>"])).toThrow("doesn't look right");
    // Linear: a long run of brackets is refused at once.
    const started = Date.now();
    expect(() => recipientLines(["<".repeat(50_000) + "a@example.com"])).toThrow("doesn't look right");
    expect(Date.now() - started).toBeLessThan(500);
    expect(() => recipientLines(["alice\u0001@example.com"])).toThrow("doesn't look right");
    expect(() => recipientLines(["Alice <alice@exa\u007fmple.com>"])).toThrow("doesn't look right");
    let ran = 0;
    const runner = osascriptRunner(dir(), async () => { ran += 1; return "sent"; });
    await expect(runner.compose({ mode: "send", account: "UUID-1", from: "", subject: "x", body: "y", to: ["nope"], cc: [], bcc: [] })).rejects.toThrow("doesn't look right");
    await expect(runner.compose({ mode: "send", account: "UUID-1", from: "", subject: "x", body: "y", to: ["alice\u0001@example.com"], cc: [], bcc: [] })).rejects.toThrow("doesn't look right");
    expect(ran).toBe(0);
  });

  it("retries a read that ran out of time, and never a write", async () => {
    const slow = osascriptRunner(dir(), async () => {
      throw Object.assign(new Error("killed"), { stderr: "", timedOut: true });
    });
    await expect(slow.scan("UUID-1", ["INBOX"], [])).rejects.toMatchObject({ code: "upstream_error", retryable: true });
    await expect(slow.move("UUID-1", "INBOX", [1], "Archive")).rejects.toMatchObject({ code: "upstream_error", retryable: false });
    await expect(slow.compose({ mode: "send", account: "UUID-1", from: "", subject: "x", body: "y", to: ["a@b.example"], cc: [], bcc: [] })).rejects.toMatchObject({ retryable: false });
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

describe("Apple Mail provider: review fixes", () => {
  it("talks to Mail by account UUID, so a renamed account keeps working", async () => {
    const { app, provider } = await ready();
    (app.data[0] as FakeAccount).name = "iCloud (renamed)";
    const page = await provider.searchPage(ACCT, "", 25, undefined, "summary");
    expect(page.hits).toHaveLength(2);
    expect(app.calls.filter((call) => call.op !== "accounts").every((call) => call.args.account === UUID)).toBe(true);
  });

  it("finds every reply on a long thread, past any fixed limit", async () => {
    const { app } = await ready();
    for (let i = 0; i < 2_100; i += 1) {
      app.add("iCloud", "INBOX", mail({
        From: "Dana Ruiz <dana@acme.example>",
        To: "mark@icloud.example",
        Subject: "Re: Sponsorship for the spring summit",
        Date: new Date(Date.UTC(2026, 11, 4, 0, 0, i)).toUTCString(),
        "Message-ID": `<r${i}@acme.example>`,
        "In-Reply-To": "<A1@acme.example>",
        References: "<A1@acme.example>",
      }, `Reply ${i}`));
    }
    const fresh = new AppleMailProvider({ runner: app, now: () => NOW });
    await fresh.refreshAccounts();
    await fresh.unlabelThread(ACCT, THREAD, ["UNREAD"]);
    expect(app.box("iCloud", "INBOX").messages.filter((m) => /Sponsorship/.test(m.raw) && !m.read)).toHaveLength(0);
    const subjectCall = app.calls.find((call) => call.op === "findSubject");
    expect(subjectCall?.args.since).toBe("2026-11-29T14:00:00.000Z");
    expect((await fresh.getThread(ACCT, THREAD))?.messages).toHaveLength(2_103);
    // Headers are read in runs of 300, so no single osascript run carries them all.
    const runs = app.calls.filter((call) => call.op === "peek").map((call) => (call.args.refs as Array<{ ids: number[] }>).reduce((n, ref) => n + ref.ids.length, 0));
    expect(Math.max(...runs)).toBeLessThanOrEqual(300);
  });

  it("finds every reply when the thread's first message is gone, past any fixed limit", async () => {
    const { app, ids } = await ready();
    app.box("iCloud", "INBOX").messages.splice(app.box("iCloud", "INBOX").messages.findIndex((m) => m.id === ids.dana1), 1);
    for (let i = 0; i < 250; i += 1) {
      app.add("iCloud", "INBOX", mail({
        From: "Dana Ruiz <dana@acme.example>",
        To: "mark@icloud.example",
        Subject: "Re: Sponsorship for the spring summit",
        Date: new Date(Date.UTC(2026, 11, 5, 0, 0, i)).toUTCString(),
        "Message-ID": `<g${i}@acme.example>`,
        "In-Reply-To": "<A1@acme.example>",
        References: "<A1@acme.example>",
      }, `Reply ${i}`));
    }
    // Plenty of unrelated mail with the same subject, so a cut would drop real replies.
    for (let i = 0; i < 50; i += 1) app.add("iCloud", "INBOX", mail({ From: "Other <o@x.example>", To: "mark@icloud.example", Subject: "Sponsorship for the spring summit", Date: new Date(Date.UTC(2026, 11, 6, 0, 0, i)).toUTCString(), "Message-ID": `<u${i}@x.example>` }, "x"));
    const fresh = new AppleMailProvider({ runner: app, now: () => NOW });
    await fresh.refreshAccounts();
    // The page lists the inbox first, which is where the thread's subject comes from when its root is gone.
    await fresh.searchPage(ACCT, "", 60, undefined, "full");
    await fresh.unlabelThread(ACCT, THREAD, ["UNREAD"]);
    expect(app.box("iCloud", "INBOX").messages.filter((m) => /Reply \d+/.test(m.raw) && !m.read)).toHaveLength(0);
    expect(app.calls.find((call) => call.op === "findSubject")?.args.since).toBeUndefined();
  });

  it("opens a thread that is only in Trash, and leaves deleted copies out of a live thread", async () => {
    const { app, provider } = await ready();
    const gone = mail({ From: "Old <old@x.example>", To: "mark@icloud.example", Subject: "Old news", Date: "Mon, 30 Nov 2026 08:00:00 +0000", "Message-ID": "<gone@x.example>" }, "Bye.");
    app.add("iCloud", "Deleted Messages", gone);
    const binned = imapThreadId(ACCT, "", "", "<gone@x.example>", "");
    expect((await provider.getThread(ACCT, binned))?.messages).toHaveLength(1);
    app.add("iCloud", "Deleted Messages", DANA_2);
    expect((await provider.getThread(ACCT, THREAD))?.messages).toHaveLength(3);
    await provider.unlabelThread(ACCT, THREAD, ["INBOX"]);
    expect(app.box("iCloud", "Deleted Messages").messages.filter((m) => m.raw === DANA_2)).toHaveLength(1);
  });

  it("looks a message up again when it moved after the list loaded", async () => {
    const { app, provider, ids } = await ready();
    await provider.searchPage(ACCT, "", 25, undefined, "summary");
    await app.move(UUID, "INBOX", [ids.dana2 as number], "Archive");
    expect(await provider.getMessageRaw(ACCT, msgId("<a2@acme.example>"))).not.toBeNull();
  });

  it("pages by thread, so a thread with an older message further down doesn't come back", async () => {
    const { app, provider } = await ready();
    app.add("iCloud", "INBOX", mail({ From: "Sam <sam@x.example>", To: "mark@icloud.example", Subject: "Lunch", Date: "Wed, 02 Dec 2026 12:00:00 +0000", "Message-ID": "<lunch@x.example>" }, "Thai?"));
    const seen: string[] = [];
    let token: string | undefined;
    for (let i = 0; i < 6; i += 1) {
      const page = await provider.searchPage(ACCT, "", 1, token, "summary");
      seen.push(...page.hits.map((hit) => hit.id));
      if (!page.nextPageToken) break;
      token = page.nextPageToken;
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });

  it("lists every draft, not just the first hundred", async () => {
    const { app, provider } = await ready();
    for (let i = 0; i < 105; i += 1) app.add("iCloud", "Drafts", mail({ From: "mark@icloud.example", To: "a@b.example", Subject: `Draft ${i}`, Date: new Date(Date.UTC(2026, 11, 1, 0, i)).toUTCString(), "Message-ID": `<d${i}@icloud.example>` }, "x"));
    expect(await provider.listDraftMeta(ACCT)).toHaveLength(105);
  });

  it("leaves a draft with attachments alone instead of dropping its files", async () => {
    const { app, provider } = await ready();
    const id = app.add("iCloud", "Drafts", CONTRACT);
    const draftId = `d${id}`;
    await expect(provider.updateDraft(ACCT, draftId, { to: [], cc: [], bcc: [], subject: "", body: "new text" })).rejects.toThrow("has attachments");
    await expect(provider.sendMessage(ACCT, { draftId, to: [], cc: [], bcc: [], subject: "", body: "" })).rejects.toThrow("has attachments");
    expect(app.composed).toHaveLength(0);
    expect(app.box("iCloud", "Drafts").messages.map((m) => m.id)).toEqual([id]);
  });

  it("keeps the original draft when its new id can't be saved", async () => {
    const { app } = await ready();
    const provider = new AppleMailProvider({ runner: app, drafts: new DraftBook(join(tmpdir(), "cbm-missing-dir", "nope", "drafts.json")), now: () => NOW });
    await provider.refreshAccounts();
    const draft = await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "Hi", body: "One" });
    await expect(provider.updateDraft(ACCT, draft.id, { to: [], cc: [], bcc: [], subject: "", body: "Two" })).rejects.toThrow("wasn't changed");
    const drafts = app.box("iCloud", "Drafts").messages;
    expect(drafts.map((m) => `d${m.id}`)).toEqual([draft.id]);
    expect((await provider.getDraft(ACCT, draft.id))?.plaintextBody?.trim()).toBe("One");
  });

  it("gives two look-alike messages without a Message-ID their own ids", async () => {
    const { app, provider } = await ready();
    const twin = (body: string) => mail({ From: "Bot <bot@x.example>", To: "mark@icloud.example", Subject: "Alert", Date: "Fri, 04 Dec 2026 09:00:00 +0000" }, body);
    app.add("iCloud", "INBOX", twin("first"));
    app.add("iCloud", "INBOX", twin("second"));
    const page = await provider.searchPage(ACCT, "from:bot", 25, undefined, "summary");
    expect(page.hits).toHaveLength(2);
    expect(new Set(page.hits.map((hit) => hit.newest?.id)).size).toBe(2);
  });

  it("keeps Bcc on a saved draft", async () => {
    const { provider } = await ready();
    const draft = await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: ["quiet@x.example"], subject: "Hi", body: "One" });
    expect((await provider.getDraft(ACCT, draft.id))?.bccRecipients).toEqual(["quiet@x.example"]);
  });
});

describe("Apple Mail provider: second review", () => {
  it("always names the sender, choosing the address the message was sent to, and keeps a draft's From", async () => {
    const { app, provider, ids } = await ready();
    const toAlias = mail({ From: "Sam <sam@x.example>", To: "mark@me.example", Subject: "Alias", Date: "Sat, 05 Dec 2026 08:00:00 +0000", "Message-ID": "<alias@x.example>" }, "Hi.");
    app.add("iCloud", "INBOX", toAlias);
    await provider.reply(ACCT, { messageId: msgId("<alias@x.example>"), body: "Hello", replyAll: false, cc: [], bcc: [] });
    expect(app.composed.at(-1)?.from).toBe("mark@me.example");
    await provider.reply(ACCT, { messageId: msgId("<a2@acme.example>"), body: "Hello", replyAll: false, cc: [], bcc: [] });
    expect(app.composed.at(-1)?.from).toBe("mark@icloud.example");
    void ids;
    const draft = await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "Hi", body: "One", fromEmail: "mark@me.example" });
    await provider.updateDraft(ACCT, draft.id, { to: [], cc: [], bcc: [], subject: "", body: "Two" });
    expect(app.composed.at(-1)?.from).toBe("mark@me.example");
    await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "Plain", body: "x" });
    expect(app.composed.at(-1)?.from).toBe("mark@icloud.example");
  });

  it("reads bodies for free text only for the newest few, in small runs", async () => {
    const { app, provider } = await ready();
    for (let i = 0; i < 120; i += 1) app.add("iCloud", "INBOX", mail({ From: "Feed <feed@x.example>", To: "mark@icloud.example", Subject: `Item ${i}`, Date: new Date(Date.UTC(2026, 10, 1, 0, i)).toUTCString(), "Message-ID": `<f${i}@x.example>` }, i === 3 ? "kiln" : "nothing"));
    await provider.searchPage(ACCT, "kiln", 25, undefined, "full");
    const bodyRuns = app.calls.filter((call) => call.op === "peek" && (call.args.preview as number) > 0);
    const sizes = bodyRuns.map((call) => (call.args.refs as Array<{ ids: number[] }>).reduce((n, ref) => n + ref.ids.length, 0));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(40);
    // 40 per mailbox: the 123 in INBOX are cut to 40, the other mailboxes hold one each.
    const inbox = bodyRuns.flatMap((call) => (call.args.refs as Array<{ path: string; ids: number[] }>).filter((ref) => ref.path === "INBOX").flatMap((ref) => ref.ids));
    expect(inbox).toHaveLength(40);
  });

  it("lists an updated draft under the id the page holds", async () => {
    const { provider } = await ready();
    const draft = await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "Hi", body: "One" });
    await provider.updateDraft(ACCT, draft.id, { to: [], cc: [], bcc: [], subject: "", body: "Two" });
    await provider.updateDraft(ACCT, draft.id, { to: [], cc: [], bcc: [], subject: "", body: "Three" });
    const listed = await provider.listDraftMeta(ACCT);
    expect(listed.map((d) => d.id)).toEqual([draft.id]);
    expect((await provider.getDraft(ACCT, draft.id))?.plaintextBody?.trim()).toBe("Three");
  });

  it("doesn't leave a second copy in Archive when the message is already there", async () => {
    const { app, provider, ids } = await ready();
    const thread = imapThreadId(ACCT, "", "", "<l1@venue.example>", "");
    await app.copy(UUID, "Archive", [ids.lee as number], "Projects");
    await provider.labelThread(ACCT, thread, ["INBOX"]);
    expect(app.box("iCloud", "INBOX").messages.filter((m) => m.raw === LEE)).toHaveLength(1);
    await provider.unlabelThread(ACCT, thread, ["INBOX"]);
    expect(app.box("iCloud", "Archive").messages.filter((m) => m.raw === LEE)).toHaveLength(1);
    expect(app.box("iCloud", "INBOX").messages.filter((m) => m.raw === LEE)).toHaveLength(0);
    expect(app.box("iCloud", "Deleted Messages").messages.filter((m) => m.raw === LEE)).toHaveLength(1);
  });
});

describe("Apple Mail bridge: Mail not ready", () => {
  it("starts anyway, says what Mail said, and picks the accounts up on the next call", async () => {
    const { app } = world();
    let refuse = true;
    const runner = Object.create(app) as FakeMailApp;
    runner.accounts = async () => {
      if (refuse) throw new ToolError("needs_reauth", "Allow this app to control Mail in System Settings → Privacy & Security → Automation, then try again.");
      return app.accounts();
    };
    const dataDir = mkdtempSync(join(tmpdir(), "cbm-bridge-"));
    const bridge = await openAppleMailBridge({ runner, dataDir, logSink: () => {} });
    try {
      await expect(bridge.runtime.registry.call("list_accounts", {})).rejects.toMatchObject({ code: "needs_reauth" });
      refuse = false;
      const accounts = await bridge.runtime.registry.call("list_accounts", {}) as { accounts: Array<{ id: string }> };
      expect(accounts.accounts.map((a) => a.id)).toEqual([ACCT]);
      const list = await bridge.runtime.registry.call("search_threads", { account: ACCT, query: "is:unread" }) as { threads: unknown[] };
      expect(list.threads).toHaveLength(1);
    } finally {
      await bridge.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Apple Mail provider: ids per account", () => {
  it("gives the same email in two Mail accounts two ids, and still opens an id without the suffix", async () => {
    const other = "0BEEF000-1111-2222-3333-444455556666";
    const app = new FakeMailApp([
      { uuid: UUID, name: "iCloud", emails: ["mark@icloud.example"], enabled: true, boxes: [{ path: "INBOX", role: "INBOX", messages: [] }] },
      { uuid: other, name: "Work", emails: ["mark@work.example"], enabled: true, boxes: [{ path: "INBOX", role: "INBOX", messages: [] }] },
    ]);
    app.add("iCloud", "INBOX", WEEKLY);
    app.add("Work", "INBOX", WEEKLY);
    const provider = new AppleMailProvider({ runner: app, now: () => NOW });
    await provider.refreshAccounts();
    const a = (await provider.searchPage(ACCT, "", 25, undefined, "summary")).hits[0]?.id ?? "";
    const b = (await provider.searchPage(appleMailAccountId(other), "", 25, undefined, "summary")).hits[0]?.id ?? "";
    expect(a).toMatch(/\.f4ae755a1111$/);
    expect(b).toMatch(/\.0beef0001111$/);
    expect(a).not.toBe(b);
    expect((await provider.getThread(ACCT, a.replace(/\.[0-9a-f]{12}$/, "")))?.id).toBe(a);
    // Another account's id doesn't open here.
    expect(await provider.getThread(ACCT, b)).toBeNull();
  });
});

describe("Apple Mail provider: third review", () => {
  it("keeps a comma inside a name as one recipient, on a reply too", async () => {
    expect(recipientLines(["Ruiz, Dana <dana@acme.example>", "\"Park, Lee\" <lee@venue.example>, sam@x.example"])).toBe("dana@acme.example\tRuiz, Dana\nlee@venue.example\tPark, Lee\nsam@x.example");
    const { app, provider } = await ready();
    app.add("iCloud", "INBOX", mail({ From: "Dana <dana@acme.example>", "Reply-To": "\"Ruiz, Dana\" <dana@acme.example>", To: "mark@icloud.example", Subject: "Comma", Date: "Sat, 05 Dec 2026 09:00:00 +0000", "Message-ID": "<comma@acme.example>" }, "Hi."));
    await provider.reply(ACCT, { messageId: msgId("<comma@acme.example>"), body: "Thanks", replyAll: false, cc: [], bcc: [] });
    expect(recipientLines(app.composed.at(-1)?.to ?? [])).toBe("dana@acme.example\tRuiz, Dana");
  });

  it("archives a Gmail account in Mail to All Mail even when it has a label called Archive", async () => {
    const uuid = "72385597-477F-491F-B712-829A112E3332";
    const app = new FakeMailApp([{
      uuid, name: "Van Versus Dog", emails: ["vanversusdog@gmail.example"], enabled: true,
      boxes: [
        { path: "INBOX", role: "INBOX", messages: [] },
        { path: "Archive", role: null, messages: [] },
        { path: "[Gmail]/All Mail", role: null, messages: [] },
        { path: "[Gmail]/Trash", role: "TRASH", messages: [] },
      ],
    }]);
    app.add("Van Versus Dog", "INBOX", WEEKLY);
    app.add("Van Versus Dog", "[Gmail]/All Mail", WEEKLY);
    const provider = new AppleMailProvider({ runner: app, now: () => NOW });
    await provider.refreshAccounts();
    const acct = appleMailAccountId(uuid);
    await provider.unlabelThread(acct, imapThreadId(acct, "", "", "<w1@weekly.example>", ""), ["INBOX"]);
    expect(app.calls.some((call) => call.op === "trash")).toBe(false);
    expect(app.calls.find((call) => call.op === "move")?.args.dest).toBe("[Gmail]/All Mail");
    expect((await provider.listLabels(acct)).some((label) => label.name === "Archive")).toBe(true);
  });

  it("refuses files sent along with a saved draft", async () => {
    const { app, provider } = await ready();
    const draft = await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "Hi", body: "One" });
    await expect(provider.sendMessage(ACCT, { draftId: draft.id, to: [], cc: [], bcc: [], subject: "", body: "", attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content: "JVBERi0=" }] })).rejects.toThrow("Attachments aren't available");
    expect(app.composed.filter((c) => c.mode === "send")).toHaveLength(0);
  });

  it("writes the draft book whole, with nothing left behind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cbm-book-"));
    try {
      const file = join(dir, "drafts.json");
      const book = new DraftBook(file);
      book.point("d1", "d2", "d1");
      book.setMeta("d2", { threadId: "t1" });
      expect(JSON.parse(readFileSync(file, "utf8")).alias).toEqual({ d1: "d2" });
      expect(readdirSync(dir)).toEqual(["drafts.json"]);
      expect(new DraftBook(file).resolve("d1")).toBe("d2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Apple Mail provider: fourth review", () => {
  it("sends a draft even when the draft book's folder can't be written or tidied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cbm-book-"));
    try {
      // A file where the folder should be: the write fails, and so does removing the temp copy.
      const plain = join(dir, "plain");
      writeFileSync(plain, "x");
      const { app } = await ready();
      const provider = new AppleMailProvider({ runner: app, drafts: new DraftBook(join(plain, "drafts.json")), now: () => NOW });
      await provider.refreshAccounts();
      const draft = await provider.createDraft(ACCT, { to: ["a@b.example"], cc: [], bcc: [], subject: "Hi", body: "One" });
      await expect(provider.updateDraft(ACCT, draft.id, { to: [], cc: [], bcc: [], subject: "", body: "Two" })).rejects.toThrow("wasn't changed");
      await provider.sendMessage(ACCT, { draftId: draft.id, to: [], cc: [], bcc: [], subject: "", body: "" });
      expect(app.composed.filter((c) => c.mode === "send")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a thread whose subject matches more messages than a call can take as arguments", async () => {
    const { app, provider } = await ready();
    const real = app.findBySubject.bind(app);
    vi.spyOn(app, "findBySubject").mockImplementation(async (...args) => {
      const found = await real(...args);
      return found.length > 0 ? Array.from({ length: 200_000 }, () => found[0]!) : found;
    });
    const thread = await provider.getThread(ACCT, THREAD);
    expect(thread?.messages.map((m) => m.subject)).toContain("Re: Sponsorship for the spring summit");
  });

  it("searches a mailbox with more matches than a call can take as arguments", async () => {
    const { app, provider } = await ready();
    const real = app.scan.bind(app);
    vi.spyOn(app, "scan").mockImplementation(async (...args) => {
      const scans = await real(...args);
      return scans.map((scan) => scan.path !== "INBOX" || scan.ids.length === 0 ? scan : {
        ...scan,
        ids: Array.from({ length: 200_000 }, () => scan.ids[0]!),
        date: Array.from({ length: 200_000 }, () => scan.date[0]!),
      });
    });
    const page = await provider.searchPage(ACCT, "in:inbox", 1, undefined, "summary");
    expect(page.hits).toHaveLength(1);
    expect(page.resultCountEstimate).toBe(200_000);
  });
});

describe("Apple Mail provider: fifth review", () => {
  const gmailWorld = (boxes: FakeAccount["boxes"]) => {
    const uuid = "84439D71-0000-4000-8000-000000000001";
    const app = new FakeMailApp([{ uuid, name: "All Things AI", emails: ["mark@workspace.example"], enabled: true, boxes }]);
    const provider = new AppleMailProvider({ runner: app, now: () => NOW });
    const acct = appleMailAccountId(uuid);
    return { app, provider, acct, thread: imapThreadId(acct, "", "", "<w1@weekly.example>", "") };
  };

  it("archives to a German-named All Mail and never trashes, even after moving back to the inbox", async () => {
    const { app, provider, acct, thread } = gmailWorld([
      { path: "INBOX", role: "INBOX", messages: [] },
      { path: "Archive", role: null, messages: [] },
      { path: "[Gmail]/Alle Nachrichten", role: null, messages: [] },
      { path: "[Gmail]/Papierkorb", role: "TRASH", messages: [] },
    ]);
    app.add("All Things AI", "INBOX", WEEKLY);
    app.add("All Things AI", "[Gmail]/Alle Nachrichten", WEEKLY);
    await provider.refreshAccounts();
    await provider.unlabelThread(acct, thread, ["INBOX"]);
    await provider.labelThread(acct, thread, ["INBOX"]);
    await provider.unlabelThread(acct, thread, ["INBOX"]);
    expect(app.calls.some((call) => call.op === "trash")).toBe(false);
    expect(app.box("All Things AI", "[Gmail]/Papierkorb").messages).toHaveLength(0);
    expect(app.box("All Things AI", "Archive").messages).toHaveLength(0);
    expect(app.calls.filter((call) => call.op === "move").map((call) => call.args.dest)).toEqual(["[Gmail]/Alle Nachrichten", "[Gmail]/Alle Nachrichten"]);
  });

  it("refuses to archive on Gmail when Mail doesn't show All Mail, and changes nothing", async () => {
    const { app, provider, acct, thread } = gmailWorld([
      { path: "INBOX", role: "INBOX", messages: [] },
      { path: "Archive", role: null, messages: [] },
      { path: "[Gmail]/Sent Mail", role: "SENT", messages: [] },
      { path: "[Gmail]/Trash", role: "TRASH", messages: [] },
    ]);
    app.add("All Things AI", "INBOX", WEEKLY, { read: false });
    await provider.refreshAccounts();
    await expect(provider.modifyThread(acct, thread, [], ["INBOX", "UNREAD"])).rejects.toThrow("All Mail");
    expect(app.calls.some((call) => ["trash", "move", "copy", "flags", "mkdir"].includes(call.op))).toBe(false);
    expect(app.box("All Things AI", "INBOX").messages).toHaveLength(1);
    expect((await provider.listLabels(acct)).some((label) => label.name === "Archive")).toBe(true);
  });

  it("keeps older matches the scan decided when other rows still need headers", async () => {
    const { app, provider } = await ready();
    const at = (month: number, minute: number) => new Date(Date.UTC(2026, month, 1, 0, minute)).toUTCString();
    for (let i = 0; i < 320; i += 1) app.add("iCloud", "Archive", mail({ From: "Bob <bob@x.example>", To: "mark@icloud.example", Subject: `Note ${i}`, Date: at(0, i), "Message-ID": `<b${i}@x.example>` }, "hi"), { read: true });
    for (let i = 0; i < 310; i += 1) app.add("iCloud", "Archive", mail({ From: "Other <o@x.example>", To: "mark@icloud.example", Subject: `Other ${i}`, Date: at(5, i), "Message-ID": `<o${i}@x.example>` }, "hi"), { read: true });
    expect((await provider.searchPage(ACCT, "from:bob", 1, undefined, "summary")).resultCountEstimate).toBe(320);
    expect((await provider.searchPage(ACCT, "from:bob OR to:zed@x.example", 1, undefined, "summary")).resultCountEstimate).toBe(320);
  });

  it("reads headers only for candidates with the thread's own subject", async () => {
    const { app, provider } = await ready();
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: "Hi", Date: "Fri, 04 Dec 2026 09:00:00 +0000", "Message-ID": "<hi1@x.example>" }, "Hello"));
    app.add("iCloud", "INBOX", mail({ From: "Mark <mark@icloud.example>", To: "ana@x.example", Subject: "RE: hi", Date: "Fri, 04 Dec 2026 10:00:00 +0000", "Message-ID": "<hi2@x.example>", "In-Reply-To": "<hi1@x.example>", References: "<hi1@x.example>" }, "Hey"));
    for (let i = 0; i < 320; i += 1) app.add("iCloud", "INBOX", mail({ From: "News <n@x.example>", To: "mark@icloud.example", Subject: `This week ${i}`, Date: "Sat, 05 Dec 2026 09:00:00 +0000", "Message-ID": `<n${i}@x.example>` }, "x"));
    const peeked = () => app.calls.filter((call) => call.op === "peek").flatMap((call) => (call.args.refs as Array<{ ids: number[] }>).flatMap((ref) => ref.ids)).length;
    const before = peeked();
    const thread = await provider.getThread(ACCT, scopedId(ACCT, imapThreadId(ACCT, "", "", "<hi1@x.example>", "")));
    expect(thread?.messages).toHaveLength(2);
    expect(peeked() - before).toBeLessThanOrEqual(3);
  });

  it("tells an answer too big for one read from a slow Mail", async () => {
    const dirPath = mkdtempSync(join(tmpdir(), "cbm-am-"));
    try {
      const big = osascriptRunner(dirPath, async () => {
        throw execFailure(Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }), "");
      });
      await expect(big.source("iCloud", [{ path: "INBOX", ids: [1, 2] }])).rejects.toMatchObject({ message: MAIL_ANSWER_TOO_BIG, retryable: false });
      const slow = osascriptRunner(dirPath, async () => {
        throw execFailure(Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" }), "");
      });
      await expect(slow.source("iCloud", [{ path: "INBOX", ids: [1] }])).rejects.toMatchObject({ message: "Mail took too long to answer. Try again in a moment.", retryable: true });
    } finally {
      rmSync(dirPath, { recursive: true, force: true });
    }
  });

  it("reads a thread's sources in smaller runs when one answer is too big", async () => {
    const { app } = await ready();
    const runner = Object.create(app) as FakeMailApp;
    const sizes: number[] = [];
    runner.source = async (account, refs) => {
      const count = refs.reduce((sum, ref) => sum + ref.ids.length, 0);
      sizes.push(count);
      if (count > 1) throw new ToolError("tool_error", MAIL_ANSWER_TOO_BIG);
      return app.source(account, refs);
    };
    const provider = new AppleMailProvider({ runner, drafts: new DraftBook(), now: () => NOW });
    await provider.refreshAccounts();
    const thread = await provider.getThread(ACCT, THREAD);
    expect(thread?.messages).toHaveLength(3);
    expect(thread?.messages.every((m) => (m.plaintextBody ?? "").length > 0)).toBe(true);
    expect(sizes[0]).toBe(3);
    runner.source = async () => { throw new ToolError("tool_error", MAIL_ANSWER_TOO_BIG); };
    await expect(provider.getThread(ACCT, THREAD)).rejects.toThrow("too large");
    expect((await provider.searchPage(ACCT, "filename:acme-msa.pdf", 25, undefined, "summary")).hits).toHaveLength(0);
  });

  it("finds every reply of a thread with an encoded subject when nothing was listed first", async () => {
    const { app, provider } = await ready();
    const word = `=?UTF-8?B?${Buffer.from("Café plans", "utf8").toString("base64")}?=`;
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: word, Date: "Fri, 04 Dec 2026 09:00:00 +0000", "Message-ID": "<cafe1@x.example>" }, "Lunch?"));
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: `Re: ${word}`, Date: "Fri, 04 Dec 2026 11:00:00 +0000", "Message-ID": "<cafe2@x.example>", "In-Reply-To": "<cafe1@x.example>", References: "<cafe1@x.example>" }, "Noon works."));
    const thread = await provider.getThread(ACCT, scopedId(ACCT, imapThreadId(ACCT, "", "", "<cafe1@x.example>", "")));
    expect(thread?.messages.map((m) => m.subject)).toEqual(["Café plans", "Re: Café plans"]);
  });
});

describe("Apple Mail provider: sixth review", () => {
  it("refuses a Gmail change that needs All Mail before creating the new folder", async () => {
    const uuid = "84439D71-0000-4000-8000-000000000002";
    const app = new FakeMailApp([{ uuid, name: "All Things AI", emails: ["mark@workspace.example"], enabled: true, boxes: [
      { path: "INBOX", role: "INBOX", messages: [] },
      { path: "Work", role: null, messages: [] },
      { path: "[Gmail]/Trash", role: "TRASH", messages: [] },
    ] }]);
    app.add("All Things AI", "INBOX", WEEKLY);
    app.add("All Things AI", "Work", WEEKLY);
    const provider = new AppleMailProvider({ runner: app, now: () => NOW });
    await provider.refreshAccounts();
    const acct = appleMailAccountId(uuid);
    await expect(provider.modifyThread(acct, imapThreadId(acct, "", "", "<w1@weekly.example>", ""), ["New"], ["INBOX", "Work"])).rejects.toThrow("All Mail");
    expect(app.calls.some((call) => ["mkdir", "move", "copy", "trash", "flags"].includes(call.op))).toBe(false);
    expect((await provider.listLabels(acct)).some((label) => label.name === "New")).toBe(false);
  });

  it("leaves a message out of a negative filename search when its source couldn't be read", async () => {
    const { app } = await ready();
    const runner = Object.create(app) as FakeMailApp;
    runner.source = async () => { throw new ToolError("tool_error", MAIL_ANSWER_TOO_BIG); };
    const provider = new AppleMailProvider({ runner, drafts: new DraftBook(), now: () => NOW });
    await provider.refreshAccounts();
    expect((await provider.searchPage(ACCT, "-filename:pdf", 25, undefined, "summary")).hits).toHaveLength(0);
  });

  it("still reads a few near-miss subjects, so a rewritten reply that references the root is found", async () => {
    const { app, provider } = await ready();
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: "Project", Date: "Fri, 04 Dec 2026 09:00:00 +0000", "Message-ID": "<q1@x.example>" }, "Plan attached."));
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: "Projector sale", Date: "Fri, 04 Dec 2026 11:00:00 +0000", "Message-ID": "<q2@x.example>", "In-Reply-To": "<q1@x.example>", References: "<q1@x.example>" }, "Changed the subject."));
    const thread = await provider.getThread(ACCT, scopedId(ACCT, imapThreadId(ACCT, "", "", "<q1@x.example>", "")));
    expect(thread?.messages.map((m) => m.subject)).toEqual(["Project", "Projector sale"]);
  });

  it("trashes a thread when the label added is Mail's Trash by its folder name", async () => {
    const { app, provider } = await ready();
    await provider.labelThread(ACCT, THREAD, ["Deleted Messages"]);
    expect(app.calls.some((call) => call.op === "copy")).toBe(false);
    expect(app.box("iCloud", "INBOX").messages.some((m) => /Sponsorship/.test(m.raw))).toBe(false);
    expect(app.box("iCloud", "Deleted Messages").messages.filter((m) => /Sponsorship/.test(m.raw)).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps searching by the root's subject after a rewritten reply, so a later reply is found and archived", async () => {
    const { app, provider } = await ready();
    const add = (id: string, subject: string, hour: number, refs?: string) => app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: subject, Date: `Fri, 04 Dec 2026 ${hour}:00:00 +0000`, "Message-ID": `<${id}@x.example>`, ...(refs ? { "In-Reply-To": refs, References: refs } : {}) }, "x"));
    add("r1", "Project", 9);
    add("r2", "Projector sale", 10, "<r1@x.example>");
    const thread = scopedId(ACCT, imapThreadId(ACCT, "", "", "<r1@x.example>", ""));
    expect((await provider.getThread(ACCT, thread))?.messages).toHaveLength(2);
    add("r3", "Re: Project", 11, "<r1@x.example>");
    expect((await provider.getThread(ACCT, thread))?.messages.map((m) => m.subject)).toEqual(["Project", "Projector sale", "Re: Project"]);
    await provider.unlabelThread(ACCT, thread, ["INBOX"]);
    expect(app.box("iCloud", "INBOX").messages.filter((m) => /@x\.example>/.test(m.raw) && /<r\d@/.test(m.raw))).toHaveLength(0);
  });

  it("keeps a reply whose subject grew, when nothing was listed first", async () => {
    const { app, provider } = await ready();
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: "Project", Date: "Fri, 04 Dec 2026 09:00:00 +0000", "Message-ID": "<p1@x.example>" }, "Plan attached."));
    app.add("iCloud", "INBOX", mail({ From: "Ana <ana@x.example>", To: "mark@icloud.example", Subject: "Re: Project (updated)", Date: "Fri, 04 Dec 2026 11:00:00 +0000", "Message-ID": "<p2@x.example>", "In-Reply-To": "<p1@x.example>", References: "<p1@x.example>" }, "New dates."));
    app.add("iCloud", "INBOX", mail({ From: "News <n@x.example>", To: "mark@icloud.example", Subject: "Projector sale", Date: "Fri, 04 Dec 2026 12:00:00 +0000", "Message-ID": "<n1@x.example>" }, "x"));
    const thread = await provider.getThread(ACCT, scopedId(ACCT, imapThreadId(ACCT, "", "", "<p1@x.example>", "")));
    expect(thread?.messages.map((m) => m.subject)).toEqual(["Project", "Re: Project (updated)"]);
  });
});

describe("Apple Mail bridge: accounts change", () => {
  it("answers before Mail does, so Claude Desktop sees it while macOS is still asking", async () => {
    const { app } = world();
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner = Object.create(app) as FakeMailApp;
    runner.accounts = async () => {
      await gate;
      return app.accounts();
    };
    const dataDir = mkdtempSync(join(tmpdir(), "cbm-bridge-"));
    let timer: NodeJS.Timeout | undefined;
    try {
      const bridge = await Promise.race([
        openAppleMailBridge({ runner, dataDir, logSink: () => {} }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("waited for Mail before answering")), 8_000); }),
      ]);
      try {
        const listed = bridge.runtime.registry.call("list_accounts", {}) as Promise<{ accounts: Array<{ id: string }> }>;
        release();
        expect((await listed).accounts.map((a) => a.id)).toEqual([ACCT]);
      } finally {
        await bridge.close();
      }
    } finally {
      clearTimeout(timer);
      release();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("refreshes the list for any reader of the store, not only one patched method", async () => {
    const { app } = world();
    let clock = 0;
    const dataDir = mkdtempSync(join(tmpdir(), "cbm-bridge-"));
    const bridge = await openAppleMailBridge({ runner: app, dataDir, logSink: () => {}, now: () => clock });
    try {
      expect(await Repo.prototype.listAccounts.call(bridge.runtime.store)).toHaveLength(1);
      (app.data[0] as FakeAccount).enabled = false;
      clock += 61_000;
      expect(await Repo.prototype.listAccounts.call(bridge.runtime.store)).toHaveLength(0);
    } finally {
      await bridge.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("drops an account that was disabled in Mail", async () => {
    const { app } = world();
    let clock = 0;
    const dataDir = mkdtempSync(join(tmpdir(), "cbm-bridge-"));
    const bridge = await openAppleMailBridge({ runner: app, dataDir, logSink: () => {}, now: () => clock });
    try {
      expect(((await bridge.runtime.registry.call("list_accounts", {})) as { accounts: unknown[] }).accounts).toHaveLength(1);
      (app.data[0] as FakeAccount).enabled = false;
      clock += 61_000;
      expect(((await bridge.runtime.registry.call("list_accounts", {})) as { accounts: unknown[] }).accounts).toHaveLength(0);
    } finally {
      await bridge.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
