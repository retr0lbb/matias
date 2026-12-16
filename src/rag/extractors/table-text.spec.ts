import { MAX_TABLE_ROWS, formatTable } from "./table-text.js";

describe("formatTable", () => {
  it("should format a row as header-value pairs when the row has content", () => {
    expect(
      formatTable([
        ["Name", "Grade"],
        ["Ana", "9.5"],
      ]),
    ).toBe("Name: Ana | Grade: 9.5");
  });

  it("should skip empty cells and empty rows when formatting", () => {
    expect(
      formatTable([
        ["A", "B"],
        ["", "x"],
        ["", ""],
      ]),
    ).toBe("B: x");
  });

  it("should label blank or missing headers when the header row is short or blank", () => {
    expect(
      formatTable([
        ["A", ""],
        ["1", "2", "3"],
      ]),
    ).toBe("A: 1 | Column 2: 2 | Column 3: 3");
  });

  it("should take the first non-empty row as headers when the table starts with empty rows", () => {
    expect(
      formatTable([
        ["", ""],
        ["Nome", "Nota"],
        ["Ana", "9"],
      ]),
    ).toBe("Nome: Ana | Nota: 9");
  });

  it("should prefix the title when a title is given", () => {
    expect(formatTable([["A"], ["1"]], "Notas")).toBe("Sheet: Notas\nA: 1");
  });

  it("should cap rows and add an omitted line when there are more than MAX_TABLE_ROWS", () => {
    const rows: string[][] = [["A"]];
    for (let i = 0; i < MAX_TABLE_ROWS + 2; i++) rows.push([String(i)]);

    const lines = formatTable(rows).split("\n");

    expect(lines).toHaveLength(MAX_TABLE_ROWS + 1);
    expect(lines[MAX_TABLE_ROWS - 1]).toBe(`A: ${MAX_TABLE_ROWS - 1}`);
    expect(lines[MAX_TABLE_ROWS]).toBe("[2 more rows omitted]");
  });

  it("should add the caller's omitted count to the omitted line when omittedRows is given", () => {
    const rows: string[][] = [["A"]];
    for (let i = 0; i < MAX_TABLE_ROWS + 2; i++) rows.push([String(i)]);

    const lines = formatTable(rows, undefined, 3).split("\n");

    expect(lines).toHaveLength(MAX_TABLE_ROWS + 1);
    expect(lines[MAX_TABLE_ROWS]).toBe("[5 more rows omitted]");
  });

  it("should return an empty string when there are only headers", () => {
    expect(formatTable([["A", "B"]])).toBe("");
  });

  it("should return an empty string when there are no rows", () => {
    expect(formatTable([])).toBe("");
  });
});
