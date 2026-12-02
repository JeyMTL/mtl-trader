/**
 * Renders a JSON-LD block.
 *
 * `dangerouslySetInnerHTML` is the only way to emit a `<script>` body from React;
 * the payload is built by `src/lib/structured-data.ts` from plain strings this
 * repo controls, never from user input, and `JSON.stringify` escapes the quotes
 * that would otherwise close the element.
 */
export function JsonLd({ data }: { data: Record<string, unknown> | Record<string, unknown>[] }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data) }}
    />
  )
}
