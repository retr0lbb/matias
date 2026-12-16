import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { extractPptxText } from "./pptx.extractor.js";
import * as zipLimits from "./zip-limits.js";

vi.mock("./zip-limits.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./zip-limits.js")>();
  return { ...actual, assertLoadedZipWithinLimits: vi.fn(actual.assertLoadedZipWithinLimits) };
});

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const SLIDE_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide";
const NOTES_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide";

const run = (text: string): string =>
  `<a:r><a:rPr lang="en-US"/><a:t${text.startsWith(" ") ? ' xml:space="preserve"' : ""}>${text}</a:t></a:r>`;
const para = (...runs: string[]): string => `<a:p>\n  ${runs.map(run).join("\n  ")}\n</a:p>`;
const shape = (paragraphs: string[], placeholder?: string): string =>
  `<p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="Shape"/><p:cNvSpPr/>
      <p:nvPr>${placeholder ? `<p:ph type="${placeholder}" idx="1"/>` : ""}</p:nvPr>
    </p:nvSpPr>
    <p:txBody><a:bodyPr/>
      ${paragraphs.join("\n      ")}
    </p:txBody>
  </p:sp>`;
const slideXml = (...shapes: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${NS}><p:cSld><p:spTree>
  <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
  ${shapes.join("\n  ")}
</p:spTree></p:cSld></p:sld>`;
const notesXml = (...shapes: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes ${NS}><p:cSld><p:spTree>
  ${shapes.join("\n  ")}
</p:spTree></p:cSld></p:notes>`;
const relsXml = (rels: Array<{ id: string; type: string; target: string }>): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships ${REL_NS}>
  ${rels.map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${r.target}"/>`).join("\n  ")}
</Relationships>`;

interface SlideFixture {
  file: string;
  xml: string;
  target?: string;
  notes?: { file: string; xml: string; target?: string };
}

const buildZip = (slides: SlideFixture[]): JSZip => {
  const zip = new JSZip();
  const ids = slides.map((_, i) => `rId${i + 2}`);
  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${NS}>
  <p:sldIdLst>
    ${ids.map((id, i) => `<p:sldId id="${256 + i}" r:id="${id}"/>`).join("\n    ")}
  </p:sldIdLst>
</p:presentation>`,
  );
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    relsXml(
      slides.map((s, i) => ({
        id: ids[i],
        type: SLIDE_TYPE,
        target: s.target ?? `slides/${s.file}`,
      })),
    ),
  );
  for (const s of slides) {
    zip.file(`ppt/slides/${s.file}`, s.xml);
    if (s.notes) {
      zip.file(`ppt/notesSlides/${s.notes.file}`, s.notes.xml);
      zip.file(
        `ppt/slides/_rels/${s.file}.rels`,
        relsXml([
          {
            id: "rId1",
            type: NOTES_TYPE,
            target: s.notes.target ?? `../notesSlides/${s.notes.file}`,
          },
        ]),
      );
    }
  }
  return zip;
};

describe("extractPptxText", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pptx-extractor-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const save = async (zip: JSZip, name = "deck.pptx"): Promise<string> => {
    const path = join(dir, name);
    await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
    return path;
  };

  it("should output Slide blocks in presentation order when presentation.xml lists slide10.xml before slide2.xml", async () => {
    const zip = buildZip([
      { file: "slide10.xml", xml: slideXml(shape([para("First")])) },
      { file: "slide2.xml", xml: slideXml(shape([para("Second")])) },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe(
      "Slide 1\nFirst\n\nSlide 2\nSecond",
    );
  });

  it("should put each paragraph on its own line and join runs without separator when a shape has several paragraphs", async () => {
    const zip = buildZip([
      {
        file: "slide1.xml",
        xml: slideXml(shape([para("Hel", "lo"), para("Wor", "ld")])),
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nHello\nWorld");
  });

  it("should keep whitespace inside runs and numeric text as written when runs hold spaces and numbers", async () => {
    const zip = buildZip([
      {
        file: "slide1.xml",
        xml: slideXml(shape([para("Revenue", " 2026:", " 007"), para("a &amp; b")])),
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe(
      "Slide 1\nRevenue 2026: 007\na & b",
    );
  });

  it("should drop slide number, date and footer placeholders when the slide has them", async () => {
    const zip = buildZip([
      {
        file: "slide1.xml",
        xml: slideXml(
          shape([para("Title")], "title"),
          shape([para("7")], "sldNum"),
          shape([para("2026-12-16")], "dt"),
          shape([para("ACME confidential")], "ftr"),
        ),
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nTitle");
  });

  it("should include text from grouped shapes and table cells when the slide has them", async () => {
    const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="3" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      ${shape([para("Grouped")])}
    </p:grpSp>`;
    const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>
      <a:tr><a:tc><a:txBody>${para("Cell A")}</a:txBody></a:tc><a:tc><a:txBody>${para("Cell B")}</a:txBody></a:tc></a:tr>
    </a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml(group, table) }]);

    await expect(extractPptxText(await save(zip))).resolves.toBe(
      "Slide 1\nGrouped\nCell A\nCell B",
    );
  });

  it("should output shapes in document order when the spTree mixes shapes and a grouped shape", async () => {
    const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="3" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      ${shape([para("Second")])}
    </p:grpSp>`;
    const zip = buildZip([
      {
        file: "slide1.xml",
        xml: slideXml(shape([para("First")]), group, shape([para("Third")])),
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe(
      "Slide 1\nFirst\nSecond\nThird",
    );
  });

  it.each([
    {
      name: "a Choice and a Fallback",
      inner: (x: string) =>
        `<mc:Choice Requires="a14">${x}</mc:Choice><mc:Fallback>${x}</mc:Fallback>`,
    },
    { name: "only a Fallback", inner: (x: string) => `<mc:Fallback>${x}</mc:Fallback>` },
  ])(
    "should output the alternate text once when an AlternateContent has $name",
    async ({ inner }) => {
      const alternate =
        '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
        `${inner(shape([para("X")]))}</mc:AlternateContent>`;
      const zip = buildZip([{ file: "slide1.xml", xml: slideXml(alternate) }]);

      await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nX");
    },
  );

  it("should render a line break as a space when a paragraph has a break between runs", async () => {
    const paragraph = `<a:p>${run("Hello")}<a:br><a:rPr lang="en-US"/></a:br>${run("world")}</a:p>`;
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml(shape([paragraph])) }]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nHello world");
  });

  it("should keep runs and fields in order when a paragraph has a field between runs", async () => {
    const field = `<a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-US"/><a:t>5</a:t></a:fld>`;
    const paragraph = `<a:p>${run("Page ")}${field}${run(" of 10")}</a:p>`;
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml(shape([paragraph])) }]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nPage 5 of 10");
  });

  it("should append Notes without slide image or slide number placeholders when the slide has notes", async () => {
    const zip = buildZip([
      {
        file: "slide1.xml",
        xml: slideXml(shape([para("Title")])),
        notes: {
          file: "notesSlide1.xml",
          xml: notesXml(
            shape([para("Slide image")], "sldImg"),
            shape([para("Say hello"), para("Then wave")], "body"),
            shape([para("1")], "sldNum"),
            shape([para("Header")], "hdr"),
          ),
        },
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe(
      "Slide 1\nTitle\nNotes: Say hello\nThen wave",
    );
  });

  it("should resolve slide and notes parts when rels targets are absolute paths", async () => {
    const zip = buildZip([
      {
        file: "slide1.xml",
        target: "/ppt/slides/slide1.xml",
        xml: slideXml(shape([para("Absolute")])),
        notes: {
          file: "notesSlide1.xml",
          target: "/ppt/notesSlides/notesSlide1.xml",
          xml: notesXml(shape([para("Abs notes")], "body")),
        },
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe(
      "Slide 1\nAbsolute\nNotes: Abs notes",
    );
  });

  it("should skip slides with no text but keep the original numbers when a slide is empty", async () => {
    const zip = buildZip([
      { file: "slide1.xml", xml: slideXml(shape([para("A")])) },
      { file: "slide2.xml", xml: slideXml(shape([para("  ")], "body"), shape([para("2")], "sldNum")) },
      { file: "slide3.xml", xml: slideXml(shape([para("C")])) },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nA\n\nSlide 3\nC");
  });

  it("should output the notes alone when the slide has notes but no text", async () => {
    const zip = buildZip([
      {
        file: "slide1.xml",
        xml: slideXml(),
        notes: { file: "notesSlide1.xml", xml: notesXml(shape([para("Only notes")], "body")) },
      },
    ]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 1\nNotes: Only notes");
  });

  it("should skip a slide when its part is missing from the archive", async () => {
    const zip = buildZip([
      { file: "slide1.xml", xml: slideXml(shape([para("A")])) },
      { file: "slide2.xml", xml: slideXml(shape([para("B")])) },
    ]);
    zip.remove("ppt/slides/slide1.xml");

    await expect(extractPptxText(await save(zip))).resolves.toBe("Slide 2\nB");
  });

  it("should extract the same text when the file is a ppsx slideshow", async () => {
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml(shape([para("Show")])) }]);

    await expect(extractPptxText(await save(zip, "deck.ppsx"))).resolves.toBe("Slide 1\nShow");
  });

  it("should return an empty string when no slide has text", async () => {
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml() }]);

    await expect(extractPptxText(await save(zip))).resolves.toBe("");
  });

  it("should throw Invalid presentation when ppt/presentation.xml is missing", async () => {
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml(shape([para("A")])) }]);
    zip.remove("ppt/presentation.xml");

    await expect(extractPptxText(await save(zip))).rejects.toThrow("Invalid presentation");
  });

  it("should throw Invalid presentation when the file is not a zip archive", async () => {
    const path = join(dir, "fake.pptx");
    await writeFile(path, "not a zip");

    await expect(extractPptxText(path)).rejects.toThrow("Invalid presentation");
  });

  it("should reject with the size error when the archive exceeds the uncompressed size limit", async () => {
    const actual = await vi.importActual<typeof zipLimits>("./zip-limits.js");
    vi.mocked(zipLimits.assertLoadedZipWithinLimits).mockImplementationOnce((zip) =>
      actual.assertLoadedZipWithinLimits(zip, 1),
    );
    const zip = buildZip([{ file: "slide1.xml", xml: slideXml(shape([para("A")])) }]);

    await expect(extractPptxText(await save(zip))).rejects.toThrow(
      "File is too large to process once uncompressed",
    );
  });
});
