# Apple Mail

The Apple Mail bridge puts the accounts you already have in Mail on your Mac (iCloud, plus any IMAP or Exchange account Mail is signed in to) into Chatterbuilt Mail. They sit next to your Gmail accounts in All inboxes. You don't need a server or app passwords, and you don't sign in to anything new.

It is a small program that runs on your Mac. Claude Desktop starts it, and the page talks to it the same way it talks to the hosted Chatterbuilt Mail server. It reads and changes mail by asking Mail through AppleScript. Your mail never leaves the Mac except to Claude, while you're reading it.

## What works

| You do | In Mail |
|---|---|
| Inbox, search, tabs | Mail's mailboxes, newest first. Search runs on your Mac. |
| Open a thread | Messages from every folder, including Sent, matched by Message-ID and References. |
| Archive | Moves the inbox copies to Archive (created if missing). Your sent copies stay in Sent. |
| Move to, Snooze | Folders stand in for labels. A snoozed thread waits in `CB/Snooze/<date>` and comes back unread. |
| Star, mark read | Mail's flag and read status, on every copy. |
| Delete | Moves the thread to Mail's Trash. |
| Drafts | Saved in Mail's Drafts. Updating a draft saves a new one and moves the old one to Trash, and the page keeps the same draft id. |
| Reply, reply all, send, forward | Sent by Mail from that account. |

## What's different from Gmail

- **Replies are new messages.** Mail's scripting can't fill in a reply's body: its `reply` command opens a compose window. Another bridge works around that by pasting through the clipboard with keystrokes, which takes over your screen and can send an empty reply. This one doesn't. A reply goes to the exact people on the message you're answering, with a `Re:` subject and the original quoted underneath. It has no `In-Reply-To` header, so the other person's mail app may show it as a new conversation.
- **No attachments on outgoing mail yet.** The page says so if you add one. Forwarding a message that has files is refused too, so a file is never dropped without telling you. Forward those from Mail.
- **No filters.** **Skip the inbox** and Settings → Filters are hidden for these accounts, the same as for IMAP.
- **Plain text out.** Formatting from the editor is sent as plain text.
- **Slower.** Each request to Mail takes about a second. Mail reads a message's text at about a third of a second each, so only the top 10 rows of a list get a preview line. The rest show none.
- **Search has limits.** Free-text search reads the newest 300 messages per folder (subject, sender, headers and the first part of the body). `filename:` reads the newest 100. Gmail-only operators such as `category:` match nothing.
- **Desktop only.** The bridge answers only in the Claude desktop app on that Mac, with Mail running. In a browser or on your phone, the page leaves Apple Mail out and says why. Your Gmail accounts still work there.
- **Open in Mail.** The link on a message is `message://…`, which opens it in Mail on that Mac.

## Install it

You need a Mac with Mail set up, Node 20 or newer, and the Claude desktop app.

1. Get the code and build it:

   ```bash
   git clone https://github.com/mrhinkle/chatterbuilt-mail.git
   cd chatterbuilt-mail/server
   npm ci && npm run build
   ```

2. Add the bridge to Claude Desktop. Open **Settings → Developer → Edit Config**, and add this under `mcpServers` (use your own path, and the output of `which node`):

   ```json
   "chatterbuilt-apple-mail": {
     "command": "/opt/homebrew/bin/node",
     "args": ["/Users/you/chatterbuilt-mail/server/dist/src/applemail/cli.js"]
   }
   ```

3. Quit and reopen Claude Desktop. The first time the bridge talks to Mail, macOS asks whether it may control Mail. Choose **Allow**. To change that later, open **System Settings → Privacy & Security → Automation**.

4. Ask Claude to add Apple Mail to your copy (`chatterbuilt-mail-setup`). It calls `list_accounts` on the bridge and adds each account you want to `CONFIG.gmail.accounts` with its own server:

   ```js
   { id: "applemail_f4ae755a…", email: "you@icloud.com", label: "iCloud", color: "gray", server: "host:chatterbuilt-apple-mail" }
   ```

   It republishes the page with the bridge declared under `mcp.servers` (see the setup skill's table).

The bridge lists every enabled Mail account. Add only the ones you want. An account that's already in Chatterbuilt Mail through Gmail or Composio is better left there, because Gmail keeps threads and labels natively.

## What it keeps

- Your mail stays in Mail. The bridge runs the hosted server's code in direct mode with an in-memory store: the account list, the audit log (no bodies, subjects or names) and snooze claims, all gone when it stops.
- `~/Library/Application Support/Chatterbuilt Mail Bridge/` holds the two scripts it runs (`mail-*.js`, `compose-*.applescript`) and `drafts.json`. That file maps draft ids to Mail's ids and records which message a draft answers. It holds no mail. Set `CBM_BRIDGE_DIR` to use another folder.
- Logs go to Claude Desktop's MCP log for the server, without mail content.

## Troubleshooting

| You see | Do this |
|---|---|
| "Allow this app to control Mail…" | System Settings → Privacy & Security → Automation: turn on Mail for Claude (or node). |
| "Mail isn't running." | Open Mail and try again. |
| "Apple Mail works only in the Claude desktop app…" | Open the page in the Claude desktop app on the Mac where the bridge is installed. |
| "Mail saved the draft but couldn't confirm which one it is." | Check Drafts in Mail before saving again. The draft is there, but the page couldn't tell which one was new. |
| A reply shows up as a new conversation for them | Expected; see **Replies are new messages** above. |

## For developers

- Code: `server/src/providers/applemail.ts` (search, threads, labels, drafts), `applemail-script.ts` (the JXA and AppleScript it runs, and the osascript runner), `server/src/applemail/` (the stdio entry point and the bridge). The contract is in `server/CONTRACT.md` under **Apple Mail**.
- Tests use `FakeMailApp` (`applemail-fake.ts`), a Mail.app in memory: `npx vitest run src/providers/applemail.test.ts`. The page suite `tests/page/harness_bridge.js` runs the real bridge over `src/applemail/demo.ts` (made-up mail) next to the Composio fake.
- Finding a just-saved draft (compare Drafts before and after, match the subject, count Gmail sync copies once) and the note that Mail's `reply` command always opens a window come from [patrickfreyer/apple-mail-mcp](https://github.com/patrickfreyer/apple-mail-mcp) (MIT). No code is copied from it.
- The scripts were checked read-only against a real Mail (iCloud and IMAP accounts) on macOS 26. Writes (move, copy, flag, trash, new folders, compose) follow the patterns other Mail tools rely on, but each runs on your mail the first time you use it.
