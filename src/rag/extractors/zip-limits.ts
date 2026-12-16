import { readFile } from "node:fs/promises";
import JSZip from "jszip";

/** Cap on the summed uncompressed size of all entries in an uploaded OOXML archive. */
export const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

// JSZip keeps each loaded entry's central-directory sizes on the private `_data` field.
interface ZipEntryInternals {
  _data?: { uncompressedSize?: unknown };
}

function tooLarge(): Error {
  return new Error("File is too large to process once uncompressed");
}

/**
 * Throws when the declared uncompressed sizes of a loaded zip's entries add up to more
 * than `limit`, or when an entry has no recorded size (fail closed).
 */
export function assertLoadedZipWithinLimits(
  zip: JSZip,
  limit = MAX_UNCOMPRESSED_BYTES,
): void {
  let total = 0;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const size = (entry as unknown as ZipEntryInternals)._data?.uncompressedSize;
    if (typeof size !== "number" || size < 0) throw tooLarge();
    total += size;
    if (total > limit) throw tooLarge();
  }
}

/** Reads the zip at `path` and applies {@link assertLoadedZipWithinLimits}. */
export async function assertZipWithinLimits(
  path: string,
  limit = MAX_UNCOMPRESSED_BYTES,
): Promise<void> {
  const zip = await JSZip.loadAsync(await readFile(path));
  assertLoadedZipWithinLimits(zip, limit);
}
