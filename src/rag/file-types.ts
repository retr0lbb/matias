import { BadRequestException } from "@nestjs/common";
import { open } from "node:fs/promises";
import { extname } from "node:path";

type HeaderCheck = "pdf" | "zip" | "text";

interface FileTypeRule {
  mimes: string[];
  check: HeaderCheck;
}

const OCTET_STREAM = "application/octet-stream";
const OOXML = "application/vnd.openxmlformats-officedocument";
const HEADER_BYTES = 4096;

const FILE_TYPES: Record<string, FileTypeRule> = {
  ".pdf": { mimes: ["application/pdf"], check: "pdf" },
  ".docx": {
    mimes: [`${OOXML}.wordprocessingml.document`],
    check: "zip",
  },
  ".pptx": {
    mimes: [`${OOXML}.presentationml.presentation`],
    check: "zip",
  },
  ".ppsx": { mimes: [`${OOXML}.presentationml.slideshow`], check: "zip" },
  ".xlsx": { mimes: [`${OOXML}.spreadsheetml.sheet`], check: "zip" },
  ".csv": {
    mimes: [
      "text/csv",
      "application/csv",
      "text/plain",
      "application/vnd.ms-excel",
    ],
    check: "text",
  },
};

const LEGACY_EXTENSIONS = [".ppt", ".xls"];

export const SUPPORTED_EXTENSIONS: readonly string[] = Object.keys(FILE_TYPES);

function matchesHeader(check: HeaderCheck, header: Buffer): boolean {
  switch (check) {
    case "pdf":
      return header.subarray(0, 4).toString("latin1") === "%PDF";
    case "zip":
      return (
        header[0] === 0x50 &&
        header[1] === 0x4b &&
        header[2] === 0x03 &&
        header[3] === 0x04
      );
    case "text":
      return !header.includes(0);
  }
}

export async function assertSupportedFile(
  file: Pick<Express.Multer.File, "originalname" | "mimetype" | "path">,
): Promise<void> {
  const extension = extname(file.originalname).toLowerCase();

  if (LEGACY_EXTENSIONS.includes(extension)) {
    throw new BadRequestException(
      "Legacy PowerPoint/Excel format is not supported. Save the file as .pptx/.xlsx and upload again",
    );
  }

  const rule = FILE_TYPES[extension];

  if (!rule) {
    throw new BadRequestException(
      "Unsupported file type. Allowed: PDF, DOCX, PPTX, PPSX, XLSX, CSV",
    );
  }

  if (file.mimetype !== OCTET_STREAM && !rule.mimes.includes(file.mimetype)) {
    throw new BadRequestException("Unsupported file MIME type");
  }

  const buffer = Buffer.alloc(HEADER_BYTES);
  const handle = await open(file.path, "r");
  let bytesRead: number;

  try {
    ({ bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0));
  } finally {
    await handle.close();
  }

  if (!matchesHeader(rule.check, buffer.subarray(0, bytesRead))) {
    throw new BadRequestException(
      `File is not a valid ${extension.slice(1).toUpperCase()}`,
    );
  }
}
