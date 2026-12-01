// POST /api/events and GET /api/flows/:id/fields against the app as a whole:
// an event enrolls existing subscribers only, checks its data against every
// email first, enrolls once per id, and the email goes out filled, or the
// person leaves the automation rather than get a half-filled one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wakes: { payload: { enrollment_id: string; wake_seq: number } }[] = [];
vi.mock("@clawnify/queue", () => ({
  enqueueJob: async (_env: unknown, job: { payload: { enrollment_id: string; wake_seq: number } }) => { wakes.push(job); },
  verifyDelivery: async () => true,
}));

let app: typeof import("./index").default;

declare const process: { getBuiltinModule(id: string): any };
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { readFileSync } = process.getBuiltinModule("node:fs");

let db: any;
let env: Record<string, unknown>;
let sent: { to: string; subject: string; html: string; from?: string; reply_to?: string }[];
beforeEach(async () => {
  vi.resetModules();
  app = (await import("./index")).default;
  wakes.length = 0;
  sent = [];
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  env = {
    RESEND_API_KEY: "re_test",
    CLAWNIFY_TOKEN: "clw_test",
    STORAGE: {
      async query(sql: string, params: unknown[] = []) {
        const stmt = db.prepare(sql);
        if (/^\s*(select|with|pragma)\b/i.test(sql) || /\breturning\b/i.test(sql)) return { rows: stmt.all(...(params as any[])) };
        stmt.run(...(params as any[]));
        return { rows: [] };
      },
    },
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/emails") {
      const b = JSON.parse(String(init?.body));
      sent.push({ to: Array.isArray(b.to) ? b.to[0] : b.to, subject: b.subject, html: b.html, from: b.from, reply_to: b.reply_to });
      return Response.json({ id: `msg_${sent.length}` });
    }
    if (url.pathname === "/domains") return Response.json({ data: [{ id: "dom_1", name: "example.com", status: "verified" }] });
    return new Response("unexpected", { status: 500 });
  });
  db.prepare(`INSERT INTO audiences (id, name) VALUES ('aud_a', 'Members'), ('aud_b', 'Others')`).run();
  const contact = db.prepare(`INSERT INTO contacts (id, audience_id, email, first_name, status, consent_source) VALUES (?, ?, ?, ?, ?, 'manual')`);
  contact.run("con_ana", "aud_a", "ana@example.com", "Ana", "subscribed");
  contact.run("con_bo", "aud_a", "bo@example.com", "Bo", "unsubscribed");
  contact.run("con_cy", "aud_a", "cy@example.com", "Cy", "pending");
  contact.run("con_dee", "aud_b", "dee@example.com", "Dee", "subscribed"); // another list
});
afterEach(() => vi.unstubAllGlobals());

const ORIGIN = "https://news.apps.clawnify.com"; // where the queue can deliver wakes
type Reply = { status: number; json(): Promise<any>; text(): Promise<string> };
const call = async (method: string, path: string, body?: unknown): Promise<Reply> =>
  app.request(`${ORIGIN}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env);

const CARD = [
  { id: "h1", type: "heading", level: 1, text: "Your {{month}} ideas, {{contact.first_name}}" },
  { id: "ih", type: "heading", level: 2, text: "{{title}}", each: "ideas" },
  { id: "it", type: "text", md: "{{body}}", each: "ideas" },
  { id: "ib", type: "button", text: "Open", href: "{{url}}", align: "left", each: "ideas" },
  { id: "pro", type: "text", md: "A tip for Pro: {{pro_tip}}", if: "pro_tip" },
];
const IDEAS = [
  { title: "Weekly digest", body: "Send a Friday summary.", url: "https://example.com/i/1" },
  { title: "Invoice nudges", body: "Remind after 7 days.", url: "https://example.com/i/2" },
];

/** A live event automation on aud_a with one email using the card above. */
async function eventFlow(event = "monthly_ideas", blocks: unknown[] = CARD) {
  await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
  const flow = await (await call("POST", "/api/flows", { trigger: "api_event", event, audience_id: "aud_a" })).json();
  await call("POST", `/api/flows/${flow.id}/steps`, { after: null, kind: "email" });
  const detail = await (await call("GET", `/api/flows/${flow.id}`)).json();
  const mailId = JSON.parse(detail.steps.find((s: any) => s.kind === "email").config).mail_id;
  expect((await call("PUT", `/api/mails/${mailId}`, { blocks })).status).toBe(200);
  const on = await call("POST", `/api/flows/${flow.id}/status`, { status: "live" });
  expect(on.status).toBe(200);
  return { flowId: flow.id as string, mailId: mailId as number };
}

const post = (body: Record<string, unknown>) => call("POST", "/api/events", body);
const enrollments = () => db.prepare(`SELECT * FROM flow_enrollments ORDER BY entered_at`).all();
/** Fire every wake booked so far, as the queue would. */
async function drainWakes() {
  while (wakes.length) {
    const w = wakes.shift()!;
    expect((await call("POST", "/api/jobs/flow-step", w.payload)).status).toBe(200);
  }
}

describe("creating an event automation", () => {
  it("needs an event name, starts blank, and re-enters on every event", async () => {
    expect((await call("POST", "/api/flows", { trigger: "api_event" })).status).toBe(400);
    expect((await call("POST", "/api/flows", { trigger: "api_event", event: "has space" })).status).toBe(400);
    const flow = await (await call("POST", "/api/flows", { trigger: "api_event", event: "monthly_ideas", audience_id: "aud_a" })).json();
    expect(flow.trigger_type).toBe("api_event");
    expect(JSON.parse(flow.trigger_config)).toEqual({ audience_id: "aud_a", event: "monthly_ideas" });
    expect(flow.reentry).toBe("always");
    const renamed = await (await call("PATCH", `/api/flows/${flow.id}`, { event: "ideas_v2" })).json();
    expect(JSON.parse(renamed.trigger_config).event).toBe("ideas_v2");
  });
});

describe("GET /api/flows/:id/fields", () => {
  it("lists what the emails use, with a complete example, and leaves the reader out", async () => {
    const { flowId } = await eventFlow();
    const r = await (await call("GET", `/api/flows/${flowId}/fields`)).json();
    expect(r.event).toBe("monthly_ideas");
    expect(r.fields).toEqual([
      { name: "month", type: "text", optional: false },
      {
        name: "ideas", type: "list", optional: false,
        fields: [{ name: "title", type: "text", optional: false }, { name: "body", type: "text", optional: false }, { name: "url", type: "text", optional: false }],
      },
      { name: "pro_tip", type: "text", optional: true },
    ]);
    expect(r.example).toEqual({ month: "<month>", ideas: [{ title: "<title>", body: "<body>", url: "<url>" }] });
    // The example is a valid event as it stands.
    expect((await post({ email: "ana@example.com", event: "monthly_ideas", data: r.example })).status).toBe(200);
    expect((await call("GET", "/api/flows/nope/fields")).status).toBe(404);
  });
});

describe("POST /api/events", () => {
  it("enrolls a subscriber, and the email goes out filled with their data", async () => {
    const { flowId } = await eventFlow();
    const res = await post({ id: "evt-1", email: " Ana@Example.com ", event: "monthly_ideas", data: { month: "December", ideas: IDEAS } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.flows).toHaveLength(1);
    expect(body.flows[0]).toMatchObject({ flow_id: flowId, result: "enrolled" });
    const [enr] = enrollments();
    expect(enr.event_id).toBe("evt-1");
    expect(JSON.parse(enr.trigger_payload)).toEqual({
      first_name: "Ana", last_name: "", email: "ana@example.com",
      event: { id: "evt-1", name: "monthly_ideas", data: { month: "December", ideas: IDEAS } },
    });

    await drainWakes();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("ana@example.com");
    expect(sent[0].subject).toBe("Your December ideas, Ana");
    const html = sent[0].html;
    expect(html.indexOf("Weekly digest")).toBeLessThan(html.indexOf("Invoice nudges"));
    expect(html).toContain('href="https://example.com/i/2"');
    expect(html).not.toContain("A tip for Pro"); // no pro_tip: the block is left out
    expect(html).not.toMatch(/\{\{/);
    expect(enrollments()[0].state).toBe("completed");
  });

  it("never enrolls, creates or subscribes anyone who isn't already subscribed to the list", async () => {
    await eventFlow();
    const data = { month: "May", ideas: IDEAS };
    const reason = async (email: string) => (await (await post({ email, event: "monthly_ideas", data })).json()).flows[0];
    expect(await reason("nobody@example.com")).toMatchObject({ result: "skipped", reason: "not_found" });
    expect(await reason("bo@example.com")).toMatchObject({ result: "skipped", reason: "unsubscribed" });
    expect(await reason("cy@example.com")).toMatchObject({ result: "skipped", reason: "pending" });
    expect(await reason("dee@example.com")).toMatchObject({ result: "skipped", reason: "not_found" }); // subscribed, but to another list
    expect(enrollments()).toHaveLength(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM contacts`).get().n).toBe(4);
    expect(db.prepare(`SELECT status FROM contacts WHERE id = 'con_cy'`).get().status).toBe("pending");
  });

  it("enrolls once per event id, however often it is posted; a new id is a new journey", async () => {
    await eventFlow();
    const ev = { id: "ideas-2026-12-ana", email: "ana@example.com", event: "monthly_ideas", data: { month: "Dec", ideas: IDEAS } };
    expect((await (await post(ev)).json()).flows[0].result).toBe("enrolled");
    // Again while the first is still waiting to send, and again after it finished.
    expect((await (await post(ev)).json()).flows[0]).toMatchObject({ result: "skipped", reason: "duplicate_event" });
    await drainWakes();
    expect((await (await post(ev)).json()).flows[0]).toMatchObject({ result: "skipped", reason: "duplicate_event" });
    expect(sent).toHaveLength(1);

    expect((await (await post({ ...ev, id: "ideas-2027-01-ana" })).json()).flows[0].result).toBe("enrolled");
    await drainWakes();
    expect(sent).toHaveLength(2);
    expect(enrollments()).toHaveLength(2);
  });

  it("refuses data that doesn't fill the emails with a 422 naming each gap, and enrolls nobody", async () => {
    const { flowId } = await eventFlow();
    const missing = await post({ email: "ana@example.com", event: "monthly_ideas", data: { month: "May", ideas: [IDEAS[0], { title: "x", body: "y" }], idea: [] } });
    expect(missing.status).toBe(422);
    const m = await missing.json();
    expect(m).toMatchObject({ error: "missing_values", missing: ["ideas[1].url"], invalid: [], unused: ["idea"], flow_ids: [flowId] });
    expect(m.hint).toContain(`/api/flows/${flowId}/fields`);

    const noData = await (await post({ email: "ana@example.com", event: "monthly_ideas" })).json();
    expect(noData.missing).toEqual(["month", "ideas"]);

    const invalid = await post({ email: "ana@example.com", event: "monthly_ideas", data: { month: "May", ideas: "three" } });
    expect(invalid.status).toBe(422);
    expect((await invalid.json()).invalid).toEqual(["ideas: expected a list"]);

    // Checked whoever the contact is: the gap is the caller's.
    expect((await post({ email: "nobody@example.com", event: "monthly_ideas", data: {} })).status).toBe(422);
    expect(enrollments()).toHaveLength(0);
  });

  it("answers with an empty list when nothing listens, and 400 for a malformed body", async () => {
    await eventFlow();
    const none = await (await post({ email: "ana@example.com", event: "other_event", data: {} })).json();
    expect(none.flows).toEqual([]);
    expect(none.note).toContain("other_event");
    expect((await post({ email: "ana@example.com", data: {} })).status).toBe(400);
    expect((await post({ email: "not-an-email", event: "monthly_ideas" })).status).toBe(400);
    expect((await post({ email: "ana@example.com", event: "monthly_ideas", data: [1] })).status).toBe(400);
    expect((await post({ email: "ana@example.com", event: "monthly_ideas", id: "" })).status).toBe(400);
    expect((await call("POST", "/api/events", "not json")).status).toBe(400);
  });

  it("a paused automation doesn't listen", async () => {
    const { flowId } = await eventFlow();
    await call("POST", `/api/flows/${flowId}/status`, { status: "paused" });
    expect((await (await post({ email: "ana@example.com", event: "monthly_ideas", data: {} })).json()).flows).toEqual([]);
  });
});

describe("at send time", () => {
  it("an email edited since the event, which the data no longer fills, exits the person instead of sending", async () => {
    const { mailId } = await eventFlow();
    await post({ email: "ana@example.com", event: "monthly_ideas", data: { month: "May", ideas: IDEAS } });
    await call("PUT", `/api/mails/${mailId}`, { blocks: [...CARD, { id: "new", type: "text", md: "Code: {{coupon}}" }] });
    await drainWakes();
    expect(sent).toHaveLength(0);
    const [enr] = enrollments();
    expect(enr.state).toBe("exited");
    expect(enr.exit_reason).toBe("missing_data");
    const ev = db.prepare(`SELECT outcome, detail FROM flow_step_events WHERE outcome = 'failed'`).get();
    expect(ev.detail).toContain("coupon is missing");
  });

  it("a subscriber-made enrollment (no event) still renders as before", async () => {
    await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
    const flow = await (await call("POST", "/api/flows", { prebuilt: "blank", audience_id: "aud_a" })).json();
    await call("POST", `/api/flows/${flow.id}/steps`, { after: null, kind: "email" });
    const detail = await (await call("GET", `/api/flows/${flow.id}`)).json();
    const step = detail.steps.find((s: any) => s.kind === "email");
    const mailId = JSON.parse(step.config).mail_id;
    await call("PUT", `/api/mails/${mailId}`, { blocks: [{ id: "h", type: "heading", level: 1, text: "Welcome, {{first_name|friend}}" }] });
    expect((await call("POST", `/api/flows/${flow.id}/status`, { status: "live" })).status).toBe(200);
    // A payload as written before events existed: the bare merge snapshot.
    db.prepare(`INSERT INTO flow_enrollments (id, flow_id, contact_id, state, current_step_id, due_at, trigger_payload)
                VALUES ('enr_old', ?, 'con_ana', 'waiting', ?, '2000-01-01T00:00:00.000Z', '{"first_name":"Ana","last_name":"","email":"ana@example.com"}')`)
      .run(flow.id, step.id);
    expect((await call("POST", "/api/jobs/flow-step", { enrollment_id: "enr_old", wake_seq: 0 })).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("Welcome, Ana");
  });

  it("a welcome automation's email that uses event data can't be turned on", async () => {
    await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
    const flow = await (await call("POST", "/api/flows", { prebuilt: "blank", audience_id: "aud_a" })).json();
    await call("POST", `/api/flows/${flow.id}/steps`, { after: null, kind: "email" });
    const detail = await (await call("GET", `/api/flows/${flow.id}`)).json();
    const mailId = JSON.parse(detail.steps.find((s: any) => s.kind === "email").config).mail_id;
    await call("PUT", `/api/mails/${mailId}`, { blocks: CARD });
    const on = await call("POST", `/api/flows/${flow.id}/status`, { status: "live" });
    expect(on.status).toBe(400);
    expect((await on.json()).issues[0].message).toContain("only an automation started by an event fills");
  });
});

describe("a reader's value starting a link", () => {
  const UNSAFE = { id: "x", type: "button", text: "Mine", href: "{{contact.email}}", align: "left" };

  it("can't be turned on, and a fixed prefix fixes it", async () => {
    await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
    const flow = await (await call("POST", "/api/flows", { trigger: "api_event", event: "monthly_ideas", audience_id: "aud_a" })).json();
    await call("POST", `/api/flows/${flow.id}/steps`, { after: null, kind: "email" });
    const detail = await (await call("GET", `/api/flows/${flow.id}`)).json();
    const mailId = JSON.parse(detail.steps.find((s: any) => s.kind === "email").config).mail_id;
    await call("PUT", `/api/mails/${mailId}`, { blocks: [...CARD, UNSAFE] });
    const on = await call("POST", `/api/flows/${flow.id}/status`, { status: "live" });
    expect(on.status).toBe(400);
    expect((await on.json()).issues[0].message).toContain("{{contact.email}} starts a link (href)");
    expect((await (await call("GET", `/api/flows/${flow.id}/fields`)).json()).problems[0]).toContain("starts a link");
    await call("PUT", `/api/mails/${mailId}`, { blocks: [...CARD, { ...UNSAFE, href: "https://example.com/me?e={{contact.email}}" }] });
    expect((await call("POST", `/api/flows/${flow.id}/status`, { status: "live" })).status).toBe(200);
  });

  it("an email edited that way after turn-on refuses events, and exits anyone already waiting", async () => {
    const { mailId } = await eventFlow();
    await post({ email: "ana@example.com", event: "monthly_ideas", data: { month: "May", ideas: IDEAS } });
    await call("PUT", `/api/mails/${mailId}`, { blocks: [...CARD, UNSAFE] });

    const refused = await post({ id: "later", email: "ana@example.com", event: "monthly_ideas", data: { month: "May", ideas: IDEAS } });
    expect(refused.status).toBe(422);
    const r = await refused.json();
    expect(r.error).toBe("unsafe_link");
    expect(r.problems[0]).toContain("{{contact.email}} starts a link");

    await drainWakes();
    expect(sent).toHaveLength(0);
    const [enr] = enrollments();
    expect(enr.state).toBe("exited");
    expect(enr.exit_reason).toBe("unsafe_link");
    expect(enrollments()).toHaveLength(1);
  });

  it("is named by an issue's preflight", async () => {
    await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
    const m = await (await call("POST", "/api/mails", {})).json();
    await call("PUT", `/api/mails/${m.id}`, { blocks: [UNSAFE] });
    const pre = await (await call("GET", `/api/mails/${m.id}/preflight`)).json();
    expect(pre.checks.find((c: any) => c.id === "variables").detail).toContain("{{contact.email}} starts a link");
  });
});

describe("an issue that uses event data", () => {
  async function issue() {
    await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
    const m = await (await call("POST", "/api/mails", {})).json();
    await call("PUT", `/api/mails/${m.id}`, { blocks: CARD, audience_id: "aud_a" });
    return m.id as number;
  }

  it("is flagged by preflight and refused by send and schedule, instead of mailing raw tags", async () => {
    const id = await issue();
    const pre = await (await call("GET", `/api/mails/${id}/preflight`)).json();
    const check = pre.checks.find((c: any) => c.id === "variables");
    expect(check.level).toBe("fail");
    expect(check.detail).toContain("(month, contact.first_name, ideas, pro_tip)");
    const now = await call("POST", `/api/mails/${id}/send`, {});
    expect(now.status).toBe(400);
    expect((await now.json()).error).toContain("only an automation started by an event fills");
    const later = await call("POST", `/api/mails/${id}/send`, { scheduled_at: new Date(Date.now() + 86400_000).toISOString() });
    expect(later.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("an ordinary issue gets no such check", async () => {
    await call("PUT", "/api/settings", { from_name: "Pub", from_email: "news@example.com" });
    const m = await (await call("POST", "/api/mails", {})).json();
    const pre = await (await call("GET", `/api/mails/${m.id}/preflight`)).json();
    expect(pre.checks.map((c: any) => c.id)).not.toContain("variables");
  });
});

describe("previewing an event automation's email", () => {
  it("fills example values where the event's data goes", async () => {
    const { mailId } = await eventFlow();
    const html = await (await call("GET", `/api/mails/${mailId}/preview`)).text();
    expect(html).toContain("&lt;title&gt;");
    expect(html).toContain("Your &lt;month&gt; ideas, Alex");
  });
});

describe("an event that names its sender", () => {
  const SENDER = { name: "Pedro, Acme's agent", email: "pedro@example.com", reply_to: "pedro-inbox@example.com" };
  const data = { month: "December", ideas: IDEAS };

  it("is refused unless the automation lets the event choose the sender", async () => {
    const { flowId } = await eventFlow();
    const res = await post({ email: "ana@example.com", event: "monthly_ideas", data, sender: SENDER });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "sender_not_allowed", flow_ids: [flowId] });
    expect(enrollments()).toHaveLength(0);
  });

  it("goes out from that sender, with replies to its reply-to, once the automation allows it", async () => {
    const { flowId } = await eventFlow();
    expect((await call("PATCH", `/api/flows/${flowId}`, { sender_from_event: true })).status).toBe(200);
    const res = await post({ id: "e1", email: "ana@example.com", event: "monthly_ideas", data, sender: SENDER });
    expect(res.status).toBe(200);
    await drainWakes();
    expect(sent).toHaveLength(1);
    // Quoted, so the comma in the name can't split the header.
    expect(sent[0].from).toBe('"Pedro, Acme\'s agent" <pedro@example.com>');
    expect(sent[0].reply_to).toBe("pedro-inbox@example.com");
  });

  it("without a sender, the same automation still sends from Settings", async () => {
    const { flowId } = await eventFlow();
    await call("PATCH", `/api/flows/${flowId}`, { sender_from_event: true });
    expect((await post({ email: "ana@example.com", event: "monthly_ideas", data })).status).toBe(200);
    await drainWakes();
    expect(sent[0].from).toBe("Pub <news@example.com>");
    expect(sent[0].reply_to).toBeUndefined();
  });

  it("must be on a domain verified with the provider, and well formed", async () => {
    const { flowId } = await eventFlow();
    await call("PATCH", `/api/flows/${flowId}`, { sender_from_event: true });
    const other = await post({ email: "ana@example.com", event: "monthly_ideas", data, sender: { ...SENDER, email: "pedro@elsewhere.com" } });
    expect(other.status).toBe(422);
    expect(await other.json()).toMatchObject({ error: "unverified_sender_domain", domain: "elsewhere.com" });
    for (const bad of [{ ...SENDER, name: "Evil\r\nBcc: x@y.z" }, { ...SENDER, name: "<x>" }, { ...SENDER, email: "nope" }, { ...SENDER, reply_to: "nope" }, "pedro@example.com"]) {
      expect((await post({ email: "ana@example.com", event: "monthly_ideas", data, sender: bad })).status).toBe(400);
    }
    expect(enrollments()).toHaveLength(0);
  });

  it("can only be allowed on an automation an event starts", async () => {
    const flow = await (await call("POST", "/api/flows", { audience_id: "aud_a" })).json();
    expect((await call("PATCH", `/api/flows/${flow.id}`, { sender_from_event: true })).status).toBe(400);
  });
});
