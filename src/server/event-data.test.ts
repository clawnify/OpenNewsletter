// The data pass on a rendered email: blocks repeated and shown by the event's
// data, the subject filled as text, and nothing a subscriber typed ever read
// as a variable.
import { describe, expect, it } from "vitest";
import { renderEmailHtml } from "./render";
import { callerFields, dataValues, fillPrepared, linkProblems, prepareMail, usedFields } from "./event-data";
import { DEFAULT_DESIGN } from "../shared/design";
import { SAMPLE_VALUES } from "../shared/merge";
import type { Block, Mail, Settings } from "../shared/types";

const settings = { publication_name: "Pub", logo: "", from_name: "", from_email: "a@b.co", senders: [], default_audience_id: null, footer_text: "", crm_app_id: null, sources: [] } as Settings;

function mail(blocks: Block[], title = "Issue"): Mail {
  return {
    id: 1, eyebrow: "", title, preheader: "", subtitle: "", byline_name: "", byline_date: "", feature_image: "",
    blocks, design: null, design_mobile: null, template_slug: null, audience_id: null, status: "draft",
    broadcast_id: null, scheduled_at: null, sent_at: null, created_at: "", updated_at: "",
  } as Mail;
}

const reader = { first_name: "Ana", last_name: "Lopez", email: "ana@example.com" };
const prep = (blocks: Block[], title?: string, merge = reader) => prepareMail(mail(blocks, title), DEFAULT_DESIGN, settings, { merge });
const fill = (blocks: Block[], data: Record<string, unknown>, opts: { title?: string; merge?: typeof reader; strict?: boolean } = {}) =>
  fillPrepared(prep(blocks, opts.title, opts.merge ?? reader), dataValues(data, opts.merge ?? reader), opts.strict ?? true);

const card: Block[] = [
  { id: "h", type: "heading", level: 2, text: "{{title}}", each: "ideas" },
  { id: "t", type: "text", md: "{{body}} ({{@root.month}})", each: "ideas" },
  { id: "b", type: "button", text: "Open", href: "{{url}}", align: "left", each: "ideas" },
];
const ideas = [
  { title: "First idea", body: "Do one", url: "https://example.com/1" },
  { title: "Second idea", body: "Do two", url: "https://example.com/2" },
];

describe("blocks repeated per item", () => {
  it("wraps consecutive blocks with the same list into one repeated row", () => {
    const html = renderEmailHtml(mail([{ id: "i", type: "text", md: "Hi" }, ...card, { id: "o", type: "text", md: "Bye" }]), DEFAULT_DESIGN, settings);
    expect(html.match(/data-each="ideas"/g)).toHaveLength(1);
    // The card's three blocks are rows of one nested table inside that row.
    const row = html.slice(html.indexOf('data-each="ideas"'));
    expect(row.indexOf("{{title}}")).toBeLessThan(row.indexOf("{{url}}"));
  });

  it("repeats the whole card per item, in order, with names read from the item", () => {
    const r = fill([{ id: "i", type: "text", md: "Your ideas for {{month}}" }, ...card, { id: "o", type: "text", md: "Bye" }], { month: "December", ideas });
    expect(r.missing).toEqual([]);
    expect(r.invalid).toEqual([]);
    const at = (s: string) => r.html.indexOf(s);
    expect(at("First idea")).toBeGreaterThan(at("Your ideas for December"));
    expect(at("Do one (December)")).toBeGreaterThan(at("First idea"));
    expect(at('href="https://example.com/1"')).toBeGreaterThan(at("Do one"));
    expect(at("Second idea")).toBeGreaterThan(at('href="https://example.com/1"'));
    expect(at('href="https://example.com/2"')).toBeGreaterThan(at("Do two"));
    expect(r.html.match(/Bye/g)).toHaveLength(1);
    expect(r.html.match(/>Open</g)).toHaveLength(2);
  });

  it("names inside a repeat refer to the item only: an outer value doesn't fill an item's gap", () => {
    const r = fill(card, { month: "December", title: "Outer", ideas: [ideas[0], { body: "x", url: "https://e.com" }] });
    expect(r.missing).toEqual(["ideas[1].title"]);
  });

  it("separate groups for different lists, or the same list split by another block", () => {
    const blocks: Block[] = [
      { id: "a", type: "text", md: "{{.}}", each: "tags" },
      { id: "b", type: "text", md: "{{name}}", each: "products" },
      { id: "c", type: "divider" },
      { id: "d", type: "text", md: "{{name}}", each: "products" },
    ];
    const html = renderEmailHtml(mail(blocks), DEFAULT_DESIGN, settings);
    expect(html.match(/data-each="products"/g)).toHaveLength(2);
    expect(html.match(/data-each="tags"/g)).toHaveLength(1);
  });

  it("an empty list leaves the card out", () => {
    const r = fill([{ id: "i", type: "text", md: "Top" }, ...card], { month: "May", ideas: [] });
    expect(r.missing).toEqual([]);
    expect(r.html).toContain("Top");
    expect(r.html).not.toContain(">Open<");
  });
});

describe("blocks shown on a condition", () => {
  const blocks: Block[] = [
    { id: "d", type: "text", md: "Save {{discount}}", if: "discount" },
    { id: "n", type: "text", md: "Full price this month", unless: "discount" },
  ];

  it("keeps a show-if block only when its value is set, a hide-if block only when it isn't", () => {
    const on = fill(blocks, { discount: "20%" });
    expect(on.html).toContain("Save 20%");
    expect(on.html).not.toContain("Full price");
    const off = fill(blocks, {});
    expect(off.missing).toEqual([]);
    expect(off.html).not.toContain("Save");
    expect(off.html).toContain("Full price this month");
  });

  it("a condition inside a repeated card reads the item", () => {
    const r = fill(
      [
        { id: "t", type: "text", md: "{{name}}", each: "products" },
        { id: "s", type: "text", md: "On sale", each: "products", if: "sale" },
      ],
      { products: [{ name: "Mug", sale: true }, { name: "Cap" }] },
    );
    expect(r.html.match(/On sale/g)).toHaveLength(1);
    expect(r.html.indexOf("On sale")).toBeLessThan(r.html.indexOf("Cap"));
  });
});

describe("the data pass, strict", () => {
  it("reports every gap and wrong kind by path", () => {
    expect(fill(card, { month: "May" }).missing).toEqual(["ideas"]);
    expect(fill(card, { month: "May", ideas: "nope" }).invalid).toEqual(["ideas: expected a list"]);
  });

  it("fills the subject as plain text, from the event and the reader", () => {
    const r = fill([{ id: "h", type: "heading", level: 1, text: "x" }], { month: "Dec & Jan" }, { title: "{{month}} ideas for {{contact.first_name}}" });
    expect(r.missing).toEqual([]);
    expect(r.subject).toBe("Dec & Jan ideas for Ana");
    expect(r.html).toContain("<title>Dec &amp; Jan ideas for Ana</title>");
  });

  it("offers the reader as contact, and an event can't replace it", () => {
    const r = fill([{ id: "t", type: "text", md: "For {{contact.email}}" }], { contact: { email: "spoof@example.com" } });
    expect(r.html).toContain("For ana@example.com");
  });

  it("keeps working merge tags, and a merge tag left in a link stays literal instead of becoming a gap", () => {
    const r = fill([
      { id: "t", type: "text", md: "Hi {{first_name|there}}" },
      { id: "b", type: "button", text: "Go", href: "https://example.com/?e={{email}}", align: "left" },
    ], {});
    expect(r.missing).toEqual([]);
    expect(r.html).toContain("Hi Ana");
    expect(r.html).toContain('href="https://example.com/?e=&#123;&#123;email&#125;&#125;"');
  });

  it("passes an HTML block's own data-each and data-if through", () => {
    const html = '<table><tr data-each="items"><td>{{name}}</td></tr></table><p data-if="note">{{note}}</p>';
    const r = fill([{ id: "x", type: "html", html }], { items: [{ name: "A" }, { name: "B" }] });
    expect(r.missing).toEqual([]);
    // The attributes stay on the output (inert in mail clients), as in OpenSlides.
    expect(r.html).toContain('<tr data-each="items"><td>A</td></tr><tr data-each="items"><td>B</td></tr>');
    expect(r.html).not.toContain("<p data-if");
  });
});

// A first name comes from a public signup form. Whatever it says, the data
// pass must print it, never read it.
describe("a subscriber's value is never read as a variable", () => {
  const evil = { first_name: "{{@root.secret}}", last_name: '<p data-if="secret">x</p>', email: "ana@example.com" };
  const blocks: Block[] = [{ id: "t", type: "text", md: "Hi {{first_name}} {{last_name}}" }];

  it("in the body, the preheader and the subject", () => {
    const m = { ...mail(blocks, "For {{first_name}}"), preheader: "{{first_name}}" };
    const r = fillPrepared(prepareMail(m, DEFAULT_DESIGN, settings, { merge: evil }), dataValues({ secret: "TOPSECRET" }, evil), true);
    expect(r.missing).toEqual([]);
    expect(r.html).not.toContain("TOPSECRET");
    expect(r.subject).not.toContain("TOPSECRET");
    expect(r.html).toContain("Hi &#123;&#123;@root.secret}} &lt;p data-if=&quot;secret&quot;&gt;x&lt;/p&gt;");
    expect(r.subject).toBe("For {{@root.secret}}");
  });

  it("as contact.first_name too", () => {
    const r = fill([{ id: "t", type: "text", md: "Hi {{contact.first_name}}" }], { secret: "TOPSECRET" }, { merge: evil });
    expect(r.html).not.toContain("TOPSECRET");
    expect(r.html).toContain("Hi {{@root.secret}}");
  });

  it("an unfilled sample render reports no variables for a plain issue", () => {
    const p = prepareMail(mail([{ id: "t", type: "text", md: "Hi {{first_name|there}}" }]), DEFAULT_DESIGN, settings, { merge: SAMPLE_VALUES });
    expect(usedFields([p]).fields).toEqual([]);
  });
});

describe("the fields a caller sends", () => {
  it("lists the event's values, never the reader's", () => {
    const p = prepareMail(mail([...card, { id: "c", type: "text", md: "{{contact.first_name}}", if: "vip" }], "{{month}}"), DEFAULT_DESIGN, settings, { merge: SAMPLE_VALUES });
    const { fields } = callerFields([p]);
    expect(fields.map((f) => f.name)).toEqual(["month", "ideas", "vip"]);
    expect(fields.find((f) => f.name === "ideas")?.fields?.map((f) => f.name)).toEqual(["title", "body", "url"]);
  });
});

// merge.ts's link rule, for the reader's values: a subscriber's own value may
// not choose where a link goes. The event's data comes from the caller and may.
describe("a reader's value never starts a link", () => {
  const problems = (blocks: Block[]) => linkProblems([prep(blocks)]);

  it("is refused at the start of an href or src, however it got there", () => {
    const cases: Block[] = [
      { id: "b", type: "button", text: "Go", href: "{{contact.email}}", align: "left" },
      { id: "t", type: "text", md: "[Open]({{contact.first_name}})" },
      { id: "i", type: "image", src: "{{ contact.last_name }}", alt: "", caption: "", href: "" },
      { id: "l", type: "image", src: "https://example.com/a.png", alt: "", caption: "", href: "{{@root.contact.email}}" },
      { id: "h", type: "html", html: "<a href=' {{contact.email}}'>x</a>" },
    ];
    for (const b of cases) {
      const found = problems([b]);
      expect(found, JSON.stringify(b)).toHaveLength(1);
      expect(found[0]).toContain("starts a link");
      expect(found[0]).toContain("fixed address");
    }
    expect(problems([cases[0]])[0]).toMatch(/^\{\{contact\.email\}\} starts a link \(href\)/);
    expect(usedFields([prep([cases[2]])]).problems[0]).toContain("{{contact.last_name}} starts a link (src)");
  });

  it("is allowed after a fixed prefix, and in text", () => {
    expect(problems([
      { id: "b", type: "button", text: "Hi {{contact.first_name}}", href: "https://example.com/?e={{contact.email}}", align: "left" },
      { id: "t", type: "text", md: "Hi {{contact.first_name}}, [manage](https://example.com/u/{{contact.email}})" },
    ])).toEqual([]);
  });

  it("the event's own data may start a link", () => {
    expect(problems([{ id: "b", type: "button", text: "Open", href: "{{url}}", align: "left", each: "ideas" }])).toEqual([]);
  });
});
