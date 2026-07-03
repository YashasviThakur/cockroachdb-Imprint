import { getMemories } from "./cockroach";
import type { Memory } from "./cockroach";

// Per-instance, short-TTL cache of a user's memory pool (embeddings included).
// Used by the WRITE path (contradiction detection + dedup + project auto-tagging
// on every save), which needs a broad set of existing memories in one pass —
// this avoids re-querying ~1000 rows on every call within a burst (e.g. a
// stop-hook firing repeatedly).
//
// TTL is short and the pool is invalidated on write (see invalidateMemoryPool),
// so the writer always sees fresh data; only unrelated concurrent reads within
// the window see slightly stale data, which is fine for best-effort ranking.
//
// NOTE: read paths (semantic search in api/memories, ask-your-memory in api/ask)
// no longer use this pool — they rank via the CockroachDB distributed vector
// index (vectorSearchMemories in lib/cockroach.ts) and never load the whole pool.
const TTL_MS = 15 * 1000;
const cache = new Map<string, { mems: Memory[]; ts: number }>();

export async function getMemoryPool(userId: string, limit = 1000): Promise<Memory[]> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.ts < TTL_MS) return hit.mems.slice(0, limit);
  const mems = await getMemories(userId, undefined, Math.max(limit, 1000));
  cache.set(userId, { mems, ts: Date.now() });
  return mems.slice(0, limit);
}

export function invalidateMemoryPool(userId: string) {
  cache.delete(userId);
}
