export const MAX_TABLE_ROWS = 5000;

/**
 * Turns table rows into retrieval-friendly lines: `Header: value | Header: value`.
 * The first row with content holds the headers (leading empty rows are dropped);
 * values are expected to be trimmed already.
 * `omittedRows` counts data rows with content the caller already dropped past the cap;
 * it is added to the `[<n> more rows omitted]` line.
 * Returns "" when there are no data rows with content.
 */
export function formatTable(rows: string[][], title?: string, omittedRows = 0): string {
  const start = rows.findIndex((row) => row.some((value) => value !== ""));
  const [headers = [], ...dataRows] = start === -1 ? [] : rows.slice(start);

  const lines: string[] = [];
  let omitted = omittedRows;

  for (const row of dataRows) {
    const parts: string[] = [];
    row.forEach((value, index) => {
      if (value === "") return;
      const header = headers[index] || `Column ${index + 1}`;
      parts.push(`${header}: ${value}`);
    });
    if (parts.length === 0) continue;

    if (lines.length < MAX_TABLE_ROWS) lines.push(parts.join(" | "));
    else omitted++;
  }

  if (lines.length === 0) return "";
  if (omitted > 0) lines.push(`[${omitted} more rows omitted]`);
  if (title !== undefined) lines.unshift(`Sheet: ${title}`);

  return lines.join("\n");
}
