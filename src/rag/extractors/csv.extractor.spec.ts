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

  const write = async (content: string | Buffer): Promise<string> => {
    const path = join(dir, "file.csv");
    await writeFile(path, content);
    return path;
  };

  it("should parse quoted fields with commas and newlines when the delimiter is a comma", async () => {
    const path = await write('Name,Note\n"Doe, Ana","line1\nline2"\nBob,ok');

    await expect(extractCsvText(path)).resolves.toBe(
      "Name: Doe, Ana | Note: line1\nline2\nName: Bob | Note: ok",
    );
  });

  it("should read headers without a BOM when the file is semicolon-delimited with a BOM", async () => {
    const path = await write("\uFEFFNome;Nota\nAna;9,5");

    await expect(extractCsvText(path)).resolves.toBe("Nome: Ana | Nota: 9,5");
  });

  it("should decode accents when the file is Windows-1252 encoded", async () => {
    // Windows-1252 bytes: 0xE1 is "á", 0xE3 is "ã" (both invalid as UTF-8 here).
    const path = await write(
      Buffer.concat([
        Buffer.from("Matem", "ascii"),
        Buffer.from([0xe1]),
        Buffer.from("tica;Aluno\n9;Jo", "ascii"),
        Buffer.from([0xe3]),
        Buffer.from("o", "ascii"),
      ]),
    );

    await expect(extractCsvText(path)).resolves.toBe("Matemática: 9 | Aluno: João");
  });

  it("should decode accents when the file is UTF-8 encoded", async () => {
    const path = await write("Matemática;Aluno\n9;João");

    await expect(extractCsvText(path)).resolves.toBe("Matemática: 9 | Aluno: João");
  });

  it("should keep a stray quote as text when it appears inside an unquoted field", async () => {
    const path = await write('Item,Size\nTV,5" tela');

    await expect(extractCsvText(path)).resolves.toBe('Item: TV | Size: 5" tela');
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
