/**
 * JSON as the inspector shows it: a value stays on one line while it fits
 * the column and breaks open when it does not, so a list of rules reads as
 * rules instead of one bracket to a line.
 */
export function formatJson(value: unknown, width = 44, indent = ""): string {
  const flat = JSON.stringify(value, null, 1).replace(/\n\s*/g, " ");
  if (typeof value !== "object" || value === null || indent.length + flat.length <= width) return flat;
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    const rows = value.map((v) => inner + formatJson(v, width, inner));
    return `[\n${rows.join(",\n")}\n${indent}]`;
  }
  const rows = Object.entries(value).map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatJson(v, width, inner)}`);
  return `{\n${rows.join(",\n")}\n${indent}}`;
}
