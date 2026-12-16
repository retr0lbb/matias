import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { XMLParser } from "fast-xml-parser";
import JSZip from "jszip";
import { assertLoadedZipWithinLimits } from "./zip-limits.js";

// preserveOrder output: each element is `{ <tag>: children[], ":@"?: attributes }`,
// each text node is `{ "#text": string }`.
type XmlNode = Record<string, unknown>;

const SLIDE_DROPPED = new Set(["sldNum", "dt", "ftr"]);
const NOTES_DROPPED = new Set(["sldImg", "sldNum", "dt", "ftr", "hdr"]);

// Tag prefixes are stripped, attribute prefixes are kept: on <p:sldId>,
// removeNSPrefix would collapse `id` and `r:id` into one `@_id` key.
const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  ignoreDeclaration: true,
  parseTagValue: false,
  trimValues: false,
  transformTagName: (name) => name.slice(name.indexOf(":") + 1),
});

const isNode = (value: unknown): value is XmlNode =>
  typeof value === "object" && value !== null;

function tagOf(node: XmlNode): string {
  return Object.keys(node).find((k) => k !== ":@") ?? "";
}

function kids(node: XmlNode | undefined): XmlNode[] {
  const value = node ? node[tagOf(node)] : undefined;
  return Array.isArray(value) ? value.filter(isNode) : [];
}

/** Elements named `path[last]`, reached through the first match of each earlier step. */
function find(nodes: XmlNode[], name: string, ...rest: string[]): XmlNode[] {
  const matches = nodes.filter((n) => tagOf(n) === name);
  const [next, ...tail] = rest;
  return next === undefined ? matches : find(kids(matches[0]), next, ...tail);
}

function attr(node: XmlNode | undefined, test: (key: string) => boolean): string | undefined {
  const attributes = node?.[":@"];
  if (!isNode(attributes)) return undefined;
  const key = Object.keys(attributes).find((k) => k.startsWith("@_") && test(k.slice(2)));
  const value = key ? attributes[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

function nodeText(node: XmlNode): string {
  const value = node["#text"];
  return typeof value === "string" ? value : "";
}

/**
 * Children to walk for an element: for `mc:AlternateContent`, only its first `Choice`
 * (or its `Fallback` when there is no Choice), since both branches repeat the same content.
 */
function walkKids(node: XmlNode): XmlNode[] {
  if (tagOf(node) !== "AlternateContent") return kids(node);
  const children = kids(node);
  const branch =
    children.find((n) => tagOf(n) === "Choice") ??
    children.find((n) => tagOf(n) === "Fallback");
  return kids(branch);
}

function paragraphText(nodes: XmlNode[]): string {
  let text = "";
  for (const node of nodes) {
    const tag = tagOf(node);
    if (tag === "t") text += kids(node).map(nodeText).join("");
    else if (tag === "br") text += " ";
    else if (tag !== "#text") text += paragraphText(walkKids(node));
  }
  return text;
}

function placeholderType(shape: XmlNode): string | undefined {
  return attr(find(kids(shape), "nvSpPr", "nvPr", "ph")[0], (k) => k === "type");
}

function collectParagraphs(nodes: XmlNode[], dropped: Set<string>, out: string[]): void {
  for (const node of nodes) {
    const tag = tagOf(node);
    if (tag === "p") {
      const line = paragraphText(kids(node)).trim();
      if (line) out.push(line);
    } else if (!(tag === "sp" && dropped.has(placeholderType(node) ?? ""))) {
      collectParagraphs(walkKids(node), dropped, out);
    }
  }
}

async function readXml(zip: JSZip, path: string): Promise<XmlNode[] | undefined> {
  const file = zip.file(path);
  return file ? (parser.parse(await file.async("string")) as XmlNode[]) : undefined;
}

async function readRels(zip: JSZip, part: string): Promise<XmlNode[]> {
  const relsPath = posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
  return find((await readXml(zip, relsPath)) ?? [], "Relationships", "Relationship");
}

function resolveTarget(part: string, target: string): string {
  return target.startsWith("/")
    ? posix.normalize(target).slice(1)
    : posix.normalize(posix.join(posix.dirname(part), target));
}

async function partText(zip: JSZip, path: string, dropped: Set<string>): Promise<string[]> {
  const lines: string[] = [];
  collectParagraphs((await readXml(zip, path)) ?? [], dropped, lines);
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
  assertLoadedZipWithinLimits(zip);

  const presentationPath = "ppt/presentation.xml";
  const presentation = await readXml(zip, presentationPath);
  if (!presentation) throw new Error("Invalid presentation");

  const targets = new Map<string, string>();
  for (const rel of await readRels(zip, presentationPath)) {
    const id = attr(rel, (k) => k === "Id");
    const target = attr(rel, (k) => k === "Target");
    if (id && target) targets.set(id, resolveTarget(presentationPath, target));
  }

  const blocks: string[] = [];
  let number = 0;
  for (const sldId of find(presentation, "presentation", "sldIdLst", "sldId")) {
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
