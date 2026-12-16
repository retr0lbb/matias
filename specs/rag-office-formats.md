# RAG Office Formats Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the RAG upload accept `.pptx`, `.ppsx`, `.xlsx` and `.csv`, and extract retrieval-friendly text from them.

**Architecture:** Move the upload file-type check out of `RagDocumentsService` into a pure module (`src/rag/file-types.ts`) so it can be unit-tested. Add one extractor per new format in `src/rag/extractors/`, following the existing PDF/DOCX pattern. CSV and XLSX share a rows→text formatter. `RagService.extractText` dispatches by extension.

**Tech Stack:** NestJS, Vitest, jszip + fast-xml-parser (PPTX), exceljs (XLSX), csv-parse (CSV). Package manager: pnpm.

**Spec:** `specs/rag-office-formats-design.md`

## Global Constraints

- Supported extensions: `.pdf .docx .pptx .ppsx .xlsx .csv` (lower-cased via `extname`).
- `.ppt` / `.xls` rejected with: `Legacy PowerPoint/Excel format is not supported. Save the file as .pptx/.xlsx and upload again`.
- Other extensions rejected with: `Unsupported file type. Allowed: PDF, DOCX, PPTX, PPSX, XLSX, CSV`.
- Row cap: `MAX_TABLE_ROWS = 5000` data rows per sheet / CSV. When rows are dropped, append the line `[<n> more rows omitted]`.
- Row line format: `Header: value | Header: value`. Empty cells are skipped, empty rows are skipped, blank headers become `Column N` (1-based).
- XLSX sheet header line: `Sheet: <name>`. Slide header line: `Slide <n>`. Notes prefix: `Notes: `.
- Blocks (slides, sheets) are separated by a blank line (`\n\n`).
- No native binaries, no LibreOffice. Unit tests only, built with in-test fixtures (no checked-in binaries). Vitest `vi.*` API, test names `should … when …`.
- Do not commit unless the user asks (we are on `main`).

## Review Focus

1. **CSV saved by Excel in a European locale** uses `;` as the delimiter and a UTF-8 BOM. Expected: the headers are read correctly, with no `﻿` in the first header. Test in Task 2.
2. **XLSX cells holding formulas, dates, rich text or hyperlinks.** Expected: the displayed value (formula result, ISO date, plain text), never `[object Object]`. Test in Task 3.
3. **PPTX whose slide files are numbered out of order** (e.g. slides reordered in PowerPoint: `slide10.xml` comes before `slide2.xml`). Expected: the presentation order from `presentation.xml`. Test in Task 4.
4. **A CSV that is really a binary file** (e.g. an `.xlsx` renamed to `.csv`). Expected: rejected at upload with `File is not a valid CSV`. Test in Task 1.
5. **A CSV whose rows have more cells than headers.** Expected: the extra cells get `Column N` labels instead of being dropped. Test in Task 2 (csv-parse needs `relax_column_count: true`).

---

### Task 1: File-type validation module

**Files:**
- Create: `src/rag/file-types.ts`
- Create: `src/rag/file-types.spec.ts`
- Modify: `src/rag/rag-documents.service.ts` (delete `assertSupported` and its MIME constants; call the new function)

**Interfaces:**
- Produces: `export const SUPPORTED_EXTENSIONS: readonly string[]`, `export async function assertSupportedFile(file: Pick<Express.Multer.File, "originalname" | "mimetype" | "path">): Promise<void>` (throws `BadRequestException`).

- [ ] **Step 1: Write failing tests** in `file-types.spec.ts`. Write the real fixture files into a `mkdtemp` directory under `os.tmpdir()` (a temp file for the magic-byte read is acceptable here, the same way the service reads from multer's temp path). Cases:
  - should accept `<ext>` when the extension, MIME type and header match. Use `it.each` over pdf (`%PDF-1.7`), docx/pptx/ppsx/xlsx (`PK\x03\x04…`) and csv (`a,b\n1,2`) with MIME types `text/csv`, `application/vnd.ms-excel`, `text/plain`, `application/octet-stream`.
  - should reject with the legacy message when the extension is `.ppt` or `.xls`.
  - should reject with the unsupported message when the extension is `.txt`.
  - should reject with `Unsupported file MIME type` when a `.pptx` arrives as `image/png`.
  - should reject with `File is not a valid PPTX` / `XLSX` when the header is not a zip.
  - should reject with `File is not a valid CSV` when the first 4 KB contain a `\0` byte.
- [ ] **Step 2: Run** `npx vitest run src/rag/file-types.spec.ts` and confirm it fails (module missing).
- [ ] **Step 3: Implement.** Use a per-extension table `{ mimes: string[], check: "pdf" | "zip" | "text" }`. `application/octet-stream` is allowed for every type. OOXML MIME types: pptx `application/vnd.openxmlformats-officedocument.presentationml.presentation`, ppsx `…presentationml.slideshow`, xlsx `…spreadsheetml.sheet`. CSV accepts `text/csv`, `application/csv`, `text/plain`, `application/vnd.ms-excel`. Read the first 4096 bytes in one read. Error text: `File is not a valid ${ext.slice(1).toUpperCase()}`. Then replace `this.assertSupported(file)` in the service with `assertSupportedFile(file)`.
- [ ] **Step 4: Run** the spec again; it should pass.

### Task 2: Table formatter + CSV extractor

**Files:**
- Create: `src/rag/extractors/table-text.ts`, `src/rag/extractors/table-text.spec.ts`
- Create: `src/rag/extractors/csv.extractor.ts`, `src/rag/extractors/csv.extractor.spec.ts`
- Modify: `package.json` (add `csv-parse` with `pnpm add csv-parse`)

**Interfaces:**
- Produces: `export const MAX_TABLE_ROWS = 5000`; `export function formatTable(rows: string[][], title?: string): string`. The first row is the headers; values are already trimmed strings; `title` → `Sheet: <title>` first line. Returns `""` when there are no data rows with content.
- Produces: `export async function extractCsvText(path: string): Promise<string>`.

- [ ] **Step 1: Write failing `formatTable` tests:**
  - `formatTable([["Name","Grade"],["Ana","9.5"]])` → `"Name: Ana | Grade: 9.5"`
  - should skip empty cells and empty rows: `[["A","B"],["","x"],["",""]]` → `"B: x"`
  - should label blank or missing headers: `[["A",""],["1","2","3"]]` → `"A: 1 | Column 2: 2 | Column 3: 3"`
  - should prefix the title: `formatTable([["A"],["1"]], "Notas")` → `"Sheet: Notas\nA: 1"`
  - should cap rows when there are more than `MAX_TABLE_ROWS`: with 5002 data rows the output has 5000 row lines plus the last line `[2 more rows omitted]`
  - should return `""` when there are only headers.
- [ ] **Step 2: Write failing `extractCsvText` tests** (write a temp file): a comma CSV with quoted fields containing commas and newlines; a `;` CSV with a BOM (`"﻿Nome;Nota\nAna;9,5"` → `"Nome: Ana | Nota: 9,5"`); a row with more cells than headers (Review Focus 5).
- [ ] **Step 3: Run** both specs and confirm they fail.
- [ ] **Step 4: Implement.** `extractCsvText`: read the file as utf8 and pick the delimiter by counting `;` against `,` in the first line (`;` wins only if it is strictly more frequent). Call `parse(content, { bom: true, delimiter, relax_column_count: true, skip_empty_lines: true, trim: true })` from `csv-parse/sync`, then `formatTable(rows)`.
- [ ] **Step 5: Run** both specs; they should pass.

### Task 3: XLSX extractor

**Files:**
- Create: `src/rag/extractors/xlsx.extractor.ts`, `src/rag/extractors/xlsx.extractor.spec.ts`
- Modify: `package.json` (`pnpm add exceljs`)

**Interfaces:**
- Consumes: `formatTable` (Task 2).
- Produces: `export async function extractXlsxText(path: string): Promise<string>`.

- [ ] **Step 1: Write failing tests.** Build fixtures with `new ExcelJS.Workbook()` and `writeFile` to a temp path:
  - should output one `Sheet:` block per non-empty worksheet, joined by `\n\n`, and skip empty sheets
  - should render formula results, dates (`2026-03-01`), rich text and hyperlink text as plain values when the cells hold those types (Review Focus 2)
  - should keep column positions when a row has gaps (use `row.getCell(i)` over `1..worksheet.columnCount`, not `row.values` compaction).
- [ ] **Step 2: Run** and confirm it fails.
- [ ] **Step 3: Implement** with `workbook.xlsx.readFile(path)`. Add a `cellText(cell: ExcelJS.Cell): string` helper that maps `formula`→`result`, `Date`→`toISOString().slice(0,10)`, `richText`→joined `text`, `hyperlink`→`text`, `error`→`""`, and anything else→`String(value ?? "")`, trimmed. Pass all rows of each sheet to `formatTable`, which applies the cap and the omitted line. The 20 MB upload cap bounds memory.
- [ ] **Step 4: Run** and confirm it passes.

### Task 4: PPTX / PPSX extractor

**Files:**
- Create: `src/rag/extractors/pptx.extractor.ts`, `src/rag/extractors/pptx.extractor.spec.ts`
- Modify: `package.json` (`pnpm add jszip fast-xml-parser`)

**Interfaces:**
- Produces: `export async function extractPptxText(path: string): Promise<string>` (used for both `.pptx` and `.ppsx`; the internal layout is the same).

- [ ] **Step 1: Write failing tests.** Build minimal zips with JSZip in-test: `ppt/presentation.xml` (`p:sldIdLst` with `r:id`s), `ppt/_rels/presentation.xml.rels`, slide XML with `<a:p><a:r><a:t>` runs, and an optional `ppt/slides/_rels/slideN.xml.rels` pointing to `../notesSlides/notesSlideN.xml`.
  - should output `Slide 1\n<text>` blocks in presentation order when `presentation.xml` lists `slide10.xml` before `slide2.xml` (Review Focus 3)
  - should put each `<a:p>` paragraph on its own line, joining the runs inside a paragraph with no separator
  - should append `Notes: <text>` when the slide has notes, excluding the slide-number placeholder text (`<p:ph type="sldNum">` shapes)
  - should skip slides with no text, but keep the original slide numbers of the others
  - should throw `Invalid presentation` when `ppt/presentation.xml` is missing.
- [ ] **Step 2: Run** and confirm it fails.
- [ ] **Step 3: Implement.** Use `XMLParser({ ignoreAttributes: false, removeNSPrefix: true, isArray: () => true })` and walk the tree generically. Collect `t` text per `p` node, and drop any `sp` whose `nvSpPr.nvPr.ph@_type` is `sldNum`, `dt` or `ftr`. Resolve rels targets relative to the part's folder.
- [ ] **Step 4: Run** and confirm it passes.

### Task 5: Wire extraction + docs

**Files:**
- Modify: `src/rag/rag.service.ts` (`extractText`)
- Modify: `specs/rag-vector-database.md:89` (remove XLSX/PPTX from out-of-scope, link to the design doc)
- Modify: `README.md`, wherever the supported RAG formats are listed (grep `DOCX`)

**Interfaces:**
- Consumes: `extractCsvText`, `extractXlsxText`, `extractPptxText`.

- [ ] **Step 1:** Replace the if-chain in `extractText` with a `Record<string, (path: string) => Promise<string>>` keyed by extension (`.pptx` and `.ppsx` → `extractPptxText`). Keep `throw new Error("Unsupported file type")` for misses. Update the `dedupeChunks` comment if needed (no behavior change).
- [ ] **Step 2: Run the full checks:**
  - `npm test` → all pass
  - `npm run lint` → no errors
  - `npx tsc --noEmit` → no errors
  - `npx vitest run src/rag --coverage` → the new files are covered
- [ ] **Step 3: Manual smoke (optional, needs the dev stack):** upload a real `.pptx` and `.xlsx` through `_test.http` and confirm the document reaches `READY` with `chunkCount > 0`.
