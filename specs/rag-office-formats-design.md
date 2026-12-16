# RAG upload: presentations and spreadsheets — design

Date: 2026-12-16 · Status: approved

## Intent

Users can already upload PDF and DOCX files to RAG and ask the AI about them. They also want to upload
PowerPoint presentations/slideshows and spreadsheets (CSV, XLSX). This continues the formats listed as
out of scope in `specs/rag-vector-database.md`.

## Goals

- Accept `.pptx`, `.ppsx`, `.csv`, `.xlsx` in the existing RAG upload endpoints (single and batch).
- Extract text so retrieval works well:
  - **Presentations:** one block per slide, in slide order, labelled `Slide N`. Speaker notes are
    included under that slide.
  - **Spreadsheets:** one line per row with the column headers repeated
    (`Name: Ana | Grade: 9.5`), so a chunk from the middle of a table still makes sense. For XLSX,
    each sheet starts with a `Sheet: <name>` line.
- Cap rows per sheet/CSV so a huge export can't use up the embedding quota.

## Non-goals

- Legacy binary `.ppt` / `.xls` (PowerPoint/Excel 97–2003). These are rejected with a clear message
  ("save as .pptx/.xlsx").
- Images, charts, OCR, formulas (only cached values are used), formatting.
- Changing upload size limits, chunking, embedding, or storage.

## Anti-goals

- No LibreOffice or other native binaries in the Docker image.
- A spreadsheet must not produce chunks that are just strings of numbers with no column context.

## Approaches considered

1. **Native per-format extractors (chosen).** Add one extractor file per format next to the
   existing PDF/DOCX ones and dispatch by extension. Small, testable, no native binaries.
2. **LibreOffice conversion to PDF, then reuse the PDF extractor.** This would cover legacy `.ppt`/`.xls`
   too, but adds hundreds of MB to the image, makes ingestion slower and less reliable, and loses the
   slide and header structure. Rejected: the user confirmed `.pptx` is enough.
3. **One all-in-one library (e.g. officeparser).** Less code, but no control over the output
   (no per-row headers, no slide labels). Rejected because the spreadsheet layout is the main reason
   retrieval quality is good.

## Decisions

- **Validation** (`RagDocumentsService.assertSupported`): the extension whitelist becomes
  `.pdf .docx .pptx .ppsx .xlsx .csv`. `.ppt` and `.xls` get a specific "legacy format" error.
  The MIME whitelist adds the pptx/ppsx/xlsx OOXML types plus `text/csv`, `application/csv`,
  `text/plain` and `application/vnd.ms-excel` (browsers on Windows report CSV as that type). The
  zip magic-byte check applies to pptx/ppsx/xlsx. CSV has no magic bytes; it is rejected if its first
  bytes contain a NUL byte (binary file).
- **Extraction dispatch** (`RagService.extractText`): add the new extensions.
- **Row cap (builder's call):** 5,000 data rows per sheet or CSV. Extra rows are dropped and the
  extracted text ends with a line noting how many were dropped.
- **Empty cells** are skipped in the `Header: value` line. Rows that end up empty are skipped.
  Missing or blank headers fall back to `Column N`.

## Libraries (builder's call)

- PPTX/PPSX: `jszip` (already in the tree through mammoth/docx; becomes a direct dependency) plus
  `fast-xml-parser` to read slide and notes XML. Slide order comes from `ppt/presentation.xml` and its
  rels, not from file names.
- XLSX: `exceljs`.
- CSV: `csv-parse` (sync API). It handles quoted fields, BOM, and `,` or `;` delimiters
  (auto-detected from the header line).

## Left to the builder

- Exact names of helper functions and how to share the "rows → text" formatter between CSV and XLSX.
- Unit tests for each extractor, using small fixtures built in-test (no checked-in binaries), plus
  updated `assertSupported` tests.
