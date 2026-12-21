/**
 * Provider registry. Resolves the active EmailProvider.
 *
 *   1. the org's Resend connection (Settings → Integrations): on Clawnify the
 *      only way the app gets a Resend key
 *   2. RESEND_API_KEY, only when there is no connection: running the app
 *      outside Clawnify, local dev included
 *
 * Returns null when neither is present, so callers surface "no sending backend
 * is configured" rather than failing mid-send. Sending is the only thing a
 * provider does — audiences and contacts live in D1 (see ../contacts.ts), which
 * is what keeps this swappable.
 *
 * To add a provider, implement EmailProvider and add a branch here.
 */
import { connect, type ConnectionsEnv } from "@clawnify/connections";
import type { EmailProvider } from "./types";
import { ResendProvider } from "./resend";

export type { EmailProvider } from "./types";
export type { BatchMessage, BatchOutcome } from "./types";

export async function getEmailProvider(env: ConnectionsEnv): Promise<EmailProvider | null> {
  const resendToken = await connect("resend", env).token();
  if (resendToken) return new ResendProvider(resendToken);

  const own = (env as { RESEND_API_KEY?: string }).RESEND_API_KEY;
  if (typeof own === "string" && own) return new ResendProvider(own);

  return null;
}
