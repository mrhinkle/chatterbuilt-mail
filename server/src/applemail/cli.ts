import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join } from "node:path";
import { osascriptRunner } from "../providers/applemail-script.js";
import { SERVER_VERSION } from "../version.js";
import { defaultDataDir, openAppleMailBridge } from "./bridge.js";

/**
 * Chatterbuilt Mail's Apple Mail bridge, for Claude Desktop on a Mac. Claude Desktop starts it and talks MCP over
 * stdin and stdout, so nothing else may write to stdout: logs go to stderr, and stdout is held back until the
 * transport is connected (a startup message from a dependency would otherwise break the protocol).
 */
async function main(): Promise<void> {
  if (process.platform !== "darwin") {
    process.stderr.write("The Apple Mail bridge runs only on macOS.\n");
    process.exit(1);
  }
  const dataDir = process.env.CBM_BRIDGE_DIR || defaultDataDir();
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
    (process.stderr.write as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
  const bridge = await openAppleMailBridge({
    runner: osascriptRunner(join(dataDir, "scripts")),
    dataDir,
    logSink: (line) => { process.stderr.write(`${line}\n`); },
  });
  process.stdout.write = realWrite;
  const server = new McpServer({ name: "chatterbuilt-apple-mail", version: SERVER_VERSION });
  bridge.runtime.registry.mount(server);
  await server.connect(new StdioServerTransport());
  const stop = async () => {
    await server.close().catch(() => undefined);
    await bridge.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => { void stop(); });
  process.on("SIGINT", () => { void stop(); });
  process.stdin.on("end", () => { void stop(); });
}

main().catch((error: unknown) => {
  process.stderr.write(`Apple Mail bridge failed to start: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exit(1);
});
