import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../errors.js";

/**
 * Everything the Apple Mail provider asks Mail.app for. The JXA side stays thin: it lists, reads, flags and moves.
 * Ids, threads, search and label rules live in applemail.ts, where the tests can reach them.
 */
export interface MailAppAccount {
  uuid: string;
  name: string;
  enabled: boolean;
  emails: string[];
  fullName: string;
}

export type MailRole = "INBOX" | "SENT" | "DRAFT" | "SPAM" | "TRASH";

export interface MailAppBox {
  /** Mailbox names under the account, joined with "/". */
  path: string;
  count: number;
  /** From Mail's own special mailboxes. Archive is decided by name in applemail.ts. */
  role: MailRole | null;
}

export type ScanField = "date" | "read" | "flagged" | "subject" | "sender";

export interface MailAppScan {
  path: string;
  ids: number[];
  date: string[];
  read?: boolean[];
  flagged?: boolean[];
  subject?: string[];
  sender?: string[];
}

export interface MailAppPeek {
  path: string;
  id: number;
  /** Set by a fake or an older script when the id is gone. The live script just leaves the id out. */
  missing?: boolean;
  headers: string;
  read: boolean;
  flagged: boolean;
  date: string;
  preview?: string;
}

export interface MailAppFound {
  path: string;
  id: number;
}

/** Message ids grouped by mailbox, so one osascript run can read across folders. */
export interface MailAppRefs {
  path: string;
  ids: number[];
}

export interface ComposeInput {
  mode: "send" | "draft";
  account: string;
  from: string;
  subject: string;
  body: string;
  to: string[];
  cc: string[];
  bcc: string[];
}

/** `send`: Mail accepted it. `draft`: the new Drafts id, or null when Mail saved it but the id could not be confirmed. */
export type ComposeResult = { sent: true } | { draftId: number | null; ambiguous: boolean };

export interface MailAppRunner {
  accounts(): Promise<MailAppAccount[]>;
  mailboxes(account: string): Promise<MailAppBox[]>;
  /** One run for every mailbox: each osascript call costs about a second. An empty mailbox comes back empty. */
  scan(account: string, paths: string[], fields: ScanField[]): Promise<MailAppScan[]>;
  peek(account: string, refs: MailAppRefs[], previewChars: number): Promise<MailAppPeek[]>;
  source(account: string, refs: MailAppRefs[]): Promise<Array<{ path: string; id: number; source: string | null }>>;
  /** Messages whose Message-ID is one of `mids` (normalized, lowercase), in these mailboxes. */
  findByMessageId(account: string, paths: string[], mids: string[]): Promise<MailAppFound[]>;
  /** Newest first, at most `limit` per mailbox. */
  findBySubject(account: string, paths: string[], subject: string, limit: number): Promise<MailAppFound[]>;
  setFlags(account: string, path: string, ids: number[], flags: { read?: boolean; flagged?: boolean }): Promise<void>;
  move(account: string, path: string, ids: number[], dest: string): Promise<void>;
  copy(account: string, path: string, ids: number[], dest: string): Promise<void>;
  trash(account: string, path: string, ids: number[]): Promise<void>;
  createMailbox(account: string, path: string): Promise<void>;
  compose(input: ComposeInput): Promise<ComposeResult>;
}

/**
 * JXA. One op per osascript run. Input is argv[0] as JSON; output is JSON. An error the script catches comes back
 * as { error, number } so the TypeScript side can tell "not allowed" (-1743) from a missing message.
 */
export const JXA_SOURCE = String.raw`
function run(argv) {
  const Mail = Application("Mail");
  const a = JSON.parse(argv[0] || "{}");
  try { return JSON.stringify({ ok: dispatch(Mail, a) }); }
  catch (e) { return JSON.stringify({ error: String(e && e.message || e), number: e && e.errorNumber || 0 }); }
}
function account(Mail, name) {
  const found = Mail.accounts().find((x) => x.name() === name);
  if (!found) throw Object.assign(new Error("no such account"), { errorNumber: -404 });
  return found;
}
function pathOf(mb) {
  const parts = [mb.name()];
  let c = mb;
  for (let i = 0; i < 16; i++) {
    try { c = c.container(); parts.unshift(c.name()); } catch (e) { break; }
  }
  parts.shift();
  return parts.join("/");
}
function boxes(acct) { return acct.mailboxes().map((mb) => ({ mb: mb, path: pathOf(mb) })); }
function box(acct, path) {
  const leaf = path.split("/").pop();
  try { const mb = acct.mailboxes.byName(path); if (mb.name() === leaf) return mb; } catch (e) { /* walk instead */ }
  try {
    let mb = null;
    for (const seg of path.split("/")) { mb = mb ? mb.mailboxes.byName(seg) : acct.mailboxes.byName(seg); }
    if (mb && mb.name() === leaf) return mb;
  } catch (e) { /* the slow way */ }
  const hit = boxes(acct).find((x) => x.path === path);
  if (!hit) throw Object.assign(new Error("no such mailbox"), { errorNumber: -404 });
  return hit.mb;
}
function only(mb, ids) { return ids.length === 1 ? mb.messages.whose({ id: ids[0] }) : mb.messages.whose({ _or: ids.map((id) => ({ id: id })) }); }
function iso(d) { try { return d ? new Date(d).toISOString() : ""; } catch (e) { return ""; } }
function roles(Mail, acctName) {
  const out = {};
  const pairs = [["INBOX", "inbox"], ["SENT", "sentMailbox"], ["DRAFT", "draftsMailbox"], ["SPAM", "junkMailbox"], ["TRASH", "trashMailbox"]];
  for (const pair of pairs) {
    try {
      for (const mb of Mail[pair[1]]().mailboxes()) {
        let owner = "";
        try { owner = mb.account().name(); } catch (e) { owner = ""; }
        if (owner === acctName) out[pathOf(mb)] = pair[0];
      }
    } catch (e) { /* a missing special mailbox leaves the role to the name rules */ }
  }
  return out;
}
function byIds(mb, ids) { return ids.map((id) => ({ id: id, m: mb.messages.byId(id) })); }
function dispatch(Mail, a) {
  if (a.op === "accounts") {
    return Mail.accounts().map((x) => ({ uuid: x.id(), name: x.name(), enabled: x.enabled(), emails: x.emailAddresses(), fullName: x.fullName() || "" }));
  }
  const acct = account(Mail, a.account);
  if (a.op === "mailboxes") {
    const r = roles(Mail, a.account);
    return boxes(acct).map((x) => ({ path: x.path, count: x.mb.messages.length, role: r[x.path] || null }));
  }
  if (a.op === "scan") {
    const f = a.fields || [];
    const all = [];
    for (const path of a.paths) {
      let ms;
      try { ms = box(acct, path).messages; } catch (e) { continue; }
      const out = { path: path, ids: [], date: [] };
      if (ms.length > 0) {
        out.ids = ms.id();
        out.date = ms.dateReceived().map(iso);
        if (f.indexOf("read") >= 0) out.read = ms.readStatus();
        if (f.indexOf("flagged") >= 0) out.flagged = ms.flaggedStatus();
        if (f.indexOf("subject") >= 0) out.subject = ms.subject().map((s) => s || "");
        if (f.indexOf("sender") >= 0) out.sender = ms.sender().map((s) => s || "");
      }
      all.push(out);
    }
    return all;
  }
  if (a.op === "peek") {
    const all = [];
    for (const ref of a.refs) {
      if (ref.ids.length === 0) continue;
      let spec;
      try { spec = only(box(acct, ref.path), ref.ids); } catch (e) { continue; }
      const ids = spec.id(), headers = spec.allHeaders(), read = spec.readStatus(), flagged = spec.flaggedStatus(), dates = spec.dateReceived();
      const previews = a.preview > 0 ? spec.content() : null;
      ids.forEach((id, i) => {
        const row = { path: ref.path, id: id, headers: headers[i] || "", read: !!read[i], flagged: !!flagged[i], date: iso(dates[i]) };
        if (previews) row.preview = String(previews[i] || "").slice(0, a.preview);
        all.push(row);
      });
    }
    return all;
  }
  if (a.op === "source") {
    const all = [];
    for (const ref of a.refs) {
      if (ref.ids.length === 0) continue;
      let spec;
      try { spec = only(box(acct, ref.path), ref.ids); } catch (e) { continue; }
      const ids = spec.id(), sources = spec.source();
      ids.forEach((id, i) => all.push({ path: ref.path, id: id, source: sources[i] || null }));
    }
    return all;
  }
  if (a.op === "findMid") {
    const out = [];
    for (const path of a.paths) {
      let mb; try { mb = box(acct, path); } catch (e) { continue; }
      for (const mid of a.mids) {
        let refs = [];
        try { refs = mb.messages.whose({ messageId: { _contains: mid } })(); } catch (e) { refs = []; }
        for (const m of refs) {
          try { if (String(m.messageId() || "").replace(/^<|>$/g, "").toLowerCase() === mid) out.push({ path: path, id: m.id() }); } catch (e) { /* gone between calls */ }
        }
      }
    }
    return out;
  }
  if (a.op === "findSubject") {
    const out = [];
    for (const path of a.paths) {
      let mb; try { mb = box(acct, path); } catch (e) { continue; }
      let ids = [];
      try { ids = mb.messages.whose({ subject: { _contains: a.subject } }).id(); } catch (e) { ids = []; }
      ids.slice(0, a.limit).forEach((id) => out.push({ path: path, id: id }));
    }
    return out;
  }
  if (a.op === "flags") {
    const mb = box(acct, a.path);
    for (const x of byIds(mb, a.ids)) {
      if (typeof a.read === "boolean") x.m.readStatus = a.read;
      if (typeof a.flagged === "boolean") x.m.flaggedStatus = a.flagged;
    }
    return true;
  }
  if (a.op === "move" || a.op === "copy") {
    const mb = box(acct, a.path);
    const dest = box(acct, a.dest);
    for (const x of byIds(mb, a.ids)) {
      if (a.op === "copy") { Mail.duplicate(x.m, { to: dest }); continue; }
      try { Mail.move(x.m, { to: dest }); } catch (e) { x.m.mailbox = dest; }
    }
    return true;
  }
  if (a.op === "trash") {
    const mb = box(acct, a.path);
    for (const x of byIds(mb, a.ids)) Mail.delete(x.m);
    return true;
  }
  if (a.op === "mkdir") {
    let parent = null;
    let path = "";
    for (const seg of a.path.split("/")) {
      path = path ? path + "/" + seg : seg;
      let found = null;
      try { found = box(acct, path); } catch (e) { found = null; }
      if (!found) {
        const made = Mail.Mailbox({ name: seg });
        if (parent) parent.mailboxes.push(made); else acct.mailboxes.push(made);
        found = box(acct, path);
      }
      parent = found;
    }
    return true;
  }
  throw new Error("unknown op " + a.op);
}
`;

/**
 * AppleScript, because Mail's `make new outgoing message` is the path known to work without opening a window.
 * Values come in as argv, never pasted into the script text. Recipients are one per line: address, tab, name.
 * A draft's id is the one new Drafts id with this subject; Gmail sync copies that share a Message-ID count once.
 * Mail's `reply` command always opens a window and its body can't be set by script, so replies use this too.
 */
export const COMPOSE_SOURCE = `
on splitLines(t)
  if t is "" then return {}
  set oldDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to linefeed
  set xs to text items of t
  set AppleScript's text item delimiters to oldDelims
  return xs
end splitLines

on splitTab(t)
  set oldDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to tab
  set xs to text items of t
  set AppleScript's text item delimiters to oldDelims
  if (count of xs) is 1 then return {item 1 of xs, ""}
  return {item 1 of xs, item 2 of xs}
end splitTab

on run argv
  set theMode to item 1 of argv
  set acctName to item 2 of argv
  set fromAddr to item 3 of argv
  set theSubject to item 4 of argv
  set theBody to item 5 of argv
  set toList to my splitLines(item 6 of argv)
  set ccList to my splitLines(item 7 of argv)
  set bccList to my splitLines(item 8 of argv)
  tell application "Mail"
    set targetAccount to account acctName
    set priorIDs to {}
    set snapshotOK to false
    if theMode is "draft" then
      try
        set priorIDs to id of every message of drafts mailbox
        set snapshotOK to true
      end try
    end if
    set newMessage to make new outgoing message with properties {subject:theSubject, content:theBody, visible:false}
    if fromAddr is not "" then
      set sender of newMessage to fromAddr
    else
      set addrs to email addresses of targetAccount
      if (count of addrs) is 1 then set sender of newMessage to item 1 of addrs
    end if
    tell newMessage
      repeat with r in toList
        set parts to my splitTab(contents of r)
        make new to recipient at end of to recipients with properties {address:(item 1 of parts), name:(item 2 of parts)}
      end repeat
      repeat with r in ccList
        set parts to my splitTab(contents of r)
        make new cc recipient at end of cc recipients with properties {address:(item 1 of parts), name:(item 2 of parts)}
      end repeat
      repeat with r in bccList
        set parts to my splitTab(contents of r)
        make new bcc recipient at end of bcc recipients with properties {address:(item 1 of parts), name:(item 2 of parts)}
      end repeat
    end tell
    if theMode is "send" then
      if (send newMessage) then return "sent"
      return "error:Mail did not accept the message"
    end if
    save newMessage
    if not snapshotOK then return "draft:"
    repeat 40 times
      delay 0.25
      set newIDs to {}
      set newMids to {}
      try
        set currentIDs to id of every message of drafts mailbox
      on error
        set currentIDs to {}
      end try
      repeat with c in currentIDs
        set cid to contents of c
        if priorIDs does not contain cid then
          try
            set candidate to «class mssg» id cid of drafts mailbox
            if subject of candidate is theSubject then
              set mid to ""
              try
                set mid to message id of candidate
              end try
              if mid is missing value then set mid to ""
              if mid is "" or newMids does not contain mid then
                set end of newIDs to cid
                if mid is not "" then set end of newMids to mid
              end if
            end if
          end try
        end if
      end repeat
      if (count of newIDs) is greater than 1 then return "draft:ambiguous"
      if (count of newIDs) is 1 then return "draft:" & ((item 1 of newIDs) as string)
    end repeat
    return "draft:"
  end tell
end run
`;

const TIMEOUT_MS = 60_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/** Runs `osascript` with these arguments. No shell. */
export type Exec = (args: string[]) => Promise<string>;

function execOsascript(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("osascript", args, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stderr: String(stderr || "") }));
        return;
      }
      resolve(String(stdout));
    });
  });
}

/** Mail's own error numbers, turned into the contract's codes. The message is never the raw AppleScript text. */
export function mailError(number: number, text: string): ToolError {
  if (number === -1743 || /-1743|not authori[sz]ed/i.test(text)) {
    return new ToolError("needs_reauth", "Allow this app to control Mail in System Settings → Privacy & Security → Automation, then try again.");
  }
  if (number === -600 || number === -609 || /-60[09]\b|isn.t running|connection is invalid/i.test(text)) {
    return new ToolError("upstream_error", "Mail isn't running. Open Mail and try again.", true);
  }
  if (number === -1712 || /-1712|timed out/i.test(text)) {
    return new ToolError("upstream_error", "Mail took too long to answer. Try again in a moment.", true);
  }
  if (number === -404) return new ToolError("tool_error", "404 Requested entity was not found.");
  return new ToolError("tool_error", "Mail couldn't do that.");
}

/** One recipient per line: the bare address, then a tab and the display name when there is one. */
export function recipientLines(values: string[]): string {
  return values
    .map((value) => {
      const wrapped = /^(.*)<([^>]+)>\s*$/.exec(value.trim());
      const address = (wrapped?.[2] ?? value).trim();
      const name = (wrapped?.[1] ?? "").trim().replace(/^"(.*)"$/, "$1").replace(/[\t\r\n]/g, " ").trim();
      return name ? `${address}\t${name}` : address;
    })
    .filter((line) => /@/.test(line))
    .join("\n");
}

/** Runs the scripts above with osascript. Scripts are written once into `dir`, named by their hash. */
export function osascriptRunner(dir: string, exec: Exec = execOsascript): MailAppRunner {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const place = (name: string, ext: string, text: string): string => {
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
    const file = join(dir, `${name}-${hash}.${ext}`);
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  };
  const jxaFile = place("mail", "js", JXA_SOURCE);
  const composeFile = place("compose", "applescript", COMPOSE_SOURCE);

  const js = async <T>(op: string, args: Record<string, unknown>): Promise<T> => {
    let out: string;
    try {
      out = await exec(["-l", "JavaScript", jxaFile, JSON.stringify({ op, ...args })]);
    } catch (error) {
      const text = (error as { stderr?: string }).stderr ?? "";
      const number = Number(/\((-?\d+)\)\s*$/.exec(text.trim())?.[1] ?? 0);
      throw mailError(number, text);
    }
    let parsed: { ok?: T; error?: string; number?: number };
    try {
      parsed = JSON.parse(out) as { ok?: T; error?: string; number?: number };
    } catch {
      throw new ToolError("upstream_error", "Mail sent back something unreadable. Try again.", true);
    }
    if (parsed.error !== undefined) throw mailError(Number(parsed.number ?? 0), parsed.error);
    return parsed.ok as T;
  };

  return {
    accounts: () => js("accounts", {}),
    mailboxes: (account) => js("mailboxes", { account }),
    scan: (account, paths, fields) => js("scan", { account, paths, fields }),
    peek: (account, refs, preview) => js("peek", { account, refs, preview }),
    source: (account, refs) => js("source", { account, refs }),
    findByMessageId: (account, paths, mids) => js("findMid", { account, paths, mids }),
    findBySubject: (account, paths, subject, limit) => js("findSubject", { account, paths, subject, limit }),
    setFlags: async (account, path, ids, flags) => { await js("flags", { account, path, ids, ...flags }); },
    move: async (account, path, ids, dest) => { await js("move", { account, path, ids, dest }); },
    copy: async (account, path, ids, dest) => { await js("copy", { account, path, ids, dest }); },
    trash: async (account, path, ids) => { await js("trash", { account, path, ids }); },
    createMailbox: async (account, path) => { await js("mkdir", { account, path }); },
    compose: async (input) => {
      let out: string;
      try {
        out = (await exec([composeFile, input.mode, input.account, input.from, input.subject, input.body, recipientLines(input.to), recipientLines(input.cc), recipientLines(input.bcc)])).trim();
      } catch (error) {
        const text = (error as { stderr?: string }).stderr ?? "";
        const number = Number(/\((-?\d+)\)\s*$/.exec(text.trim())?.[1] ?? 0);
        throw mailError(number, text);
      }
      if (out === "sent") return { sent: true };
      if (out.startsWith("draft:")) {
        const rest = out.slice(6);
        if (rest === "ambiguous") return { draftId: null, ambiguous: true };
        return { draftId: /^\d+$/.test(rest) ? Number(rest) : null, ambiguous: false };
      }
      throw new ToolError("tool_error", "Mail didn't accept the message.");
    },
  };
}
