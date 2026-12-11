import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { ToolError, notFound } from "../errors.js";
import { offsetOf } from "../paging.js";
import { emailOf, fwdSubject, reSubject, replyAudience, stripHtml } from "./addresses.js";
import { isTooBig, type MailAppBox, type MailAppPeek, type MailAppRefs, type MailAppRunner, type ScanField } from "./applemail-script.js";
import { labelIdsFor, slugLabel, systemLabels, userLabel, type FolderRole, type MappedFolder } from "./imap-folders.js";
import { interpretParsed, normalizeMessageId, rfcFromMessageId, rfcFromThreadId } from "./imap-identity.js";
import { compileQuery, type PostFilter } from "./imap-search.js";
import type { SearchQuery } from "./imap-session.js";
import { parseMime } from "./mime.js";
import type {
  AccountRecord,
  DraftRecord,
  FilterAction,
  FilterCriteria,
  FilterRecord,
  ForwardInput,
  LabelRecord,
  MailMessage,
  MailProvider,
  MailThread,
  OutgoingDraft,
  ProviderSearchPage,
  ReplyInput,
  SearchHit,
  SearchView,
  SendAsRecord,
  SentResult,
} from "./types.js";

/** Newest candidates per mailbox whose headers are read when a query needs them (to:, cc:, list:, free text). */
const HEADER_CAP = 300;
/**
 * Free text also matches the body, but Mail reads a body at about a third of a second, so only the newest this many
 * per mailbox are read for it, in runs of PAGE_CHUNK so no run nears osascript's time limit. Headers cover the rest.
 */
const TEXT_BODY_CAP = 40;
/** Newest candidates per mailbox searched for a filename. Each one costs a full source read. */
const FILENAME_CAP = 100;
/**
 * A thread is rebuilt from its subject with no fixed limit, so no reply is missed. With the root's date known, only
 * mail received since then is a candidate. Without it (the root was deleted) every message with that subject is,
 * which is slower but rare. Headers are read in runs of HEADER_CAP either way.
 */
const ALL_CANDIDATES = Number.MAX_SAFE_INTEGER;
/** Replies can carry a slightly earlier date than the root when clocks differ. */
const THREAD_SKEW_MS = 2 * 86_400_000;
const PEEK_CHUNK = 100;
const PAGE_CHUNK = 40;
const PREVIEW_CHARS = 200;
/**
 * Rows per list page that get a text preview. Mail reads a message's text at about a third of a second each (an IMAP
 * account may not have the body on disk yet), so a full page of previews would take ten seconds or more.
 */
const PREVIEW_ROWS = 10;
const LAYOUT_TTL_MS = 5 * 60_000;
const SUBJECT_MEMORY = 5_000;
const FILTERS = "Filters aren't available for this account type.";
const NO_ATTACHMENTS = "Attachments aren't available for Apple Mail yet. Remove them, or send this one from Mail.";
const NO_FORWARD_FILES = "This message has attachments, and Apple Mail can't forward them from here. Forward it from Mail.";
const NO_DRAFT_FILES = "This draft has attachments, and Apple Mail can't keep them from here. Edit or send it in Mail.";
const MESSAGE_TOO_BIG = "This email is too large for the bridge to read from Mail (around 45 MB or more). Open it in Mail.";
const NOT_CONFIRMED = "Mail saved the draft but couldn't confirm which one it is. Check Drafts in Mail before trying again.";
/**
 * Not mail folders: Apple Notes' IMAP folder, Gmail's own `[Gmail]` container (its children, such as All Mail, stay),
 * Gmail's Important and Starred (a flag here), and the Outbox.
 */
const HIDDEN = /^(notes(\/|$)|\[(gmail|google mail)\]$|\[(gmail|google mail)\]\/(important|starred)$|outbox$)/i;
const ARCHIVE_NAMES = ["archive", "archives"];
/** A Gmail account in Mail: its `[Gmail]` (or `[Google Mail]`) container, or a Gmail address. */
const GMAIL_CONTAINER = /^\[(gmail|google mail)\](\/|$)/i;
const GMAIL_ADDRESS = /@(gmail|googlemail)\.com$/i;
/** All Mail as Gmail names it over IMAP in the account's language. A name not listed leaves archiving off. */
const ALL_MAIL_NAMES = new Set(["all mail", "alle nachrichten", "tous les messages", "todos", "tutti i messaggi", "todos os e-mails", "alle berichten"]);
const GMAIL_NO_ALL_MAIL =
  "Mail doesn't show this Gmail account's All Mail folder under a name the bridge knows, and archiving any other way would put the message in Gmail's Trash. Turn on \"Show in IMAP\" for All Mail in Gmail's settings, or archive it in Mail.";

export interface AppleMailAccount {
  id: string;
  /** Mail's account UUID, which every script call uses. The name can change while the bridge runs. */
  uuid: string;
  name: string;
  email: string;
  emails: string[];
  label: string;
}

/** Stable across restarts: Mail's account UUID, shortened. */
export function appleMailAccountId(uuid: string): string {
  return `applemail_${uuid.replace(/[^0-9a-f]/gi, "").slice(0, 12).toLowerCase()}`;
}

const SCOPE = /\.[0-9a-f]{12}$/;

/**
 * A message or thread id as the bridge hands it out: the IMAP-style id, a dot, and the account's 12 hex digits. The
 * same email in two Mail accounts (one Message-ID) then has two ids, so All inboxes can never confuse the two.
 */
export function scopedId(accountId: string, localId: string): string {
  if (!localId || SCOPE.test(localId)) return localId;
  return `${localId}.${accountId.replace(/^applemail_/, "")}`;
}

/** The IMAP-style id inside a scoped one. An id without the suffix is taken as it is. */
export function unscopedId(id: string): string {
  return id.replace(SCOPE, "");
}

interface Box {
  path: string;
  display: string;
  role: FolderRole | null;
  count: number;
}

interface Layout {
  at: number;
  boxes: Box[];
  /** Gmail through Mail: All Mail is the archive, and nothing is ever moved out of it. */
  gmailStyle: boolean;
}

interface Row {
  path: string;
  id: number;
  date: string;
  read?: boolean;
  flagged?: boolean;
  subject?: string;
  sender?: string;
  headers?: string;
  preview?: string;
  source?: string;
}

interface Copy {
  box: Box;
  id: number;
  message: MailMessage;
  messageIdHeader: string;
}

interface DraftMeta {
  replyToMessageId?: string;
  threadId?: string;
}

interface DraftBookData {
  alias: Record<string, string>;
  meta: Record<string, DraftMeta>;
  /** Mail's current draft id → the id the page was given, so a list shows the draft under the id the page knows. */
  shown?: Record<string, string>;
}

/**
 * Mail's own draft ids change whenever a draft is saved again, so the bridge keeps the id the page knows and points
 * it at the newest copy. It also remembers which message a draft answers, because a saved Mail draft has no
 * In-Reply-To the bridge can read back. Kept in a small JSON file so a restart doesn't lose it.
 */
export class DraftBook {
  private data: DraftBookData = { alias: {}, meta: {}, shown: {} };

  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<DraftBookData>;
      this.data = { alias: parsed.alias ?? {}, meta: parsed.meta ?? {}, shown: parsed.shown ?? {} };
    } catch {
      /* first run, or an unreadable file: start empty */
    }
  }

  resolve(id: string): string {
    let current = id;
    for (let i = 0; i < 20; i += 1) {
      const next = this.data.alias[current];
      if (!next || next === current) break;
      current = next;
    }
    return current;
  }

  /** The id the page knows for Mail's draft `current`. */
  shownAs(current: string): string {
    return this.data.shown?.[current] ?? current;
  }

  /**
   * Points `from`, and every id that pointed at it, at `to`, and lists `to` as `shown` (the id the page holds).
   * Throws, changing nothing, if the file can't be written.
   */
  point(from: string, to: string, shown?: string): void {
    const before = JSON.stringify(this.data);
    const names = (this.data.shown ??= {});
    const keep = shown ?? names[from] ?? from;
    delete names[from];
    if (keep !== to) names[to] = keep;
    for (const [key, value] of Object.entries(this.data.alias)) {
      if (value === from) this.data.alias[key] = to;
    }
    if (from !== to) this.data.alias[from] = to;
    const meta = this.data.meta[from];
    if (meta) this.data.meta[to] = meta;
    try {
      this.save(true);
    } catch (error) {
      this.data = JSON.parse(before) as DraftBookData;
      throw error;
    }
  }

  meta(id: string): DraftMeta {
    return this.data.meta[this.resolve(id)] ?? this.data.meta[id] ?? {};
  }

  setMeta(id: string, meta: DraftMeta): void {
    if (!meta.replyToMessageId && !meta.threadId) return;
    this.data.meta[id] = meta;
    this.save();
  }

  forget(id: string): void {
    const current = this.resolve(id);
    for (const [key, value] of Object.entries(this.data.alias)) {
      if (value === current || key === current) delete this.data.alias[key];
    }
    delete this.data.alias[id];
    delete this.data.meta[current];
    delete this.data.meta[id];
    if (this.data.shown) delete this.data.shown[current];
    this.save();
  }

  /** `strict` for an alias the page will rely on after a restart. Elsewhere only a note is lost, and the draft is fine. */
  private save(strict = false): void {
    if (!this.file) return;
    // Write a private copy, then swap it in, so a failed write never leaves a half-written file behind.
    const temp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        /* the folder itself is gone or locked; the write error below is the one that matters */
      }
      if (strict) throw error;
    }
  }
}

export interface AppleMailOptions {
  runner: MailAppRunner;
  drafts?: DraftBook;
  now?: () => Date;
  /** List rows per page that get a text preview. Default 10. */
  previewRows?: number;
}

function lower(values: string[]): string[] {
  return values.map((value) => value.trim().toLowerCase()).filter(Boolean);
}

function draftKey(mailId: number): string {
  return `d${mailId}`;
}

function mailIdOf(draftId: string): number | null {
  const match = /^d(\d+)$/.exec(draftId);
  return match ? Number(match[1]) : null;
}

/** Opens the message in Mail on this Mac. Links like this only work where Mail is. */
export function mailUrl(messageIdHeader: string): string {
  return messageIdHeader ? `message://%3c${encodeURIComponent(messageIdHeader)}%3e` : "";
}

export function baseSubject(subject: string): string {
  let out = subject.trim();
  for (let i = 0; i < 10; i += 1) {
    const next = out.replace(/^(re|fwd?|aw|sv|tr|wg)\s*(\[\d+\])?\s*:\s*/i, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Header lines, unfolded, as name → values. Encoded words stay as sent; these feed substring search only. */
function headerValues(headers: string, name: string): string[] {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const want = name.toLowerCase();
  const out: string[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() === want) out.push(line.slice(colon + 1).trim());
  }
  return out;
}

function headerHas(headers: string, name: string, value: string): boolean {
  const needle = value.toLowerCase();
  return headerValues(headers, name).some((item) => item.toLowerCase().includes(needle));
}

type Tri = boolean | null;

function and3(values: Tri[]): Tri {
  if (values.some((value) => value === false)) return false;
  if (values.some((value) => value === null)) return null;
  return true;
}

function or3(values: Tri[]): Tri {
  if (values.some((value) => value === true)) return true;
  if (values.some((value) => value === null)) return null;
  return false;
}

/** true, false, or null when this row hasn't loaded the field the query needs yet. */
export function evaluate(query: SearchQuery, row: Row): Tri {
  const parts: Tri[] = [];
  if (query.and) parts.push(and3(query.and.map((part) => evaluate(part, row))));
  if (query.or) parts.push(or3(query.or.map((part) => evaluate(part, row))));
  if (query.not) {
    const inner = evaluate(query.not, row);
    parts.push(inner === null ? null : !inner);
  }
  const day = row.date.slice(0, 10);
  if (query.since) parts.push(day >= query.since);
  if (query.before) parts.push(day < query.before);
  if (query.from !== undefined) {
    const needle = query.from.toLowerCase();
    if (row.sender !== undefined) parts.push(row.sender.toLowerCase().includes(needle));
    else parts.push(row.headers !== undefined ? headerHas(row.headers, "from", query.from) : null);
  }
  if (query.subject !== undefined) {
    const needle = query.subject.toLowerCase();
    if (row.subject !== undefined) parts.push(row.subject.toLowerCase().includes(needle));
    else parts.push(row.headers !== undefined ? headerHas(row.headers, "subject", query.subject) : null);
  }
  for (const key of ["to", "cc"] as const) {
    const value = query[key];
    if (value === undefined) continue;
    parts.push(row.headers !== undefined ? headerHas(row.headers, key, value) : null);
  }
  if (query.header) parts.push(row.headers !== undefined ? headerHas(row.headers, query.header.name, query.header.value) : null);
  if (query.text !== undefined) {
    if (row.headers === undefined) parts.push(null);
    else {
      const needle = query.text.toLowerCase();
      const haystack = `${row.subject ?? ""}\n${row.sender ?? ""}\n${row.headers}\n${row.preview ?? ""}`.toLowerCase();
      parts.push(haystack.includes(needle));
    }
  }
  if (query.seen !== undefined) parts.push(row.read === undefined ? null : row.read === query.seen);
  if (query.flagged !== undefined) parts.push(row.flagged === undefined ? null : row.flagged === query.flagged);
  return parts.length === 0 ? true : and3(parts);
}

function fieldsFor(query: SearchQuery, out = new Set<ScanField>()): Set<ScanField> {
  out.add("date");
  if (query.seen !== undefined) out.add("read");
  if (query.flagged !== undefined) out.add("flagged");
  if (query.subject !== undefined || query.text !== undefined) out.add("subject");
  if (query.from !== undefined || query.text !== undefined) out.add("sender");
  for (const part of [...(query.and ?? []), ...(query.or ?? []), ...(query.not ? [query.not] : [])]) fieldsFor(part, out);
  return out;
}

function needsText(query: SearchQuery): boolean {
  if (query.text !== undefined) return true;
  return [...(query.and ?? []), ...(query.or ?? []), ...(query.not ? [query.not] : [])].some(needsText);
}

function mapped(box: Box): MappedFolder {
  return { path: box.path, delimiter: "/", display: box.display, role: box.role, noSelect: false };
}

function flagsOf(read: boolean, flagged: boolean): string[] {
  return [...(read ? ["\\Seen"] : []), ...(flagged ? ["\\Flagged"] : [])];
}

/** `target.push(...items)` without passing items as arguments, which throws past about 120,000 on V8. */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

function key(path: string, id: number): string {
  return `${path}\u0000${id}`;
}

function quoteOf(message: MailMessage): string {
  const when = new Date(message.date);
  const stamp = Number.isNaN(when.getTime()) ? message.date : when.toUTCString();
  const text = (message.plaintextBody ?? stripHtml(message.htmlBody ?? "")).replace(/\r\n/g, "\n").trimEnd();
  const quoted = text.split("\n").map((line) => `> ${line}`).join("\n");
  return `\n\nOn ${stamp}, ${message.sender} wrote:\n${quoted}`;
}

function forwardBlock(message: MailMessage): string {
  const lines = [
    "",
    "---------- Forwarded message ----------",
    `From: ${message.sender}`,
    `Date: ${message.date}`,
    `Subject: ${message.subject}`,
    `To: ${message.toRecipients.join(", ")}`,
  ];
  if (message.ccRecipients.length > 0) lines.push(`Cc: ${message.ccRecipients.join(", ")}`);
  const text = (message.plaintextBody ?? stripHtml(message.htmlBody ?? "")).replace(/\r\n/g, "\n");
  return `${lines.join("\n")}\n\n${text}`;
}

function encodeOffset(offset: number): string {
  return Buffer.from(`o:${offset}`, "utf8").toString("base64url");
}

/**
 * Mail.app on this Mac, through osascript. Folders stand in for labels, as on IMAP, and ids use the IMAP scheme
 * (`m`/`t` plus the Message-ID), so a thread id survives a move. Replies and forwards go out as new messages: Mail's
 * script interface can't fill in a reply's body, so a reply carries the right recipients, a Re: subject and the
 * quoted original, but no In-Reply-To header.
 */
export class AppleMailProvider implements MailProvider {
  readonly kind = "applemail" as const;
  private readonly runner: MailAppRunner;
  private readonly book: DraftBook;
  private readonly now: () => Date;
  private readonly previewRows: number;
  private readonly accounts = new Map<string, AppleMailAccount>();
  private readonly layouts = new Map<string, Layout>();
  /** threadId → subject seen in a list, so opening the thread doesn't have to guess it. */
  /** A thread's subject for the subject search. The root's own subject wins over any reply's. */
  private readonly subjects = new Map<string, { subject: string; root: boolean }>();
  /** Local id → where Mail keeps it. Fills from every list and lets a hash id open in this session. */
  private readonly located = new Map<string, Array<{ path: string; id: number }>>();
  /** Mail message → thread id, from every list, so a later page can leave out threads an earlier page showed. */
  private readonly rowThread = new Map<string, string>();

  constructor(options: AppleMailOptions) {
    this.runner = options.runner;
    this.book = options.drafts ?? new DraftBook();
    this.now = options.now ?? (() => new Date());
    this.previewRows = options.previewRows ?? PREVIEW_ROWS;
  }

  /** Reads Mail's accounts. Disabled accounts and accounts with no address are left out. */
  async refreshAccounts(): Promise<AppleMailAccount[]> {
    const rows = await this.runner.accounts();
    this.accounts.clear();
    for (const row of rows) {
      const emails = lower(row.emails);
      if (!row.enabled || emails.length === 0) continue;
      const id = appleMailAccountId(row.uuid);
      this.accounts.set(id, { id, uuid: row.uuid, name: row.name, email: emails[0] ?? "", emails, label: row.name });
    }
    return [...this.accounts.values()];
  }

  listAccounts(): AccountRecord[] {
    return [...this.accounts.values()].map((account) => ({ id: account.id, email: account.email, label: account.label, kind: "applemail" }));
  }

  async searchPage(accountId: string, query: string, pageSize: number, pageToken: string | undefined, view: SearchView): Promise<ProviderSearchPage> {
    const account = this.account(accountId);
    const layout = await this.layout(account);
    const rows = await this.matchAll(account, layout, query, this.now());
    rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.path.localeCompare(b.path) || b.id - a.id));
    const offset = offsetOf(pageToken);
    const threads = new Map<string, { hit: SearchHit; ids: Set<string> }>();
    // Pages move by message, newest first, so a thread's newest message is on the first page that shows it. Its older
    // messages further down belong to that page, not to a new row. Rows read on earlier pages say which threads those were.
    const shown = new Set<string>();
    for (const row of rows.slice(0, offset)) {
      const thread = this.rowThread.get(key(row.path, row.id));
      if (thread) shown.add(thread);
    }
    let cursor = offset;
    let previewed = 0;
    outer: while (cursor < rows.length && threads.size < pageSize) {
      const chunk = rows.slice(cursor, cursor + PAGE_CHUNK);
      const withText = view === "summary" ? chunk.slice(0, Math.max(0, this.previewRows - previewed)) : [];
      previewed += withText.length;
      const peeks = await this.peekMany(account, chunk.slice(withText.length), 0);
      if (withText.length > 0) for (const [k, v] of await this.peekMany(account, withText, PREVIEW_CHARS)) peeks.set(k, v);
      for (const row of chunk) {
        const peek = peeks.get(key(row.path, row.id));
        if (!peek) {
          cursor += 1;
          continue;
        }
        const box = layout.boxes.find((item) => item.path === row.path);
        if (!box) {
          cursor += 1;
          continue;
        }
        const { message } = await this.summarize(account, box, peek);
        this.noteRow(row, message.threadId);
        if (shown.has(message.threadId)) {
          cursor += 1;
          continue;
        }
        const existing = threads.get(message.threadId);
        if (!existing && threads.size >= pageSize) break outer;
        cursor += 1;
        if (existing) {
          if (!existing.ids.has(message.id)) {
            existing.ids.add(message.id);
            existing.hit.messageCount += 1;
          }
          continue;
        }
        threads.set(message.threadId, {
          ids: new Set([message.id]),
          hit: { id: message.threadId, snippet: message.snippet, messageCount: 1, viewUrl: message.viewUrl, historyId: null, newest: message },
        });
      }
    }
    return {
      hits: [...threads.values()].map((item) => item.hit),
      nextPageToken: cursor < rows.length ? encodeOffset(cursor) : null,
      resultCountEstimate: rows.length,
    };
  }

  async listThreadMeta(): Promise<MailThread[]> {
    return [];
  }

  async getThread(accountId: string, wanted: string): Promise<MailThread | null> {
    const account = this.account(accountId);
    const threadId = scopedId(account.id, wanted);
    const copies = await this.threadCopies(account, threadId);
    if (copies.length === 0) return null;
    const byMessage = new Map<string, Copy[]>();
    for (const copy of copies) {
      const list = byMessage.get(copy.message.id) ?? [];
      list.push(copy);
      byMessage.set(copy.message.id, list);
    }
    const messages = await this.fullMessages(account, [...byMessage.values()]);
    if (messages.length === 0) return null;
    messages.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    messages.forEach((message, index) => { message.position = index; });
    const newest = messages[messages.length - 1] as MailMessage;
    return { id: threadId, snippet: newest.snippet, messageCount: messages.length, viewUrl: newest.viewUrl, historyId: null, messages };
  }

  async getMessageRaw(accountId: string, wanted: string): Promise<{ id: string; raw: string } | null> {
    const account = this.account(accountId);
    const messageId = scopedId(account.id, wanted);
    const copies = await this.messageCopies(account, messageId);
    const first = copies[0];
    if (!first) return null;
    const [row] = await this.readSources(account, [{ path: first.box.path, id: first.id }]);
    if (!row?.source) return null;
    return { id: messageId, raw: Buffer.from(row.source, "utf8").toString("base64url") };
  }

  async listLabels(accountId: string): Promise<LabelRecord[]> {
    const layout = await this.layout(this.account(accountId));
    const users = layout.boxes
      .filter((box) => !box.role && box.display !== "INBOX")
      .map((box) => userLabel(box.display))
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...systemLabels(), ...users];
  }

  async listDraftMeta(accountId: string): Promise<DraftRecord[]> {
    const account = this.account(accountId);
    const box = (await this.layout(account)).boxes.find((item) => item.role === "DRAFT");
    if (!box) return [];
    const [scan] = await this.runner.scan(account.uuid, [box.path], ["date"]);
    const ids = scan?.ids ?? [];
    const head = ids.slice(0, this.previewRows);
    const peeks = head.length > 0 ? await this.runner.peek(account.uuid, [{ path: box.path, ids: head }], PREVIEW_CHARS) : [];
    for (let i = head.length; i < ids.length; i += PEEK_CHUNK) {
      peeks.push(...await this.runner.peek(account.uuid, [{ path: box.path, ids: ids.slice(i, i + PEEK_CHUNK) }], 0));
    }
    const out: DraftRecord[] = [];
    for (const peek of peeks) {
      const { message } = await this.summarize(account, box, peek);
      out.push(this.draftRecord(this.book.shownAs(draftKey(peek.id)), message));
    }
    return out;
  }

  async getDraft(accountId: string, draftId: string): Promise<DraftRecord | null> {
    const account = this.account(accountId);
    const found = await this.loadDraft(account, draftId);
    return found ? this.draftRecord(draftId, found.message) : null;
  }

  async listSendAs(accountId: string): Promise<SendAsRecord[]> {
    const account = this.account(accountId);
    return account.emails.map((email, index) => ({ email, signature: "", isDefault: index === 0, isPrimary: index === 0, verified: true }));
  }

  async listFilters(): Promise<FilterRecord[]> {
    return [];
  }

  async createLabel(accountId: string, displayName: string): Promise<LabelRecord> {
    const account = this.account(accountId);
    const path = displayName.split("/").map((part) => part.trim()).filter((part) => part && part !== "." && part !== "..").join("/");
    if (!path || path.toUpperCase() === "INBOX" || HIDDEN.test(path)) throw new ToolError("tool_error", "That folder name can't be used.");
    const layout = await this.layout(account);
    if (!layout.boxes.some((box) => box.path === path)) {
      await this.runner.createMailbox(account.uuid, path);
      this.layouts.delete(account.id);
    }
    return userLabel(path);
  }

  async labelThread(accountId: string, threadId: string, labelIds: string[]): Promise<void> {
    await this.modifyThread(accountId, threadId, labelIds, []);
  }

  async unlabelThread(accountId: string, threadId: string, labelIds: string[]): Promise<void> {
    await this.modifyThread(accountId, threadId, [], labelIds);
  }

  /**
   * Flags change on every copy. A folder removed with nothing added moves that copy to Archive (never to Trash).
   * One folder swapped for another is a move. A pure add copies, except that a message only in Archive moves.
   * Messages that are only in Sent or Drafts keep their folder, so snoozing a thread never files your own mail.
   */
  async modifyThread(accountId: string, threadId: string, add: string[], remove: string[]): Promise<void> {
    const account = this.account(accountId);
    const copies = await this.threadCopies(account, threadId);
    if (copies.length === 0) throw notFound();
    const layout = await this.layout(account);
    const plain = (ids: string[]) => ids.filter((id) => !["UNREAD", "STARRED", "IMPORTANT", "SENT", "DRAFT"].includes(id) && !/^CATEGORY_/i.test(id));
    const read = add.includes("UNREAD") ? false : remove.includes("UNREAD") ? true : undefined;
    const flagged = add.includes("STARRED") ? true : remove.includes("STARRED") ? false : undefined;
    // Folders to add are looked up first and created only once the change is known to be allowed.
    const addBoxes: Box[] = [];
    const toCreate: string[] = [];
    // A name that is one of Mail's own mailboxes (a label "Deleted Messages" is Trash) counts as that mailbox, so
    // trashing is decided before anything is created.
    const named = (id: string) => layout.boxes.find((box) => box.role && box.display === id) ?? null;
    for (const id of plain(add)) {
      const box = await this.boxForLabel(account, id, false).catch(() => named(id));
      if (box) addBoxes.push(box);
      else toCreate.push(id);
    }
    const removeBoxes: Box[] = [];
    for (const id of plain(remove)) {
      const box = await this.boxForLabel(account, id, false).catch(() => null);
      if (box) removeBoxes.push(box);
    }
    const trash = addBoxes.find((box) => box.role === "TRASH");
    const byMessage = new Map<string, Copy[]>();
    for (const copy of copies) {
      const list = byMessage.get(copy.message.id) ?? [];
      list.push(copy);
      byMessage.set(copy.message.id, list);
    }
    // On Gmail every removed copy goes to All Mail. Without one, refuse before changing anything.
    if (layout.gmailStyle && !trash && removeBoxes.length > 0 && !layout.boxes.some((box) => box.role === "ARCHIVE")) {
      const needsAllMail = [...byMessage.values()].some((group) => {
        if (group.every((copy) => copy.box.role === "SENT" || copy.box.role === "DRAFT")) return false;
        const removed = group.filter((copy) => removeBoxes.some((box) => box.path === copy.box.path));
        const targets = addBoxes.filter((box) => !group.some((copy) => copy.box.path === box.path)).length + toCreate.length;
        return removed.some((copy, index) => index > 0 || targets === 0);
      });
      if (needsAllMail) throw new ToolError("tool_error", GMAIL_NO_ALL_MAIL);
    }
    for (const id of toCreate) addBoxes.push(await this.boxForLabel(account, id, true));

    if (read !== undefined || flagged !== undefined) {
      for (const [path, ids] of this.groupIds(copies)) {
        await this.runner.setFlags(account.uuid, path, ids, { ...(read !== undefined ? { read } : {}), ...(flagged !== undefined ? { flagged } : {}) });
      }
    }
    if (addBoxes.length === 0 && removeBoxes.length === 0) return;

    for (const group of byMessage.values()) {
      if (trash) {
        for (const copy of group) if (copy.box.role !== "TRASH") await this.runner.trash(account.uuid, copy.box.path, [copy.id]);
        continue;
      }
      if (group.every((copy) => copy.box.role === "SENT" || copy.box.role === "DRAFT")) continue;
      const removed = group.filter((copy) => removeBoxes.some((box) => box.path === copy.box.path));
      const kept = group.filter((copy) => !removed.includes(copy));
      const targets = addBoxes.filter((box) => !group.some((copy) => copy.box.path === box.path));
      if (removed.length > 0) {
        const [first, ...rest] = removed;
        if (!first) continue;
        // On Gmail through Mail a move into All Mail only drops a label, and deleting would trash the whole message,
        // so every removed copy moves there. Elsewhere a folder holds a real copy: once the message has a place to
        // stay, extra copies go to Trash instead of piling up in Archive.
        const housed = !layout.gmailStyle && (targets.length > 0 || kept.some((copy) => copy.box.role === "ARCHIVE"));
        if (targets.length > 0) {
          for (const target of targets.slice(1)) await this.runner.copy(account.uuid, first.box.path, [first.id], target.path);
          await this.runner.move(account.uuid, first.box.path, [first.id], (targets[0] as Box).path);
        } else if (first.box.role !== "ARCHIVE") {
          if (housed) await this.runner.trash(account.uuid, first.box.path, [first.id]);
          else await this.runner.move(account.uuid, first.box.path, [first.id], (await this.archiveBox(account)).path);
        }
        for (const copy of rest) {
          if (copy.box.role === "ARCHIVE") continue;
          if (!layout.gmailStyle) await this.runner.trash(account.uuid, copy.box.path, [copy.id]);
          else await this.runner.move(account.uuid, copy.box.path, [copy.id], (await this.archiveBox(account)).path);
        }
        continue;
      }
      if (targets.length === 0) continue;
      const source = kept.find((copy) => copy.box.role !== "SENT" && copy.box.role !== "DRAFT") ?? kept[0];
      if (!source) continue;
      const onlyArchived = kept.every((copy) => copy.box.role === "ARCHIVE" || copy.box.role === "SENT" || copy.box.role === "DRAFT");
      if (onlyArchived && source.box.role === "ARCHIVE" && !layout.gmailStyle) {
        for (const target of targets.slice(1)) await this.runner.copy(account.uuid, source.box.path, [source.id], target.path);
        await this.runner.move(account.uuid, source.box.path, [source.id], (targets[0] as Box).path);
      } else {
        for (const target of targets) await this.runner.copy(account.uuid, source.box.path, [source.id], target.path);
      }
    }
  }

  async createDraft(accountId: string, input: OutgoingDraft): Promise<DraftRecord> {
    const account = this.account(accountId);
    this.refuseAttachments(input.attachments);
    const original = input.replyToMessageId ? await this.originalMessage(account, input.replyToMessageId) : null;
    const from = this.fromAddress(account, input.fromEmail, original ? [...original.toRecipients, ...original.ccRecipients] : []);
    const subject = input.subject || (original ? reSubject(original.subject) : "");
    const body = this.bodyOf(input.body, input.htmlBody);
    const saved = await this.runner.compose({ mode: "draft", account: account.uuid, from, subject, body, to: input.to, cc: input.cc, bcc: input.bcc });
    if (!("draftId" in saved) || saved.draftId === null) throw new ToolError("tool_error", NOT_CONFIRMED);
    const id = draftKey(saved.draftId);
    const threadId = original?.threadId ?? input.threadId ?? "";
    this.book.setMeta(id, { ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}), ...(threadId ? { threadId } : {}) });
    return this.newDraftRecord(id, { subject, body, to: input.to, cc: input.cc, bcc: input.bcc, threadId });
  }

  /** Mail can't edit a saved draft, so an update saves a new one and moves the old one to Trash. The id stays. */
  async updateDraft(accountId: string, draftId: string, input: OutgoingDraft): Promise<DraftRecord> {
    const account = this.account(accountId);
    this.refuseAttachments(input.attachments);
    const current = await this.loadDraft(account, draftId);
    if (!current) throw notFound();
    this.refuseDraftFiles(current.message);
    const was = current.message;
    const pick = <T>(present: boolean | undefined, value: T, fallback: T, empty: (v: T) => boolean): T => {
      if (present === true) return value;
      if (present === false) return fallback;
      return empty(value) ? fallback : value;
    };
    const p = input.present;
    const to = pick(p?.to, input.to, was.toRecipients, (v) => v.length === 0);
    const cc = pick(p?.cc, input.cc, was.ccRecipients, (v) => v.length === 0);
    const bcc = pick(p?.bcc, input.bcc, was.bccRecipients, (v) => v.length === 0);
    const subject = pick(p?.subject, input.subject, was.subject, (v) => v === "");
    const bodyGiven = p ? p.body || p.htmlBody : Boolean(input.body || input.htmlBody);
    const body = bodyGiven ? this.bodyOf(input.body, input.htmlBody) : (was.plaintextBody ?? stripHtml(was.htmlBody ?? ""));
    const from = this.fromAddress(account, input.fromEmail, [was.sender]);
    const saved = await this.runner.compose({ mode: "draft", account: account.uuid, from, subject, body, to, cc, bcc });
    if (!("draftId" in saved) || saved.draftId === null) throw new ToolError("tool_error", NOT_CONFIRMED);
    const fresh = draftKey(saved.draftId);
    try {
      // One commit: every id that led to the old draft, the page's own included, now leads to the new one.
      this.book.point(current.resolved, fresh, draftId);
    } catch {
      // Without the alias the page's id would stop working after a restart. Keep the original and drop the new copy.
      const drafts = (await this.layout(account)).boxes.find((item) => item.role === "DRAFT");
      if (drafts) await this.runner.trash(account.uuid, drafts.path, [saved.draftId]).catch(() => undefined);
      throw new ToolError("tool_error", "The bridge couldn't save its draft records, so the draft wasn't changed. Check that the bridge's folder can be written, then try again.");
    }
    await this.runner.trash(account.uuid, current.box.path, [current.mailId]).catch(() => undefined);
    const meta = this.book.meta(fresh);
    return this.newDraftRecord(draftId, { subject, body, to, cc, bcc, threadId: input.threadId ?? meta.threadId ?? "" });
  }

  async deleteDraft(accountId: string, draftId: string): Promise<void> {
    const account = this.account(accountId);
    const current = await this.loadDraft(account, draftId);
    if (!current) throw notFound();
    await this.runner.trash(account.uuid, current.box.path, [current.mailId]);
    this.book.forget(draftId);
  }

  async sendMessage(accountId: string, input: OutgoingDraft): Promise<SentResult> {
    const account = this.account(accountId);
    this.refuseAttachments(input.attachments);
    if (input.draftId) {
      const current = await this.loadDraft(account, input.draftId);
      if (!current) throw notFound();
      this.refuseDraftFiles(current.message);
      const meta = this.book.meta(input.draftId);
      const original = meta.replyToMessageId ? await this.originalMessage(account, meta.replyToMessageId).catch(() => null) : null;
      const was = current.message;
      const body = (was.plaintextBody ?? stripHtml(was.htmlBody ?? "")) + (original ? quoteOf(original) : "");
      await this.runner.compose({ mode: "send", account: account.uuid, from: this.fromAddress(account, input.fromEmail, [was.sender]), subject: was.subject, body, to: was.toRecipients, cc: was.ccRecipients, bcc: was.bccRecipients });
      await this.runner.trash(account.uuid, current.box.path, [current.mailId]).catch(() => undefined);
      this.book.forget(input.draftId);
      return this.sent(original?.threadId ?? meta.threadId ?? "", was.subject, was.toRecipients);
    }
    const original = input.replyToMessageId ? await this.originalMessage(account, input.replyToMessageId) : null;
    const subject = input.subject || (original ? reSubject(original.subject) : "");
    const body = this.bodyOf(input.body, input.htmlBody) + (original ? quoteOf(original) : "");
    await this.runner.compose({ mode: "send", account: account.uuid, from: this.fromAddress(account, input.fromEmail, original ? [...original.toRecipients, ...original.ccRecipients] : []), subject, body, to: input.to, cc: input.cc, bcc: input.bcc });
    return this.sent(original?.threadId ?? input.threadId ?? "", subject, input.to);
  }

  async reply(accountId: string, input: ReplyInput): Promise<SentResult> {
    const account = this.account(accountId);
    this.refuseAttachments(input.attachments);
    const original = await this.originalMessage(account, input.messageId);
    const audience = replyAudience({
      replyAll: input.replyAll,
      sender: original.sender,
      replyTo: original.replyTo,
      to: original.toRecipients,
      cc: original.ccRecipients,
      passedCc: input.cc,
      own: new Set(account.emails),
    });
    if (audience.to.length === 0) throw new ToolError("tool_error", "There's no one to reply to on this message.");
    const subject = reSubject(original.subject);
    const body = this.bodyOf(input.body, input.htmlBody) + quoteOf(original);
    await this.runner.compose({ mode: "send", account: account.uuid, from: this.fromAddress(account, undefined, [...original.toRecipients, ...original.ccRecipients]), subject, body, to: audience.to, cc: audience.cc, bcc: input.bcc });
    return this.sent(original.threadId, subject, audience.to);
  }

  async forward(accountId: string, input: ForwardInput): Promise<SentResult> {
    const account = this.account(accountId);
    const original = await this.originalMessage(account, input.messageId);
    if (original.attachments.some((item) => !item.cid)) throw new ToolError("tool_error", NO_FORWARD_FILES);
    if (input.to.length === 0) throw new ToolError("tool_error", "Add someone to forward this to.");
    const subject = fwdSubject(original.subject);
    await this.runner.compose({ mode: "send", account: account.uuid, from: this.fromAddress(account, undefined, [...original.toRecipients, ...original.ccRecipients]), subject, body: forwardBlock(original), to: input.to, cc: [], bcc: [] });
    return this.sent(original.threadId, subject, input.to);
  }

  async createFilter(_accountId: string, _criteria: FilterCriteria, _action: FilterAction): Promise<FilterRecord> {
    throw new ToolError("tool_error", FILTERS);
  }

  async deleteFilter(): Promise<void> {
    throw new ToolError("tool_error", FILTERS);
  }

  // ---------- helpers ----------

  private account(accountId: string): AppleMailAccount {
    const found = this.accounts.get(accountId);
    if (!found) throw new ToolError("tool_error", "Unknown account.");
    return found;
  }

  private async layout(account: AppleMailAccount): Promise<Layout> {
    const cached = this.layouts.get(account.id);
    if (cached && this.now().getTime() - cached.at < LAYOUT_TTL_MS) return cached;
    const rows: MailAppBox[] = await this.runner.mailboxes(account.uuid);
    const boxes: Box[] = rows
      .filter((row) => row.role !== null || !HIDDEN.test(row.path))
      .map((row) => ({ path: row.path, display: row.role === "INBOX" ? "INBOX" : row.path, role: row.role, count: row.count }));
    const leaf = (box: Box) => (box.path.split("/").pop() ?? "").toLowerCase();
    // Gmail through Mail: deleting a copy trashes the whole message, so the only archive is All Mail, even when the
    // user also has a label called Archive. Without a known All Mail, nothing on this account counts as Archive.
    const gmailStyle =
      rows.some((row) => GMAIL_CONTAINER.test(row.path)) ||
      account.emails.some((email) => GMAIL_ADDRESS.test(email)) ||
      boxes.some((box) => !box.role && leaf(box) === "all mail");
    if (gmailStyle) {
      const named = boxes.filter((box) => !box.role && ALL_MAIL_NAMES.has(leaf(box)));
      const allMail = named.find((box) => GMAIL_CONTAINER.test(box.path)) ?? named[0];
      if (allMail) allMail.role = "ARCHIVE";
    } else {
      for (const name of ARCHIVE_NAMES) {
        const hit = boxes.find((box) => !box.role && leaf(box) === name);
        if (hit) {
          hit.role = "ARCHIVE";
          break;
        }
      }
    }
    const layout = { at: this.now().getTime(), boxes, gmailStyle };
    this.layouts.set(account.id, layout);
    return layout;
  }

  /** Gmail's default: no Trash or Spam unless asked, and Drafts only when asked. */
  private searchable(layout: Layout, query: string): Box[] {
    const wantsBin = /(^|[\s(])in:(trash|spam|anywhere)\b/i.test(query);
    const wantsDrafts = /(^|[\s(])in:(drafts?|anywhere)\b/i.test(query);
    return layout.boxes.filter((box) => {
      if (box.role === "TRASH" || box.role === "SPAM") return wantsBin;
      if (box.role === "DRAFT") return wantsDrafts;
      return true;
    });
  }

  /** One scan for every mailbox the query can touch, then one header read for whatever the scan couldn't decide. */
  private async matchAll(account: AppleMailAccount, layout: Layout, query: string, now: Date): Promise<Row[]> {
    const plans: Array<{ box: Box; q: SearchQuery; post: PostFilter[] }> = [];
    for (const box of this.searchable(layout, query)) {
      const compiled = compileQuery(query, { role: box.role, display: box.display }, now);
      if (compiled.query === "none") continue;
      plans.push({ box, q: compiled.query === "all" ? { all: true } : compiled.query, post: compiled.post });
    }
    if (plans.length === 0) return [];
    const fields = new Set<ScanField>();
    for (const plan of plans) fieldsFor(plan.q, fields);
    const scans = await this.runner.scan(account.uuid, plans.map((plan) => plan.box.path), [...fields]);
    const byPath = new Map(scans.map((scan) => [scan.path, scan]));
    const decided: Row[] = [];
    const pending: Array<{ plan: (typeof plans)[number]; rows: Row[] }> = [];
    for (const plan of plans) {
      const scan = byPath.get(plan.box.path);
      if (!scan) continue;
      const rows: Row[] = scan.ids
        .map((id, index) => ({
          path: plan.box.path,
          id,
          date: scan.date[index] ?? "",
          ...(scan.read ? { read: Boolean(scan.read[index]) } : {}),
          ...(scan.flagged ? { flagged: Boolean(scan.flagged[index]) } : {}),
          ...(scan.subject ? { subject: scan.subject[index] ?? "" } : {}),
          ...(scan.sender ? { sender: scan.sender[index] ?? "" } : {}),
        }))
        .filter((row) => evaluate(plan.q, row) !== false)
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
      if (plan.post.length === 0) {
        // Rows the scan already matched stay whatever their age. Only rows it couldn't decide wait for headers, newest
        // first, up to the cap.
        const open: Row[] = [];
        for (const row of rows) {
          if (evaluate(plan.q, row) === true) decided.push(row);
          else open.push(row);
        }
        if (open.length > 0) pending.push({ plan, rows: open.slice(0, HEADER_CAP) });
        continue;
      }
      pending.push({ plan, rows: rows.slice(0, HEADER_CAP) });
    }
    if (pending.length === 0) return decided;
    const withBody = pending.filter((item) => needsText(item.plan.q)).flatMap((item) => item.rows.slice(0, TEXT_BODY_CAP));
    const bodyKeys = new Set(withBody.map((row) => key(row.path, row.id)));
    const peeks = await this.peekMany(account, pending.flatMap((item) => item.rows).filter((row) => !bodyKeys.has(key(row.path, row.id))), 0);
    for (const [k, v] of await this.peekMany(account, withBody, 4000)) peeks.set(k, v);
    const byFilename: Array<{ plan: (typeof plans)[number]; rows: Row[] }> = [];
    for (const item of pending) {
      let rows = item.rows.filter((row) => {
        const peek = peeks.get(key(row.path, row.id));
        if (!peek) return false;
        row.headers = peek.headers;
        row.read = row.read ?? peek.read;
        row.flagged = row.flagged ?? peek.flagged;
        if (peek.preview !== undefined) row.preview = peek.preview;
        return evaluate(item.plan.q, row) === true;
      });
      for (const filter of item.plan.post) {
        if (filter.kind !== "attachment") continue;
        rows = rows.filter((row) => /multipart\/mixed/i.test(headerValues(row.headers ?? "", "content-type").join(" ")) !== filter.neg);
      }
      if (item.plan.post.some((filter) => filter.kind === "filename")) byFilename.push({ plan: item.plan, rows: rows.slice(0, FILENAME_CAP) });
      else decided.push(...rows);
    }
    if (byFilename.length === 0) return decided;
    const sources = await this.readSources(account, byFilename.flatMap((item) => item.rows.map((row) => ({ path: item.plan.box.path, id: row.id }))), true);
    const text2 = new Map(sources.map((item) => [key(item.path, item.id), item.source === null ? null : item.source.toLowerCase()]));
    for (const item of byFilename) {
      // A message whose source couldn't be read (too big) proves nothing either way, so it is left out.
      let rows = item.rows.filter((row) => typeof text2.get(key(row.path, row.id)) === "string");
      for (const filter of item.plan.post) {
        if (filter.kind !== "filename") continue;
        const pattern = new RegExp(`(file)?name\\*?=\\s*"?[^"\\r\\n;]*${filter.value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
        rows = rows.filter((row) => pattern.test(text2.get(key(row.path, row.id)) as string) !== filter.neg);
      }
      decided.push(...rows);
    }
    return decided;
  }

  /** Headers for many rows in one run. With text, a smaller run each, because every body costs Mail real time. */
  private async peekMany(account: AppleMailAccount, rows: Array<{ path: string; id: number }>, preview: number): Promise<Map<string, MailAppPeek>> {
    const out = new Map<string, MailAppPeek>();
    const chunk = preview > 0 ? PAGE_CHUNK : HEADER_CAP;
    for (let i = 0; i < rows.length; i += chunk) {
      const refs = this.refsOf(rows.slice(i, i + chunk));
      for (const peek of await this.runner.peek(account.uuid, refs, preview)) {
        if (!peek.missing) out.set(key(peek.path, peek.id), peek);
      }
    }
    return out;
  }

  /**
   * Message sources, all in one read when Mail's answer fits. When it doesn't, the run is halved until it does. A
   * single message that still doesn't fit fails, or comes back without a source when `skipTooBig` is set.
   */
  private async readSources(account: AppleMailAccount, rows: Array<{ path: string; id: number }>, skipTooBig = false): Promise<Array<{ path: string; id: number; source: string | null }>> {
    if (rows.length === 0) return [];
    try {
      return await this.runner.source(account.uuid, this.refsOf(rows));
    } catch (error) {
      if (!isTooBig(error)) throw error;
      if (rows.length === 1) {
        if (skipTooBig) return rows.map((row) => ({ path: row.path, id: row.id, source: null }));
        throw new ToolError("tool_error", MESSAGE_TOO_BIG);
      }
      const half = Math.ceil(rows.length / 2);
      const head = await this.readSources(account, rows.slice(0, half), skipTooBig);
      const tail = await this.readSources(account, rows.slice(half), skipTooBig);
      return [...head, ...tail];
    }
  }

  private refsOf(rows: Array<{ path: string; id: number }>): MailAppRefs[] {
    const byPath = new Map<string, number[]>();
    for (const row of rows) {
      const list = byPath.get(row.path) ?? [];
      if (!list.includes(row.id)) list.push(row.id);
      byPath.set(row.path, list);
    }
    return [...byPath].map(([path, ids]) => ({ path, ids }));
  }

  /**
   * Headers only. A message with no Message-ID gets its id from where Mail keeps it (`am:` mailbox and Mail id), the
   * same key in the list and the full read, so two look-alike messages never share an id.
   */
  private async summarize(account: AppleMailAccount, box: Box, peek: MailAppPeek): Promise<{ message: MailMessage; messageIdHeader: string }> {
    const headers = peek.headers.replace(/\s+$/, "");
    const parsed = await parseMime(Buffer.from(`${headers}\r\n\r\n`, "utf8"));
    const labels = labelIdsFor(mapped(box), flagsOf(peek.read, peek.flagged));
    const { message, messageIdHeader } = interpretParsed(account.id, parsed, Buffer.alloc(0), labels, peek.date, `am:${box.path}:${peek.id}`);
    message.id = scopedId(account.id, message.id);
    message.threadId = scopedId(account.id, message.threadId);
    message.raw = null;
    message.plaintextBody = null;
    message.htmlBody = null;
    message.attachments = [];
    message.bodyFetched = false;
    message.snippet = (peek.preview ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
    message.viewUrl = mailUrl(messageIdHeader);
    this.remember(message.id, box.path, peek.id);
    this.remember(message.threadId, box.path, peek.id);
    if (message.subject) {
      const root = rfcFromThreadId(unscopedId(message.threadId));
      this.noteSubject(message.threadId, message.subject, !!root && normalizeMessageId(root) === normalizeMessageId(messageIdHeader));
    }
    return { message, messageIdHeader };
  }

  private remember(localId: string, path: string, id: number): void {
    const list = this.located.get(localId) ?? [];
    if (!list.some((item) => item.path === path && item.id === id)) list.push({ path, id });
    this.located.set(localId, list.slice(-50));
    if (this.located.size > SUBJECT_MEMORY * 4) {
      const first = this.located.keys().next().value;
      if (first !== undefined) this.located.delete(first);
    }
  }

  private noteRow(row: { path: string; id: number }, threadId: string): void {
    this.rowThread.set(key(row.path, row.id), threadId);
    if (this.rowThread.size > SUBJECT_MEMORY * 4) {
      const first = this.rowThread.keys().next().value;
      if (first !== undefined) this.rowThread.delete(first);
    }
  }

  /** A reply's subject only fills a gap; the root's replaces whatever was there, so a rewritten reply can't. */
  private noteSubject(threadId: string, subject: string, root: boolean): void {
    const had = this.subjects.get(threadId);
    if (had && (had.root || !root)) return;
    this.subjects.delete(threadId);
    this.subjects.set(threadId, { subject, root });
    if (this.subjects.size > SUBJECT_MEMORY) {
      const first = this.subjects.keys().next().value;
      if (first !== undefined) this.subjects.delete(first);
    }
  }

  /**
   * Every copy of every message on the thread: the root by Message-ID, then the rest by subject and headers, from the
   * root's date on. Trash and Spam count only for a thread that is nowhere else, so a thread found with in:trash
   * still opens, and archiving a live thread never touches its deleted copies.
   */
  private async threadCopies(account: AppleMailAccount, wanted: string): Promise<Copy[]> {
    const threadId = scopedId(account.id, wanted);
    const layout = await this.layout(account);
    const boxes = layout.boxes;
    const paths = boxes.map((box) => box.path);
    const refs: Array<{ path: string; id: number }> = [...(this.located.get(threadId) ?? [])];
    const root = rfcFromThreadId(unscopedId(threadId));
    const remembered = this.subjects.get(threadId);
    let subject = remembered?.subject ?? "";
    let since: string | undefined;
    if (root) {
      const found = await this.runner.findByMessageId(account.uuid, paths, [root]);
      refs.push(...found);
      const dates = found.map((item) => Date.parse(item.date ?? "")).filter((value) => !Number.isNaN(value));
      if (dates.length > 0) since = new Date(Math.min(...dates) - THREAD_SKEW_MS).toISOString();
      const first = found[0];
      if (first && !remembered?.root) {
        // Search by the root's own subject, decoded (RFC 2047) the way a listed row is. A remembered reply subject
        // ("Projector sale") would miss later replies that kept the original one.
        const peek = (await this.peekMany(account, [first], 0)).get(key(first.path, first.id));
        const box = boxes.find((item) => item.path === first.path);
        if (peek && box) subject = (await this.summarize(account, box, peek)).message.subject || subject;
      }
    }
    const base = baseSubject(subject);
    if (base) {
      // Mail matches the base anywhere, even inside a word ("Hi" finds "This week"). Every candidate that holds it as
      // a whole phrase has its headers read ("Re: Project (updated)" for "Project"), and the thread id check below
      // decides. The rest are read too while they fit in one header run; past that, a short subject would mean
      // thousands of reads per click, so they are left out. A candidate without a subject counts as a phrase match.
      const norm = (value: string) => value.replace(/\s+/g, " ").toLowerCase();
      const phrase = new RegExp(`(?<![\\p{L}\\p{N}])${norm(base).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u");
      const found = await this.runner.findBySubject(account.uuid, paths, base, ALL_CANDIDATES, since);
      const near = found.filter((item) => item.subject !== undefined && !phrase.test(norm(item.subject)));
      const skip = new Set(near.length <= HEADER_CAP ? [] : near);
      const keep = found.filter((item) => !skip.has(item));
      appendAll(refs, keep.map((item) => ({ path: item.path, id: item.id })));
    }
    if (refs.length === 0) return [];
    const unique = [...new Map(refs.map((ref) => [key(ref.path, ref.id), ref])).values()];
    const peeks = await this.peekMany(account, unique, 0);
    const copies: Copy[] = [];
    for (const ref of unique) {
      const peek = peeks.get(key(ref.path, ref.id));
      const box = boxes.find((item) => item.path === ref.path);
      if (!peek || !box) continue;
      const { message, messageIdHeader } = await this.summarize(account, box, peek);
      if (message.threadId !== threadId) continue;
      copies.push({ box, id: ref.id, message, messageIdHeader });
    }
    const binned = (copy: Copy) => copy.box.role === "TRASH" || copy.box.role === "SPAM";
    return copies.some((copy) => !binned(copy)) ? copies.filter((copy) => !binned(copy)) : copies;
  }

  private async messageCopies(account: AppleMailAccount, wanted: string): Promise<Copy[]> {
    const messageId = scopedId(account.id, wanted);
    const cached = this.located.get(messageId) ?? [];
    const rfc = rfcFromMessageId(unscopedId(messageId));
    if (cached.length > 0) {
      const copies = await this.copiesAt(account, messageId, cached);
      // A move since the list loaded leaves the remembered place empty. Look the message up again.
      if (copies.length > 0 || !rfc) return copies;
      this.located.delete(messageId);
    }
    if (!rfc) return [];
    const layout = await this.layout(account);
    return this.copiesAt(account, messageId, await this.runner.findByMessageId(account.uuid, layout.boxes.map((box) => box.path), [rfc]));
  }

  private async copiesAt(account: AppleMailAccount, messageId: string, refs: Array<{ path: string; id: number }>): Promise<Copy[]> {
    const layout = await this.layout(account);
    const unique = [...new Map(refs.map((ref) => [key(ref.path, ref.id), ref])).values()];
    const peeks = await this.peekMany(account, unique, 0);
    const copies: Copy[] = [];
    for (const ref of unique) {
      const peek = peeks.get(key(ref.path, ref.id));
      const box = layout.boxes.find((item) => item.path === ref.path);
      if (!peek || !box) continue;
      const { message, messageIdHeader } = await this.summarize(account, box, peek);
      if (message.id !== messageId) continue;
      copies.push({ box, id: ref.id, message, messageIdHeader });
    }
    copies.sort((a, b) => Number(a.box.role === "TRASH") - Number(b.box.role === "TRASH"));
    return copies;
  }

  /** Messages with bodies, one source read for all of them. Each comes from its first copy; labels are every copy's. */
  private async fullMessages(account: AppleMailAccount, groups: Copy[][]): Promise<MailMessage[]> {
    const firsts = groups.map((group) => group[0]).filter((copy): copy is Copy => Boolean(copy));
    if (firsts.length === 0) return [];
    const sources = await this.readSources(account, firsts.map((copy) => ({ path: copy.box.path, id: copy.id })));
    const byKey = new Map(sources.map((item) => [key(item.path, item.id), item.source]));
    const out: MailMessage[] = [];
    for (const group of groups) {
      const first = group[0];
      const source = first ? byKey.get(key(first.box.path, first.id)) : null;
      if (!first || !source) continue;
      const raw = Buffer.from(source, "utf8");
      const parsed = await parseMime(raw);
      const labels = [...new Set(group.flatMap((copy) => copy.message.labelIds))];
      const { message, messageIdHeader } = interpretParsed(account.id, parsed, raw, labels, first.message.date, `am:${first.box.path}:${first.id}`);
      message.id = scopedId(account.id, message.id);
      message.threadId = scopedId(account.id, message.threadId);
      message.raw = raw.toString("base64url");
      message.viewUrl = mailUrl(messageIdHeader);
      if (!message.plaintextBody && message.htmlBody) message.plaintextBody = stripHtml(message.htmlBody);
      out.push(message);
    }
    return out;
  }

  private async originalMessage(account: AppleMailAccount, messageId: string): Promise<MailMessage> {
    const copies = await this.messageCopies(account, messageId);
    const [full] = await this.fullMessages(account, [copies]);
    if (!full) throw notFound();
    return full;
  }

  private async loadDraft(account: AppleMailAccount, draftId: string): Promise<{ resolved: string; mailId: number; box: Box; message: MailMessage } | null> {
    const resolved = this.book.resolve(draftId);
    const mailId = mailIdOf(resolved);
    if (mailId === null) return null;
    const box = (await this.layout(account)).boxes.find((item) => item.role === "DRAFT");
    if (!box) return null;
    const peeks = await this.runner.peek(account.uuid, [{ path: box.path, ids: [mailId] }], 0);
    const peek = peeks.find((item) => item.id === mailId && !item.missing);
    if (!peek) return null;
    const summary = await this.summarize(account, box, peek);
    const [message] = await this.fullMessages(account, [[{ box, id: mailId, message: summary.message, messageIdHeader: summary.messageIdHeader }]]);
    if (!message) return null;
    return { resolved, mailId, box, message };
  }

  private draftRecord(draftId: string, message: MailMessage): DraftRecord {
    const meta = this.book.meta(draftId);
    return {
      id: draftId,
      messageId: message.id,
      threadId: meta.threadId ?? "",
      subject: message.subject,
      toRecipients: message.toRecipients,
      ccRecipients: message.ccRecipients,
      bccRecipients: message.bccRecipients,
      date: message.date,
      snippet: message.snippet,
      plaintextBody: message.plaintextBody,
      htmlBody: message.htmlBody,
      attachments: message.attachments,
      labelIds: ["DRAFT"],
      raw: message.raw,
      viewUrl: message.viewUrl,
      bodyFetched: message.bodyFetched,
      inReplyTo: "",
      references: "",
    };
  }

  private newDraftRecord(id: string, fields: { subject: string; body: string; to: string[]; cc: string[]; bcc: string[]; threadId: string }): DraftRecord {
    return {
      id,
      messageId: "",
      threadId: fields.threadId,
      subject: fields.subject,
      toRecipients: fields.to,
      ccRecipients: fields.cc,
      bccRecipients: fields.bcc,
      date: this.now().toISOString(),
      snippet: fields.body.replace(/\s+/g, " ").trim().slice(0, 140),
      plaintextBody: fields.body,
      htmlBody: null,
      attachments: [],
      labelIds: ["DRAFT"],
      raw: null,
      viewUrl: "",
      bodyFetched: true,
      inReplyTo: "",
      references: "",
    };
  }

  private sent(threadId: string, subject: string, to: string[]): SentResult {
    const message: MailMessage = {
      id: "",
      threadId,
      position: 0,
      sender: "",
      toRecipients: to,
      ccRecipients: [],
      bccRecipients: [],
      replyTo: [],
      inReplyTo: "",
      references: "",
      subject,
      date: this.now().toISOString(),
      labelIds: ["SENT"],
      snippet: "",
      plaintextBody: null,
      htmlBody: null,
      attachments: [],
      raw: null,
      viewUrl: "",
      bodyFetched: false,
    };
    return { id: "", threadId, labelIds: ["SENT"], message };
  }

  private bodyOf(body: string, htmlBody: string | undefined): string {
    return body || stripHtml(htmlBody ?? "");
  }

  private refuseAttachments(attachments: OutgoingDraft["attachments"]): void {
    if (attachments && attachments.length > 0) throw new ToolError("tool_error", NO_ATTACHMENTS);
  }

  /** A draft rebuilt from here would lose its files, so a draft that has any stays in Mail untouched. */
  private refuseDraftFiles(message: MailMessage): void {
    if (message.attachments.length > 0) throw new ToolError("tool_error", NO_DRAFT_FILES);
  }

  /**
   * Always an address of this account, so Mail never falls back to its default account. A requested address must be
   * one of them. Otherwise the first of `prefer` that belongs to the account (the draft's own From, or the address a
   * message was sent to), then the account's main address.
   */
  private fromAddress(account: AppleMailAccount, fromEmail: string | undefined, prefer: string[] = []): string {
    if (fromEmail) {
      const want = emailOf(fromEmail);
      if (!account.emails.includes(want)) throw new ToolError("tool_error", "Sending as that address is not available for this account.");
      return want;
    }
    for (const value of prefer) {
      const candidate = emailOf(value);
      if (account.emails.includes(candidate)) return candidate;
    }
    return account.email;
  }

  private groupIds(copies: Copy[]): Map<string, number[]> {
    const out = new Map<string, number[]>();
    for (const copy of copies) {
      const list = out.get(copy.box.path) ?? [];
      if (!list.includes(copy.id)) list.push(copy.id);
      out.set(copy.box.path, list);
    }
    return out;
  }

  private async archiveBox(account: AppleMailAccount): Promise<Box> {
    return this.boxForLabel(account, "ARCHIVE", true);
  }

  /** A label id as a mailbox. Archive and a missing user folder are created when `create` is set. */
  private async boxForLabel(account: AppleMailAccount, labelId: string, create: boolean): Promise<Box> {
    const layout = await this.layout(account);
    const roles: FolderRole[] = ["INBOX", "SENT", "DRAFT", "TRASH", "SPAM", "ARCHIVE"];
    if ((roles as string[]).includes(labelId)) {
      const hit = layout.boxes.find((box) => box.role === labelId);
      if (hit) return hit;
      if (labelId === "ARCHIVE" && layout.gmailStyle) throw new ToolError("tool_error", GMAIL_NO_ALL_MAIL);
      if (labelId === "ARCHIVE" && create) {
        await this.runner.createMailbox(account.uuid, "Archive");
        this.layouts.delete(account.id);
        const again = (await this.layout(account)).boxes.find((box) => box.path === "Archive");
        if (again) {
          again.role = "ARCHIVE";
          return again;
        }
      }
      throw new ToolError("tool_error", "Mail has no folder for that here.");
    }
    const want = labelId.toLowerCase();
    const hit = layout.boxes.find((box) => !box.role && (box.display === labelId || box.display.toLowerCase() === want || slugLabel(box.display) === want));
    if (hit) return hit;
    if (!create) throw new ToolError("tool_error", "That folder doesn't exist in Mail.");
    const made = await this.createLabel(account.id, labelId);
    const again = (await this.layout(account)).boxes.find((box) => box.display === made.name);
    if (!again) throw new ToolError("tool_error", "Mail didn't create that folder.");
    return again;
  }
}

/** The normalized Message-ID inside a local message id, for tests and the bridge's own checks. */
export function messageIdHeaderOf(localId: string): string | null {
  const rfc = rfcFromMessageId(unscopedId(localId));
  return rfc ? normalizeMessageId(rfc) : null;
}
