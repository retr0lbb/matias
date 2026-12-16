import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractCsvText } from "./csv.extractor.js";

describe("extractCsvText", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "csv-extractor-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const write = async (content: string): Promise<string> => {
    const path = join(dir, "file.csv");
    await writeFile(path, content, "utf8");
    return path;
  };

  it("should parse quoted fields with commas and newlines when the delimiter is a comma", async () => {
    const path = await write('Name,Note\n"Doe, Ana","line1\nline2"\nBob,ok');

    await expect(extractCsvText(path)).resolves.toBe(
      "Name: Doe, Ana | Note: line1\nline2\nName: Bob | Note: ok",
    );
  });

  it("should read headers without a BOM when the file is semicolon-delimited with a BOM", async () => {
    const path = await write("﻿Nome;Nota\nAna;9,5");

    await expect(extractCsvText(path)).resolves.toBe("Nome: Ana | Nota: 9,5");
  });

  it("should label extra cells with Column N when a row has more cells than headers", async () => {
    const path = await write("A,B\n1,2,3");

    await expect(extractCsvText(path)).resolves.toBe(
      "A: 1 | B: 2 | Column 3: 3",
    );
  });

  it("should return an empty string when the file is empty", async () => {
    const path = await write("");

    await expect(extractCsvText(path)).resolves.toBe("");
  });
});
