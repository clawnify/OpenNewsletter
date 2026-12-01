/**
 * Per-recipient data in automation emails: the second pass that fills an email
 * with the data an event carried (POST /api/events, src/server/flows.ts).
 *
 * The email renders exactly as it always has (render.ts, merge tags filled for
 * this reader), then src/shared/variables.ts fills what is left: `{{name}}`
 * values, rows repeated with `data-each`, and rows kept or dropped by
 * `data-if` / `data-unless` (a block's each / if / unless settings). The values
 * are the event's data plus the reader as `contact` ({{contact.first_name}}).
 *
 * Nothing a subscriber typed may be read as syntax by that second pass: a first
 * name of `{{@root.secret}}` must print as typed, not as the event's data. So
 * every `{` in a merge value is held as a private-use character while the pass
 * runs, and written back as `&#123;` after it. A merge tag the first pass left
 * as written (one opening a link target, see merge.ts) is made literal the
 * same way.
 *
 * The subject goes through the same pass as text: escaped into HTML, filled,
 * and turned back into one plain line.
 *
 * The reader's own values (`{{contact.*}}`) follow merge.ts's link rule: one
 * may not start a link or image target, or a subscriber would choose where the
 * link goes. linkProblems finds that on the rendered email, and every path
 * that would send it (turn-on, the event check, a send) refuses it. The
 * event's own data comes from the authenticated caller and may.
 */
import { collectFields, fillTemplate, type Field } from "../shared/variables";
import { fillSubject, type MergeValues } from "../shared/merge";
import { esc } from "../shared/email-blocks";
import { renderEmailHtml, type RenderOpts } from "./render";
import type { DesignTokens } from "../shared/design";
import type { Mail, Settings } from "../shared/types";

/** Stands in for `{` inside a merge value until the data pass is done. */
const HELD = "";
/** Where the filled subject goes in the HTML's <title>, which the pass never fills. */
const TITLE = "";
const SENTINELS = /[]/g;
/** A merge tag, as merge.ts matches it. */
const MERGE_TAG = /\{\{(\s*(?:first_name|last_name|email)\s*(?:\|[^{}]*)?)\}\}/g;

/** One email, rendered for one reader and ready for the data pass. */
export interface Prepared {
  html: string;
  /** The subject, merge tags filled, as HTML text. */
  subject: string;
}

export interface Filled {
  html: string;
  subject: string;
  /** Paths the email needs that the data doesn't provide, e.g. `ideas[1].title`. */
  missing: string[];
  /** Values of the wrong kind, e.g. `ideas: expected a list`. */
  invalid: string[];
}

const hold = (s: string | undefined) => (s || "").replace(SENTINELS, "").replace(/\{/g, HELD);

function textToHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function htmlToText(s: string): string {
  return s
    .replace(/<br>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Render `mail` for one reader (their merge values, their links), ready for the data pass. */
export function prepareMail(mail: Mail, design: DesignTokens, settings: Settings, opts: RenderOpts & { merge: MergeValues }): Prepared {
  const merge: MergeValues = { first_name: hold(opts.merge.first_name), last_name: hold(opts.merge.last_name), email: hold(opts.merge.email) };
  const html = renderEmailHtml({ ...mail, title: TITLE }, design, settings, { ...opts, merge }).replace(
    MERGE_TAG,
    (_m, inner: string) => `&#123;&#123;${inner}&#125;&#125;`,
  );
  return { html, subject: textToHtml(fillSubject(mail.title, merge)) };
}

/**
 * The data pass. Strict (a real send, an event's check): every value the
 * email reaches must be there, and gaps come back in `missing`. Lenient (a
 * preview with example values): unset `{{tokens}}` stay visible.
 * Throws TemplateTooLargeError when repeated rows would balloon the email.
 */
export function fillPrepared(p: Prepared, values: Record<string, unknown>, strict: boolean): Filled {
  const s = fillTemplate(p.subject, values, { strict });
  const b = fillTemplate(p.html, values, { strict });
  const subject = htmlToText(s.html).replace(/\r?\n/g, " ").split(HELD).join("{");
  const html = b.html.replace(TITLE, esc(subject)).split(HELD).join("&#123;");
  return {
    html,
    subject,
    missing: [...new Set([...s.missing, ...b.missing])],
    invalid: [...new Set([...s.invalid, ...b.invalid])],
  };
}

/** What the data pass offers an email: the event's data, and the reader as `contact`. */
export function dataValues(data: Record<string, unknown>, reader: MergeValues): Record<string, unknown> {
  return { ...data, contact: { first_name: reader.first_name || "", last_name: reader.last_name || "", email: reader.email || "" } };
}

/**
 * A reader's value at the very start of a link or image target: the attribute
 * positions merge.ts refuses for merge tags (markdown links are `href` by now).
 * After a fixed prefix (`https://example.com/?e={{contact.email}}`) it's fine.
 */
const CONTACT_LINK = /\b(href|src)\s*=\s*["']?\s*\{\{\s*((?:@root\.)?contact(?:\.[A-Za-z_][\w-]*)*)\s*\}\}/gi;

/** Reader values that would choose where a link goes, as messages naming the fix. */
export function linkProblems(emails: Prepared[]): string[] {
  const out = new Set<string>();
  for (const p of emails) {
    for (const m of p.html.matchAll(CONTACT_LINK)) {
      out.add(
        `{{${m[2]}}} starts a link (${m[1].toLowerCase()}), so a subscriber's own value would choose where it goes. ` +
          `Start the link with a fixed address and put the value after it (https://example.com/?email={{contact.email}}), ` +
          `or show the value as text with a merge tag such as {{first_name}}.`,
      );
    }
  }
  return [...out];
}

/** Every variable the emails use, `contact` included, plus malformed syntax and unsafe links worth naming. */
export function usedFields(emails: Prepared[]): { fields: Field[]; problems: string[] } {
  const r = collectFields(emails.flatMap((p) => [p.subject, p.html]));
  return { fields: r.fields, problems: [...r.problems, ...linkProblems(emails)] };
}

/**
 * The values a caller must send: every variable the emails use, except the
 * reader (`contact.*`), which the app fills from the contact itself.
 */
export function callerFields(emails: Prepared[]): { fields: Field[]; problems: string[] } {
  const r = usedFields(emails);
  return { fields: r.fields.filter((f) => f.name !== "contact" && !f.name.startsWith("contact.")), problems: r.problems };
}
