/**
 * A mail's title as people read it. The title is the email's subject, and an
 * automation started by an event often takes it from the event's data
 * (`{{headline}}`), or greets the reader by name (`{{first_name|there}}`).
 * Shown raw, the braces read as a bug; here each one is a field chip with its
 * name, so the list, the editor and the automation show the same thing.
 */
const FIELD = /\{\{\s*([^{}|]+?)\s*(?:\|[^{}]*)?\}\}/g;

export function MailTitle({ title, fallback = "Untitled" }: { title: string | null | undefined; fallback?: string }) {
  if (!title) return <>{fallback}</>;
  const parts: (string | { field: string })[] = [];
  let last = 0;
  for (const m of title.matchAll(FIELD)) {
    if (m.index! > last) parts.push(title.slice(last, m.index));
    parts.push({ field: m[1] });
    last = m.index! + m[0].length;
  }
  if (last < title.length) parts.push(title.slice(last));
  return (
    <>
      {parts.map((p, i) =>
        typeof p === "string" ? (
          p
        ) : (
          <span
            key={i}
            title={`Filled in from the data: ${p.field}`}
            className="mx-px rounded bg-muted px-1 py-px font-mono text-[0.85em] font-normal text-muted-foreground"
          >
            {p.field}
          </span>
        ),
      )}
    </>
  );
}
