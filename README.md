<img src="readme-banner.png" alt="OpenNewsletter preview" width="100%" />

# OpenNewsletter — The Open-Source Mailchimp & beehiiv Alternative

[![Deploy with Clawnify](https://app.clawnify.com/deploy-button.svg)](https://app.clawnify.com/deploy?repo=clawnify/OpenNewsletter)

Part of the [Clawnify v1 library](https://www.clawnify.com/v1/newsletter-publishing?utm_source=github&utm_medium=readme&utm_campaign=OpenNewsletter): working internal apps you add to your workspace and adapt to your business.

A **generation-first newsletter studio**. Describe a newsletter and let AI draft
it, design it live with [DESIGN.md](https://github.com/google-labs-code/design.md)
tokens, and send it to a subscriber list **you own**. Built with
**React + Tailwind CSS + Hono + D1**, deploys to Cloudflare Workers via
[Clawnify](https://clawnify.com).

A self-hostable, open-source alternative to **Mailchimp**, **beehiiv**,
**Substack**, and **ConvertKit** — the AI editor, the brand controls, and the
sending pipeline, fully yours. No per-subscriber pricing, no lock-in.

Your contacts live in **your own database**, not in a sending provider's
account. The provider is just delivery, and it's swappable.

## Features

- **Generation-first editor** — write a prompt, get a structured draft
  (eyebrow, title, deck, Markdown body); revise it in place.
- **Live DESIGN.md design panel** — a Basic/Advanced token editor (colors,
  typography, layout, sections) that re-renders the preview as you type.
  The same tokens drive the sent email.
- **Desktop / Mobile preview** — a faithful canvas that mirrors the email
  renderer exactly.
- **Template library** — three shipped looks (Classic Editorial, Minimal
  Mono, Bold Bulletin); **Save as…** turns any mail into your own template.
- **Your subscriber list, in your database** — audiences and contacts live in
  D1. Manage them from the Audience view; export them whenever you like.
- **Double opt-in** — signups land as `pending` and only become subscribers
  when the person confirms by email. Only confirmed contacts are ever sent to,
  so an import can't quietly start mailing people who never asked.
- **Embeddable signup widget** — drop `<script src=".../widget.js">` on your
  own site; it starts the same opt-in flow.
- **Sending** — send now, or send a test to yourself. Bring your own API key.
- **Personalization** — write `Hi {{first_name|there}},` in any text. Each
  reader gets their own name, and the word after the bar goes to readers
  without one. `{{last_name}}` and `{{email}}` work the same way. Names are
  always inserted as plain text, so a signup can't slip a link into your issue.
- **Preview text** — set the line inboxes show after the subject, instead of
  letting them borrow the first words of the body.
- **Styling without code** — give any block a coloured section with its own
  padding (a dark hero, a light callout band); text inside switches to a
  readable colour on its own. Size and align images, and make a button
  outline or full width. The assistant can do all of it too.
- **HTML when blocks aren't enough** — add an HTML block for a design the
  blocks can't express (a hero with a background, a coloured band, buttons in
  columns), or choose **Edit as HTML** on any block to start from exactly the
  email markup it sends today. You edit it with a live preview; the assistant
  can write HTML blocks too. Merge tags work inside them. Scripts, forms and
  embeds are removed, and a snippet left unclosed can't spill into the next
  block.
- **An assistant that knows your sources.** On Clawnify, your workspace's
  sidebar chat is the assistant: it reads and edits the open issue, and you
  can undo what it did. Run anywhere else, the editor has its own assistant on
  your OpenRouter key. Both ground every draft on the GitHub repos you add as
  Sources in Settings, so a changelog issue is written from real commits.
- **Delivery tracking** — one click in Settings registers a Resend webhook with
  your own key. Hard bounces and spam complaints then stop future sends to
  that address on every list, and each sent issue shows delivered, clicked,
  opened and bounced. Clicks are shown first: Apple Mail opens every message
  on arrival, so opens run high.
- **Email-safe rendering** — table-wrapped, inline-styled HTML with a
  per-subscriber unsubscribe footer, plus the `List-Unsubscribe` headers
  mailbox providers expect from bulk senders.

## How it works

```mermaid
flowchart TD
    prompt(["Prompt"]) --> draft["AI draft · OpenRouter"]
    draft --> mail[("Mail · D1")]
    mail --> renderer["renderer"]
    tokens["DESIGN.md tokens"] --> renderer
    renderer --> html["email-safe HTML"]
    contacts[("Contacts · D1")] --> send["one message per subscriber"]
    html --> send
    send --> provider["your sending provider"]
```

One message per subscriber rather than a single broadcast, so each carries its
own unsubscribe link — a shared link would let whoever clicks it unsubscribe
everyone.

A send is recorded per recipient. When it starts, the issue is frozen and a
delivery row is written for each confirmed subscriber; batches of 100 then go
out through the provider's batch API. An attempt whose outcome is unknown is
retried under the same idempotency key, so a timeout never mails a batch twice.
Closing the tab or a worker restart doesn't lose the send: on Clawnify a queued
job picks it up within a minute, and pressing Send again resumes it. If the
provider refuses the send outright (an unverified domain, a revoked key), it
stops as **failed** with the reason, and sending again after the fix delivers
only to the people who haven't had it.

A **template** = a `DESIGN.md` token set + a content skeleton. Each mail can
override the template's tokens; the design panel edits that override live and
"Save as…" serializes it back to the DESIGN.md format.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Frontend** | React, TypeScript, Tailwind CSS v4, Vite, shadcn/ui |
| **Backend** | Hono (Cloudflare Worker) |
| **Database** | D1 (mails, templates, settings, audiences, contacts) |
| **Email** | Bring your own provider — Resend wired today |
| **AI** | OpenRouter (configurable model) |
| **Icons** | Lucide |

## Quickstart

```bash
git clone https://github.com/clawnify/OpenNewsletter.git
cd open-newsletter
pnpm install
pnpm dev          # Vite on :5173, Worker + local D1 on :8787
```

Open `http://localhost:5173`. The schema is applied to local D1 automatically.

### Local keys

To exercise sending and generation locally, copy the example env file:

```bash
cp .dev.vars.example .dev.vars
```

```
RESEND_API_KEY=re_xxxxxxxx        # https://resend.com/api-keys
OPENROUTER_API_KEY=sk-or-xxxxxxxx # https://openrouter.ai/keys
# NEWSLETTER_MODEL=anthropic/claude-sonnet-5.5   (optional override)
```

Restart `pnpm dev` after editing `.dev.vars`.

### Sender setup

In **Settings**, set your publication name and a **from address on a domain
you've verified with your sending provider**. Sending is refused from an
unverified domain, and you'll be told which one and where to fix it.

Audiences and contacts are yours — create an audience in the **Audience** view;
no provider dashboard involved.

### Growing the list

For a specific list, select it in **Audience**, open **Embed signup form**, and copy the code where the form should appear on your site. You can place forms for different lists on the same page. Each form starts double opt-in for its own list. Replace the snippet if its list is removed.

For the original embed, which uses the oldest list, point people at the embeddable widget, or `POST /api/subscribe` from your own
form:

```html
<div data-newsletter-subscribe></div>
<script src="https://<your-app>/widget.js"></script>
```

Either way it's **double opt-in**: the contact is created `pending` and only
becomes a subscriber once they confirm. Sends go to confirmed subscribers only.

- **Confirming takes a click.** The link opens a page with a Confirm button;
  loading the link alone changes nothing, so mail security scanners that open
  every link can't subscribe anyone.
- **Links expire** 7 days after their email. Signing up again inside 10
  minutes reuses the email already sent, so a form can't be used to flood
  someone's inbox.
- **Bots:** the widget carries a hidden honeypot field, and one network can
  start 10 signups an hour (the IP is stored hashed, for that hour only).
- **Nobody waits unseen.** The Audience view shows who never got a
  confirmation email (added by hand, or the email failed) and who hasn't
  confirmed a day later, with one button that emails them: the first
  confirmation, or a reminder, at most three emails per person.

Adding someone by hand from the Audience view also lands them `pending`,
until they confirm from the email that button sends. If
you're migrating a list that already has recorded consent, pass
`consent_evidence` to `POST /api/audiences/:id/contacts` to record how it was
obtained and mark them subscribed.

### Importing from your CRM

When OpenNewsletter runs next to a CRM in the same Clawnify workspace, set
`CRM_APP_ID` to that app's id (a bundle install does this for you) and the
Audience view gains **Import from CRM**. It reads contacts live from the CRM,
lets you pick them, and asks how they agreed to hear from you before anyone is
imported. That sentence is stored on every row as `consent_evidence` with
`consent_source = 'crm_sync'`, and the CRM contact id is kept, so an
unsubscribe here leaves a note on that person's CRM timeline.

The CRM stays the system of record for the person. This app stays the system
of record for consent and membership. Nothing is mailed straight out of the
CRM, and people who unsubscribed here are never re-imported.

- `GET /api/crm/contacts?search=&page=&audience_id=` — the picker's read
- `POST /api/audiences/:id/import-crm { contact_ids, consent_evidence }` — up to 200 at a time; evidence is required

Without `CRM_APP_ID` neither route exists and the app behaves as a single
install.

### Automations started by an event

An automation can start when another system sends an event naming one of your
subscribers, with data for that person's emails: a platform sending each
member their ideas for the month, a shop sending each customer the products
picked for them. Create one in **Automations → New automation → Started by an
event** and give it an event name, then post events to it:

```bash
curl -X POST https://<your-app>/api/events \
  -H "content-type: application/json" \
  -d '{
    "id": "ideas-2026-12-ana",
    "email": "ana@example.com",
    "event": "monthly_ideas",
    "data": {
      "month": "December",
      "ideas": [
        { "title": "Weekly digest for clients", "body": "Send a Friday summary.", "url": "https://example.com/i/1" },
        { "title": "Late invoice reminders", "body": "Nudge after 7 days.", "url": "https://example.com/i/2" }
      ]
    }
  }'
```

The route isn't public: send it with the same credentials as any other call to
the app's API.

- **Only existing subscribers enter.** The contact must already be subscribed
  to the automation's list. An event never creates or subscribes anyone; an
  unknown, pending, unsubscribed or bounced address is skipped, and the
  response says so for each automation (`enrolled`, or `skipped` with a
  reason such as `not_found`, `unsubscribed` or `duplicate_event`).
- **Safe to retry.** A repeated `id` enrolls a contact once per automation.
  Each new event starts a new journey once the person's last one has ended
  (`already_in_flow` while it hasn't).
- **All or nothing.** The data is checked against every email of every
  automation listening for the event before anyone enrolls. A gap is a `422`
  naming each missing or wrong value, e.g. `ideas[1].url`.
  `GET /api/flows/:id/fields` lists what an automation's emails use, with a
  complete example `data` to start from.
- **No half-filled email.** If an email is edited later and the data no longer
  fills it, that person leaves the automation (`missing_data`) instead of
  getting raw tags. For the same reason an issue that uses event data can't be
  sent to a list.

In the emails, use the event's data like this:

| Write | Does |
|-------|------|
| `{{month}}`, `{{product.title}}` | A value from `data`, as plain text |
| A block's **Repeat for each** `ideas` | Repeats the block once per item of the list. Consecutive blocks with the same list repeat together, so a heading, its text and its button make one card per idea |
| `{{title}}` inside a repeated block | The item's own value. Inside a repeat, names refer to the item only |
| `{{@root.month}}` inside a repeated block | A top-level value |
| `{{.}}` inside a repeated block | The item itself, for a list of plain strings |
| A block's **Show if** / **Hide if** `discount` | Keeps the block only when the value is set / not set. Empty, `false`, `0` and an empty list count as not set |
| `{{contact.first_name}}`, `{{contact.email}}` | The reader, filled by the app |

In an HTML block the same works as attributes: `data-each="ideas"`,
`data-if="discount"`, `data-unless="discount"`. The editor's preview and test
sends fill in example values. Merge tags such as `{{first_name|there}}` keep
working, and a value a subscriber typed is never read as one of these tags.

## Deploy (Clawnify)

```bash
npx clawnify deploy
```

Sending goes through the workspace's Resend integration (Settings → Integrations), so the app takes no Resend key on Clawnify; `RESEND_API_KEY` is for running it outside Clawnify. `clawnify.json` declares the rest of the env contract:

| Env | Required | Purpose |
|-----|----------|---------|
| `OPENROUTER_API_KEY` | no | The editor's own assistant, when the app runs outside Clawnify (on Clawnify the sidebar chat is the assistant) |
| `GITHUB_TOKEN` | no | Private repos as Sources (Contents: read). Public repos work without it |
| `NEWSLETTER_MODEL` | no | Override the generation model |
| `RESEND_WEBHOOK_SECRET` | no | Signing secret of a Resend webhook you created by hand. Only needed when your key can send but not manage webhooks; otherwise Settings → Delivery tracking → Turn on sets it up |

On Clawnify these are injected automatically from your org's API keys /
environment variables at deploy time — no secrets in the app.

## Project layout

```
src/
  shared/
    design.ts        — DESIGN.md token model, panel metadata, CSS-var + serializer
    templates.ts     — built-in templates (runtime mirror of templates/*/DESIGN.md)
    markdown.ts      — email-safe Markdown → HTML
    types.ts         — Mail, Template, Settings, Contact types
    mail-ops.ts      the editing ops both assistants use (edit, style, design…)
    variables.ts     per-recipient data syntax: values, repeats, conditions
  server/
    index.ts         — Hono API (mails, templates, settings, audiences,
                       subscribe/confirm/unsubscribe, widget, generate, send)
    contacts.ts      — audiences + contacts + the consent lifecycle
    sending.ts       — the send engine: per-recipient deliveries, batches, resume
    events.ts        — what bounces, complaints, opens and clicks change
    render.ts        — mail + tokens → email-safe inlined HTML
    flows.ts         automations: enrollment, waits, sends (subscribe or event)
    event-data.ts    fills an automation email with its event's data
    ai.ts            — OpenRouter generation
    sources.ts       Sources (GitHub repos in Settings): recent commits, search
    providers/       — EmailProvider interface (send-only) + adapters
    schema.sql       — D1 schema
  client/
    app.tsx          — shell + nav
    store.tsx        — app state
    components/
      editor.tsx       — top bar, preview/edit, generation bar
      preview.tsx      — live canvas (mirrors render.ts)
      design-panel.tsx — the DESIGN.md token editor
      …                — mails, templates, audience, settings views
DESIGN.md            — the default brand (Classic Editorial), Google Labs format
templates/<slug>/    — each template as DESIGN.md + content.md
```

## Roadmap

- **HTML-to-image components** — author rich illustrations, diagrams, and
  "component" graphics in HTML + CSS and render them to static images at send
  time, so custom visuals stay email-safe (email clients don't run JS or modern
  CSS). Makes branded illustrations and charts a drop-in block.
- **AI sources** — ground a draft in real data instead of just a prompt. Connect
  a source and the generator pulls from it. First up: **GitHub commits** →
  generate a "what we shipped this week" issue straight from your repo history.
  Planned: changelogs, product analytics, RSS/Atom, Linear/Jira.

<!-- clawnify:access:start -->
## Sign-in and access

On [Clawnify](https://clawnify.com), sign-in, access and roles are run by the platform, not written into this app: they are the code where one mistake exposes your data.

- **One sign-in for every app.** Your team signs in to Clawnify once. This app has no login page, password reset or user table of its own.
- **Private by default.** Only your workspace's members and agents can open it. Every other request is refused before it reaches the app's code. Owners can require two-factor sign-in.
- **People and roles.** Each request carries the verified person (`user(c)` from `@clawnify/app`), and `members(env)` (0.4.20 and later) lists the workspace with names, photos and roles. `hasRole(c, "admin")` keeps an action to admins on Team plans and above.
- **Public only where declared.** As shipped, `clawnify.json` opens these paths to anyone under `api.public_routes`: `/api/subscribe` (POST), `/api/confirm` (GET, POST), `/api/unsubscribe` (GET, POST), `/api/keep` (GET) and 4 more. Everything else stays private.

Running this app outside Clawnify? There is no sign-in in the code, so put your own in front of it. [How access works](https://docs.clawnify.com/concepts/apps/#who-can-open-your-app)
<!-- clawnify:access:end -->

## License

MIT
