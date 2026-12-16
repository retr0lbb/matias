import ExcelJS from "exceljs";
import { formatTable } from "./table-text.js";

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
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);

  const blocks: string[] = [];
  workbook.eachSheet((worksheet) => {
    const rows: string[][] = [];
    for (let r = 1; r <= worksheet.rowCount; r++) {
      const row = worksheet.getRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= worksheet.columnCount; c++) {
        cells.push(cellText(row.getCell(c)));
      }
      rows.push(cells);
    }
    const block = formatTable(rows, worksheet.name);
    if (block) blocks.push(block);
  });

  return blocks.join("\n\n");
}
