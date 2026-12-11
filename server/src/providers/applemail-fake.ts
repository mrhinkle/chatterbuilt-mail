import type {
  ComposeInput,
  ComposeResult,
  MailAppAccount,
  MailAppBox,
  MailAppFound,
  MailAppPeek,
  MailAppRefs,
  MailAppRunner,
  MailAppScan,
  MailRole,
  ScanField,
} from "./applemail-script.js";

/**
 * Mail.app in memory, for tests and demos. It behaves like Mail where the bridge depends on it: lists are newest
 * first, a move or copy gives the message a new id, Trash is a mailbox, and a saved draft lands in Drafts.
 */
export interface FakeMessage {
  id: number;
  raw: string;
  read: boolean;
  flagged: boolean;
  date: string;
}

export interface FakeBox {
  path: string;
  role: MailRole | null;
  messages: FakeMessage[];
}

export interface FakeAccount {
  uuid: string;
  name: string;
  emails: string[];
  enabled: boolean;
  boxes: FakeBox[];
}

function split(raw: string): { headers: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) return { headers: raw, body: "" };
  return { headers: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) };
}

/** Mail shows subjects decoded, so the fake decodes RFC 2047 words too (B and Q, any charset TextDecoder knows). */
function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, "$1")
    .replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_all, charset: string, kind: string, text: string) => {
      const bytes = kind.toLowerCase() === "b"
        ? Buffer.from(text, "base64")
        : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");
      return new TextDecoder(charset).decode(bytes);
    });
}

function header(raw: string, name: string): string {
  const { headers } = split(raw);
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).toLowerCase() === name.toLowerCase()) return line.slice(colon + 1).trim();
  }
  return "";
}

export class FakeMailApp implements MailAppRunner {
  readonly calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  readonly composed: ComposeInput[] = [];
  /** Set to make the next compose fail to confirm its draft, the way Mail can. */
  unconfirmedDraft = false;
  private next = 1000;
  private sentCount = 0;

  constructor(readonly data: FakeAccount[]) {
    for (const account of data) for (const box of account.boxes) for (const message of box.messages) this.next = Math.max(this.next, message.id + 1);
  }

  add(accountName: string, path: string, raw: string, flags: { read?: boolean; flagged?: boolean } = {}): number {
    const box = this.box(accountName, path);
    const id = this.next++;
    box.messages.push({ id, raw, read: flags.read ?? false, flagged: flags.flagged ?? false, date: new Date(header(raw, "date")).toISOString() });
    return id;
  }

  box(accountName: string, path: string): FakeBox {
    const box = this.account(accountName).boxes.find((item) => item.path === path);
    if (!box) throw Object.assign(new Error("no such mailbox"), { code: -404 });
    return box;
  }

  where(accountName: string, messageIdHeader: string): Array<{ path: string; message: FakeMessage }> {
    const out: Array<{ path: string; message: FakeMessage }> = [];
    for (const box of this.account(accountName).boxes) {
      for (const message of box.messages) {
        if (header(message.raw, "message-id").replace(/^<|>$/g, "").toLowerCase() === messageIdHeader.toLowerCase()) out.push({ path: box.path, message });
      }
    }
    return out;
  }

  /** The runner is called with Mail's UUID, as the real one is. Tests' own helpers may use the name. */
  private account(uuidOrName: string): FakeAccount {
    const found = this.data.find((item) => item.uuid === uuidOrName) ?? this.data.find((item) => item.name === uuidOrName);
    if (!found) throw new Error("no such account");
    return found;
  }

  private note(op: string, args: Record<string, unknown>): void {
    this.calls.push({ op, args });
  }

  private sorted(box: FakeBox): FakeMessage[] {
    return [...box.messages].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
  }

  async accounts(): Promise<MailAppAccount[]> {
    this.note("accounts", {});
    return this.data.map((item) => ({ uuid: item.uuid, name: item.name, enabled: item.enabled, emails: item.emails, fullName: "" }));
  }

  async mailboxes(account: string): Promise<MailAppBox[]> {
    this.note("mailboxes", { account });
    return this.account(account).boxes.map((box) => ({ path: box.path, count: box.messages.length, role: box.role }));
  }

  async scan(account: string, paths: string[], fields: ScanField[]): Promise<MailAppScan[]> {
    this.note("scan", { account, paths, fields });
    const out: MailAppScan[] = [];
    for (const path of paths) {
      const box = this.account(account).boxes.find((item) => item.path === path);
      if (!box) continue;
      const list = this.sorted(box);
      const row: MailAppScan = { path, ids: list.map((m) => m.id), date: list.map((m) => m.date) };
      if (fields.includes("read")) row.read = list.map((m) => m.read);
      if (fields.includes("flagged")) row.flagged = list.map((m) => m.flagged);
      if (fields.includes("subject")) row.subject = list.map((m) => decodeWords(header(m.raw, "subject")));
      if (fields.includes("sender")) row.sender = list.map((m) => header(m.raw, "from"));
      out.push(row);
    }
    return out;
  }

  async peek(account: string, refs: MailAppRefs[], preview: number): Promise<MailAppPeek[]> {
    this.note("peek", { account, refs, preview });
    const out: MailAppPeek[] = [];
    for (const ref of refs) {
      const box = this.account(account).boxes.find((item) => item.path === ref.path);
      if (!box) continue;
      for (const m of box.messages.filter((item) => ref.ids.includes(item.id))) {
        const parts = split(m.raw);
        out.push({ path: ref.path, id: m.id, headers: parts.headers, read: m.read, flagged: m.flagged, date: m.date, ...(preview > 0 ? { preview: parts.body.slice(0, preview) } : {}) });
      }
    }
    return out;
  }

  async source(account: string, refs: MailAppRefs[]): Promise<Array<{ path: string; id: number; source: string | null }>> {
    this.note("source", { account, refs });
    const out: Array<{ path: string; id: number; source: string | null }> = [];
    for (const ref of refs) {
      const box = this.account(account).boxes.find((item) => item.path === ref.path);
      if (!box) continue;
      for (const m of box.messages.filter((item) => ref.ids.includes(item.id))) out.push({ path: ref.path, id: m.id, source: m.raw });
    }
    return out;
  }

  async findByMessageId(account: string, paths: string[], mids: string[]): Promise<MailAppFound[]> {
    this.note("findMid", { account, paths, mids });
    const out: MailAppFound[] = [];
    for (const path of paths) {
      const box = this.account(account).boxes.find((item) => item.path === path);
      if (!box) continue;
      for (const m of box.messages) {
        const mid = header(m.raw, "message-id").replace(/^<|>$/g, "").toLowerCase();
        if (mids.includes(mid)) out.push({ path, id: m.id, date: m.date });
      }
    }
    return out;
  }

  async findBySubject(account: string, paths: string[], subject: string, limit: number, since?: string): Promise<MailAppFound[]> {
    this.note("findSubject", { account, paths, subject, limit, ...(since ? { since } : {}) });
    const out: MailAppFound[] = [];
    for (const path of paths) {
      const box = this.account(account).boxes.find((item) => item.path === path);
      if (!box) continue;
      this.sorted(box)
        .filter((m) => decodeWords(header(m.raw, "subject")).toLowerCase().includes(subject.toLowerCase()) && (!since || m.date > since))
        .slice(0, limit)
        .forEach((m) => out.push({ path, id: m.id, subject: decodeWords(header(m.raw, "subject")) }));
    }
    return out;
  }

  async setFlags(account: string, path: string, ids: number[], flags: { read?: boolean; flagged?: boolean }): Promise<void> {
    this.note("flags", { account, path, ids, ...flags });
    for (const m of this.box(account, path).messages) {
      if (!ids.includes(m.id)) continue;
      if (flags.read !== undefined) m.read = flags.read;
      if (flags.flagged !== undefined) m.flagged = flags.flagged;
    }
  }

  async move(account: string, path: string, ids: number[], dest: string): Promise<void> {
    this.note("move", { account, path, ids, dest });
    const from = this.box(account, path);
    const to = this.box(account, dest);
    for (const m of from.messages.filter((item) => ids.includes(item.id))) {
      from.messages.splice(from.messages.indexOf(m), 1);
      to.messages.push({ ...m, id: this.next++ });
    }
  }

  async copy(account: string, path: string, ids: number[], dest: string): Promise<void> {
    this.note("copy", { account, path, ids, dest });
    const from = this.box(account, path);
    const to = this.box(account, dest);
    for (const m of from.messages.filter((item) => ids.includes(item.id))) to.messages.push({ ...m, id: this.next++ });
  }

  async trash(account: string, path: string, ids: number[]): Promise<void> {
    this.note("trash", { account, path, ids });
    const bin = this.account(account).boxes.find((box) => box.role === "TRASH");
    const from = this.box(account, path);
    for (const m of from.messages.filter((item) => ids.includes(item.id))) {
      from.messages.splice(from.messages.indexOf(m), 1);
      if (bin && bin !== from) bin.messages.push({ ...m, id: this.next++ });
    }
  }

  async createMailbox(account: string, path: string): Promise<void> {
    this.note("mkdir", { account, path });
    const boxes = this.account(account).boxes;
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i += 1) {
      const sub = parts.slice(0, i).join("/");
      if (!boxes.some((box) => box.path === sub)) boxes.push({ path: sub, role: null, messages: [] });
    }
  }

  async compose(input: ComposeInput): Promise<ComposeResult> {
    this.composed.push(input);
    const role: MailRole = input.mode === "send" ? "SENT" : "DRAFT";
    const box = this.account(input.account).boxes.find((item) => item.role === role);
    const from = input.from || this.account(input.account).emails[0] || "";
    this.sentCount += 1;
    const raw = [
      `From: ${from}`,
      `To: ${input.to.join(", ")}`,
      ...(input.cc.length ? [`Cc: ${input.cc.join(", ")}`] : []),
      // Mail keeps Bcc on a saved draft, and never on the copy it sends.
      ...(input.mode === "draft" && input.bcc.length ? [`Bcc: ${input.bcc.join(", ")}`] : []),
      `Subject: ${input.subject}`,
      `Date: ${new Date(Date.UTC(2026, 11, 10, 12, this.sentCount)).toUTCString()}`,
      `Message-ID: <out-${this.sentCount}@fake.example>`,
      "",
      input.body,
    ].join("\r\n");
    const id = box ? this.add(input.account, box.path, raw, { read: true }) : -1;
    if (input.mode === "send") return { sent: true };
    if (this.unconfirmedDraft) {
      this.unconfirmedDraft = false;
      return { draftId: null, ambiguous: false };
    }
    return { draftId: id, ambiguous: false };
  }
}
