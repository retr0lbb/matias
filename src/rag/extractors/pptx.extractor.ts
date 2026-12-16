import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { XMLParser } from "fast-xml-parser";
import JSZip from "jszip";

type XmlNode = Record<string, unknown>;

const SLIDE_DROPPED = new Set(["sldNum", "dt", "ftr"]);
const NOTES_DROPPED = new Set(["sldImg", "sldNum", "dt", "ftr", "hdr"]);

// Tag prefixes are stripped, attribute prefixes are kept: on <p:sldId>,
// removeNSPrefix would collapse `id` and `r:id` into one `@_id` key.
const parser = new XMLParser({
  ignoreAttributes: false,
  ignoreDeclaration: true,
  isArray: () => true,
  parseTagValue: false,
  trimValues: false,
  transformTagName: (name) => name.slice(name.indexOf(":") + 1),
});

const isNode = (value: unknown): value is XmlNode =>
  typeof value === "object" && value !== null;

function children(node: XmlNode | undefined, name: string): XmlNode[] {
  const value = node?.[name];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function attr(node: XmlNode | undefined, test: (key: string) => boolean): string | undefined {
  const key = node && Object.keys(node).find((k) => k.startsWith("@_") && test(k.slice(2)));
  const value = key ? (node[key] as unknown[])[0] : undefined;
  return typeof value === "string" ? value : undefined;
}

function elementKeys(node: XmlNode): string[] {
  return Object.keys(node).filter((k) => !k.startsWith("@_") && k !== "#text");
}

function runText(node: XmlNode): string {
  let text = "";
  for (const key of elementKeys(node)) {
    for (const item of node[key] as unknown[]) {
      if (key === "t") {
        const value = isNode(item) ? item["#text"] : item;
        text += typeof value === "string" ? value : "";
      } else if (isNode(item)) {
        text += runText(item);
      }
    }
  }
  return text;
}

function placeholderType(shape: XmlNode): string | undefined {
  const nvPr = children(children(shape, "nvSpPr")[0], "nvPr")[0];
  return attr(children(nvPr, "ph")[0], (k) => k === "type");
}

function collectParagraphs(node: XmlNode, dropped: Set<string>, out: string[]): void {
  for (const key of elementKeys(node)) {
    for (const item of children(node, key)) {
      if (key === "p") {
        const line = runText(item).trim();
        if (line) out.push(line);
      } else if (!(key === "sp" && dropped.has(placeholderType(item) ?? ""))) {
        collectParagraphs(item, dropped, out);
      }
    }
  }
}

async function readXml(zip: JSZip, path: string): Promise<XmlNode | undefined> {
  const file = zip.file(path);
  return file ? (parser.parse(await file.async("string")) as XmlNode) : undefined;
}

async function readRels(zip: JSZip, part: string): Promise<XmlNode[]> {
  const relsPath = posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
  return children(children(await readXml(zip, relsPath), "Relationships")[0], "Relationship");
}

function resolveTarget(part: string, target: string): string {
  return target.startsWith("/")
    ? posix.normalize(target).slice(1)
    : posix.normalize(posix.join(posix.dirname(part), target));
}

async function partText(
  zip: JSZip,
  path: string,
  dropped: Set<string>,
): Promise<string[]> {
  const xml = await readXml(zip, path);
  const lines: string[] = [];
  if (xml) collectParagraphs(xml, dropped, lines);
  return lines;
}

export async function extractPptxText(path: string): Promise<string> {
  const buffer = await readFile(path);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error("Invalid presentation");
  }

  const presentationPath = "ppt/presentation.xml";
  const presentation = await readXml(zip, presentationPath);
  if (!presentation) throw new Error("Invalid presentation");

  const targets = new Map<string, string>();
  for (const rel of await readRels(zip, presentationPath)) {
    const id = attr(rel, (k) => k === "Id");
    const target = attr(rel, (k) => k === "Target");
    if (id && target) targets.set(id, resolveTarget(presentationPath, target));
  }

  const sldIdLst = children(children(presentation, "presentation")[0], "sldIdLst")[0];
  const blocks: string[] = [];
  let number = 0;
  for (const sldId of children(sldIdLst, "sldId")) {
    number++;
    const relId = attr(sldId, (k) => /^[^:]+:id$/.test(k));
    const slidePath = relId ? targets.get(relId) : undefined;
    if (!slidePath || !zip.file(slidePath)) continue;

    const lines = await partText(zip, slidePath, SLIDE_DROPPED);

    const notesRel = (await readRels(zip, slidePath)).find((rel) =>
      attr(rel, (k) => k === "Type")?.endsWith("/notesSlide"),
    );
    const notesTarget = attr(notesRel, (k) => k === "Target");
    if (notesTarget) {
      const notes = await partText(zip, resolveTarget(slidePath, notesTarget), NOTES_DROPPED);
      if (notes.length > 0) lines.push(`Notes: ${notes.join("\n")}`);
    }

    if (lines.length > 0) blocks.push([`Slide ${number}`, ...lines].join("\n"));
  }

  return blocks.join("\n\n");
}
