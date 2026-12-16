import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import { formatTable } from "./table-text.js";

/** Decodes as UTF-8, falling back to Windows-1252 (how pt-BR Excel saves CSV). */
function decode(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("windows-1252").decode(buffer);
  }
}

export async function extractCsvText(path: string): Promise<string> {
  const content = decode(await readFile(path));

  // Excel in some locales saves CSV with ";" as the delimiter.
  const firstLine = content.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0];
  const semicolons = firstLine.split(";").length - 1;
  const commas = firstLine.split(",").length - 1;
  const delimiter = semicolons > commas ? ";" : ",";

  const rows: string[][] = parse(content, {
    bom: true,
    delimiter,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    trim: true,
  });

  return formatTable(rows);
}
