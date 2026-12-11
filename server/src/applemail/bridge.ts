import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isIanaZone, type Env } from "../config.js";
import { buildRuntime, type Runtime } from "../http/app.js";
import { AppleMailProvider, DraftBook } from "../providers/applemail.js";
import type { MailAppRunner } from "../providers/applemail-script.js";
import type { Repo } from "../store/repo.js";

export interface BridgeOptions {
  runner: MailAppRunner;
  /** Where the bridge keeps its draft notes and scripts. Nothing here is mail. */
  dataDir: string;
  /** Extra settings, mostly for tests. */
  env?: Env;
  logSink?: (line: string) => void;
  /** Milliseconds now, for tests. */
  now?: () => number;
}

/** Mail's accounts are read again at most this often, so one added or renamed in Mail shows up without a restart. */
const ACCOUNTS_TTL_MS = 60_000;
/** After a failed read (Mail closed, Automation not allowed yet), wait this long before asking Mail again. */
const ACCOUNTS_RETRY_MS = 10_000;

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
  const now = options.now ?? (() => Date.now());
  const provider = new AppleMailProvider({ runner: options.runner, drafts: new DraftBook(join(options.dataDir, "drafts.json")) });
  const env: Env = {
    NODE_ENV: "development",
    MAIL_PROVIDER: "imap",
    MAIL_MODE: "direct",
    MAIL_STORE: "pglite",
    OWNER_TIMEZONE: localZone(),
    CBM_SECRET: randomBytes(32).toString("base64url"),
    ...options.env,
  };
  let checkedAt = Number.NEGATIVE_INFINITY;
  let pending: Promise<void> | null = null;
  let log: (message: string, fields: Record<string, unknown>) => void = () => {};
  const sync = async (store: Repo): Promise<void> => {
    try {
      await provider.refreshAccounts();
      const current = provider.listAccounts();
      for (const [index, account] of current.entries()) await store.upsertAccount(account, index);
      // An account disabled or removed in Mail leaves the list too. A failed read above keeps the list as it was.
      for (const stored of await store.storedAccounts()) {
        if (!current.some((account) => account.id === stored.id)) await store.disconnectAccount(stored.id);
      }
      checkedAt = now();
    } catch (error) {
      checkedAt = now() - ACCOUNTS_TTL_MS + ACCOUNTS_RETRY_MS;
      throw error;
    }
  };
  const ask = (store: Repo): Promise<void> => {
    if (!pending) {
      pending = sync(store).finally(() => { pending = null; });
      // Handled here so a background ask that nobody awaits never crashes the process; callers still see the error.
      pending.catch(() => undefined);
    }
    return pending;
  };
  // Every tool reads the account list through the store, so that is where Mail is asked again. The first ask can wait
  // on macOS's Automation prompt, or find Mail closed: the bridge stays up, and the next call tries again. With no
  // accounts known yet, Mail's own error (such as "Allow this app to control Mail…") is what the caller sees.
  const beforeAccounts = async (store: Repo): Promise<void> => {
    const known = await store.storedAccounts();
    if (known.length > 0 && now() - checkedAt < ACCOUNTS_TTL_MS) return;
    try {
      await ask(store);
    } catch (error) {
      if (known.length === 0) throw error;
      log("apple mail accounts not refreshed", { reason: error instanceof Error ? error.message : "unknown" });
    }
  };
  const runtime = await buildRuntime(env, { provider, beforeAccounts, ...(options.logSink ? { logSink: options.logSink } : {}) });
  log = (message, fields) => runtime.logger.info(message, fields);
  // Start asking Mail now, without waiting: the caller connects its transport at once, so Claude Desktop sees the
  // server answer while macOS may still be asking whether the bridge can control Mail. The first call waits for it.
  void ask(runtime.store).then(
    () => runtime.logger.info("apple mail bridge ready", { accounts: provider.listAccounts().length }),
    (error: unknown) => runtime.logger.info("apple mail bridge started before Mail answered", { reason: error instanceof Error ? error.message : "unknown" }),
  );
  return { runtime, provider, close: () => runtime.close() };
}
