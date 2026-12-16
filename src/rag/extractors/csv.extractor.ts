import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import { formatTable } from "./table-text.js";

export async function extractCsvText(path: string): Promise<string> {
  const content = await readFile(path, "utf8");

  // Excel in some locales saves CSV with ";" as the delimiter.
  const firstLine = content.replace(/^﻿/, "").split(/\r?\n/, 1)[0];
  const semicolons = firstLine.split(";").length - 1;
  const commas = firstLine.split(",").length - 1;
  const delimiter = semicolons > commas ? ";" : ",";

  const rows: string[][] = parse(content, {
    bom: true,
    delimiter,
    relax_column_count: true,
    skip_empty_lines: true,
    trim: true,
  });

  return formatTable(rows);
}
