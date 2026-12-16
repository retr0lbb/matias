import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import {
  MAX_UNCOMPRESSED_BYTES,
  assertLoadedZipWithinLimits,
  assertZipWithinLimits,
} from "./zip-limits.js";

const TOO_LARGE = "File is too large to process once uncompressed";

// Two 600-byte entries inside a folder: 1,200 uncompressed bytes in total.
const buildZip = (): JSZip => {
  const zip = new JSZip();
  zip.file("ppt/a.xml", "a".repeat(600));
  zip.file("ppt/b.xml", "b".repeat(600));
  return zip;
};

describe("zip-limits", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "zip-limits-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const save = async (zip: JSZip): Promise<string> => {
    const path = join(dir, "file.zip");
    await writeFile(
      path,
      await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
    );
    return path;
  };

  it("should default the limit to 100 MB", () => {
    expect(MAX_UNCOMPRESSED_BYTES).toBe(100 * 1024 * 1024);
  });

  describe("assertZipWithinLimits", () => {
    it.each([
      { limit: 1200, outcome: "resolve" },
      { limit: 1199, outcome: "reject" },
    ])(
      "should $outcome when the entries total 1200 uncompressed bytes and the limit is $limit",
      async ({ limit, outcome }) => {
        const path = await save(buildZip());

        const result = assertZipWithinLimits(path, limit);

        if (outcome === "resolve") await expect(result).resolves.toBeUndefined();
        else await expect(result).rejects.toThrow(TOO_LARGE);
      },
    );

    it("should resolve when the archive is small and the default limit applies", async () => {
      const path = await save(buildZip());

      await expect(assertZipWithinLimits(path)).resolves.toBeUndefined();
    });
  });

  describe("assertLoadedZipWithinLimits", () => {
    it("should throw when the summed entry sizes of a loaded zip exceed the limit", async () => {
      const zip = await JSZip.loadAsync(
        await buildZip().generateAsync({ type: "nodebuffer" }),
      );

      expect(() => assertLoadedZipWithinLimits(zip, 1000)).toThrow(TOO_LARGE);
    });

    it("should throw when an entry has no recorded uncompressed size", () => {
      // An in-memory (not loaded) zip has no central-directory sizes.
      const zip = new JSZip();
      zip.file("a.txt", "a");

      expect(() => assertLoadedZipWithinLimits(zip)).toThrow(TOO_LARGE);
    });
  });
});
