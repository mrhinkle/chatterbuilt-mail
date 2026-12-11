# Chatterbuilt Mail documentation

Start with **[Install with a prompt](install.md)**: paste one prompt into Claude and it sets everything up. To see it first, look at the [screenshots and demo video](demo.md).

## Set up

| Page | What's in it |
|---|---|
| [Install with a prompt](install.md) | Starter prompts for Claude (the full app) and ChatGPT (the triage workflow), and what works where |
| [Getting started](getting-started.md) | Three setup paths: fork and memory, Google Drive or Microsoft storage, or the plugin |
| [Composio](composio.md) | Reach every app through one connector instead of many |
| [Apple Mail](apple-mail.md) | iCloud and the other accounts in Mail on your Mac, through a bridge Claude Desktop runs |
| [Connectors and permissions](connectors.md) | Which connector does what, which were tested, context sources, Route actions, More context, any task app or CRM |
| [Configuration](configuration.md) | Every `CONFIG` setting |
| [Morning run](morning-run.md) | Reply drafts in Gmail before you start, as a scheduled task |

## Use it

Each guide has screenshots (made-up data) and says what the feature reads, writes and sends to the AI.

| Guide | What's in it |
|---|---|
| [Today](today.md) | The start-of-day view: drafts waiting in Gmail, what needs you, your next meeting |
| [Reading and triage](reading-and-triage.md) | The list, tabs and search, Triage, Summarize, Ask your inbox, Formatted view |
| [The context panel](context-panel.md) | The brief from your systems on every thread: why it matters, two examples, how it works, how it compares |
| [More context](more-context.md) | The cited web lookup on a person and their company, only when you press it |
| [Route and next steps](route-and-next-steps.md) | Sending a thread to your task app, Slack, contacts, snooze or a reminder |
| [Replying](replying.md) | Drafts, Draft with switches, open times, 3 options, Pre-draft, the pre-send check, Cc and Bcc |
| [Drafts](drafts.md) | The Drafts tab: every Gmail draft one at a time, a rich-text editor, a review checklist |
| [Voice](voice.md) | Your voice prompt, per-recipient tone, snippets |
| [Following up](following-up.md) | Waiting, Nudge, Snooze, Remind me if no reply |
| [Organizing](organizing.md) | Move, copy, unsubscribe, the sweep, rules, Review and Undo |
| [Tasks and contacts](tasks-and-contacts.md) | Filing tasks, adding contacts from signatures, Clay |
| [Settings and shortcuts](settings-and-shortcuts.md) | Skills, read-only, models, the command palette, every keyboard shortcut |
| [Phone](phone.md) | The tab bar, the thumb-reach action bar, bottom sheets |

## Reference

| Page | What's in it |
|---|---|
| [Features](features.md) | Every feature on one page, what each one touches, and why the layout is the way it is |
| [Self-improving](self-improving.md) | How it learns from your edits, and how lessons become permanent |
| [Safety and privacy](safety-and-privacy.md) | What needs a click, what goes where, read-only mode |
| [Troubleshooting](troubleshooting.md) | Common messages and what to do |
| [Screenshots and demo video](demo.md) | Every screen on desktop and phone, the video, and how to record your own |
| [Why Chatterbuilt Mail](why.md) | What people want from AI email and don't get, and how this answers it |

## The skills

| Skill | Use it to |
|---|---|
| `chatterbuilt-mail-setup` | Build, publish or change your copy |
| `chatterbuilt-mail-improve` | Make what the app learned permanent |
| `chatterbuilt-mail-morning` | Run the morning triage (from a scheduled task) |
| `email-voice-profile` | Learn your writing voice from sent mail |
| `chatterbuilt-mail-feedback` | Report a bug or share an idea as a GitHub issue, scrubbed of anything private; check on issues you've filed |
| `contact-cleanup` | Complete the address book you already have: how you met, first contact, background and missing job details, from your mail and an enrichment app. Works without the app; changes nothing until you approve. |

Want to contribute or add another email platform? See [CONTRIBUTING.md](../CONTRIBUTING.md). The plan for IMAP and a faster Gmail path, a connector each person deploys for themselves, is in [connector-design.md](connector-design.md).
