import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { MAX_TABLE_ROWS } from "./table-text.js";
import { extractXlsxText } from "./xlsx.extractor.js";
import * as zipLimits from "./zip-limits.js";

vi.mock("./zip-limits.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./zip-limits.js")>();
  return { ...actual, assertZipWithinLimits: vi.fn(actual.assertZipWithinLimits) };
});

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

  it("should extract quickly and report the omitted rows when the sheet has 6000 rows of 10 columns", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Big");
    const columns = Array.from({ length: 10 }, (_, c) => `C${c + 1}`);
    sheet.addRow(columns);
    for (let r = 0; r < 6000; r++) sheet.addRow(columns.map((_, c) => `${r}-${c}`));
    const path = await save(workbook);

    const started = performance.now();
    const text = await extractXlsxText(path);
    const duration = performance.now() - started;

    const lines = text.split("\n");
    expect(duration).toBeLessThan(5000);
    expect(lines).toHaveLength(MAX_TABLE_ROWS + 2);
    expect(lines[MAX_TABLE_ROWS]).toBe(
      columns.map((name, c) => `${name}: ${MAX_TABLE_ROWS - 1}-${c}`).join(" | "),
    );
    expect(lines.at(-1)).toBe("[1000 more rows omitted]");
  }, 30_000);

  it("should reject before parsing when the archive exceeds the uncompressed size limit", async () => {
    const actual = await vi.importActual<typeof zipLimits>("./zip-limits.js");
    vi.mocked(zipLimits.assertZipWithinLimits).mockImplementationOnce((path) =>
      actual.assertZipWithinLimits(path, 1),
    );
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("People").addRows([["Name"], ["Ana"]]);

    await expect(extractXlsxText(await save(workbook))).rejects.toThrow(
      "File is too large to process once uncompressed",
    );
  });
});
