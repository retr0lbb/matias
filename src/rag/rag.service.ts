import { Injectable, Logger } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, asc, cosineDistance, eq } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { unlink } from "node:fs/promises";
import { extname } from "node:path";
import { ragChunksTable } from "../db/schemas/rag-chunk.js";
import {
  ragDocumentsTable,
  type RagDocument,
} from "../db/schemas/rag-document.js";
import { chunkText, type TextChunk } from "./chunker.js";
import { EmbeddingService } from "./embedding.service.js";
import { extractCsvText } from "./extractors/csv.extractor.js";
import { extractDocxText } from "./extractors/docx.extractor.js";
import { extractPdfText } from "./extractors/pdf.extractor.js";
import { extractPptxText } from "./extractors/pptx.extractor.js";
import { extractXlsxText } from "./extractors/xlsx.extractor.js";

const CHUNK_INSERT_BATCH_SIZE = 1000;
const SEARCH_LIMIT = 5;

const TEXT_EXTRACTORS: Record<string, (path: string) => Promise<string>> = {
  ".pdf": extractPdfText,
  ".docx": extractDocxText,
  ".pptx": extractPptxText,
  ".ppsx": extractPptxText,
  ".xlsx": extractXlsxText,
  ".csv": extractCsvText,
};

export interface RagSearchResult {
  chunkId: string;
  documentId: string;
  filename: string;
  chunkIndex: number;
  content: string;
  similarity: number;
}

export interface RagSearchOptions {
  documentId?: string;
  conversationId?: string;
  /** How many chunks to return (default 5). Document generation asks for more. */
  limit?: number;
}

@Injectable()
export class RagService {
  private readonly logger = new Logger(RagService.name);

  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    private readonly embeddingService: EmbeddingService,
  ) {}

  async processDocument(documentId: string): Promise<void> {
    let storagePath: string | undefined;

    try {
      const [document] = await this.db
        .select()
        .from(ragDocumentsTable)
        .where(eq(ragDocumentsTable.id, documentId));

      if (!document) {
        throw new Error("Document not found");
      }

      storagePath = document.storagePath;

      const text = await this.extractText(document);
      if (text.trim().length === 0) {
        throw new Error("Document has no extractable text");
      }

      const chunks = dedupeChunks(chunkText(text));
      if (chunks.length === 0) {
        throw new Error("Document produced no chunks");
      }

      const embeddings = await this.embeddingService.embed(
        chunks.map((chunk) => chunk.content),
      );

      await this.db.transaction(async (tx) => {
        for (let i = 0; i < chunks.length; i += CHUNK_INSERT_BATCH_SIZE) {
          const batch = chunks.slice(i, i + CHUNK_INSERT_BATCH_SIZE);

          await tx.insert(ragChunksTable).values(
            batch.map((chunk, offset) => ({
              documentId: document.id,
              conversationId: document.conversationId,
              chunkIndex: chunk.index,
              content: chunk.content,
              tokenCount: chunk.tokenCount,
              embedding: embeddings[i + offset],
            })),
          );
        }

        await tx
          .update(ragDocumentsTable)
          .set({ status: "READY", error: null })
          .where(eq(ragDocumentsTable.id, document.id));
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown processing error";

      await this.markFailed(documentId, message);
      this.logger.error(
        `RAG processing failed for document ${documentId}: ${message}`,
      );
    } finally {
      if (storagePath) {
        await unlink(storagePath).catch(() => undefined);
      }
    }
  }

  async search(
    query: string,
    userId: string,
    options: RagSearchOptions = {},
  ): Promise<RagSearchResult[]> {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      throw new Error("Query must not be empty");
    }

    const vector = await this.embeddingService.embedQuery(trimmed);
    const distance = cosineDistance(ragChunksTable.embedding, vector);

    const rows = await this.db
      .select({
        chunkId: ragChunksTable.id,
        documentId: ragChunksTable.documentId,
        filename: ragDocumentsTable.filename,
        chunkIndex: ragChunksTable.chunkIndex,
        content: ragChunksTable.content,
        distance,
      })
      .from(ragChunksTable)
      .innerJoin(
        ragDocumentsTable,
        eq(ragChunksTable.documentId, ragDocumentsTable.id),
      )
      .where(
        and(
          eq(ragDocumentsTable.userId, userId),
          eq(ragDocumentsTable.status, "READY"),
          options.documentId
            ? eq(ragDocumentsTable.id, options.documentId)
            : undefined,
          options.conversationId
            ? eq(ragDocumentsTable.conversationId, options.conversationId)
            : undefined,
        ),
      )
      .orderBy(asc(distance))
      .limit(options.limit ?? SEARCH_LIMIT);

    return rows.map((row) => ({
      chunkId: row.chunkId,
      documentId: row.documentId,
      filename: row.filename,
      chunkIndex: row.chunkIndex,
      content: row.content,
      similarity: Number((1 - Number(row.distance)).toFixed(4)),
    }));
  }

  /** Cheap indexed check so the chat can skip query embedding entirely. */
  async hasReadyDocuments(
    userId: string,
    conversationId: string,
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ id: ragDocumentsTable.id })
      .from(ragDocumentsTable)
      .where(
        and(
          eq(ragDocumentsTable.userId, userId),
          eq(ragDocumentsTable.conversationId, conversationId),
          eq(ragDocumentsTable.status, "READY"),
        ),
      )
      .limit(1);

    return row !== undefined;
  }

  private extractText(document: RagDocument): Promise<string> {
    const extension = extname(document.filename).toLowerCase();

    const extractor = TEXT_EXTRACTORS[extension];
    if (extractor === undefined) {
      throw new Error("Unsupported file type");
    }

    return extractor(document.storagePath);
  }

  private async markFailed(documentId: string, error: string): Promise<void> {
    try {
      await this.db
        .update(ragDocumentsTable)
        .set({ status: "FAILED", error })
        .where(eq(ragDocumentsTable.id, documentId));
    } catch (dbError) {
      const message =
        dbError instanceof Error ? dbError.message : String(dbError);
      this.logger.error(
        `Failed to mark document ${documentId} as FAILED: ${message}`,
      );
    }
  }
}

// PDFs repeat headers/footers on every page. Embedding the same text twice
// spends quota and returns identical hits, so keep only the first occurrence.
function dedupeChunks(chunks: TextChunk[]): TextChunk[] {
  const seen = new Set<string>();

  return chunks.filter((chunk) => {
    const key = chunk.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}
