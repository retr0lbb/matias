import { chunkText } from "./chunker.js";

describe("chunkText", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("oversized units", () => {
    it("should cut at a line break when an oversized unit contains table rows", () => {
      // Arrange: one paragraph of rows with no sentence breaks, as formatTable emits.
      const rows = Array.from(
        { length: 200 },
        (_, i) => `Name: Student ${i} | Grade: 9.5 | Class: 3A`,
      );
      const text = rows.join("\n");

      // Act
      const chunks = chunkText(text, { maxTokens: 100, overlapTokens: 0 });

      // Assert: every chunk is made of whole rows.
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        for (const line of chunk.content.split("\n")) {
          expect(rows).toContain(line);
        }
      }
    });

    it("should cut at a space when an oversized unit has no line breaks", () => {
      // Arrange
      const text = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");

      // Act
      const chunks = chunkText(text, { maxTokens: 50, overlapTokens: 0 });

      // Assert: no word is split across chunks.
      const words = chunks.flatMap((chunk) => chunk.content.split(" "));
      expect(words).toHaveLength(300);
      expect(words[0]).toBe("word0");
      expect(words.at(-1)).toBe("word299");
    });
  });
});
