import { Hono } from "hono";
import type { CredentialBinding } from "@clawnify/connections";
import { enqueueJob, verifyDelivery } from "@clawnify/queue";
import { initDB, query, get, run, addColumns } from "./db";
import * as contacts from "./contacts";
import * as crm from "./crm";
import * as importer from "./importer";
import { toCsv } from "../shared/csv";
import { getEmailProvider } from "./providers";
import { generateDraft, generateField, completeText, rewriteBatch } from "./ai";
import { renderEmailHtml } from "./render";
import { SAMPLE_VALUES, fillSubject, type MergeValues } from "../shared/merge";
import { parseScheduleTime, sendVerdict } from "./schedule";
import { domainCheck, dmarcCheck, dohTxt, findDmarc, imagesCheck, sizeCheck, variablesCheck, type ProviderDomain } from "./preflight";
import { sendableStatus, signingDomain } from "../shared/sending-domain";
import * as sending from "./sending";
import * as flows from "./flows";
import * as sunset from "./sunset";
import { applyDeliveryEvent } from "./events";
import * as eventData from "./event-data";
import { exampleValues, TemplateTooLargeError, unusedKeys } from "../shared/variables";
import { parseResendEvent, verifyResendWebhook, RESEND_EVENTS } from "./providers/resend-webhook";
import { WebhookSetupError } from "./providers/types";
import { BUILTIN_TEMPLATES } from "../shared/templates";
import { DEFAULT_DESIGN, cleanTokens, withDefaults, type DesignTokens } from "../shared/design";
import { markdownToBlocks, blocksToMarkdown, blockId, eyebrowBlock, titleBlock, deckBlock, bylineBlock, deriveTitle, mailFromSkeleton } from "../shared/blocks";
import { streamNewsletterChat, type ChatContext } from "./agent";
import { activityText, cleanSlug, cleanSources, recentActivity, searchCommits } from "./sources";
import { OP_INPUTS, OP_NAMES, applyMailOp, designSummary, mailOutline, type OpName } from "../shared/mail-ops";
import { mountDiscovery } from "@clawnify/app";
import type { Block, Check, Mail, Settings, Template } from "../shared/types";

type Env = {
  Bindings: {
    DB: D1Database;
    UPLOADS?: R2Bucket;
    // Injected by Clawnify when the org connects Resend in the dashboard —
    // read via @clawnify/connections. RESEND_API_KEY wins as a BYO fallback.
    CREDENTIALS?: CredentialBinding;
    CLAWNIFY_ORG_ID?: string;
    RESEND_API_KEY?: string;
    // Signing secret for a Resend webhook set up by hand. Wins over the one
    // "Turn on delivery tracking" stores.
    RESEND_WEBHOOK_SECRET?: string;
    OPENROUTER_API_KEY?: string;
    NEWSLETTER_MODEL?: string;
    GITHUB_TOKEN?: string;
    // Set by the platform when this app is installed next to a CRM (bundle
    // install). Absent on a single install; see ./crm.ts.
    CRM_APP_ID?: string;
    CLAWNIFY_TOKEN?: string;
  };
};

const app = new Hono<Env>();

// Surface real error messages instead of Hono's opaque "Internal Server
// Error" so the dashboard toast (and logs) say what actually failed.
app.onError((err, c) => {
  console.error("[api error]", err);
  const message = err instanceof Error ? err.message : String(err);
  return c.json({ error: message }, 500);
});

let seeded = false;
async function ensureSeed() {
  if (seeded) return;
  for (const t of BUILTIN_TEMPLATES) {
    await run(
      `INSERT OR IGNORE INTO templates (slug, name, description, design, skeleton, builtin)
       VALUES (?, ?, ?, ?, ?, 1)`,
      [t.slug, t.name, t.description, JSON.stringify(t.design), JSON.stringify(t.skeleton)],
    );
  }
  await run(`INSERT OR IGNORE INTO settings (id) VALUES (1)`);
  // Additive migrations for DBs created before these columns existed. A
  // failure other than "already exists" leaves `seeded` false so the next
  // request tries again.
  const columnsOk = await addColumns([
    `ALTER TABLE mails ADD COLUMN design_mobile TEXT`,
    `ALTER TABLE mails ADD COLUMN blocks TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE mails ADD COLUMN conversation TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE settings ADD COLUMN logo TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE settings ADD COLUMN senders TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE contacts ADD COLUMN crm_contact_id TEXT`,
    `ALTER TABLE mails ADD COLUMN send_id TEXT`,
    `ALTER TABLE mails ADD COLUMN send_snapshot TEXT`,
    `ALTER TABLE mails ADD COLUMN send_error TEXT`,
    `ALTER TABLE settings ADD COLUMN resend_webhook_id TEXT`,
    `ALTER TABLE settings ADD COLUMN resend_webhook_secret TEXT`,
    `ALTER TABLE contacts ADD COLUMN confirm_sent_at TEXT`,
    `ALTER TABLE contacts ADD COLUMN confirm_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE contacts ADD COLUMN confirm_error TEXT`,
    `ALTER TABLE mails ADD COLUMN preheader TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE settings ADD COLUMN crm_enabled INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE settings ADD COLUMN crm_app_id TEXT`,
    `ALTER TABLE settings ADD COLUMN sources TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE mails ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE settings ADD COLUMN tracking_since TEXT`,
    `ALTER TABLE contacts ADD COLUMN last_engaged_at TEXT`,
    `ALTER TABLE contacts ADD COLUMN unsubscribe_reason TEXT`,
    `ALTER TABLE mails ADD COLUMN segment TEXT`,
    `ALTER TABLE mails ADD COLUMN segment_days INTEGER`,
    `ALTER TABLE mails ADD COLUMN sunset_done_at TEXT`,
    `ALTER TABLE settings ADD COLUMN engagement_backfilled_at TEXT`,
  ]);
  // Idempotent, and outside the try: a mistake here must surface, not be read
  // as "already exists".
  for (const sql of sending.DELIVERIES_DDL) await run(sql);
  // After the CREATE: on an install from before deliveries existed, the table isn't there yet.
  const deliveryColumnsOk = await addColumns([
    `ALTER TABLE deliveries ADD COLUMN first_name TEXT`,
    `ALTER TABLE deliveries ADD COLUMN last_name TEXT`,
  ]);
  for (const sql of flows.FLOWS_DDL) await run(sql);
  const flowColumnsOk = await addColumns(flows.FLOWS_COLUMNS);
  if (flowColumnsOk) for (const sql of flows.FLOWS_INDEXES) await run(sql);
  for (const sql of [
    `CREATE INDEX IF NOT EXISTS idx_mails_sunset ON mails(segment) WHERE sunset_done_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS signup_attempts (ip_hash TEXT NOT NULL, at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_signup_attempts ON signup_attempts(ip_hash, at)`,
    `CREATE INDEX IF NOT EXISTS idx_signup_attempts_at ON signup_attempts(at)`,
  ]) await run(sql);
  await contacts.dropDuplicateDefaultAudiences();
  // After the columns: needs contacts.last_engaged_at and the settings flag.
  // Never fatal: until it succeeds the sunset is refused (blockedReason), and
  // the app keeps working. The next cold start tries again.
  if (columnsOk) {
    try {
      await sunset.backfillEngagement();
    } catch (e) {
      console.error("[sunset backfill]", e);
    }
  }
  seeded = columnsOk && deliveryColumnsOk && flowColumnsOk;
}

// Sunset removals fall due with no job to run them (src/server/sunset.ts), so
// requests do it, at most once a minute per isolate. A send runs it itself.
let sunsetCheckedAt = 0;
app.use("*", async (c, next) => {
  initDB(c.env);
  await ensureSeed();
  if (Date.now() - sunsetCheckedAt > 60_000) {
    sunsetCheckedAt = Date.now();
    try {
      await sunset.finishSunsets();
    } catch (e) {
      console.error("[sunset]", e);
    }
  }
  await next();
});

// ── AI assistant chat (editor left sidebar) ──────────────────────────
// Streams a UI-message response for the editor's `useChat`. The editing tools
// carry no server `execute` — they stream to the browser and mutate the live
// mail there, so every edit lands on the editor's undo stack.
app.post("/api/chat", async (c) => {
  const env = c.env;
  if (!env.OPENROUTER_API_KEY) return c.json({ error: "Connect OPENROUTER_API_KEY to use the assistant." }, 400);
  const body = await c.req.json<{ messages: Parameters<typeof streamNewsletterChat>[0]["messages"]; context?: ChatContext }>();
  // Sources come from Settings and are always included, so this chat and the
  // Clawnify sidebar chat ground on the same things.
  const sources = (await getSettings()).sources;
  const hintsText = activityText(await recentActivity(sources, env.GITHUB_TOKEN));
  const repos = sources.map((s) => s.repo);
  return streamNewsletterChat({
    apiKey: env.OPENROUTER_API_KEY,
    model: env.NEWSLETTER_MODEL,
    messages: body.messages,
    context: body.context,
    hintsText,
    github: repos.length ? { repos, token: env.GITHUB_TOKEN } : undefined,
    readers: {
      list: async () => {
        const rows = await query<{ id: number; title: string; status: string }>("SELECT id, title, status FROM mails ORDER BY updated_at DESC LIMIT 30");
        return rows.map((r) => ({ id: r.id, title: r.title, status: r.status }));
      },
      read: async (id) => {
        const row = await get<{ title: string; blocks: string }>("SELECT title, blocks FROM mails WHERE id = ?", [id]);
        if (!row) return null;
        let blocks: Block[] = [];
        try { blocks = JSON.parse(row.blocks || "[]"); } catch { /* corrupt blocks → empty */ }
        return { title: row.title, markdown: blocksToMarkdown(blocks) };
      },
    },
  });
});

// ── the Clawnify sidebar chat ────────────────────────────────────────
//
// Inside Clawnify the dashboard's chat is this app's assistant; the in-app
// panel renders only outside Clawnify. The sidebar chat works an issue through
// these routes: one read that shows it the way the in-app assistant sees it,
// sources included, and one write that applies the same editing ops
// (src/shared/mail-ops.ts). agent.md points it here.

app.get("/api/sources", async (c) => {
  const s = await getSettings();
  return c.json({ sources: await recentActivity(s.sources, c.env.GITHUB_TOKEN) });
});

app.get("/api/sources/search", async (c) => {
  const repo = cleanSlug(c.req.query("repo") || "");
  const q = (c.req.query("q") || "").trim();
  if (!q) return c.json({ error: "Pass q, the words to look for in commit messages." }, 400);
  const sources = (await getSettings()).sources;
  if (!sources.some((s) => s.repo.toLowerCase() === repo.toLowerCase())) {
    return c.json({ error: `"${repo}" is not one of the sources. Sources: ${sources.map((s) => s.repo).join(", ") || "none (add them in Settings)"}.` }, 400);
  }
  const r = await searchCommits(repo, q, c.env.GITHUB_TOKEN);
  if (!r.ok) return c.json({ error: r.error }, r.badQuery ? 400 : 502);
  return c.json({ repo, query: q, commits: r.commits });
});

/** An outline past this is cut: one read must stay bounded however many HTML blocks an issue has. */
const OUTLINE_CAP = 40_000;
const boundedOutline = (blocks: Block[]) => {
  const o = mailOutline(blocks);
  return o.length > OUTLINE_CAP ? `${o.slice(0, OUTLINE_CAP)}\n…(cut at ${OUTLINE_CAP} characters; GET /api/mails/:id has every block)` : o;
};

app.get("/api/mails/:id/context", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const mail = parseMail(row);
  const s = await getSettings();
  return c.json({
    id,
    subject: mail.title,
    preheader: mail.preheader,
    status: mail.status,
    scheduled_at: mail.scheduled_at,
    automation: await flowOfMail(id),
    design: designSummary(await resolveDesign(mail)),
    outline: boundedOutline(mail.blocks),
    sources: await recentActivity(s.sources, c.env.GITHUB_TOKEN),
    edit: { route: `POST /api/mails/${id}/edit`, body: '{ "ops": [{ "op": "<name>", "input": { ... } }] }', ops: OP_NAMES },
  });
});

// Apply editing ops in order, all or nothing: one that fails saves none, so a
// half-applied request never lands on someone's issue. The write is
// conditional on the copy the ops were applied to: if the editor saved in
// between, apply them again to the newer copy rather than overwrite it.
app.post("/api/mails/:id/edit", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{ ops?: unknown }>().catch(() => ({}) as { ops?: unknown });
  const ops = body.ops;
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 50) {
    return c.json({ error: `Send { "ops": [...] }, 1 to 50 of { "op", "input" }. Ops: ${OP_NAMES.join(", ")}.` }, 400);
  }
  // Validate every op before touching the issue.
  const parsed: { name: OpName; input: Record<string, unknown> }[] = [];
  for (const [i, raw] of ops.entries()) {
    const name = String((raw as { op?: unknown })?.op ?? "");
    const at = `Op ${i + 1} (${name || "missing op"})`;
    if (!Object.hasOwn(OP_INPUTS, name)) return c.json({ error: `${at}: unknown op. Ops: ${OP_NAMES.join(", ")}. Nothing was saved.` }, 400);
    const r = OP_INPUTS[name as OpName].safeParse((raw as { input?: unknown }).input ?? {});
    if (!r.success) {
      return c.json({ error: `${at}: ${r.error.issues.map((x) => `${x.path.join(".") || "input"} ${x.message}`).join("; ")}. Nothing was saved.` }, 400);
    }
    parsed.push({ name: name as OpName, input: r.data as Record<string, unknown> });
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    if (!row) return c.json({ error: "Not found" }, 404);
    let mail = parseMail(row);
    let base = await resolveDesign(mail);
    const patch: Partial<Mail> = {};
    const results: string[] = [];
    for (const [i, op] of parsed.entries()) {
      const r = applyMailOp(mail, op.name, op.input, { base });
      if (!r.ok) return c.json({ error: `Op ${i + 1} (${op.name}): ${r.message} Nothing was saved.` }, 400);
      mail = { ...mail, ...r.patch };
      Object.assign(patch, r.patch);
      if (r.patch.design) base = withDefaults(r.patch.design); // the next design op builds on this one
      results.push(r.message);
    }
    const w = await updateMail(id, patch, Number(row.rev ?? 0));
    if (w === "missing") return c.json({ error: "Not found" }, 404);
    if (w === "conflict") continue;
    const fresh = parseMail(await get<any>("SELECT * FROM mails WHERE id = ?", [id]));
    return c.json({ ok: true, results, subject: fresh.title, outline: boundedOutline(fresh.blocks) });
  }
  return c.json({ error: "The issue kept changing while these edits were applied (someone is editing it). Nothing was saved; try again." }, 409);
});

// The assistant conversation is stored 1:1 with each mail so it reloads with
// the newsletter. Opaque blob of AI-SDK UI messages — only this client reads it.
app.get("/api/mails/:id/conversation", async (c) => {
  const row = await get<{ conversation: string }>("SELECT conversation FROM mails WHERE id = ?", [Number(c.req.param("id"))]);
  let messages: unknown[] = [];
  try { messages = JSON.parse(row?.conversation || "[]"); } catch { /* corrupt → empty */ }
  return c.json({ messages });
});

app.put("/api/mails/:id/conversation", async (c) => {
  const { messages } = await c.req.json<{ messages: unknown[] }>();
  await run("UPDATE mails SET conversation = ? WHERE id = ?", [JSON.stringify(messages || []), Number(c.req.param("id"))]);
  return c.json({ ok: true });
});

// ── helpers ──────────────────────────────────────────────────────────

function envOf(c: any): Record<string, string> {
  return c.env as unknown as Record<string, string>;
}

function parseMail(row: any): Mail {
  let blocks: Block[] = [];
  try {
    blocks = row.blocks ? JSON.parse(row.blocks) : [];
  } catch {
    blocks = [];
  }
  return {
    ...row,
    blocks,
    design: row.design ? JSON.parse(row.design) : null,
    design_mobile: row.design_mobile ? JSON.parse(row.design_mobile) : null,
  };
}

async function getSettings(): Promise<Settings> {
  const row = await get<any>("SELECT * FROM settings WHERE id = 1");
  let senders: Settings["senders"] = [];
  try { senders = JSON.parse(row?.senders || "[]"); } catch { /* corrupt → empty */ }
  return {
    publication_name: row?.publication_name || "My Newsletter",
    logo: row?.logo || "",
    from_name: row?.from_name || "",
    from_email: row?.from_email || "",
    senders,
    default_audience_id: row?.default_audience_id || null,
    footer_text: row?.footer_text || "",
    crm_app_id: (row?.crm_app_id as string | null) ?? null,
    sources: (() => { try { return cleanSources(JSON.parse(row?.sources || "[]")); } catch { return []; } })(),
  };
}

/**
 * Which sibling app is the contacts source: the operator's pick from the app
 * directory, else the CRM_APP_ID env var a bundle install set. Null = none.
 */
async function effectiveCrmAppId(c: any): Promise<string | null> {
  const picked = (await getSettings()).crm_app_id;
  return picked || (c.env as { CRM_APP_ID?: string }).CRM_APP_ID || null;
}

/** The CrmEnv the broker helpers read, with the effective app id resolved in. */
async function crmEnv(c: any): Promise<crm.CrmEnv> {
  return { CRM_APP_ID: (await effectiveCrmAppId(c)) || undefined, CLAWNIFY_TOKEN: (c.env as { CLAWNIFY_TOKEN?: string }).CLAWNIFY_TOKEN };
}

async function templateDesign(slug: string | null): Promise<DesignTokens> {
  if (!slug) return DEFAULT_DESIGN;
  const t = await get<any>("SELECT design FROM templates WHERE slug = ?", [slug]);
  if (!t) return DEFAULT_DESIGN;
  try {
    return withDefaults(JSON.parse(t.design));
  } catch {
    return DEFAULT_DESIGN;
  }
}

function storedTokens(input: unknown): string | null {
  const t = cleanTokens(input);
  return Object.keys(t).length ? JSON.stringify(t) : null;
}

/** Effective tokens: mail override → template → default. */
async function resolveDesign(mail: Mail): Promise<DesignTokens> {
  if (mail.design) return withDefaults(mail.design);
  return templateDesign(mail.template_slug);
}

function fromAddress(s: Settings): string | null {
  if (!s.from_email) return null;
  return s.from_name ? `${s.from_name} <${s.from_email}>` : s.from_email;
}

/**
 * The gate for every CRM read/write: the CRM must be reachable AND the operator
 * must have turned it on in Settings. Reachable-but-off does nothing — a sibling
 * app never activates itself.
 */
async function crmActive(c: any): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(c.env as { CLAWNIFY_TOKEN?: string }).CLAWNIFY_TOKEN) return { ok: false, error: "This app has no Clawnify token, so it can't reach a sibling app." };
  if (!(await effectiveCrmAppId(c))) return { ok: false, error: "No CRM connected. Pick one in Settings → Connected apps." };
  return { ok: true };
}

// ── status ───────────────────────────────────────────────────────────

app.get("/api/status", async (c) => {
  const env = envOf(c);
  const provider = await getEmailProvider(c.env);
  let audiences: any[] = [];
  // Audiences are local now; they exist whether or not a backend is connected.
  audiences = await contacts.listAudiences();

  // Verified sending domains, so Settings can warn *before* someone writes an
  // issue and hits send. The domain is configured once for the whole
  // organisation in the Clawnify dashboard and inherited by every app — this
  // app can report its status but can't set it up.
  let sending_domains: { name: string; status: string }[] = [];
  if (provider) {
    try {
      sending_domains = await provider.listDomains();
    } catch {
      sending_domains = [];
    }
  }

  // Connected when a sibling has been picked (or a bundle set CRM_APP_ID) AND
  // the app can reach siblings. The Connected-apps picker fetches the directory
  // separately (GET /api/connected-apps), so status only reports the result.
  const crmConnected = (await crmActive(c)).ok;
  return c.json({
    resend_connected: !!provider,
    provider: provider?.name ?? null,
    ai_available: !!env.OPENROUTER_API_KEY,
    github_connected: !!env.GITHUB_TOKEN,
    crm_connected: crmConnected,
    tracking: await trackingState(c),
    audiences,
    sending_domains,
  });
});

// Repos the GITHUB_TOKEN can see — lets the chat offer a picker instead of
// making the user type owner/repo. Empty (not an error) when no token is set.
app.get("/api/github/repos", async (c) => {
  const token = c.env.GITHUB_TOKEN;
  if (!token) return c.json({ connected: false, repos: [] });
  const r = await fetch("https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member", {
    headers: { "User-Agent": "open-newsletter", Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
  });
  if (!r.ok) return c.json({ connected: true, repos: [], error: `GitHub ${r.status}` });
  const data = (await r.json()) as Array<{ full_name: string; private: boolean }>;
  return c.json({ connected: true, repos: data.map((d) => ({ full_name: d.full_name, private: d.private })) });
});

// ── settings ─────────────────────────────────────────────────────────

app.get("/api/settings", async (c) => c.json(await getSettings()));

app.put("/api/settings", async (c) => {
  const b = await c.req.json<Partial<Settings>>();
  const cur = await getSettings();
  const next = { ...cur, ...b };
  await run(
    `UPDATE settings SET publication_name = ?, logo = ?, from_name = ?, from_email = ?, senders = ?, default_audience_id = ?, footer_text = ?, crm_app_id = ?, sources = ? WHERE id = 1`,
    [next.publication_name, next.logo, next.from_name, next.from_email, JSON.stringify(next.senders || []), next.default_audience_id, next.footer_text, next.crm_app_id || null, JSON.stringify(cleanSources(next.sources))],
  );
  return c.json(await getSettings());
});

// Verified sending domains + the user's saved senders, for the Senders UI.
app.get("/api/senders", async (c) => {
  const p = await provider(c);
  let domains: { name: string; status: string }[] = [];
  if (p) {
    try { domains = await p.listDomains(); } catch { domains = []; }
  }
  const s = await getSettings();
  return c.json({ domains, senders: s.senders });
});

// ── templates ────────────────────────────────────────────────────────

app.get("/api/templates", async (c) => {
  const rows = await query<any>("SELECT * FROM templates ORDER BY builtin DESC, name ASC");
  return c.json(
    rows.map((r) => ({
      ...r,
      builtin: !!r.builtin,
      design: JSON.parse(r.design),
      skeleton: JSON.parse(r.skeleton),
    })),
  );
});

app.post("/api/templates", async (c) => {
  const b = await c.req.json<Partial<Template> & { from_mail_id?: number }>();
  if (!b.name?.trim()) return c.json({ error: "Name required" }, 400);

  let design = b.design;
  let skeleton = b.skeleton;
  // Save-as from an existing mail: snapshot its design + content.
  if (b.from_mail_id) {
    const row = await get<any>("SELECT * FROM mails WHERE id = ?", [b.from_mail_id]);
    if (row) {
      const mail = parseMail(row);
      design = design || (await resolveDesign(mail));
      // The blocks are the whole mail, masthead included. The mail's masthead
      // columns can be stale (set at creation, never shown), so they stay out.
      skeleton = skeleton || { eyebrow: "", title: "", subtitle: "", byline_name: "", byline_date: "", feature_image: "", blocks: mail.blocks };
    }
  }
  if (!design) return c.json({ error: "design required" }, 400);

  // A slug the caller names is kept as-is: mails refer to templates by slug,
  // and a silently changed one renders those mails with the default look.
  // Only a slug derived from the name gets a suffix, since that collision
  // isn't the caller's choice.
  if (b.slug !== undefined && b.slug !== null && typeof b.slug !== "string") {
    return c.json({ error: "slug must be a string" }, 400);
  }
  const explicit = b.slug?.trim();
  if (explicit !== undefined && explicit !== "" && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(explicit)) {
    return c.json({ error: "slug must be lowercase letters, digits and single hyphens" }, 400);
  }
  const slug = explicit ||
    b.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-" + Math.random().toString(36).slice(2, 6);

  const inserted = await query<{ slug: string }>(
    `INSERT INTO templates (slug, name, description, design, skeleton, builtin) VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT(slug) DO NOTHING RETURNING slug`,
    [slug, b.name.trim(), b.description || "", JSON.stringify(withDefaults(design)), JSON.stringify(skeleton || {})],
  );
  if (inserted.length === 0) return c.json({ error: `A template with the slug "${slug}" already exists.` }, 409);
  const row = await get<any>("SELECT * FROM templates WHERE slug = ?", [slug]);
  return c.json({ ...row, builtin: false, design: JSON.parse(row.design), skeleton: JSON.parse(row.skeleton) }, 201);
});

// The email a template starts, rendered for the library's miniature: the same
// mail "Use template" creates, with merge tags filled for a sample reader.
app.get("/api/templates/:slug/preview", async (c) => {
  const t = await get<any>("SELECT * FROM templates WHERE slug = ?", [c.req.param("slug")]);
  if (!t) return c.json({ error: "Not found" }, 404);
  const s = await getSettings();
  const m = mailFromSkeleton(JSON.parse(t.skeleton), s.publication_name || "");
  const mail = { ...m, id: 0, title: deriveTitle(m.blocks), preheader: "", design: null, design_mobile: null, template_slug: t.slug } as unknown as Mail;
  // Template HTML blocks are author-written, and this is the app's own origin.
  c.header("Content-Security-Policy", "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  c.header("Cache-Control", "no-store");
  return c.html(renderEmailHtml(mail, withDefaults(JSON.parse(t.design)), s, { merge: SAMPLE_VALUES }));
});

app.delete("/api/templates/:slug", async (c) => {
  const slug = c.req.param("slug");
  const t = await get<any>("SELECT builtin FROM templates WHERE slug = ?", [slug]);
  if (!t) return c.json({ error: "Not found" }, 404);
  if (t.builtin) return c.json({ error: "Cannot delete a built-in template" }, 400);
  // A mail with no design of its own shows its template's. Give those mails a
  // copy first, so deleting the template never changes how a mail looks.
  // Mails with their own design already hold a full copy and are left alone.
  await run(
    `UPDATE mails SET design = (SELECT design FROM templates WHERE slug = ?) WHERE template_slug = ? AND design IS NULL`,
    [slug, slug],
  );
  await run("DELETE FROM templates WHERE slug = ?", [slug]);
  return c.json({ ok: true });
});

// ── mails ───────────────────────────────────────────────────────────

// A mail that an automation step sends is that automation's email, not an
// issue: it carries `flow` so the client keeps it out of the issue list and
// off the Send button, and the send and delete routes refuse it. The step's
// config is the only record of the link; nothing is copied onto the mail.
app.get("/api/mails", async (c) => {
  // ?summary=1: one line per issue, newest first, a page at a time. The full
  // list carries every issue's blocks, which no agent should have to read.
  // Ordered by id, which never changes, so pages don't shift while issues are edited.
  if (c.req.query("summary")) {
    const limit = Math.min(Math.max(Math.floor(Number(c.req.query("limit"))) || 30, 1), 100);
    const offset = Math.max(Math.floor(Number(c.req.query("offset"))) || 0, 0);
    const rows = await query<any>(
      "SELECT id, title, status, scheduled_at, sent_at, updated_at FROM mails ORDER BY id DESC LIMIT ? OFFSET ?",
      [limit + 1, offset],
    );
    const owned = await flows.flowEmails();
    return c.json({
      mails: rows.slice(0, limit).map((r) => ({ ...r, flow: owned.get(Number(r.id)) ?? null })),
      next_offset: rows.length > limit ? offset + limit : null,
    });
  }
  const rows = await query<any>("SELECT * FROM mails ORDER BY updated_at DESC");
  const owned = await flows.flowEmails();
  return c.json(rows.map((r) => ({ ...parseMail(r), flow: owned.get(Number(r.id)) ?? null })));
});

app.get("/api/mails/:id", async (c) => {
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [Number(c.req.param("id"))]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const owned = await flows.flowEmails();
  return c.json({ ...parseMail(row), flow: owned.get(Number(row.id)) ?? null });
});

/** The automation that sends this mail, if any. */
async function flowOfMail(id: number): Promise<{ id: string; name: string; trigger_type: flows.TriggerType } | null> {
  return (await flows.flowEmails()).get(id) ?? null;
}

app.post("/api/mails", async (c) => {
  const b = await c.req.json<{ template_slug?: string }>().catch(() => ({}) as any);
  const slug = b.template_slug || "classic-editorial";
  const t = await get<any>("SELECT * FROM templates WHERE slug = ?", [slug]);
  const s = await getSettings();
  const m = mailFromSkeleton(t ? JSON.parse(t.skeleton) : {}, s.publication_name || "");

  // RETURNING, not lastInsertRowid: the app-supervisor storage binding reports no insert id.
  const row = await get<any>(
    `INSERT INTO mails (eyebrow, title, subtitle, byline_name, byline_date, feature_image, blocks, template_slug, audience_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    [m.eyebrow, deriveTitle(m.blocks) || m.title, m.subtitle, m.byline_name, m.byline_date, m.feature_image, JSON.stringify(m.blocks), slug, s.default_audience_id],
  );
  return c.json(parseMail(row), 201);
});

/**
 * Write content fields of one mail: the editor's autosave and the edit route
 * both come through here, so the subject derivation, token cleaning and the
 * send-state rules below hold for every writer.
 *
 * `expectedRev` makes the write conditional: two writers (the editor's
 * autosave and the Clawnify chat) each send a whole block list, so the later
 * one would silently erase the earlier one's change. With it, a write based on
 * an older copy is refused as a conflict, and the writer merges and retries.
 * Read back with RETURNING: the storage binding reports no change counts.
 */
async function updateMail(id: number, b: Partial<Mail>, expectedRev?: number): Promise<"ok" | "missing" | "conflict"> {
  const existing = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!existing) return "missing";
  if (expectedRev !== undefined && Number(existing.rev ?? 0) !== expectedRev) return "conflict";
  const fields: Record<string, unknown> = {
    eyebrow: b.eyebrow ?? existing.eyebrow,
    title: b.title ?? existing.title,
    preheader: b.preheader ?? existing.preheader,
    subtitle: b.subtitle ?? existing.subtitle,
    byline_name: b.byline_name ?? existing.byline_name,
    byline_date: b.byline_date ?? existing.byline_date,
    feature_image: b.feature_image ?? existing.feature_image,
    blocks: b.blocks !== undefined ? JSON.stringify(b.blocks) : existing.blocks,
    // Only usable token values are stored (see cleanTokens); none left means none set.
    design: b.design !== undefined ? storedTokens(b.design) : existing.design,
    design_mobile: b.design_mobile !== undefined ? storedTokens(b.design_mobile) : existing.design_mobile,
    template_slug: b.template_slug ?? existing.template_slug,
    audience_id: b.audience_id !== undefined ? b.audience_id : existing.audience_id,
  };


  // The email subject (and list title) is derived from the blocks, since the
  // title is now just a display-heading block.
  if (b.blocks !== undefined) fields.title = deriveTitle(b.blocks);

  const written = await get<{ rev: number }>(
    // Content only. `status` and `scheduled_at` belong to the send and schedule
    // routes, and a body carrying them is ignored: the editor's undo restores a
    // whole earlier copy of the mail, and writing its status back cancelled a
    // schedule (undo after scheduling) or left an issue reading "scheduled"
    // with no job for that time (undo across a reschedule). Content edits to a
    // scheduled or running send still save; a send delivers its own snapshot.
    // The design columns are only written when this request sets them: a save
    // carrying none must not put back a value read before a template delete
    // copied its design into the mail.
    `UPDATE mails SET eyebrow=?, title=?, preheader=?, subtitle=?, byline_name=?, byline_date=?, feature_image=?, blocks=?,
       design = CASE WHEN ? THEN ? ELSE design END,
       design_mobile = CASE WHEN ? THEN ? ELSE design_mobile END,
       template_slug = CASE WHEN ? THEN ? ELSE template_slug END,
       audience_id=?,
       rev = rev + 1,
       updated_at=datetime('now') WHERE id=? AND (? IS NULL OR rev = ?) RETURNING rev`,
    [
      fields.eyebrow, fields.title, fields.preheader, fields.subtitle, fields.byline_name, fields.byline_date,
      fields.feature_image, fields.blocks,
      b.design !== undefined ? 1 : 0, fields.design,
      b.design_mobile !== undefined ? 1 : 0, fields.design_mobile,
      b.template_slug != null ? 1 : 0, fields.template_slug,
      fields.audience_id, id, expectedRev ?? null, expectedRev ?? null,
    ],
  );
  return written ? "ok" : "conflict";
}

app.put("/api/mails/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const b = await c.req.json<Partial<Mail>>();
  // `rev` is optional: only a writer that keeps a copy (the editor) sends it.
  const expected = Number.isInteger(b.rev) ? (b.rev as number) : undefined;
  const r = await updateMail(id, b, expected);
  if (r === "missing") return c.json({ error: "Not found" }, 404);
  if (r === "conflict") {
    const cur = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    return c.json({ error: "This issue changed since you opened it.", mail: { ...parseMail(cur), flow: await flowOfMail(id) } }, 409);
  }
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  return c.json({ ...parseMail(row), flow: await flowOfMail(id) });
});

app.delete("/api/mails/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await get<{ status: string }>("SELECT status FROM mails WHERE id = ?", [id]);
  if (row?.status === "sending") return c.json({ error: "This issue is still sending." }, 409);
  const flow = await flowOfMail(id);
  if (flow) return c.json({ error: `This email belongs to the automation "${flow.name}". Remove it there.` }, 409);
  await run("DELETE FROM deliveries WHERE mail_id = ?", [id]);
  await run("DELETE FROM mails WHERE id = ?", [id]);
  return c.json({ ok: true });
});

// ── generation ───────────────────────────────────────────────────────

app.post("/api/mails/:id/generate", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const env = envOf(c);
  if (!env.OPENROUTER_API_KEY) return c.json({ error: "AI generation unavailable: connect an OpenRouter API key." }, 400);

  const { prompt, target } = await c.req.json<{
    prompt: string;
    target?: "all" | "title" | "subtitle" | "eyebrow" | "body";
  }>();
  if (!prompt?.trim()) return c.json({ error: "Prompt required" }, 400);
  const s = await getSettings();
  const mail = parseMail(row);
  const bodyMd = blocksToMarkdown(mail.blocks);
  const ctx = { title: mail.title, subtitle: mail.subtitle, eyebrow: mail.eyebrow, body_md: bodyMd };

  try {
    if (!target || target === "all") {
      const draft = await generateDraft(env, {
        prompt: prompt.trim(),
        publication: s.publication_name,
        current: mail.blocks.length ? { title: mail.title, body_md: bodyMd } : null,
      });
      // Rebuild masthead (styled text/heading) + body from the draft.
      const blocks: Block[] = [];
      if (draft.eyebrow) blocks.push(eyebrowBlock(draft.eyebrow));
      blocks.push(titleBlock(draft.title));
      if (draft.subtitle) blocks.push(deckBlock(draft.subtitle));
      blocks.push(...markdownToBlocks(draft.body_md));
      await run(
        `UPDATE mails SET eyebrow=?, title=?, subtitle=?, blocks=?, updated_at=datetime('now') WHERE id=?`,
        [draft.eyebrow || mail.eyebrow, draft.title, draft.subtitle, JSON.stringify(blocks), id],
      );
    } else {
      const value = await generateField(env, { field: target, prompt: prompt.trim(), publication: s.publication_name, context: ctx });
      if (target === "body") {
        await run(`UPDATE mails SET blocks=?, updated_at=datetime('now') WHERE id=?`, [
          JSON.stringify(markdownToBlocks(value)),
          id,
        ]);
      } else {
        await run(`UPDATE mails SET ${target}=?, updated_at=datetime('now') WHERE id=?`, [value, id]);
      }
    }
    const updated = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    return c.json(parseMail(updated));
  } catch (e: any) {
    return c.json({ error: e?.message || "Generation failed" }, 502);
  }
});

// Rewrite a single block with AI (selective generation at block level).
app.post("/api/mails/:id/blocks/:blockId/rewrite", async (c) => {
  const id = Number(c.req.param("id"));
  const blockId = c.req.param("blockId");
  const env = envOf(c);
  if (!env.OPENROUTER_API_KEY) return c.json({ error: "AI generation unavailable: connect an OpenRouter API key." }, 400);
  const { prompt } = await c.req.json<{ prompt: string }>();
  if (!prompt?.trim()) return c.json({ error: "Prompt required" }, 400);

  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const mail = parseMail(row);
  const block = mail.blocks.find((b) => b.id === blockId);
  if (!block) return c.json({ error: "Block not found" }, 404);

  const system =
    "You are an expert newsletter editor. Rewrite the given content per the instruction. Output ONLY the replacement content, no preamble, no quotes, no code fences.";
  const ctx = `Mail title: ${mail.title}\n`;

  try {
    let patched = block;
    if (block.type === "text") {
      const md = await completeText(env, system + " Output Markdown (one or more short paragraphs).", `${ctx}Current:\n${block.md}\n\nInstruction: ${prompt}`);
      patched = { ...block, md };
    } else if (block.type === "heading" || block.type === "quote" || block.type === "button") {
      const text = await completeText(env, system + " Output a single short line of plain text.", `${ctx}Current: ${block.text}\n\nInstruction: ${prompt}`);
      patched = { ...block, text: text.replace(/^["']|["']$/g, "") };
    } else if (block.type === "list") {
      const out = await completeText(env, system + " Output a plain list, one item per line, no bullets or numbers.", `${ctx}Current:\n${block.items.join("\n")}\n\nInstruction: ${prompt}`);
      patched = { ...block, items: out.split("\n").map((s) => s.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean) };
    } else {
      return c.json({ error: `Can't AI-rewrite a ${block.type} block` }, 400);
    }
    const blocks = mail.blocks.map((b) => (b.id === blockId ? patched : b));
    await run(`UPDATE mails SET blocks=?, updated_at=datetime('now') WHERE id=?`, [JSON.stringify(blocks), id]);
    const updated = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    return c.json(parseMail(updated));
  } catch (e: any) {
    return c.json({ error: e?.message || "Rewrite failed" }, 502);
  }
});

// Rewrite several selected blocks at once (multi-select AI), structured per block.
app.post("/api/mails/:id/blocks/rewrite-batch", async (c) => {
  const id = Number(c.req.param("id"));
  const env = envOf(c);
  if (!env.OPENROUTER_API_KEY) return c.json({ error: "AI generation unavailable: connect an OpenRouter API key." }, 400);
  const { ids, prompt } = await c.req.json<{ ids: string[]; prompt: string }>();
  if (!prompt?.trim()) return c.json({ error: "Prompt required" }, 400);
  if (!ids?.length) return c.json({ error: "Select at least one block" }, 400);

  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const mail = parseMail(row);
  const s = await getSettings();

  const sel = mail.blocks.filter((b) => ids.includes(b.id));
  const sections = sel
    .map((b) => {
      if (b.type === "text") return { id: b.id, type: b.type, current: b.md };
      if (b.type === "heading" || b.type === "quote" || b.type === "button") return { id: b.id, type: b.type, current: b.text };
      if (b.type === "list") return { id: b.id, type: b.type, current: b.items.join("\n") };
      return null;
    })
    .filter(Boolean) as { id: string; type: string; current: string }[];
  if (!sections.length) return c.json({ error: "Selected blocks can't be AI-rewritten" }, 400);

  try {
    const out = await rewriteBatch(env, prompt.trim(), sections, s.publication_name);
    const blocks = mail.blocks.map((b) => {
      const v = out[b.id];
      if (v == null) return b;
      if (b.type === "text") return { ...b, md: v };
      if (b.type === "heading" || b.type === "quote" || b.type === "button") return { ...b, text: String(v).replace(/^["']|["']$/g, "") };
      if (b.type === "list") return { ...b, items: String(v).split("\n").map((x) => x.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean) };
      return b;
    });
    await run(`UPDATE mails SET blocks=?, updated_at=datetime('now') WHERE id=?`, [JSON.stringify(blocks), id]);
    const updated = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    return c.json(parseMail(updated));
  } catch (e: any) {
    return c.json({ error: e?.message || "Rewrite failed" }, 502);
  }
});

// ── preview (server-rendered email HTML) ─────────────────────────────

app.get("/api/mails/:id/preview", async (c) => {
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [Number(c.req.param("id"))]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const mail = parseMail(row);
  const design = await resolveDesign(mail);
  const s = await getSettings();
  const opts = { mobile: mail.design_mobile, merge: SAMPLE_VALUES };
  // An event automation's email shows example data where the event's will go.
  const html = (await isEventMail(mail.id))
    ? withExampleData(eventData.prepareMail(mail, design, s, opts), SAMPLE_VALUES).html
    : renderEmailHtml(mail, design, s, opts);
  // HTML blocks are author-written and this is the app's own origin: no script
  // runs here, whatever a block contains.
  c.header("Content-Security-Policy", "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  return c.html(html);
});

// ── deliverability preflight ─────────────────────────────────────────
//
// Advice for the send dialog, from the issue exactly as it would render and
// the sender picked there. See preflight.ts for where each rule comes from.
// Every lookup is best-effort: a check that can't run reports "unknown".

function domainOf(from: string): string {
  return from.slice(from.lastIndexOf("@") + 1).replace(/>$/, "").trim().toLowerCase();
}

app.get("/api/mails/:id/preflight", async (c) => {
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [Number(c.req.param("id"))]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const mail = parseMail(row);
  const s = await getSettings();
  const fromParam = c.req.query("from") || "";
  const from = fromParam.includes("@") ? fromParam : fromAddress(s);
  const checks: Check[] = [];

  let clickTracking = false;
  const fromDomain = from ? domainOf(from) : "";
  if (fromDomain) {
    // DNS runs while Resend answers.
    const dmarc = findDmarc(fromDomain, dohTxt).catch(() => "error" as const);
    const p = await provider(c);
    let domain: ProviderDomain | null = null;
    const unknown = (detail: string): Check => ({ id: "domain", level: "unknown", title: "Sending domain", detail });
    if (!p) checks.push(unknown("No sending backend is connected."));
    else {
      try {
        // The domain the send route will sign with: the closest one that can
        // send, else the closest at all, to say why it can't.
        const all = await p.listDomains();
        domain = signingDomain(fromDomain, all.filter((d) => sendableStatus(d.status))) ?? signingDomain(fromDomain, all);
        const records = domain?.id && p.domainRecords && sendableStatus(domain.status)
          ? await p.domainRecords(domain.id).catch(() => null)
          : null;
        checks.push(domainCheck(fromDomain, domain, records));
      } catch {
        checks.push(unknown("Couldn't reach Resend to check the domain."));
      }
    }
    clickTracking = !!domain?.clickTracking;
    checks.push(dmarcCheck(fromDomain, domain?.name ?? null, await dmarc));
  }

  // One reader's copy, with a real-length unsubscribe link: the size each
  // recipient gets differs only by their name.
  const html = renderEmailHtml(mail, await resolveDesign(mail), s, {
    mobile: mail.design_mobile,
    merge: SAMPLE_VALUES,
    unsubscribeUrl: `${new URL(c.req.url).origin}/api/unsubscribe?c=${crypto.randomUUID()}`,
  });
  checks.push(sizeCheck(html, clickTracking), imagesCheck(html));
  const names = await mailDataNames(mail);
  if (names.length) checks.push(variablesCheck(names, eventData.linkProblems([await sampleTemplate(mail)])));
  return c.json({ from, checks });
});

// ── image uploads (R2) ───────────────────────────────────────────────

app.post("/api/upload", async (c) => {
  const bucket = c.env.UPLOADS;
  if (!bucket) return c.json({ error: "Storage not configured" }, 400);
  const body = await c.req.parseBody();
  const file = body["file"];
  if (!(file instanceof File)) return c.json({ error: "No file" }, 400);
  if (!file.type.startsWith("image/")) return c.json({ error: "Images only" }, 400);

  const ext = (file.name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "");
  const key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await bucket.put(`uploads/${key}`, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
  const origin = new URL(c.req.url).origin;
  return c.json({ url: `${origin}/api/uploads/${key}` });
});

// Public: serve an uploaded image (email clients fetch these directly).
app.get("/api/uploads/:key", async (c) => {
  const bucket = c.env.UPLOADS;
  if (!bucket) return c.notFound();
  const obj = await bucket.get(`uploads/${c.req.param("key")}`);
  if (!obj) return c.notFound();
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
});

// ── audiences (Resend segments) ──────────────────────────────────────

function provider(c: any) {
  return getEmailProvider(c.env);
}

// ── automations wiring ───────────────────────────────────────────────
//
// flows.ts is the engine; this gives it the three things it can't do itself:
// book a wake on the platform queue, send one rendered email, and (below) a
// route the queue calls back to advance an enrollment. Mirrors how sending.ts
// is driven from here.

/** The outside-world dependencies the flow engine needs. */
/** "Name <address>", the display name quoted so a comma or a dot in it can't split the header. */
function formatSender(s: flows.EventSender): string {
  return `"${s.name.replace(/["\\]/g, "")}" <${s.email}>`;
}

const EMAIL_RE = /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:]+$/;

/** An event's `sender`, checked for shape: a name without line breaks or brackets, and real addresses. */
export function parseEventSender(raw: unknown): flows.EventSender | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "sender must be an object: { name, email, reply_to? }.";
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim() : "";
  const email = typeof r.email === "string" ? r.email.trim().toLowerCase() : "";
  const replyTo = typeof r.reply_to === "string" ? r.reply_to.trim().toLowerCase() : undefined;
  if (!name || name.length > 100 || /[\r\n<>]/.test(name)) return "sender.name is a display name of up to 100 characters, without line breaks or angle brackets.";
  if (!EMAIL_RE.test(email) || email.length > 254) return "sender.email must be an email address.";
  if (r.reply_to !== undefined && (!replyTo || !EMAIL_RE.test(replyTo) || replyTo.length > 254)) return "sender.reply_to, when sent, must be an email address.";
  return { name, email, ...(replyTo ? { reply_to: replyTo } : {}) };
}

/**
 * The provider's verified sending domains, read at most once a minute per
 * isolate: an event carrying a sender is checked against them, and a burst of
 * events must not become a burst of provider calls (Resend allows a few a second).
 */
let domainCache: { at: number; names: string[] } | null = null;
async function verifiedDomains(c: any): Promise<string[] | null> {
  if (domainCache && Date.now() - domainCache.at < 60_000) return domainCache.names;
  const p = await provider(c);
  if (!p) return null;
  const names = (await p.listDomains()).filter((d) => d.status === "verified").map((d) => d.name.toLowerCase());
  domainCache = { at: Date.now(), names };
  return names;
}

function flowDeps(c: any): flows.FlowDeps {
  const origin = new URL(c.req.url).origin;
  return {
    scheduleWake: async (enrollmentId, wakeSeq, dueAt) => {
      if (!hasQueue(c)) return false; // no managed queue: the row waits for one
      try {
        await enqueueJob(c.env, {
          targetUrl: `${origin}/api/jobs/flow-step`,
          payload: { enrollment_id: enrollmentId, wake_seq: wakeSeq },
          runAt: dueAt,
          // Per (enrollment, seq): a double-enqueue of the same wake dedupes,
          // and a genuinely new wake (new seq) is a new job.
          idempotencyKey: `flow-wake-${enrollmentId}-${wakeSeq}`,
        });
        return true;
      } catch (e) {
        console.error("[flow] could not schedule wake", e);
        return false;
      }
    },
    send: async ({ mailId, contactId, contact, idempotencyKey, data, sender }) => {
      const p = await provider(c);
      if (!p) return { ok: false, error: "No email provider connected." };
      const row = await get<any>("SELECT * FROM mails WHERE id = ?", [mailId]);
      if (!row) return { ok: false, error: "Flow email no longer exists." };
      // Checked at send, not only at turn-on: an email added to a live flow
      // starts empty, and an emptied one must not go out blank.
      const unready = flowEmailContentIssue(row);
      if (unready) return { ok: false, skip: true, error: `Not ready: ${unready}` };
      const s = await getSettings();
      // The event's sender, when its automation lets the event name one
      // (checked against the verified domains when the event arrived).
      const from = sender ? formatSender(sender) : fromAddress(s);
      if (!from) return { ok: false, error: "No sender configured." };
      const mail = parseMail(row);
      const merge: MergeValues = { first_name: contact.first_name ?? "", last_name: contact.last_name ?? "", email: contact.email };
      // Per-recipient, unguessable (the contact id is a UUID): a shared link
      // would let one click unsubscribe the whole list. Same link the send
      // engine uses (src/server/sending.ts).
      const unsubscribeUrl = `${origin}/api/unsubscribe?c=${contactId}`;
      const design = await resolveDesign(mail);
      let html: string;
      let subject: string;
      if (data) {
        // Started by an event: its data fills the email, all of it, or the
        // email doesn't go (the engine exits this person with the reason).
        // Checked when the event arrived; this catches an email edited since.
        const prepared = eventData.prepareMail(mail, design, s, { merge, unsubscribeUrl });
        const unsafe = eventData.linkProblems([prepared]);
        if (unsafe.length) return { ok: false, exit: "unsafe_link", error: unsafe[0] };
        let filled: eventData.Filled;
        try {
          filled = eventData.fillPrepared(prepared, eventData.dataValues(data, merge), true);
        } catch (e) {
          if (e instanceof TemplateTooLargeError) return { ok: false, exit: "data_too_large", error: e.message };
          throw e;
        }
        const gaps = [...filled.missing.map((m) => `${m} is missing`), ...filled.invalid];
        if (gaps.length) return { ok: false, exit: "missing_data", error: `The event's data doesn't fill this email: ${gaps.join("; ")}.` };
        html = filled.html;
        subject = filled.subject;
      } else {
        html = renderEmailHtml(mail, design, s, { merge, unsubscribeUrl });
        subject = fillSubject(mail.title, merge);
      }
      try {
        const r = await p.sendEmail({
          from,
          to: contact.email,
          subject,
          html,
          idempotencyKey,
          headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
          ...(sender?.reply_to ? { replyTo: sender.reply_to } : {}),
        });
        return { ok: true, id: r.id };
      } catch (e: any) {
        // v1: a transport error skips this one email (logged on the step) and
        // the contact continues the flow. The idempotency key still protects
        // against a duplicate if the send actually landed. A retry-with-backoff
        // of the individual email is a later refinement.
        return { ok: false, error: e?.message || "Send failed" };
      }
    },
  };
}

/** What keeps a flow email's own content from sending, or null when it can. */
function flowEmailContentIssue(row: { title: string; blocks: string }): string | null {
  // Every block save re-derives the subject from the body (deriveTitle), and
  // "Untitled" is what it falls back to when nothing in the body can be one.
  const subject = row.title?.trim();
  if (!subject || subject === "Untitled") return "This email has no subject.";
  let blocks: Block[] = [];
  try { blocks = JSON.parse(row.blocks || "[]"); } catch { /* corrupt → empty */ }
  if (!blocks.length) return "This email is empty. Add some content.";
  return null;
}

/**
 * A mail is sendable in a flow when it has a subject, some body, and a sender.
 * Per-recipient data only reaches an email through an event, so another
 * trigger's email that uses it would go out with the raw tags.
 */
function flowEmailReady(s: Settings, flow: flows.Flow): (mailId: number) => Promise<string | null> {
  return async (mailId: number) => {
    const row = await get<any>("SELECT * FROM mails WHERE id = ?", [mailId]);
    if (!row) return "This email no longer exists.";
    const why = flowEmailContentIssue(row);
    if (why) return why;
    if (!fromAddress(s)) return "Set a sender (from name and email) in Settings before turning this on.";
    const mail = parseMail(row);
    if (flow.trigger_type !== "api_event") {
      const names = await mailDataNames(mail);
      if (names.length) return `This email uses per-recipient data (${names.slice(0, 5).join(", ")}), which only an automation started by an event fills.`;
    }
    // A reader's own value starting a link (eventData.linkProblems).
    const unsafe = eventData.linkProblems([await sampleTemplate(mail)]);
    if (unsafe.length) return unsafe[0];
    return null;
  };
}

// ── per-recipient data (event automations) ───────────────────────────
//
// An automation started by POST /api/events carries data for its one reader,
// and its emails use it: {{values}}, blocks repeated per item, blocks shown
// only when a value is set. The fill itself is src/server/event-data.ts.

/** A mail rendered for the sample reader, ready for the data pass: where its variables are read from. */
async function sampleTemplate(mail: Mail): Promise<eventData.Prepared> {
  return eventData.prepareMail(mail, await resolveDesign(mail), await getSettings(), { merge: SAMPLE_VALUES });
}

/** The per-recipient values a mail uses; none for an ordinary issue. */
async function mailDataNames(mail: Mail): Promise<string[]> {
  return eventData.usedFields([await sampleTemplate(mail)]).fields.map((f) => f.name);
}

/** Every email a flow sends, rendered for the sample reader. */
async function flowTemplates(flowId: string): Promise<eventData.Prepared[]> {
  const out: eventData.Prepared[] = [];
  for (const id of await flows.flowMailIds(flowId)) {
    const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    if (row) out.push(await sampleTemplate(parseMail(row)));
  }
  return out;
}

/** Whether a mail is an email of an event automation (it can read event data). */
async function isEventMail(mailId: number): Promise<boolean> {
  return (await flowOfMail(mailId))?.trigger_type === "api_event";
}

/** A prepared email filled with example data (lenient), for a preview or a test send. */
function withExampleData(p: eventData.Prepared, reader: MergeValues): eventData.Filled {
  const example = exampleValues(eventData.callerFields([p]).fields, {});
  return eventData.fillPrepared(p, eventData.dataValues(example, reader), false);
}

/** Local escape for the subscriber-facing HTML responses below. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );
}

/** Minimal standalone page for the confirm / unsubscribe flows. */
function page(body: string): string {
  return (
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Subscription</title>` +
    `<div style="font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.5rem;color:#111">${body}</div>`
  );
}

// Audiences and contacts are local (D1) rather than provider-hosted, so the
// subscriber list is the publication's own data and the sending provider stays
// swappable. See ./contacts.ts for why consent is an explicit status.

app.get("/api/audiences", async (c) => {
  // Auto-create the first list so a fresh install has somewhere to put people.
  await contacts.defaultAudience();
  return c.json(await contacts.listAudiences());
});

app.post("/api/audiences", async (c) => {
  const b = await c.req.json<{ name?: string; description?: string }>();
  if (!b.name?.trim()) return c.json({ error: "Name required" }, 400);
  return c.json(await contacts.createAudience(b.name.trim(), b.description ?? ""), 201);
});

app.get("/api/audiences/:id/contacts", async (c) => {
  const limit = Number(c.req.query("limit"));
  // Without `limit`: the whole list as an array, as older callers expect.
  if (!limit) return c.json(await contacts.listContacts(c.req.param("id")));
  return c.json(
    await contacts.pageContacts(c.req.param("id"), {
      limit: Math.min(Math.max(1, Math.floor(limit)), 200),
      search: c.req.query("search"),
      status: c.req.query("status"),
      cursor: c.req.query("cursor"),
    }),
  );
});

// ── CSV import and export ────────────────────────────────────────────
// The browser parses and maps the file and posts it in chunks; see
// importer.ts for the consent rules each chunk is held to.
app.post("/api/audiences/:id/import", async (c) => {
  const audienceId = c.req.param("id");
  if (!(await contacts.listAudiences()).some((a) => a.id === audienceId)) return c.json({ error: "Audience not found" }, 404);
  type Body = { rows?: unknown; evidence?: unknown; source?: unknown };
  const b = await c.req.json<Body>().catch(() => ({}) as Body);
  if (!Array.isArray(b.rows) || b.rows.length === 0) return c.json({ error: "No rows" }, 400);
  if (b.rows.length > importer.IMPORT_CHUNK) return c.json({ error: `At most ${importer.IMPORT_CHUNK} rows per request` }, 413);
  const evidence = typeof b.evidence === "string" ? b.evidence.trim().slice(0, 1000) : "";
  const source = typeof b.source === "string" && b.source.trim() ? b.source.trim().slice(0, 200) : "CSV import";
  const { rows, rejected } = importer.cleanRows(b.rows, evidence, source);
  return c.json({ ...(await importer.importChunk(audienceId, rows)), rejected });
});

app.get("/api/audiences/:id/export", async (c) => {
  const audienceId = c.req.param("id");
  const audience = (await contacts.listAudiences()).find((a) => a.id === audienceId);
  if (!audience) return c.json({ error: "Audience not found" }, 404);
  const cols = importer.EXPORT_COLUMNS;
  const enc = new TextEncoder();
  // Streamed a page at a time, read only as fast as the download takes it,
  // so a large list never sits in memory whole.
  let after = "";
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode(toCsv([...cols], [])));
    },
    async pull(ctrl) {
      try {
        const page = await importer.exportPage(audienceId, after, 1000);
        if (!page.length) return ctrl.close();
        const csv = toCsv([], page.map((r) => cols.map((k) => r[k])));
        ctrl.enqueue(enc.encode(csv.slice(csv.indexOf("\r\n") + 2)));
        after = String(page[page.length - 1].id);
      } catch (err) {
        ctrl.error(err);
      }
    },
  });
  const name = `${audience.name.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "") || "audience"}-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  });
});

app.post("/api/audiences/:id/contacts", async (c) => {
  const b = await c.req.json<{
    email: string;
    first_name?: string;
    last_name?: string;
    // Set only when the operator genuinely holds proof this person opted in
    // (e.g. migrating a list that already had consent). Absent, the contact
    // lands `pending` and has to confirm — the safe default.
    consent_evidence?: string;
  }>();
  if (!b.email?.trim()) return c.json({ error: "Email required" }, 400);

  const hasEvidence = !!b.consent_evidence?.trim();
  const contact = await contacts.addContact(
    c.req.param("id"),
    { email: b.email, first_name: b.first_name, last_name: b.last_name },
    {
      source: hasEvidence ? "import" : "manual",
      status: hasEvidence ? "subscribed" : "pending",
      evidence: b.consent_evidence ?? "",
    },
  );
  return c.json(contact, 201);
});

app.delete("/api/audiences/:id/contacts/:contactId", async (c) => {
  await contacts.removeContact(c.req.param("id"), c.req.param("contactId"));
  return c.json({ ok: true });
});

// ── import from the workspace CRM ────────────────────────────────────
//
// Only mounted in spirit: both routes answer 409 unless CRM_APP_ID is set, so
// a single install has no CRM surface at all. The CRM is read live for the
// picker; a contact becomes a subscriber here only with stated consent
// evidence, and keeps the CRM id so an unsubscribe can be noted back there.

// Discover a contacts source among the org's other apps, without a configured
// id. Calls the platform app directory with this app's service token (same
// transport crm.ts uses for the proxy), drops this app itself, and keeps only
// apps that DECLARE they provide contacts (clawnify.json `app.provides`) — so a
// video or dialer app is never offered as a contacts source. Also says which
// sibling is the current pick.
const CONTACTS_CAPABILITY = "contacts";
app.get("/api/connected-apps", async (c) => {
  const token = (c.env as { CLAWNIFY_TOKEN?: string }).CLAWNIFY_TOKEN;
  const crm_app_id = (await getSettings()).crm_app_id;
  if (!token) return c.json({ apps: [], crm_app_id });
  const selfUrl = new URL(c.req.url).origin;
  type Sib = { id: string; slug: string; name: string; icon_glyph: string | null; icon_svg: string | null; framework: string | null; provides?: string[]; url: string };
  let apps: Sib[] = [];
  try {
    const res = await fetch("https://provision.clawnify.com/v1/apps/directory", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const data = (await res.json()) as { apps?: Sib[] };
      apps = (data.apps || []).filter(
        (a) => a.url !== selfUrl && Array.isArray(a.provides) && a.provides.includes(CONTACTS_CAPABILITY),
      );
    }
  } catch {
    /* directory unreachable (no platform / offline) → report none, stay standalone */
  }
  return c.json({ apps, crm_app_id });
});

app.get("/api/crm/contacts", async (c) => {
  const gate = await crmActive(c);
  if (!gate.ok) return c.json({ error: gate.error }, 409);
  const page = Number(c.req.query("page") || "1") || 1;
  const search = c.req.query("search") || undefined;
  const audienceId = c.req.query("audience_id") || "";
  const result = await crm.listCrmContacts(await crmEnv(c), { page, limit: 50, search });

  // Mark what is already in the target audience so the picker can say so.
  const byEmail = audienceId
    ? await contacts.statusesOf(audienceId, result.contacts.map((r) => r.email ?? "").filter((e) => e.trim()))
    : new Map<string, string>();
  const rows = result.contacts
    .filter((r) => !!r.email?.trim())
    .map((r) => ({
      id: r.id,
      first_name: r.first_name,
      last_name: r.last_name,
      email: r.email,
      company_name: r.company_name ?? null,
      title: r.title ?? "",
      in_audience: byEmail.get(r.email.trim().toLowerCase()) ?? null,
    }));
  return c.json({ contacts: rows, total: result.total, page: result.page, limit: result.limit });
});

app.post("/api/audiences/:id/import-crm", async (c) => {
  const gate = await crmActive(c);
  if (!gate.ok) return c.json({ error: gate.error }, 409);
  type ImportBody = { contact_ids?: unknown; consent_evidence?: unknown };
  const b = await c.req.json<ImportBody>().catch(() => ({}) as ImportBody);
  const ids = crm.pickIds(b.contact_ids);
  if (!ids) return c.json({ error: `Pick between 1 and ${crm.MAX_IMPORT} contacts` }, 400);
  const evidence = crm.validateEvidence(b.consent_evidence);
  if (!evidence) {
    return c.json(
      { error: "Say how these people agreed to receive this newsletter (at least a short sentence). Without it they stay in the CRM only." },
      400,
    );
  }

  const audienceId = c.req.param("id");
  const audience = (await contacts.listAudiences()).find((a) => a.id === audienceId);
  if (!audience) return c.json({ error: "Audience not found" }, 404);

  const cenv = await crmEnv(c);
  const imported: contacts.Contact[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const id of ids) {
    const row = await crm.getCrmContact(cenv, id);
    if (!row || !row.email?.trim()) {
      skipped.push({ id, reason: row ? "no email in CRM" : "not found in CRM" });
      continue;
    }
    const here = (await contacts.findContact(audienceId, row.email))?.status;
    if (here === "unsubscribed") {
      skipped.push({ id, reason: "unsubscribed here before; they must opt in again" });
      continue;
    }
    if (here === "bounced") {
      skipped.push({ id, reason: "their address bounced here before" });
      continue;
    }
    const contact = await contacts.addContact(
      audienceId,
      { email: row.email, first_name: row.first_name, last_name: row.last_name, crm_contact_id: row.id },
      { source: "crm_sync", status: "subscribed", evidence },
    );
    imported.push(contact);
    await crm.logCrmActivity(
      cenv,
      row.id,
      `Added to newsletter audience "${audience.name}". Consent: ${evidence}`,
    );
  }
  return c.json({ imported: imported.length, skipped, contacts: imported });
});

// ── signup (double opt-in) ───────────────────────────────────────────
//
// Public so a signup form on the publication's own site can post here.
// Two steps on purpose: submitting the form only creates a `pending` contact,
// and clicking the emailed link is what records consent. Single-step signup
// lets anyone subscribe an address they don't own, which turns into spam
// complaints against the publication's domain.

// The widget embeds on the publication's own domain, so subscribe is called
// cross-origin; a JSON body triggers a preflight. Open CORS is safe here
// because the endpoint grants nothing — it only ever starts a double opt-in,
// and the address owner still has to click the confirmation link.
const SUBSCRIBE_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

app.options("/api/subscribe", (c) => c.body(null, 204, SUBSCRIBE_CORS));

app.post("/api/subscribe", async (c) => {
  type Body = { email?: string; first_name?: string; audience_id?: string; company?: string };
  const b = await c.req.json<Body>().catch(() => ({}) as Body);

  // Honeypot: the widget renders `company` hidden from people. A form filler
  // that fills every field gets the same answer as everyone, and nothing else.
  if (b.company) return c.json({ ok: true }, 200, SUBSCRIBE_CORS);

  const email = b.email?.trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: "A valid email is required" }, 400, SUBSCRIBE_CORS);
  }

  const ip = c.req.header("CF-Connecting-IP");
  if (ip && !(await contacts.allowSignup(ip))) {
    return c.json({ error: "Too many signups from this network. Try again in an hour." }, 429, SUBSCRIBE_CORS);
  }

  const audienceId = b.audience_id || (await contacts.defaultAudience()).id;
  const result = await contacts.startSignup(audienceId, { email, first_name: b.first_name });

  // Same response either way: whether an address is already subscribed is not
  // something an unauthenticated caller should be able to probe.
  if ("alreadySubscribed" in result || !result.send) return c.json({ ok: true }, 200, SUBSCRIBE_CORS);

  await sendConfirmations(c, [{ id: result.contact.id, email, token: result.token, attempts: result.contact.confirm_attempts ?? 0 }]);
  return c.json({ ok: true }, 200, SUBSCRIBE_CORS);
});

/**
 * Send confirmation emails and record the outcome on each contact, so a signup
 * whose email never went out shows up in the Audience view instead of waiting
 * forever. Batched through the provider (100 a call); anything the batch can't
 * settle is sent singly. A duplicate confirmation is harmless, so this keeps
 * the idempotency simple: one key per contact per attempt.
 */
async function sendConfirmations(
  c: any,
  due: { id: string; email: string; token: string; attempts: number }[],
): Promise<{ sent: number; failed: number; error?: string }> {
  const s = await getSettings();
  const from = fromAddress(s);
  const p = await provider(c);
  const why = !p ? "No sending backend is configured." : !from ? "Set a from address in Settings." : null;
  if (why) {
    for (const d of due) await contacts.recordConfirmation(d.id, { error: why });
    return { sent: 0, failed: due.length, error: why };
  }

  const origin = new URL(c.req.url).origin;
  const name = s.publication_name || "our newsletter";
  const subject = `Confirm your subscription to ${name}`;
  const message = (d: (typeof due)[number]) => {
    const url = `${origin}/api/confirm?token=${d.token}`;
    // Doubles as "this wasn't me": it removes the pending signup.
    const unsubscribeUrl = `${origin}/api/unsubscribe?c=${d.id}`;
    return {
      to: d.email,
      unsubscribeUrl,
      html:
        `<p>Tap the button below to confirm your subscription to ${escapeHtml(name)}.</p>` +
        `<p><a href="${url}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;border-radius:8px;text-decoration:none">Confirm subscription</a></p>` +
        `<p style="color:#666;font-size:12px">If you didn't sign up, ignore this email and nothing will be sent to you. The link works for 7 days.</p>`,
    };
  };

  let sent = 0;
  let failed = 0;
  for (let i = 0; i < due.length; i += sending.BATCH_SIZE) {
    const chunk = due.slice(i, i + sending.BATCH_SIZE);
    // Keyed on exactly who is in the batch and which attempt it is for each.
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(chunk.map((d) => `${d.id}.${d.attempts}`).join(",")),
    );
    const key = `confirm/${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const outcome = await p!.sendBatch({ from: from!, subject, messages: chunk.map(message), idempotencyKey: key });
    if (outcome.kind === "rate_limited") {
      await new Promise((r) => setTimeout(r, Math.min(outcome.retryAfterMs, 10_000)));
    }
    if (outcome.kind === "sent") {
      for (const d of chunk) await contacts.recordConfirmation(d.id, {});
      sent += chunk.length;
      continue;
    }
    if (outcome.kind === "fatal") {
      for (const d of due.slice(i)) await contacts.recordConfirmation(d.id, { error: outcome.message });
      return { sent, failed: failed + due.length - i, error: outcome.message };
    }
    // Anything else (a bad address, throttling, no clear answer): one by one.
    for (const d of chunk) {
      const m = message(d);
      try {
        await p!.sendEmail({
          from: from!,
          to: m.to,
          subject,
          html: m.html,
          headers: { "List-Unsubscribe": `<${m.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
          idempotencyKey: `confirm/${d.id}/${d.attempts}`,
        });
        await contacts.recordConfirmation(d.id, {});
        sent++;
      } catch (e: any) {
        await contacts.recordConfirmation(d.id, { error: e?.message || "send failed" });
        failed++;
      }
    }
  }
  return { sent, failed };
}

/** Largest number of confirmation emails one click sends; the rest go on the next. */
const CONFIRMATIONS_PER_REQUEST = 500;

/**
 * The operator's "Send confirmation emails": everyone in the audience still
 * waiting who never got one, or is owed a reminder (at most two, a day apart).
 */
app.post("/api/audiences/:id/confirmations", async (c) => {
  const due = await contacts.confirmationsDue(c.req.param("id"), CONFIRMATIONS_PER_REQUEST);
  if (due.length === 0) return c.json({ ok: true, sent: 0, failed: 0 });
  const r = await sendConfirmations(c, due);
  if (r.error && r.sent === 0) return c.json({ error: r.error, ...r }, 502);
  return c.json({ ok: true, ...r });
});

// ── embeddable subscribe widget ──────────────────────────────────────
//
// Public, CORS-open script the publication drops onto its own site:
//   <script src="https://<slug>.apps.clawnify.com/widget.js"></script>
// Renders into [data-newsletter-subscribe], or appends itself where included.
// Posts to /api/subscribe, which starts the double opt-in — so an embed on an
// untrusted page still can't subscribe an address without the owner clicking
// the confirmation link.
app.get("/widget.js", async (c) => {
  const s = await getSettings();
  const origin = new URL(c.req.url).origin;
  const label = (s.publication_name || "our newsletter").replace(/[\\"]/g, "");

  const js = `(function(){
  var ORIGIN=${JSON.stringify(origin)},LABEL=${JSON.stringify(label)};
  function mount(host){
    var wrap=document.createElement('div');
    wrap.style.cssText='font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;gap:.5rem;flex-wrap:wrap;align-items:center';
    var input=document.createElement('input');
    input.type='email';input.required=true;input.placeholder='you@example.com';
    input.style.cssText='flex:1;min-width:12rem;padding:.55rem .7rem;border:1px solid #d4d4d4;border-radius:.5rem;font:inherit';
    var btn=document.createElement('button');
    btn.type='submit';btn.textContent='Subscribe';
    btn.style.cssText='padding:.55rem 1rem;border:0;border-radius:.5rem;background:#111;color:#fff;font:inherit;cursor:pointer';
    var msg=document.createElement('div');
    msg.style.cssText='flex-basis:100%;color:#555;font-size:13px';
    // Honeypot: off-screen and skipped by keyboard and screen readers, so only
    // a bot that fills every field fills it.
    var trap=document.createElement('input');
    trap.name='company';trap.tabIndex=-1;trap.autocomplete='off';trap.setAttribute('aria-hidden','true');
    trap.style.cssText='position:absolute;left:-9999px;width:1px;height:1px;opacity:0';
    var form=document.createElement('form');
    form.appendChild(trap);form.appendChild(input);form.appendChild(btn);form.appendChild(msg);
    form.style.cssText=wrap.style.cssText;
    form.addEventListener('submit',function(e){
      e.preventDefault();
      btn.disabled=true;msg.textContent='';
      fetch(ORIGIN+'/api/subscribe',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({email:input.value,company:trap.value})
      }).then(function(r){
        // The endpoint answers identically whether or not the address is
        // already subscribed, so this message must not claim either way.
        msg.textContent=r.ok?'Check your inbox to confirm your subscription to '+LABEL+'.':r.status===429?'Too many signups from this network. Try again later.':'Something went wrong — try again.';
        if(r.ok){input.value='';}
      }).catch(function(){msg.textContent='Something went wrong — try again.';})
        .then(function(){btn.disabled=false;});
    });
    host.appendChild(form);
  }
  function init(){
    var hosts=document.querySelectorAll('[data-newsletter-subscribe]');
    if(hosts.length){for(var i=0;i<hosts.length;i++)mount(hosts[i]);return;}
    var s=document.currentScript;
    if(s&&s.parentNode){var d=document.createElement('div');s.parentNode.insertBefore(d,s.nextSibling);mount(d);}
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();`;

  return new Response(js, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      // Embedded from the publication's own domain, so it must be fetchable
      // cross-origin. The script only ever POSTs to /api/subscribe, which
      // starts an opt-in rather than granting anything.
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
    },
  });
});

// Confirming takes a click, not a page load. Mail security scanners (Outlook
// Safe Links and others) open every link in an email; if loading the link
// confirmed, they would subscribe people who never clicked, which is exactly
// what double opt-in exists to prevent. GET shows who the link is for and a
// button; only the POST it submits records consent.

app.get("/api/confirm", async (c) => {
  const token = c.req.query("token") || "";
  const peek = token ? await contacts.peekConfirmation(token) : null;
  const s = await getSettings();
  const name = escapeHtml(s.publication_name || "our newsletter");
  if (!peek || "expired" in peek) {
    return c.html(page(`<h1>Link expired</h1><p>This confirmation link is no longer valid. Sign up again and we'll send a fresh one.</p>`), 400);
  }
  return c.html(
    page(
      `<h1>Confirm your subscription</h1><p>Send ${name} to ${escapeHtml(peek.contact.email)}?</p>` +
        `<form method="post" action="/api/confirm?token=${encodeURIComponent(token)}">` +
        `<button type="submit" style="font:inherit;padding:.6rem 1.1rem;border:0;border-radius:.5rem;background:#111;color:#fff;cursor:pointer">Confirm subscription</button></form>`,
    ),
  );
});

app.post("/api/confirm", async (c) => {
  const token = c.req.query("token") || "";
  const contact = token ? await contacts.confirmSignup(token, `double opt-in: confirmed by click at ${new Date().toISOString()}`) : null;
  // Just became `subscribed`: enroll into any live welcome-style automation.
  // Best-effort — consent is already recorded, so a scheduling hiccup here must
  // never turn a successful confirm into an error.
  if (contact) {
    try {
      await flows.enrollOnSubscribed(
        { id: contact.id, audience_id: contact.audience_id, email: contact.email, first_name: contact.first_name, last_name: contact.last_name, consent_source: contact.consent_source },
        flowDeps(c),
      );
    } catch (e) {
      console.error("[flow] enroll on confirm failed", e);
    }
  }
  const s = await getSettings();
  const body = contact
    ? `<h1>You're subscribed</h1><p>${escapeHtml(contact.email)} will receive ${escapeHtml(s.publication_name || "our newsletter")}.</p>`
    : `<h1>Link expired</h1><p>This confirmation link is no longer valid. Sign up again and we'll send a fresh one.</p>`;
  return c.html(page(body), contact ? 200 : 400);
});

// ── send ─────────────────────────────────────────────────────────────

app.post("/api/mails/:id/test", async (c) => {
  const id = Number(c.req.param("id"));
  const p = await provider(c);
  if (!p) return c.json({ error: "Resend not connected" }, 400);
  const { to, from: fromOverride } = await c.req.json<{ to: string; from?: string }>();
  if (!to?.trim()) return c.json({ error: "Recipient email required" }, 400);

  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!row) return c.json({ error: "Not found" }, 404);
  const mail = parseMail(row);
  const s = await getSettings();
  const from = fromOverride?.includes("@") ? fromOverride : fromAddress(s);
  if (!from) return c.json({ error: "Pick a sender, or set a from name and email in Settings first." }, 400);

  // The recipient's own values when they're on a list, so a test to yourself
  // shows your name; otherwise the sample the editor's preview uses.
  const known = await get<MergeValues>(
    `SELECT first_name, last_name, email FROM contacts WHERE email = ? ORDER BY created_at LIMIT 1`,
    [to.trim().toLowerCase()],
  );
  const merge = known ?? SAMPLE_VALUES;
  const design = await resolveDesign(mail);
  // An event automation's email goes out with example data where the event's will be.
  const { html, subject } = (await isEventMail(id))
    ? withExampleData(eventData.prepareMail(mail, design, s, { merge }), merge)
    : { html: renderEmailHtml(mail, design, s, { merge }), subject: fillSubject(mail.title, merge) };
  try {
    const r = await p.sendEmail({ from, to: to.trim(), subject, html });
    return c.json({ ok: true, id: r.id });
  } catch (e: any) {
    return c.json({ error: e?.message || "Test send failed" }, 502);
  }
});

// ── scheduling via the platform queue ────────────────────────────────
//
// The queue holds the job and POSTs back to /api/jobs/send-mail at the
// appointed time, signing each delivery. The callback verifies that signature
// (ES256, public key from the platform's JWKS) rather than sharing a secret.

async function enqueueSend(c: any, mailId: number, runAt: string, from: string): Promise<void> {
  if (!(c.env as { CLAWNIFY_TOKEN?: string }).CLAWNIFY_TOKEN) {
    throw new Error("Scheduling needs Clawnify managed sending; this app has no CLAWNIFY_TOKEN.");
  }
  // The queue only delivers to the app's own *.apps.clawnify.com hostname, so
  // scheduling from a custom domain or preview origin is rejected upfront —
  // surfaced to the operator rather than silently never firing.
  const origin = new URL(c.req.url).origin;
  await enqueueJob(c.env, {
    targetUrl: `${origin}/api/jobs/send-mail`,
    // scheduled_for is what the callback compares against the mail row to
    // decide whether this job is still the operator's current intent.
    payload: { mail_id: mailId, from, scheduled_for: runAt },
    runAt,
    // Keyed on the issue AND its time. Scheduling the same issue for the same
    // instant twice dedupes (a double-click); moving it creates a genuinely new
    // job, which is the only way a reschedule can ever fire at the new time.
    //
    // It previously keyed on the issue alone, with the comment "re-scheduling
    // replaces rather than stacks". It does not replace: the platform's unique
    // index is (org_id, idempotency_key) with no status predicate, so a repeat
    // returns the EXISTING row untouched — original run_at and all. The API
    // answered 200, this app then wrote the new scheduled_at, the UI showed the
    // new time, and the issue went out at the old one.
    //
    // The old job still exists and still fires; sendVerdict() is what stops it.
    idempotencyKey: `send-mail-${mailId}@${runAt}`,
    // The platform's maximum. A 503 (the backend couldn't be resolved) is
    // retried at 2, 4, 8, 16, 32 and then every 60 minutes: about 5 hours,
    // where the default 5 attempts gave up after about 30 minutes and left the
    // issue reading "scheduled". Past that, the editor flags it as late.
    maxAttempts: 10,
  });
}

/** Wall-clock budget for one drain when the queue can pick up the rest. */
const DRAIN_BUDGET_MS = 25_000;

/** The queue only delivers to the app's own *.apps.clawnify.com hostname. */
function hasQueue(c: any): boolean {
  if (!(c.env as { CLAWNIFY_TOKEN?: string }).CLAWNIFY_TOKEN) return false;
  return new URL(c.req.url).hostname.endsWith(".apps.clawnify.com");
}

/**
 * Book the next drain before starting this one. If this worker dies or the
 * operator closes the tab mid-send, the job picks the send up a minute later;
 * if this drain finishes, the job arrives, finds nothing to do and answers 200.
 * Keyed per minute, so several drains in the same minute book one job.
 */
async function bookContinuation(c: any, mailId: number, sendId: string): Promise<boolean> {
  if (!hasQueue(c)) return false;
  const origin = new URL(c.req.url).origin;
  try {
    await enqueueJob(c.env, {
      targetUrl: `${origin}/api/jobs/send-mail`,
      payload: { mail_id: mailId, continue_send: sendId },
      runAt: new Date(Date.now() + 60_000).toISOString(),
      idempotencyKey: `send-mail-${mailId}/${sendId}/${Math.floor(Date.now() / 60_000)}`,
    });
    return true;
  } catch (e) {
    console.error("[send] could not book continuation", e);
    return false;
  }
}

/**
 * Run the send. With a continuation booked it stops at the budget and the job
 * carries on; without one (no queue, custom domain, enqueue failed) it runs to
 * the end, since nothing else would.
 */
async function drain(c: any, mailId: number, sendId: string) {
  const p = await provider(c);
  if (!p) return null;
  const booked = await bookContinuation(c, mailId, sendId);
  return sending.drainSend(mailId, p, { deadline: booked ? Date.now() + DRAIN_BUDGET_MS : undefined });
}

function sendResponse(result: sending.SendProgress, mail: Mail) {
  if (result.status === "failed") {
    return { status: 502 as const, body: { ...result, error: result.error || "Send failed", mail } };
  }
  return { status: 200 as const, body: { ok: true, ...result, mail } };
}

/**
 * The actual send. Shared by the operator-triggered route and the queue
 * callback so a scheduled issue goes out through exactly the same path,
 * including the domain precheck. Sending an issue that is already sending, or
 * that stopped as failed, resumes it rather than starting over.
 */
async function sendMailNow(
  c: any,
  id: number,
  fromOverride?: string,
  // Set only on the queue path, to the instant that job was created to fire at
  // (null for pre-existing jobs whose payload predates the field). undefined
  // means an operator pressed send just now, which needs no such check — they
  // are looking at the issue and their intent is the request itself.
  scheduledFor?: string | null,
): Promise<{ status: 200 | 400 | 404 | 409 | 502 | 503; body: Record<string, unknown> }> {
  const row = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
  if (!row) return { status: 404, body: { error: "Not found" } };
  const mail = parseMail(row);

  // Before anything with a side effect or a cost: is this job still wanted?
  // 200 deliberately — a superseded job did the right thing by not sending, and
  // any non-2xx would have the platform retry it with backoff and finally
  // record a failure for correct behaviour.
  if (scheduledFor !== undefined) {
    const verdict = sendVerdict(
      { status: String(row.status ?? ""), scheduled_at: row.scheduled_at ?? null },
      scheduledFor,
    );
    if (!verdict.send) {
      return { status: 200, body: { ok: true, skipped: verdict.reason, sent: 0 } };
    }
  }

  if (row.status === "sent") return { status: 409, body: { error: "This issue has already been sent." } };

  // An automation's email reached by a queued job (scheduled before automation
  // emails were refused at the route): 200 so the queue doesn't retry it.
  const flow = await flowOfMail(id);
  if (flow) {
    return scheduledFor !== undefined
      ? { status: 200, body: { ok: true, skipped: "automation-email", sent: 0 } }
      : { status: 409, body: { error: `This email is sent by the automation "${flow.name}", one person at a time.` } };
  }

  // Per-recipient data comes only with an event; sent to a list, the raw tags
  // would reach every reader. A send under way keeps its snapshot.
  if (row.status !== "sending" && row.status !== "failed") {
    const names = await mailDataNames(mail);
    if (names.length) return { status: 400, body: { error: variablesCheck(names).detail } };
  }

  const p = await provider(c);
  // 503, not 400: with no key of its own the app resolves Resend through the
  // org's connection, and a failed lookup (a network blip) also comes back
  // null. A queued job must retry that, never treat it as the operator's to fix.
  if (!p) return { status: 503, body: { error: "No sending backend could be resolved. Check Resend is connected, then try again." } };
  if (!mail.audience_id) {
    return { status: 400, body: { error: "Pick an audience before sending." } };
  }

  const s = await getSettings();
  const from = fromOverride?.includes("@") ? fromOverride : fromAddress(s);
  if (!from) {
    return {
      status: 400,
      body: { error: "Pick a sender, or set a from name and email in Settings first." },
    };
  }

  // Fail here, with something actionable, rather than letting the backend
  // reject every recipient mid-send. The sending domain is configured once for
  // the whole organisation (Clawnify dashboard → Settings), not per app, so the
  // fix is an org-level action and the message has to say so.
  const fromDomain = from.slice(from.lastIndexOf("@") + 1).replace(/>$/, "").toLowerCase();
  try {
    const domains = await p.listDomains();
    const verified = domains.filter((d) => sendableStatus(d.status));
    if (!signingDomain(fromDomain, verified)) {
      return {
        status: 400,
        body: {
          error: `${fromDomain} isn't a verified sending domain for your organisation. Add and verify it in Clawnify → Settings, then send again.`,
          from_domain: fromDomain,
          verified_domains: verified.map((d) => d.name),
        },
      };
    }
  } catch {
    // Couldn't check (backend down / no permission) — don't block the send on
    // a failed precheck; the backend itself still refuses unverified domains.
  }

  const resuming = row.status === "sending" || row.status === "failed";
  // Its copies promise removal in GRACE_DAYS, which a closed ask no longer does.
  if (mail.segment === "inactive" && row.sunset_done_at) {
    return { status: 409, body: { error: "This ask is closed. Write a new one from Audience to ask again." } };
  }
  // Due removals first, unthrottled: whoever an ask let go must not get the
  // next issue because the middleware's once-a-minute check hasn't run yet.
  if (!resuming) await sunset.finishSunsets();
  if (!resuming && mail.segment === "inactive") {
    // The data the cohort rests on is checked again: it may have changed since
    // the ask was written.
    const sum = await sunset.inactiveSummary(mail.audience_id, !!(await webhookSecret(c)).secret, mail.segment_days || sunset.INACTIVE_DAYS);
    if (sum.blocked) return { status: 400, body: { error: sum.blocked } };
    if (sum.inactive === 0) return { status: 400, body: { error: "Nobody on this audience is inactive right now." } };
  } else if (!resuming && !(await contacts.hasSubscribers(mail.audience_id))) {
    return { status: 400, body: { error: "No confirmed subscribers on this audience yet." } };
  }

  // The content the send delivers, without the send's own bookkeeping: a
  // retried send must snapshot the same thing as its first attempt (beginSend
  // compares them), and the previous snapshot must not nest inside the next.
  const {
    conversation: _conversation,
    status: _status,
    send_id: _sendId,
    send_snapshot: _sendSnapshot,
    send_error: _sendError,
    scheduled_at: _scheduledAt,
    sent_at: _sentAt,
    updated_at: _updatedAt,
    // Written by the sunset, not the send: inside, it would change a retry's snapshot.
    sunset_done_at: _sunsetDone,
    ...frozen
  } = mail as Mail & Record<string, unknown>;
  const begun = await sending.beginSend(id, mail.audience_id, {
    mail: frozen,
    design: await resolveDesign(mail),
    settings: s,
    from,
    origin: new URL(c.req.url).origin,
    renderer: 3,
  }, scheduledFor);
  if (!begun.ok) {
    return begun.reason === "already-sent"
      ? { status: 409, body: { error: "This issue has already been sent." } }
      : { status: 404, body: { error: "Not found" } };
  }

  const result = await drain(c, id, begun.sendId);
  if (!result) return { status: 503, body: { error: "No sending backend could be resolved. Check Resend is connected, then try again." } };
  const updated = parseMail(await get<any>("SELECT * FROM mails WHERE id = ?", [id]));
  return sendResponse(result, updated);
}

app.post("/api/mails/:id/send", async (c) => {
  const id = Number(c.req.param("id"));
  const { scheduled_at, from: fromOverride } = await c.req
    .json<{ scheduled_at?: string; from?: string }>()
    .catch(() => ({}) as { scheduled_at?: string; from?: string });

  // An automation's email goes to each person when they reach its step. Sent
  // as an issue it would greet the whole list with "Welcome aboard".
  const flow = await flowOfMail(id);
  if (flow) {
    return c.json({ error: `This email is sent by the automation "${flow.name}", one person at a time. Send yourself a test instead.` }, 409);
  }

  if (scheduled_at) {
    const parsed = parseScheduleTime(scheduled_at, Date.now());
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const when = new Date(parsed.iso);
    const current = await get<{ status: string }>("SELECT status FROM mails WHERE id = ?", [id]);
    if (!current) return c.json({ error: "Not found" }, 404);
    if (current.status !== "draft" && current.status !== "scheduled") {
      return c.json({ error: `This issue is ${current.status}; it can't be scheduled again.` }, 409);
    }
    const names = await mailDataNames(parseMail(await get<any>("SELECT * FROM mails WHERE id = ?", [id])));
    if (names.length) return c.json({ error: variablesCheck(names).detail }, 400);
    const s = await getSettings();
    const from = fromOverride?.includes("@") ? fromOverride : fromAddress(s);
    if (!from) {
      return c.json({ error: "Pick a sender, or set a from name and email in Settings first." }, 400);
    }
    try {
      await enqueueSend(c, id, when.toISOString(), from);
    } catch (e: any) {
      // Enqueue first, mark second — never leave a mail reading "scheduled"
      // when nothing exists to fire it.
      return c.json({ error: e?.message || "Could not schedule this send." }, 502);
    }
    // Guarded like the status check above, which ran before the enqueue: a
    // send that started in between keeps its status.
    await run(
      `UPDATE mails SET status='scheduled', scheduled_at=?, sent_at=NULL, send_error=NULL, updated_at=datetime('now')
        WHERE id=? AND status IN ('draft', 'scheduled')`,
      [when.toISOString(), id],
    );
    const updated = await get<any>("SELECT * FROM mails WHERE id = ?", [id]);
    return c.json({ ok: true, scheduled_at: when.toISOString(), mail: parseMail(updated) });
  }

  const r = await sendMailNow(c, id, fromOverride);
  return c.json(r.body, r.status);
});

// Back to draft. The queued job still fires at its time and stops itself
// (sendVerdict: not-scheduled). It is deliberately NOT cancelled: enqueueing a
// key that exists returns the existing row whatever its status, so cancelling,
// then scheduling the same minute again, would get back a cancelled job and
// the issue would never go out.
app.post("/api/mails/:id/unschedule", async (c) => {
  const id = Number(c.req.param("id"));
  const rows = await query<any>(
    `UPDATE mails SET status='draft', scheduled_at=NULL, updated_at=datetime('now')
      WHERE id=? AND status='scheduled' RETURNING *`,
    [id],
  );
  if (rows.length) return c.json({ ok: true, mail: parseMail(rows[0]) });
  const row = await get<{ status: string }>("SELECT status FROM mails WHERE id = ?", [id]);
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json({ error: row.status === "draft" ? "This issue isn't scheduled." : `Too late: this issue is ${row.status}.` }, 409);
});

// Queue delivery target for scheduled sends. Public (the queue calls it from
// outside the app perimeter), so the X-Job-Auth header is the authorization.
app.post("/api/jobs/send-mail", async (c) => {
  // Must verify against the *raw* body — the signature covers the exact bytes,
  // so re-serialising parsed JSON would not match.
  const raw = await c.req.text();
  const ok = await verifyDelivery(raw, {
    // X-Queue-*, not X-Clawnify-*: app-router strips the latter as
    // anti-spoofing, so those headers never reach a deployed app.
    signature: c.req.header("X-Queue-Signature") ?? null,
    timestamp: c.req.header("X-Queue-Timestamp") ?? null,
    keyId: c.req.header("X-Queue-Key-Id") ?? null,
  });
  if (!ok) return c.json({ error: "unauthorized" }, 401);

  let body: { mail_id?: number; from?: string; scheduled_for?: string; continue_send?: string };
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json({ error: "bad_request" }, 400);
  }
  const id = Number(body.mail_id);
  if (!Number.isFinite(id)) return c.json({ error: "bad_request" }, 400);

  // A continuation of a send already under way (see bookContinuation). It only
  // proceeds if that exact send is still running; anything else is a stale job
  // doing the right thing by stopping, so it answers 200.
  if (body.continue_send) {
    const row = await get<{ status: string; send_id: string | null }>(
      "SELECT status, send_id FROM mails WHERE id = ?",
      [id],
    );
    if (!row || row.status !== "sending" || row.send_id !== body.continue_send) {
      return c.json({ ok: true, skipped: "not-sending" });
    }
    const result = await drain(c, id, body.continue_send);
    // Non-2xx so the queue retries with backoff: the send is still running
    // and nothing else will pick it up.
    if (!result) return c.json({ error: "No sending backend could be resolved." }, 503);
    return c.json({ ok: true, ...result });
  }

  // Jobs enqueued before the payload carried scheduled_for are still in flight
  // across this deploy. null keeps their status guards and skips only the
  // timestamp compare they cannot answer — see sendVerdict.
  const scheduledFor = body.scheduled_for ?? null;
  const r = await sendMailNow(c, id, body.from, scheduledFor);
  // Every answer below is final, so each is a 200: a non-2xx makes the queue
  // retry with backoff, and no retry changes the outcome.
  if (r.status === 404) return c.json({ ok: true, skipped: "not-found" });
  if (r.status === 400) {
    // Stopped before anything went out on something only the operator can fix
    // (no audience, no sender, unverified domain, nobody confirmed), so the
    // issue goes back to draft and says why, instead of reading "scheduled"
    // forever. A backend that couldn't be resolved is a 503 and retries.
    const error = `Scheduled send didn't go out: ${String(r.body.error ?? "it couldn't start")}`;
    await run(
      `UPDATE mails SET status='draft', scheduled_at=NULL, send_error=?, updated_at=datetime('now')
        WHERE id=? AND status='scheduled' AND (? IS NULL OR scheduled_at = ?)`,
      [error, id, scheduledFor, scheduledFor],
    );
    return c.json({ ok: true, skipped: "precheck", error });
  }
  return c.json(r.body, r.status);
});

// Queue callback that advances one flow enrollment. Same signed-delivery auth
// as send-mail. Always answers 2xx on a handled wake (even a no-op one) so the
// queue marks the job done; a thrown error surfaces as 500 and is retried.
app.post("/api/jobs/flow-step", async (c) => {
  const raw = await c.req.text();
  const ok = await verifyDelivery(raw, {
    signature: c.req.header("X-Queue-Signature") ?? null,
    timestamp: c.req.header("X-Queue-Timestamp") ?? null,
    keyId: c.req.header("X-Queue-Key-Id") ?? null,
  });
  if (!ok) return c.json({ error: "unauthorized" }, 401);

  let body: { enrollment_id?: string; wake_seq?: number };
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json({ error: "bad_request" }, 400);
  }
  if (!body.enrollment_id || !Number.isFinite(body.wake_seq)) return c.json({ error: "bad_request" }, 400);
  const result = await flows.runWake(body.enrollment_id, Number(body.wake_seq), flowDeps(c));
  return c.json({ ok: true, ...result });
});

// ── automations (flows) CRUD ─────────────────────────────────────────

app.get("/api/flows", async (c) => c.json(await flows.listFlows()));

app.get("/api/flows/:id", async (c) => {
  const flow = await flows.getFlow(c.req.param("id"));
  if (!flow) return c.json({ error: "Not found" }, 404);
  const steps = (await flows.stepsOf(flow.id)).filter((s) => !s.deleted_at);
  const stats = await flows.stepStats(flow.id);
  const issues = await flows.validateFlow(flow.id, flowEmailReady(await getSettings(), flow));
  const entered = await flows.hasEnrollments(flow.id);
  return c.json({ ...flow, steps, stats, issues, entered });
});

// Rename a flow, or point its trigger at another list. The list can change
// only until the first person enters: after that, "who is in this" would mix
// two lists' subscribers under one name (Klaviyo locks the trigger the same way).
app.patch("/api/flows/:id", async (c) => {
  const id = c.req.param("id");
  const flow = await flows.getFlow(id);
  if (!flow) return c.json({ error: "Not found" }, 404);
  const { name, audience_id, event, sender_from_event } = await c.req.json<{ name?: string; audience_id?: string; event?: string; sender_from_event?: boolean }>();
  if (sender_from_event !== undefined) {
    if (flow.trigger_type !== "api_event") return c.json({ error: "Only an automation started by an event can take its sender from the event." }, 400);
    if (typeof sender_from_event !== "boolean") return c.json({ error: "sender_from_event is true or false." }, 400);
    await flows.setTriggerSenderFromEvent(id, sender_from_event);
  }
  if (event !== undefined) {
    if (flow.trigger_type !== "api_event") return c.json({ error: "Only an automation started by an event has an event name." }, 400);
    if (typeof event !== "string" || !flows.EVENT_NAME_RE.test(event.trim())) return c.json({ error: EVENT_NAME_HELP }, 400);
    await flows.setTriggerEvent(id, event.trim());
  }
  if (audience_id !== undefined) {
    if (await flows.hasEnrollments(id)) {
      return c.json({ error: "People have already entered this automation, so its list can't change. Create a new one for another list." }, 409);
    }
    if (!(await get("SELECT 1 AS x FROM audiences WHERE id = ?", [audience_id]))) return c.json({ error: "That list doesn't exist." }, 400);
    await flows.setTriggerAudience(id, audience_id);
  }
  if (name?.trim()) await flows.renameFlow(id, name.trim());
  return c.json(await flows.getFlow(id));
});

// Edit one step: a wait's length, or an email's status (draft is skipped,
// live sends; going live needs the email to be ready, as turning a flow on does).
app.patch("/api/flows/:id/steps/:stepId", async (c) => {
  const { config, status } = await c.req.json<{ config?: { seconds?: unknown }; status?: string }>();
  const step = (await flows.stepsOf(c.req.param("id"))).find((s) => s.id === c.req.param("stepId") && !s.deleted_at);
  if (!step) return c.json({ error: "Not found" }, 404);
  if (status !== undefined) {
    if (step.kind !== "email") return c.json({ error: "Only an email can be a draft." }, 400);
    if (status !== "draft" && status !== "live") return c.json({ error: "Status is draft or live." }, 400);
    if (status === "live") {
      let mailId: number | undefined;
      try { mailId = (JSON.parse(step.config) as flows.EmailConfig).mail_id; } catch { /* none */ }
      const flow = await flows.getFlow(c.req.param("id"));
      const why = !flow ? "Not found" : mailId ? await flowEmailReady(await getSettings(), flow)(mailId) : "This step has no email.";
      if (why) return c.json({ error: why }, 400);
    }
    await flows.setStepStatus(step.id, status);
    return c.json({ ok: true });
  }
  if (step.kind !== "delay") return c.json({ error: "Only a wait has settings here." }, 400);
  const seconds = delaySeconds(config?.seconds);
  if (seconds === null) return c.json({ error: "A wait is between 1 minute and 365 days." }, 400);
  await flows.editStepConfig(step.id, { seconds });
  return c.json({ ok: true });
});

const DAY = 86400;

/** A wait's length in whole seconds, or null when it's out of range. */
function delaySeconds(v: unknown): number | null {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 60 && n <= 365 * DAY ? n : null;
}

// Each email is its own mails row, so editing it never touches a template or
// another flow. Born blank (the Mail view's "Blank" start): a template's
// skeleton is a sample article, and an email whose body is sample text counts
// as ready the moment it gets a subject.
async function createFlowMail(title: string, audienceId: string): Promise<number> {
  const s = await getSettings();
  const m = mailFromSkeleton({}, s.publication_name || "");
  const row = await get<any>(
    `INSERT INTO mails (eyebrow, title, subtitle, byline_name, byline_date, feature_image, blocks, template_slug, audience_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [m.eyebrow, title, m.subtitle, m.byline_name, m.byline_date, m.feature_image, JSON.stringify(m.blocks), "classic-editorial", audienceId],
  );
  return row.id as number;
}

/** The list a `subscribed` flow listens to (the mail's audience for its emails). */
function flowAudience(flow: flows.Flow): string | null {
  try { return (JSON.parse(flow.trigger_config) as flows.SubscribedTrigger).audience_id ?? null; } catch { return null; }
}

// Create an automation, from the library (the welcome series: email now,
// +3 days, +4 days, the most-asked-for flow in the user research) or blank
// (trigger and End; steps are added on the canvas). Lands in `draft`.
app.post("/api/flows", async (c) => {
  const b = await c.req
    .json<{ prebuilt?: string; name?: string; audience_id?: string; trigger?: string; event?: string }>()
    .catch(() => ({}) as any);
  const trigger = b.trigger ?? "subscribed";
  if (trigger !== "subscribed" && trigger !== "api_event") return c.json({ error: 'A trigger is "subscribed" or "api_event".' }, 400);
  const event = typeof b.event === "string" ? b.event.trim() : "";
  if (trigger === "api_event" && !flows.EVENT_NAME_RE.test(event)) return c.json({ error: EVENT_NAME_HELP }, 400);
  // An event automation starts blank: the welcome series is written for new subscribers.
  const prebuilt = b.prebuilt || (trigger === "api_event" ? "blank" : "welcome");
  if (prebuilt !== "welcome" && prebuilt !== "blank") return c.json({ error: `Unknown prebuilt "${prebuilt}"` }, 400);
  const s = await getSettings();
  if (b.audience_id && !(await get("SELECT 1 AS x FROM audiences WHERE id = ?", [b.audience_id]))) {
    return c.json({ error: "That list doesn't exist." }, 400);
  }
  const audienceId = b.audience_id || s.default_audience_id || (await contacts.defaultAudience()).id;

  const flow = await flows.createFlow(
    trigger === "api_event"
      ? {
          name: b.name?.trim() || event,
          trigger_type: "api_event",
          trigger_config: { audience_id: audienceId, event },
          // Every event is a new journey (a monthly email comes every month);
          // the event's id keeps a retried post from enrolling twice.
          reentry: "always",
        }
      : {
          name: b.name?.trim() || (prebuilt === "blank" ? "New automation" : "Welcome series"),
          trigger_type: "subscribed",
          trigger_config: { audience_id: audienceId },
          reentry: "none",
        },
  );

  const end = await flows.addStep(flow.id, "end");
  await flows.setEntry(flow.id, end.id);
  if (prebuilt === "welcome") {
    // Built back to front, each step inserted at the start, so the one insert
    // path is the only way a chain is ever assembled.
    const series: [string, number][] = [["Welcome aboard", 0], ["Getting the most out of this", 3 * DAY], ["One more thing", 4 * DAY]];
    for (let i = series.length - 1; i >= 0; i--) {
      await flows.insertStep(flow.id, null, "email", { mail_id: await createFlowMail(series[i][0], audienceId) });
      if (series[i][1]) await flows.insertStep(flow.id, null, "delay", { seconds: series[i][1] });
    }
  }
  return c.json(await flows.getFlow(flow.id), 201);
});

// Add an email or a wait after a step (`after: null` puts it first). Works on
// a live automation: see flows.insertStep for who gets the new step. A new
// email starts without a subject, and the engine skips an unready email, so
// nobody is sent a blank one while it's being written.
app.post("/api/flows/:id/steps", async (c) => {
  const id = c.req.param("id");
  const flow = await flows.getFlow(id);
  if (!flow) return c.json({ error: "Not found" }, 404);
  if (flow.status === "archived") return c.json({ error: "Restore this automation before changing it." }, 409);
  const b = await c.req.json<{ after?: string | null; kind?: string; seconds?: number }>().catch(() => ({}) as any);
  if (b.kind !== "email" && b.kind !== "delay") return c.json({ error: "A step is an email or a wait." }, 400);
  let config: object;
  let mailId: number | null = null;
  if (b.kind === "delay") {
    const seconds = delaySeconds(b.seconds ?? DAY);
    if (seconds === null) return c.json({ error: "A wait is between 1 minute and 365 days." }, 400);
    config = { seconds };
  } else {
    const s = await getSettings();
    const audienceId = flowAudience(flow) || s.default_audience_id || (await contacts.defaultAudience()).id;
    mailId = await createFlowMail("", audienceId);
    config = { mail_id: mailId };
  }
  try {
    const step = await flows.insertStep(id, b.after ?? null, b.kind, config);
    return c.json(step, 201);
  } catch (e: any) {
    // The email was made for a step that never joined the chain; left behind
    // it would surface as a stray "Untitled" issue in the mail list.
    if (mailId) await run("DELETE FROM mails WHERE id = ?", [mailId]);
    return c.json({ error: e?.message || "Can't add a step there." }, 409);
  }
});

// Remove a step. People waiting at it move to the next one (flows.deleteStep);
// an email step takes its email with it, since nothing else can send it.
app.delete("/api/flows/:id/steps/:stepId", async (c) => {
  const id = c.req.param("id");
  const step = (await flows.stepsOf(id)).find((s) => s.id === c.req.param("stepId") && !s.deleted_at);
  if (!step) return c.json({ error: "Not found" }, 404);
  if (step.kind === "end") return c.json({ error: "Every automation ends with End." }, 400);
  await flows.deleteStep(id, step.id);
  if (step.kind === "email") {
    let mailId: number | undefined;
    try { mailId = (JSON.parse(step.config) as flows.EmailConfig).mail_id; } catch { /* no mail */ }
    if (mailId) await run("DELETE FROM mails WHERE id = ?", [mailId]);
  }
  return c.json({ ok: true });
});

const EVENT_NAME_HELP = "An event name is letters, digits and _ . : - (up to 100 characters), e.g. monthly_ideas.";

// What an event automation's emails need from the event: every {{value}},
// repeated list and show-if flag, with a complete example `data` to start a
// POST /api/events from. `contact.*` is left out: the app fills it.
app.get("/api/flows/:id/fields", async (c) => {
  const flow = await flows.getFlow(c.req.param("id"));
  if (!flow) return c.json({ error: "Not found" }, 404);
  let event: string | null = null;
  try { event = (JSON.parse(flow.trigger_config) as flows.EventTrigger).event ?? null; } catch { /* none */ }
  const { fields, problems } = eventData.callerFields(await flowTemplates(flow.id));
  return c.json({ event, fields, example: exampleValues(fields, {}), problems });
});

// ── events: another system starts an automation for one contact ──────
//
// POST /api/events { id?, email, event, data? } enrolls the contact into every
// automation that is on and listens for `event`, with `data` for its emails.
// Only a contact already subscribed to the automation's list enters; an event
// never creates or subscribes anyone. Strict like a render: the data must fill
// every email of every listening automation, or nothing enrolls (422). A
// repeated `id` enrolls once. Not a public route: callers authenticate as the
// app's other API callers do.

const EVENT_BODY_MAX = 256 * 1024;
const EVENT_USAGE = 'Send { "email": "reader@example.com", "event": "monthly_ideas", "data": { … }, "id": "a unique id, optional" }.';

app.post("/api/events", async (c) => {
  const raw = await c.req.text();
  if (raw.length > EVENT_BODY_MAX) return c.json({ error: "Request body too large (max 256 KB)." }, 413);
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw);
  } catch {
    return c.json({ error: `The body isn't JSON. ${EVENT_USAGE}` }, 400);
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(b)) return c.json({ error: EVENT_USAGE }, 400);
  const event = typeof b.event === "string" ? b.event.trim() : "";
  if (!flows.EVENT_NAME_RE.test(event)) return c.json({ error: `${EVENT_NAME_HELP} ${EVENT_USAGE}` }, 400);
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 320) return c.json({ error: `email must be an email address. ${EVENT_USAGE}` }, 400);
  const id = typeof b.id === "string" ? b.id.trim() : undefined;
  if (b.id !== undefined && (!id || id.length > 200)) return c.json({ error: "id, when sent, is a non-empty string of up to 200 characters." }, 400);
  if (b.data !== undefined && b.data !== null && !isObject(b.data)) return c.json({ error: `data must be an object. ${EVENT_USAGE}` }, 400);
  const data = (b.data ?? {}) as Record<string, unknown>;
  let sender: flows.EventSender | undefined;
  if (b.sender !== undefined && b.sender !== null) {
    const parsed = parseEventSender(b.sender);
    if (typeof parsed === "string") return c.json({ error: `${parsed} ${EVENT_USAGE}` }, 400);
    sender = parsed;
  }

  const listening = await flows.eventFlows(event);
  if (!listening.length) return c.json({ event, flows: [], note: `No automation that is on listens for "${event}".` });

  if (sender) {
    // Every automation that would send must allow it: a sender is a From line
    // the event chooses, so an automation that didn't opt in refuses the event.
    const closed = listening.filter((f) => !flows.senderFromEvent(f));
    if (closed.length) {
      return c.json({
        error: "sender_not_allowed",
        flow_ids: closed.map((f) => f.id),
        hint: "Turn on \"The event chooses the sender\" on these automations, or post without sender to use Settings' sender.",
      }, 422);
    }
    const domains = await verifiedDomains(c);
    const domain = sender.email.slice(sender.email.lastIndexOf("@") + 1);
    if (!domains) return c.json({ error: "No email provider connected, so a sender can't be checked." }, 422);
    if (!domains.includes(domain)) {
      return c.json({ error: "unverified_sender_domain", domain, hint: `Verify ${domain} with your email provider, or use an address on a verified domain.` }, 422);
    }
  }

  // Check every automation first, enroll after: data that can't fill one of
  // them refuses the whole event, so no automation gets half of it.
  const plans: { flow: flows.Flow; contact: Awaited<ReturnType<typeof flows.eventContact>> }[] = [];
  const missing = new Set<string>();
  const invalid = new Set<string>();
  const failing: string[] = [];
  const templates: eventData.Prepared[] = [];
  for (const flow of listening) {
    const contact = await flows.eventContact(flow, email);
    // The data is checked whoever the contact is: a gap in it is the caller's to fix.
    const reader = contact ?? { first_name: "", last_name: "", email };
    const values = eventData.dataValues(data, { first_name: reader.first_name, last_name: reader.last_name, email: reader.email });
    const emails = await flowTemplates(flow.id);
    templates.push(...emails);
    // An email whose link a reader's own value would choose can't send: no data fixes that.
    const unsafe = eventData.linkProblems(emails);
    if (unsafe.length) {
      return c.json({
        error: "unsafe_link",
        problems: unsafe,
        flow_ids: [flow.id],
        hint: `Fix the email in the automation "${flow.name}", then post the event again.`,
      }, 422);
    }
    let gaps = false;
    for (const p of emails) {
      let r: eventData.Filled;
      try {
        r = eventData.fillPrepared(p, values, true);
      } catch (e) {
        if (e instanceof TemplateTooLargeError) return c.json({ error: e.message }, 413);
        throw e;
      }
      r.missing.forEach((m) => missing.add(m));
      r.invalid.forEach((m) => invalid.add(m));
      gaps ||= r.missing.length > 0 || r.invalid.length > 0;
    }
    if (gaps) failing.push(flow.id);
    plans.push({ flow, contact });
  }
  if (failing.length) {
    return c.json({
      error: missing.size ? "missing_values" : "invalid_values",
      missing: [...missing],
      invalid: [...invalid],
      unused: unusedKeys(eventData.callerFields(templates).fields, data), // a misspelled key shows up here and as missing
      flow_ids: failing,
      hint: `GET /api/flows/${failing[0]}/fields lists every value with an example.`,
    }, 422);
  }

  const deps = flowDeps(c);
  const results = [];
  for (const { flow, contact } of plans) {
    const r = await flows.enrollOnEvent(flow, contact, { id, name: event, data, ...(sender ? { sender } : {}) }, deps);
    results.push(
      "id" in r
        ? { flow_id: flow.id, flow_name: flow.name, result: "enrolled" as const, enrollment_id: r.id }
        : { flow_id: flow.id, flow_name: flow.name, result: "skipped" as const, reason: r.skipped },
    );
  }
  return c.json({ event, flows: results });
});

// Turn an automation on / pause / resume / archive. Turning it live runs the
// pre-flight check first and refuses with the list of what would misbehave.
app.post("/api/flows/:id/status", async (c) => {
  const id = c.req.param("id");
  const { status } = await c.req.json<{ status: flows.FlowStatus }>();
  if (!["draft", "live", "paused", "archived"].includes(status)) return c.json({ error: "bad status" }, 400);
  const flow = await flows.getFlow(id);
  if (!flow) return c.json({ error: "Not found" }, 404);
  if (status === "live") {
    const issues = await flows.validateFlow(id, flowEmailReady(await getSettings(), flow));
    if (issues.length) return c.json({ error: "This automation isn't ready to turn on yet.", issues }, 400);
  }
  await flows.setFlowStatus(id, status, flowDeps(c));
  return c.json(await flows.getFlow(id));
});

// ── delivery events (Resend webhook) ─────────────────────────────────
//
// Resend reports what happened to each message after it was accepted:
// delivered, bounced, marked as spam, opened, clicked. Without this the app
// never learns an address is dead or that someone complained, and keeps
// mailing both, which is what gets a sending domain blocked. Every message
// carries its delivery id as a tag, so an event maps straight to its row.

async function webhookSecret(c: any): Promise<{ secret: string | null; source: "env" | "stored" | null }> {
  const fromEnv = (c.env as { RESEND_WEBHOOK_SECRET?: string }).RESEND_WEBHOOK_SECRET;
  if (fromEnv) return { secret: fromEnv, source: "env" };
  const row = await get<{ resend_webhook_secret: string | null }>("SELECT resend_webhook_secret FROM settings WHERE id = 1");
  return row?.resend_webhook_secret ? { secret: row.resend_webhook_secret, source: "stored" } : { secret: null, source: null };
}

function webhookEndpoint(c: any): string {
  return `${new URL(c.req.url).origin}/api/webhooks/resend`;
}

async function trackingState(c: any) {
  const { secret, source } = await webhookSecret(c);
  return { enabled: !!secret, source, endpoint: webhookEndpoint(c), events: [...RESEND_EVENTS] };
}

app.post("/api/webhooks/resend", async (c) => {
  // Verified against the raw bytes: the signature covers them exactly.
  const raw = await c.req.text();
  const { secret } = await webhookSecret(c);
  if (!secret) return c.json({ error: "Delivery tracking is not set up on this app." }, 404);
  const ok = await verifyResendWebhook(
    raw,
    { id: c.req.header("svix-id") ?? null, timestamp: c.req.header("svix-timestamp") ?? null, signature: c.req.header("svix-signature") ?? null },
    secret,
  );
  if (!ok) return c.json({ error: "unauthorized" }, 401);

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json({ error: "bad_request" }, 400);
  }
  const ev = parseResendEvent(body);
  if (!ev) return c.json({ ok: true, ignored: true });
  // 200 even when no delivery matches: those are this app's other mail
  // (confirmations, test sends), and a non-2xx would only make Resend retry.
  return c.json({ ok: true, outcome: await applyDeliveryEvent(ev) });
});

/**
 * "Turn on delivery tracking": register this app's webhook on the operator's
 * own Resend account with the key the app already sends with, and keep the
 * signing secret. A sending-only key can't manage webhooks; the answer then
 * carries what to set up by hand.
 */
app.post("/api/tracking", async (c) => {
  const p = await provider(c);
  if (!p) return c.json({ error: "Connect Resend first." }, 400);
  const url = new URL(c.req.url);
  if (url.protocol !== "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    return c.json({ error: "Resend can only reach this app at its public https address. Open the app there and try again." }, 400);
  }
  const manual = { endpoint: webhookEndpoint(c), events: [...RESEND_EVENTS] };
  if (!p.ensureWebhook) return c.json({ error: "Set the webhook up in your provider's dashboard.", manual }, 400);
  try {
    const w = await p.ensureWebhook(manual.endpoint);
    await run("UPDATE settings SET resend_webhook_id = ?, resend_webhook_secret = ? WHERE id = 1", [w.id, w.secret]);
    await sunset.markTrackingOn();
    return c.json({ ok: true, tracking: await trackingState(c) });
  } catch (e) {
    if (e instanceof WebhookSetupError) return c.json({ error: e.message, manual }, 400);
    throw e;
  }
});

/** The manual path: the operator created the webhook in Resend and pastes its signing secret. */
app.put("/api/tracking/secret", async (c) => {
  const { secret } = await c.req.json<{ secret?: string }>().catch(() => ({}) as { secret?: string });
  if (!secret?.trim().startsWith("whsec_")) return c.json({ error: "Paste the webhook's signing secret (it starts with whsec_)." }, 400);
  await run("UPDATE settings SET resend_webhook_id = NULL, resend_webhook_secret = ? WHERE id = 1", [secret.trim()]);
  await sunset.markTrackingOn();
  return c.json({ ok: true, tracking: await trackingState(c) });
});

/**
 * What happened to one issue, from its delivery rows. Opens are reported but
 * not trusted: Apple Mail Privacy Protection opens every message on arrival,
 * so clicks are the engagement number that means something.
 */
app.get("/api/mails/:id/stats", async (c) => {
  const id = Number(c.req.param("id"));
  const r = await get<Record<string, number | null>>(
    `SELECT COUNT(*) AS recipients,
            SUM(status = 'sent') AS sent,
            SUM(status = 'failed') AS failed,
            SUM(status = 'skipped') AS skipped,
            SUM(status IN ('pending', 'sending')) AS open,
            COUNT(delivered_at) AS delivered,
            COUNT(opened_at) AS opened,
            COUNT(clicked_at) AS clicked,
            SUM(bounce_permanent = 1) AS hard_bounced,
            SUM(bounced_at IS NOT NULL AND bounce_permanent = 0) AS soft_bounced,
            COUNT(complained_at) AS complained
       FROM deliveries WHERE mail_id = ?`,
    [id],
  );
  const stats = Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, Number(v ?? 0)]));
  return c.json({ ...stats, tracking: (await trackingState(c)).enabled });
});

// ── Sunset: ask inactive subscribers, then let them go ──────────────
// See src/server/sunset.ts and ~/wiki/OpenNewsletter/sunset-inactive.md.

function sunsetDays(raw: unknown): number {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 30 && n <= 365 ? n : sunset.INACTIVE_DAYS;
}

app.get("/api/audiences/:id/inactive", async (c) => {
  const id = c.req.param("id");
  if (!(await contacts.listAudiences()).some((a) => a.id === id)) return c.json({ error: "Audience not found" }, 404);
  const trackingOn = !!(await webhookSecret(c)).secret;
  const summary = await sunset.inactiveSummary(id, trackingOn, sunsetDays(c.req.query("days")));
  return c.json({ ...summary, min_received: sunset.MIN_RECEIVED, grace_days: sunset.GRACE_DAYS });
});

/** Write the ask as a draft issue. It is edited, tested and sent like any other. */
app.post("/api/audiences/:id/ask-inactive", async (c) => {
  const id = c.req.param("id");
  if (!(await contacts.listAudiences()).some((a) => a.id === id)) return c.json({ error: "Audience not found" }, 404);
  const { days: rawDays } = await c.req.json<{ days?: number }>().catch(() => ({}) as { days?: number });
  const days = sunsetDays(rawDays);
  const blocked = await sunset.blockedReason(!!(await webhookSecret(c)).secret, days);
  if (blocked) return c.json({ error: blocked }, 400);

  const s = await getSettings();
  const pub = s.publication_name || "this newsletter";
  const slug = "classic-editorial";
  const t = await get<any>("SELECT * FROM templates WHERE slug = ?", [slug]);
  const title = `Do you still want ${pub}?`;
  const blocks: Block[] = [
    titleBlock(title),
    ...markdownToBlocks(
      `Hi {{first_name|there}},\n\n` +
        `We'd rather write to people who read us than fill an inbox that doesn't want us. ` +
        `If you'd like to keep getting ${pub}, press the button below.\n\n` +
        `If you don't, there's nothing to do: we'll stop sending in ${sunset.GRACE_DAYS} days. ` +
        `You can always sign up again.`,
    ),
  ];
  const m = mailFromSkeleton({ blocks, title }, s.publication_name || "");
  const row = await get<any>(
    `INSERT INTO mails (eyebrow, title, subtitle, byline_name, byline_date, feature_image, blocks, template_slug, audience_id,
                        segment, segment_days)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'inactive', ?) RETURNING *`,
    [m.eyebrow, title, m.subtitle, m.byline_name, m.byline_date, m.feature_image, JSON.stringify(m.blocks), t ? slug : null, id, days],
  );
  return c.json(parseMail(row), 201);
});

// The keep link in an ask. A GET that changes state, on purpose: a scanner
// following it only keeps someone one more round, while a second click would
// lose real readers. Keyed by contact id (a UUID), like unsubscribe.
app.get("/api/keep", async (c) => {
  const id = c.req.query("c") || "";
  const kept = id ? await sunset.keepSubscribed(id) : null;
  const s = await getSettings();
  const name = escapeHtml(s.publication_name || "this newsletter");
  if (!kept) return c.html(page(`<h1>Link expired</h1><p>This link is no longer valid.</p>`), 400);
  return c.html(page(`<h1>You're still subscribed</h1><p>Thanks. ${name} keeps coming to ${escapeHtml(kept.email)}.</p>`));
});

// ── unsubscribe (public, branded) ────────────────────────────────────
//
// Hosted by the app rather than the platform so the page a subscriber lands on
// looks like the publication — and because a bring-your-own-key backend has no
// platform ledger behind it at all. Keyed by contact id, which is a UUID.
//
// GET only confirms: link prefetchers and scanners follow URLs in email, and a
// mutating GET would silently unsubscribe people who never clicked.

async function unsubscribeContact(c: any, contactId: string) {
  const row = (await get<any>("SELECT * FROM contacts WHERE id = ?", [contactId])) as any;
  if (!row) return null;
  await contacts.markUnsubscribed(row.audience_id, row.email);

  // Mirror into the platform ledger so the send path itself refuses them, not
  // just this app. Best-effort: the local status above is what this app hon-
  // ours, and a ledger blip must not leave the subscriber still subscribed.
  // If this person came from the workspace CRM, leave the fact on their
  // timeline there. The CRM never changes the subscription; it only learns.
  if (row.crm_contact_id) {
    const s = await getSettings();
    await crm.logCrmActivity(
      c.env,
      row.crm_contact_id,
      `Unsubscribed from newsletter "${s.publication_name || "newsletter"}"`,
    );
  }

  const token = (c.env as { CLAWNIFY_TOKEN?: string }).CLAWNIFY_TOKEN;
  if (token) {
    try {
      await fetch("https://services.clawnify.com/email/unsubscribes", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: row.email, list_key: row.audience_id, source: "manual" }),
      });
    } catch {
      /* local status already recorded */
    }
  }
  return row;
}

app.get("/api/unsubscribe", async (c) => {
  const id = c.req.query("c") || "";
  const row = id ? ((await get<any>("SELECT * FROM contacts WHERE id = ?", [id])) as any) : null;
  const s = await getSettings();
  const name = escapeHtml(s.publication_name || "this newsletter");
  const body = row
    ? `<h1>Unsubscribe</h1><p>Stop sending ${name} to ${escapeHtml(row.email)}?</p>` +
      `<form method="post" action="/api/unsubscribe?c=${encodeURIComponent(id)}">` +
      `<button type="submit" style="font:inherit;padding:.6rem 1.1rem;border:0;border-radius:.5rem;background:#111;color:#fff;cursor:pointer">Unsubscribe</button></form>`
    : `<h1>Link expired</h1><p>This unsubscribe link is no longer valid.</p>`;
  return c.html(page(body), row ? 200 : 400);
});

app.post("/api/unsubscribe", async (c) => {
  const id = c.req.query("c") || "";
  const row = id ? await unsubscribeContact(c, id) : null;
  const s = await getSettings();
  if (!row) return c.html(page(`<h1>Link expired</h1><p>This link is no longer valid.</p>`), 400);
  return c.html(
    page(
      `<h1>Unsubscribed</h1><p>${escapeHtml(row.email)} will no longer receive ` +
        `${escapeHtml(s.publication_name || "this newsletter")}.</p>`,
    ),
  );
});

// GET /llms.txt and /api/openapi.json: the route index the Clawnify chat reads
// before it calls this app. Last, so every route above is in it.
mountDiscovery(app as any, {
  title: "OpenNewsletter",
  description: "Newsletter studio: issues, subscribers, automations. Start with GET /api/mails/:id/context to work on an issue.",
});

export default app;
