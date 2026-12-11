import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isIanaZone, type Env } from "../config.js";
import { buildRuntime, type Runtime } from "../http/app.js";
import { AppleMailProvider, DraftBook } from "../providers/applemail.js";
import type { MailAppRunner } from "../providers/applemail-script.js";

export interface BridgeOptions {
  runner: MailAppRunner;
  /** Where the bridge keeps its draft notes and scripts. Nothing here is mail. */
  dataDir: string;
  /** Extra settings, mostly for tests. */
  env?: Env;
  logSink?: (line: string) => void;
}

export interface Bridge {
  runtime: Runtime;
  provider: AppleMailProvider;
  close(): Promise<void>;
}

/** ~/Library/Application Support/Chatterbuilt Mail Bridge on a Mac. */
export function defaultDataDir(): string {
  return join(homedir(), "Library", "Application Support", "Chatterbuilt Mail Bridge");
}

function localZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && isIanaZone(zone) ? zone : "UTC";
}

/**
 * The hosted server's tools, served from this Mac with Mail.app as the only provider. Direct mode with an in-memory
 * store: mail stays in Mail, and the store holds only the account list, the audit log and snooze claims for this run.
 * The secret is random per run because nothing it would seal outlives the process.
 */
export async function openAppleMailBridge(options: BridgeOptions): Promise<Bridge> {
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const provider = new AppleMailProvider({ runner: options.runner, drafts: new DraftBook(join(options.dataDir, "drafts.json")) });
  await provider.refreshAccounts();
  const env: Env = {
    NODE_ENV: "development",
    MAIL_PROVIDER: "imap",
    MAIL_MODE: "direct",
    MAIL_STORE: "pglite",
    OWNER_TIMEZONE: localZone(),
    CBM_SECRET: randomBytes(32).toString("base64url"),
    ...options.env,
  };
  const runtime = await buildRuntime(env, { provider, ...(options.logSink ? { logSink: options.logSink } : {}) });
  const accounts = provider.listAccounts();
  for (const [index, account] of accounts.entries()) {
    await runtime.store.upsertAccount(account, index);
  }
  runtime.logger.info("apple mail bridge ready", { accounts: accounts.length });
  return { runtime, provider, close: () => runtime.close() };
}
