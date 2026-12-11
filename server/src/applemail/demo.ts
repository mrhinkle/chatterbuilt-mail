import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolError } from "../errors.js";
import { FakeMailApp } from "../providers/applemail-fake.js";
import { openAppleMailBridge } from "./bridge.js";

/**
 * The Apple Mail bridge over a made-up Mail.app, for the page suite and demos. Everything here is fictional and
 * nothing calls osascript. POST /call runs one tool ({ tool, input }); GET /state shows the mailboxes and what was
 * composed, so a test can check what a click did. Prints the port on the first line of stdout.
 */
export const DEMO_UUID = "D3E0A11C-1CE0-4000-8000-00000000A11E";

function mail(lines: Record<string, string>, body: string): string {
  return [...Object.entries(lines).map(([k, v]) => `${k}: ${v}`), "", body].join("\r\n");
}

export function demoMailApp(): FakeMailApp {
  const app = new FakeMailApp([{
    uuid: DEMO_UUID,
    name: "iCloud",
    emails: ["alex@icloud.example"],
    enabled: true,
    boxes: [
      { path: "INBOX", role: "INBOX", messages: [] },
      { path: "Sent Messages", role: "SENT", messages: [] },
      { path: "Drafts", role: "DRAFT", messages: [] },
      { path: "Deleted Messages", role: "TRASH", messages: [] },
      { path: "Junk", role: "SPAM", messages: [] },
      { path: "Archive", role: null, messages: [] },
      { path: "Family", role: null, messages: [] },
    ],
  }]);
  app.add("iCloud", "INBOX", mail({
    From: "Morgan Lee <morgan@kilnstudio.example>",
    To: "alex@icloud.example",
    Subject: "Kiln studio open house",
    Date: "Mon, 07 Dec 2026 15:00:00 +0000",
    "Message-ID": "<k1@kilnstudio.example>",
  }, "Hi Alex, the open house is Saturday at 2. Can you bring the glaze samples?"));
  app.add("iCloud", "Sent Messages", mail({
    From: "Alex Rivera <alex@icloud.example>",
    To: "Morgan Lee <morgan@kilnstudio.example>",
    Subject: "Re: Kiln studio open house",
    Date: "Mon, 07 Dec 2026 18:00:00 +0000",
    "Message-ID": "<a1@icloud.example>",
    "In-Reply-To": "<k1@kilnstudio.example>",
    References: "<k1@kilnstudio.example>",
  }, "Yes, I'll bring them."), { read: true });
  app.add("iCloud", "INBOX", mail({
    From: "Morgan Lee <morgan@kilnstudio.example>",
    To: "alex@icloud.example",
    Subject: "Re: Kiln studio open house",
    Date: "Tue, 08 Dec 2026 09:00:00 +0000",
    "Message-ID": "<k2@kilnstudio.example>",
    "In-Reply-To": "<a1@icloud.example>",
    References: "<k1@kilnstudio.example> <a1@icloud.example>",
  }, "Perfect. Doors open at 1:30 if you want to set up early."));
  app.add("iCloud", "INBOX", mail({
    From: "Library Notices <notices@library.example>",
    To: "alex@icloud.example",
    Subject: "Your hold is ready",
    Date: "Wed, 09 Dec 2026 12:00:00 +0000",
    "Message-ID": "<h1@library.example>",
  }, "The book you asked for is at the front desk until Friday."), { read: true });
  app.add("iCloud", "Family", mail({
    From: "Sam Rivera <sam@family.example>",
    To: "alex@icloud.example",
    Subject: "Holiday plans",
    Date: "Thu, 03 Dec 2026 20:00:00 +0000",
    "Message-ID": "<f1@family.example>",
  }, "Are we doing the 24th or the 25th this year?"), { read: true });
  return app;
}

async function main(): Promise<void> {
  const app = demoMailApp();
  const dataDir = mkdtempSync(join(tmpdir(), "cbm-applemail-demo-"));
  const bridge = await openAppleMailBridge({ runner: app, dataDir, logSink: () => {} });
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/state") {
      const boxes: Record<string, Array<{ subject: string; read: boolean; flagged: boolean }>> = {};
      for (const box of app.data[0]?.boxes ?? []) {
        boxes[box.path] = box.messages.map((m) => ({ subject: /\r?\nSubject: ([^\r\n]*)/.exec(`\n${m.raw}`)?.[1] ?? "", read: m.read, flagged: m.flagged }));
      }
      send(200, { boxes, composed: app.composed });
      return;
    }
    if (req.method !== "POST" || req.url !== "/call") {
      send(404, { error: "not_found" });
      return;
    }
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { text += chunk; });
    req.on("end", () => {
      void (async () => {
        try {
          const { tool, input } = JSON.parse(text) as { tool: string; input: unknown };
          send(200, { ok: true, data: await bridge.runtime.registry.call(tool, input) });
        } catch (error) {
          const coded = error instanceof ToolError ? error : new ToolError("tool_error", "The tool failed.");
          send(200, { ok: false, error: { code: coded.code, message: coded.message } });
        }
      })();
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    process.stdout.write(`${typeof address === "object" && address ? address.port : 0}\n`);
  });
  const stop = () => {
    server.close();
    void bridge.close().finally(() => {
      rmSync(dataDir, { recursive: true, force: true });
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && /demo\.(ts|js)$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(`demo bridge failed: ${error instanceof Error ? error.message : "unknown"}\n`);
    process.exit(1);
  });
}
