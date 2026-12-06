// thought-chunks — saves the chunks (pieces) of a long thought, each with its own embedding.
//
// Adapted from open-brain-express/_shared/thought-chunks.ts for THIS project:
//   - Embeddings come from your own generate-embedding function (Level 6), not _shared/ai.ts.
//   - Database writes use plain fetch calls to Supabase's REST API with the service role key,
//     the same style as enrich-thought, instead of a supabase-js client.
//
// The parent thought keeps its own whole-content embedding. Chunks are ADDED on top. So if
// chunking fails, search simply works the way it did before this level, which is why callers
// use saveThoughtChunksSafe (it never throws).

import { chunkText, shouldChunk } from "./chunking.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

/** Which text a chunk was cut from. In this course it is always 'summary' (thoughts.content). */
export type ChunkOrigin = "summary" | "source";

/** Asks your generate-embedding function for one piece of text. Returns null on any failure. */
async function embed(text: string): Promise<number[] | null> {
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/generate-embedding`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SERVICE_KEY}`,
      },
      body: JSON.stringify({ text }),
    });
    const { embedding, error } = await res.json();
    if (!Array.isArray(embedding)) {
      console.error("[thought-chunks] no embedding for a chunk -", error ?? res.status);
      return null;
    }
    return embedding;
  } catch (err) {
    console.error("[thought-chunks] embedding call failed:", err);
    return null;
  }
}

/**
 * Replaces a thought's chunks for one origin. Throws on failure.
 * Returns how many chunks were written (0 when the content is too short to be worth chunking).
 */
export async function saveThoughtChunks(
  thoughtId: string,
  content: string,
  origin: ChunkOrigin = "summary",
): Promise<number> {
  if (!thoughtId || !shouldChunk(content)) return 0;

  let chunks = chunkText(content);
  if (chunks.length === 0) {
    // Should not happen for content over 2,000 characters, but never write nothing.
    chunks = [{ index: 0, text: content, charStart: 0, charEnd: content.length }];
  }

  // One embedding per chunk, one at a time. A chunk whose embedding fails is still saved:
  // keyword search can find it, and meaning search will once it is re-chunked.
  const embeddings: (number[] | null)[] = [];
  for (const c of chunks) embeddings.push(await embed(c.text));

  const embedded = embeddings.filter((e) => e !== null).length;
  if (embedded < chunks.length) {
    console.warn(`[thought-chunks] ${thoughtId}: ${embedded}/${chunks.length} chunks embedded`);
  }

  const rows = chunks.map((c, i) => ({
    thought_id: thoughtId,
    origin,
    chunk_index: c.index,
    content: c.text,
    char_start: c.charStart,
    char_end: c.charEnd,
    embedding: embeddings[i],
  }));

  const dbHeaders = {
    "Content-Type": "application/json",
    "apikey": SERVICE_KEY,
    "Authorization": `Bearer ${SERVICE_KEY}`,
    "Prefer": "return=minimal",
  };

  // Delete-then-insert: re-chunking text that got shorter must not leave old pieces behind.
  // Embeddings were made first, so a failed AI call leaves existing chunks untouched.
  const delRes = await fetch(
    `${SUPABASE_URL}/rest/v1/thought_chunks?thought_id=eq.${encodeURIComponent(thoughtId)}&origin=eq.${origin}`,
    { method: "DELETE", headers: dbHeaders },
  );
  if (!delRes.ok) throw new Error(`chunk delete failed: ${delRes.status} ${await delRes.text()}`);

  const insRes = await fetch(`${SUPABASE_URL}/rest/v1/thought_chunks`, {
    method: "POST",
    headers: dbHeaders,
    body: JSON.stringify(rows),
  });
  if (!insRes.ok) throw new Error(`chunk insert failed: ${insRes.status} ${await insRes.text()}`);

  return rows.length;
}

/**
 * Same, but never throws. The thought is already saved by the time this runs; losing its
 * chunks only costs search detail, whereas throwing here could fail a capture that worked.
 */
export async function saveThoughtChunksSafe(
  thoughtId: string,
  content: string,
  label: string,
  origin: ChunkOrigin = "summary",
): Promise<number> {
  try {
    return await saveThoughtChunks(thoughtId, content, origin);
  } catch (err) {
    console.error(`[${label}] ${origin} chunking failed (non-fatal):`, String(err));
    return 0;
  }
}
