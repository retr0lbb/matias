import ExcelJS from "exceljs";
import { MAX_TABLE_ROWS, formatTable } from "./table-text.js";
import { assertZipWithinLimits } from "./zip-limits.js";

function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if ("error" in value) return "";
    if ("formula" in value || "sharedFormula" in value) {
      const result = (value as ExcelJS.CellFormulaValue).result;
      if (result instanceof Date) return result.toISOString().slice(0, 10);
      if (result !== null && typeof result === "object") return "";
      return String(result ?? "").trim();
    }
    if ("richText" in value) {
      return value.richText
        .map((part) => part.text)
        .join("")
        .trim();
    }
    if ("hyperlink" in value) return String(value.text ?? "").trim();
  }
  return String(value).trim();
}

export async function extractXlsxText(path: string): Promise<string> {
  await assertZipWithinLimits(path);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);

  const blocks: string[] = [];
  workbook.eachSheet((worksheet) => {
    // columnCount walks every row in exceljs, so read it once per sheet.
    const columnCount = worksheet.columnCount;
    const rowCount = worksheet.rowCount;
    const rows: string[][] = [];
    let kept = 0;
    let omitted = 0;
    for (let r = 1; r <= rowCount; r++) {
      const row = worksheet.getRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= columnCount; c++) {
        cells.push(cellText(row.getCell(c)));
      }
      if (!cells.some((value) => value !== "")) continue;
      // Keep the header row plus MAX_TABLE_ROWS data rows; only count the rest.
      if (kept <= MAX_TABLE_ROWS) {
        rows.push(cells);
        kept++;
      } else {
        omitted++;
      }
    }
    const block = formatTable(rows, worksheet.name, omitted);
    if (block) blocks.push(block);
  });

  return blocks.join("\n\n");
}
