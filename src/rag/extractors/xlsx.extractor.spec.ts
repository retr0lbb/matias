import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { extractXlsxText } from "./xlsx.extractor.js";

describe("extractXlsxText", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "xlsx-extractor-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const save = async (workbook: ExcelJS.Workbook): Promise<string> => {
    const path = join(dir, "file.xlsx");
    await workbook.xlsx.writeFile(path);
    return path;
  };

  it("should output one Sheet block per non-empty worksheet when the workbook has an empty sheet", async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("People").addRows([["Name"], ["Ana"]]);
    workbook.addWorksheet("Empty");
    workbook.addWorksheet("Pets").addRows([["Pet"], ["Rex"]]);

    await expect(extractXlsxText(await save(workbook))).resolves.toBe(
      "Sheet: People\nName: Ana\n\nSheet: Pets\nPet: Rex",
    );
  });

  it("should render displayed values when cells hold formulas, dates, rich text, hyperlinks or errors", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Mixed");
    sheet.addRow(["Formula", "Date", "Rich", "Link", "Err", "Num"]);
    sheet.addRow([
      { formula: "1+2", result: 3 },
      new Date("2026-03-01T00:00:00Z"),
      { richText: [{ text: "Hello " }, { text: "world" }] },
      { text: "Site", hyperlink: "https://example.com" },
      { error: "#N/A" },
      42,
    ]);

    await expect(extractXlsxText(await save(workbook))).resolves.toBe(
      "Sheet: Mixed\nFormula: 3 | Date: 2026-03-01 | Rich: Hello world | Link: Site | Num: 42",
    );
  });

  it("should keep column positions when a row has gaps", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Gaps");
    sheet.addRow(["A", "B", "C"]);
    sheet.getRow(2).getCell(3).value = "last";

    await expect(extractXlsxText(await save(workbook))).resolves.toBe(
      "Sheet: Gaps\nC: last",
    );
  });

  it("should use row 3 as headers when the sheet starts with two empty rows", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Late");
    sheet.getRow(3).values = ["Nome", "Nota"];
    sheet.getRow(4).values = ["Ana", 9];

    await expect(extractXlsxText(await save(workbook))).resolves.toBe(
      "Sheet: Late\nNome: Ana | Nota: 9",
    );
  });
});
