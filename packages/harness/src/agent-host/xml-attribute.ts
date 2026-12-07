/**
 * Escapes a value for a double-quoted attribute of the XML-like tags the harness
 * writes into model input. Single quotes are left as they are: every such
 * attribute is written in double quotes.
 */
export function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
