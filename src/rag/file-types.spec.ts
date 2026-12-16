import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestException } from "@nestjs/common";
import { assertSupportedFile } from "./file-types.js";

const PDF = Buffer.from("%PDF-1.7\n");
const ZIP = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from("rest"),
]);
const CSV = Buffer.from("a,b\n1,2");
const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const PPSX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

describe("assertSupportedFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "file-types-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const makeFile = async (
    originalname: string,
    mimetype: string,
    content: Buffer,
  ) => {
    const path = join(dir, "upload.bin");
    await writeFile(path, content);
    return { originalname, mimetype, path };
  };

  it.each([
    [".pdf", "application/pdf", PDF],
    [".docx", DOCX_MIME, ZIP],
    [".pptx", PPTX_MIME, ZIP],
    [".ppsx", PPSX_MIME, ZIP],
    [".xlsx", XLSX_MIME, ZIP],
    [".csv", "text/csv", CSV],
    [".csv", "application/vnd.ms-excel", CSV],
    [".csv", "text/plain", CSV],
    [".csv", "application/csv", CSV],
    [".pdf", "application/octet-stream", PDF],
    [".pptx", "application/octet-stream", ZIP],
    [".csv", "application/octet-stream", CSV],
  ])(
    "should accept %s when the extension, MIME type %s and header match",
    async (ext, mime, content) => {
      const file = await makeFile(`Doc${ext.toUpperCase()}`, mime, content);

      await expect(assertSupportedFile(file)).resolves.toBeUndefined();
    },
  );

  it.each([".ppt", ".xls"])(
    "should reject with the legacy message when the extension is %s",
    async (ext) => {
      const file = await makeFile(`old${ext}`, "application/octet-stream", ZIP);

      const result = assertSupportedFile(file);

      await expect(result).rejects.toBeInstanceOf(BadRequestException);
      await expect(result).rejects.toThrow(
        "Legacy PowerPoint/Excel format is not supported. Save the file as .pptx/.xlsx and upload again",
      );
    },
  );

  it("should reject with the unsupported message when the extension is .txt", async () => {
    const file = await makeFile("notes.txt", "text/plain", CSV);

    await expect(assertSupportedFile(file)).rejects.toThrow(
      "Unsupported file type. Allowed: PDF, DOCX, PPTX, PPSX, XLSX, CSV",
    );
  });

  it("should reject with the MIME message when a .pptx arrives as image/png", async () => {
    const file = await makeFile("deck.pptx", "image/png", ZIP);

    await expect(assertSupportedFile(file)).rejects.toThrow(
      "Unsupported file MIME type",
    );
  });

  it.each([
    [".pdf", "application/pdf", "PDF"],
    [".docx", DOCX_MIME, "DOCX"],
    [".pptx", PPTX_MIME, "PPTX"],
    [".ppsx", PPSX_MIME, "PPSX"],
    [".xlsx", XLSX_MIME, "XLSX"],
  ])(
    "should reject as an invalid %s file when the header does not match",
    async (ext, mime, label) => {
      const file = await makeFile(`bad${ext}`, mime, Buffer.from("not-a-doc"));

      await expect(assertSupportedFile(file)).rejects.toThrow(
        `File is not a valid ${label}`,
      );
    },
  );

  it("should reject with a CSV message when the first 4 KB contain a NUL byte", async () => {
    const content = Buffer.concat([
      Buffer.from("a,b\n1,2\n"),
      Buffer.from([0x00]),
      Buffer.from("tail"),
    ]);
    const file = await makeFile("data.csv", "text/csv", content);

    await expect(assertSupportedFile(file)).rejects.toThrow(
      "File is not a valid CSV",
    );
  });

  it("should reject with a CSV message when an xlsx is renamed to .csv", async () => {
    const content = Buffer.concat([ZIP, Buffer.from([0x00, 0x00])]);
    const file = await makeFile("sheet.csv", "text/csv", content);

    await expect(assertSupportedFile(file)).rejects.toThrow(
      "File is not a valid CSV",
    );
  });

  it("should accept an empty .csv when the file has no bytes", async () => {
    const file = await makeFile("empty.csv", "text/csv", Buffer.alloc(0));

    await expect(assertSupportedFile(file)).resolves.toBeUndefined();
  });
});
