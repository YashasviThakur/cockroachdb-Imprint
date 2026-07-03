// CockroachDB data layer — drop-in replacement for the former DynamoDB store.
//
// Every exported function preserves the exact signature the API routes and MCP
// server already import from "@/lib/dynamodb" (which now re-exports this file),
// so the swap is transparent to callers. The one addition is native vector
// search (vectorSearchMemories) backed by CockroachDB's distributed vector
// index — the fix lib/pool.ts explicitly deferred ("load the whole pool +
// cosine in JS"). CockroachDB now does approximate-nearest-neighbour ranking
// server-side.
//
// Connection: set DATABASE_URL (or COCKROACH_URL) to a CockroachDB Cloud
// connection string. A single pooled Pool is shared across the serverless
// runtime.

import { Pool, type PoolClient } from "pg";
import { v4 as uuidv4 } from "uuid";

// ── Connection pool ───────────────────────────────────────
// Reuse one Pool across hot Lambda / Next.js invocations. `globalThis` guards
// against multiple pools when the module is re-evaluated.
const g = globalThis as unknown as { __imprintPool?: Pool };

function getPool(): Pool {
  if (!g.__imprintPool) {
    const connectionString =
      process.env.DATABASE_URL || process.env.COCKROACH_URL;
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL (or COCKROACH_URL) is not set — point it at your CockroachDB Cloud cluster."
      );
    }
    g.__imprintPool = new Pool({
      connectionString,
      // CockroachDB Cloud requires TLS (public CA-signed cert). A local insecure
      // node uses sslmode=disable — honor that so local dev/tests work too.
      ssl: /sslmode=disable/.test(connectionString) ? false : { rejectUnauthorized: true },
      max: Number(process.env.PG_POOL_MAX || 5),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
  }
  return g.__imprintPool;
}

async function query<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = []
): Promise<T[]> {
  const res = await getPool().query(text, params);
  return res.rows as T[];
}

export const MEMORY_TTL_DAYS = 30;

export type Topic =
  | "work"
  | "personal"
  | "preferences"
  | "health"
  | "projects"
  | "relationships"
  | "general";

export interface Memory {
  userId: string;
  memoryId: string;
  content: string;
  topic: Topic;
  keywords: string[];
  createdAt: string;
  accessedAt: string;
  ttl?: number;
  pinned: boolean;
  contradicts: string[];
  conflictReasons?: Record<string, string>;
  confidence: number;
  accessCount?: number;
  embedding?: number[];
  source?: string;
  tags?: string[];
}

export interface User {
  userId: string;
  tier: "free" | "byok" | "enterprise";
  encryptedApiKey?: string;
  messageCount: number;
  resetDate: string;
  orgId?: string;
  orgRole?: "admin" | "member";
  syncEnabled?: boolean;
  name?: string;
  image?: string;
  age?: string;
  role?: string;
}

export interface MemoryRule {
  ruleId: string;
  label: string;
  topic: Topic;
  enabled: boolean;
  keywords?: string[];
  pattern?: string;
  createdAt: string;
}

export interface MemoryPreferences {
  userId: string;
  rules: MemoryRule[];
  updatedAt: string;
}

export interface Org {
  orgId: string;
  name: string;
  adminUserId: string;
  memberIds: string[];
  sharedMemoryEnabled: boolean;
  createdAt: string;
  encryptedApiKey?: string;
}

// ── Serialization helpers ─────────────────────────────────

// pgvector/CockroachDB accept a vector literal as the string "[1,2,3]".
function toVectorLiteral(embedding?: number[]): string | null {
  if (!embedding || !embedding.length) return null;
  return `[${embedding.join(",")}]`;
}

function parseVector(v: unknown): number[] | undefined {
  if (!v) return undefined;
  if (Array.isArray(v)) return v as number[];
  if (typeof v === "string") {
    // Comes back as "[1,2,3]"
    const inner = v.replace(/^\[|\]$/g, "").trim();
    if (!inner) return undefined;
    return inner.split(",").map(Number);
  }
  return undefined;
}

// Map a DB row (snake_case) → Memory (camelCase, matching the old shape).
function rowToMemory(row: Record<string, unknown>): Memory {
  const expiresAt = row.expires_at as Date | null;
  return {
    userId: row.user_id as string,
    memoryId: row.id as string,
    content: row.content as string,
    topic: row.topic as Topic,
    keywords: (row.keywords as string[]) ?? [],
    createdAt: (row.created_at as Date).toISOString(),
    accessedAt: (row.accessed_at as Date).toISOString(),
    ttl: expiresAt ? Math.floor(expiresAt.getTime() / 1000) : undefined,
    pinned: row.pinned as boolean,
    contradicts: (row.contradicts as string[]) ?? [],
    conflictReasons: (row.conflict_reasons as Record<string, string>) ?? {},
    confidence: Number(row.confidence ?? 1),
    accessCount: Number(row.access_count ?? 0),
    embedding: parseVector(row.embedding),
    source: (row.source as string) ?? undefined,
    tags: (row.tags as string[]) ?? [],
  };
}

// ── Memories ──────────────────────────────────────────────

export async function saveMemory(
  memory: Omit<Memory, "memoryId" | "createdAt" | "accessedAt" | "ttl">
): Promise<Memory> {
  const memoryId = uuidv4();
  // Pinned memories never expire (expires_at = NULL); others get a 30-day TTL.
  const expiresAt = memory.pinned
    ? null
    : new Date(Date.now() + MEMORY_TTL_DAYS * 86400_000).toISOString();

  const rows = await query(
    `INSERT INTO memories
       (id, user_id, content, topic, keywords, expires_at, pinned,
        contradicts, conflict_reasons, confidence, embedding, source, tags)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::vector,$12,$13)
     RETURNING *`,
    [
      memoryId,
      memory.userId,
      memory.content,
      memory.topic,
      memory.keywords ?? [],
      expiresAt,
      memory.pinned,
      memory.contradicts ?? [],
      JSON.stringify(memory.conflictReasons ?? {}),
      memory.confidence ?? 1,
      toVectorLiteral(memory.embedding),
      memory.source ?? null,
      memory.tags ?? [],
    ]
  );
  return rowToMemory(rows[0]);
}

export async function getMemories(
  userId: string,
  topic?: Topic,
  limit = 50
): Promise<Memory[]> {
  const rows = await query(
    `SELECT * FROM memories
      WHERE user_id = $1 ${topic ? "AND topic = $3" : ""}
      ORDER BY created_at DESC
      LIMIT $2`,
    topic ? [userId, limit, topic] : [userId, limit]
  );
  return rows.map(rowToMemory);
}

// Keyword search — matches the old contains-any-word behaviour, but filtered in
// SQL so we don't pull 200 rows into JS. ILIKE on content + array overlap on keywords.
export async function searchMemories(
  userId: string,
  queryText: string,
  limit = 10
): Promise<Memory[]> {
  const words = queryText.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const likeClauses = words.map((_, i) => `content ILIKE $${i + 2}`);
  const params: unknown[] = [userId, ...words.map((w) => `%${w}%`)];
  const rows = await query(
    `SELECT * FROM memories
      WHERE user_id = $1 AND (${likeClauses.join(" OR ")} OR keywords && $${
      words.length + 2
    })
      ORDER BY created_at DESC
      LIMIT $${words.length + 3}`,
    [...params, words, limit]
  );
  return rows.map(rowToMemory);
}

// Pinned memories ("always remember") — a small set, fetched directly so
// callers never load the whole pool just to guarantee pinned are in context.
export async function getPinnedMemories(
  userId: string,
  limit = 100
): Promise<Memory[]> {
  const rows = await query(
    `SELECT * FROM memories
      WHERE user_id = $1 AND pinned = true
      ORDER BY created_at DESC
      LIMIT $2`,
    [userId, limit]
  );
  return rows.map(rowToMemory);
}

// Native semantic search via the CockroachDB vector index. Ranks by cosine
// distance (<=>) server-side instead of loading the whole pool into JS.
export async function vectorSearchMemories(
  userId: string,
  queryEmbedding: number[],
  limit = 30
): Promise<Array<Memory & { score: number }>> {
  const vec = toVectorLiteral(queryEmbedding);
  if (!vec) return [];
  const rows = await query(
    `SELECT *, 1 - (embedding <=> $2::vector) AS score
       FROM memories
      WHERE user_id = $1 AND embedding IS NOT NULL
      ORDER BY embedding <=> $2::vector
      LIMIT $3`,
    [userId, vec, limit]
  );
  return rows.map((r) => ({ ...rowToMemory(r), score: Number(r.score ?? 0) }));
}

export async function updateMemory(
  userId: string,
  memoryId: string,
  _createdAt: string,
  updates: Partial<
    Pick<
      Memory,
      "content" | "pinned" | "topic" | "contradicts" | "conflictReasons" | "tags"
    >
  >
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  const add = (col: string, val: unknown, cast = "") => {
    sets.push(`${col} = $${i}${cast}`);
    params.push(val);
    i++;
  };

  if (updates.content !== undefined) add("content", updates.content);
  if (updates.topic !== undefined) add("topic", updates.topic);
  if (updates.contradicts !== undefined) add("contradicts", updates.contradicts);
  if (updates.conflictReasons !== undefined)
    add("conflict_reasons", JSON.stringify(updates.conflictReasons), "::jsonb");
  if (updates.tags !== undefined) add("tags", updates.tags);
  if (updates.pinned !== undefined) {
    add("pinned", updates.pinned);
    // Pinned = permanent (no TTL); unpinned = fresh 30-day TTL.
    if (updates.pinned) {
      sets.push(`expires_at = NULL`);
    } else {
      add(
        "expires_at",
        new Date(Date.now() + MEMORY_TTL_DAYS * 86400_000).toISOString()
      );
    }
  }

  sets.push(`accessed_at = now()`);

  params.push(memoryId, userId);
  await query(
    `UPDATE memories SET ${sets.join(", ")}
      WHERE id = $${i} AND user_id = $${i + 1}`,
    params
  );
}

export async function deleteMemory(
  userId: string,
  memoryId: string,
  _createdAt: string
): Promise<void> {
  await query(`DELETE FROM memories WHERE id = $1 AND user_id = $2`, [
    memoryId,
    userId,
  ]);
}

export async function incrementAccessCount(
  userId: string,
  memoryId: string,
  _createdAt: string
): Promise<void> {
  await query(
    `UPDATE memories
        SET access_count = access_count + 1, accessed_at = now()
      WHERE id = $1 AND user_id = $2`,
    [memoryId, userId]
  );
}

// ── Users ─────────────────────────────────────────────────

function rowToUser(row: Record<string, unknown>): User {
  return {
    userId: row.user_id as string,
    tier: row.tier as User["tier"],
    encryptedApiKey: (row.encrypted_api_key as string) ?? undefined,
    messageCount: Number(row.message_count ?? 0),
    resetDate: (row.reset_date as string) ?? "",
    orgId: (row.org_id as string) ?? undefined,
    orgRole: (row.org_role as User["orgRole"]) ?? undefined,
    syncEnabled: (row.sync_enabled as boolean) ?? true,
    name: (row.name as string) ?? undefined,
    image: (row.image as string) ?? undefined,
    age: (row.age as string) ?? undefined,
    role: (row.role as string) ?? undefined,
  };
}

export async function getOrCreateUser(userId: string): Promise<User> {
  const today = new Date().toISOString().split("T")[0];
  const rows = await query(
    `INSERT INTO users (user_id, tier, message_count, reset_date, sync_enabled)
     VALUES ($1, 'free', 0, $2, true)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING *`,
    [userId, today]
  );
  return rowToUser(rows[0]);
}

export async function updateUserApiKey(
  userId: string,
  encryptedKey: string
): Promise<void> {
  await getOrCreateUser(userId);
  await query(
    `UPDATE users SET encrypted_api_key = $2, tier = 'byok' WHERE user_id = $1`,
    [userId, encryptedKey]
  );
}

export async function setSyncEnabled(
  userId: string,
  enabled: boolean
): Promise<void> {
  await getOrCreateUser(userId);
  await query(`UPDATE users SET sync_enabled = $2 WHERE user_id = $1`, [
    userId,
    enabled,
  ]);
}

export async function updateUserProfile(
  userId: string,
  profile: { name?: string; image?: string; age?: string; role?: string }
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [userId];
  let i = 2;
  for (const key of ["name", "image", "age", "role"] as const) {
    if (profile[key] === undefined) continue;
    sets.push(`${key} = $${i}`);
    params.push(profile[key]);
    i++;
  }
  if (!sets.length) return;
  await getOrCreateUser(userId);
  await query(`UPDATE users SET ${sets.join(", ")} WHERE user_id = $1`, params);
}

// ── Memory Rules ──────────────────────────────────────────

const DEFAULT_RULES: Omit<MemoryRule, "ruleId" | "createdAt">[] = [
  { label: "Projects & side projects", topic: "projects", enabled: true, keywords: ["building", "working on", "project", "app", "startup"] },
  { label: "Hackathons & deadlines",   topic: "projects", enabled: true, keywords: ["hackathon", "deadline", "submission", "contest"] },
  { label: "Tech stack & tools",       topic: "preferences", enabled: true, keywords: ["using", "stack", "framework", "language", "tool"] },
  { label: "Preferences & dislikes",   topic: "preferences", enabled: true, keywords: ["prefer", "love", "hate", "like", "dislike", "always use"] },
  { label: "Work & job",               topic: "work", enabled: true, keywords: ["job", "company", "employer", "role", "position", "working at"] },
  { label: "Personal & location",      topic: "personal", enabled: true, keywords: ["from", "live in", "based in", "my name"] },
  { label: "Health & wellbeing",       topic: "health", enabled: true, keywords: ["health", "sleep", "diet", "workout", "feeling", "diabetes", "condition", "diagnosed", "medication", "allergy"] },
  { label: "Relationships",            topic: "relationships", enabled: true, keywords: ["friend", "partner", "family", "colleague", "team"] },
];

export async function getMemoryRules(userId: string): Promise<MemoryPreferences> {
  const rows = await query(
    `SELECT rules, updated_at FROM memory_rules WHERE user_id = $1`,
    [userId]
  );
  if (rows.length) {
    return {
      userId,
      rules: rows[0].rules as MemoryRule[],
      updatedAt: (rows[0].updated_at as Date).toISOString(),
    };
  }
  const now = new Date().toISOString();
  return {
    userId,
    rules: DEFAULT_RULES.map((r, i) => ({ ...r, ruleId: `default-${i}`, createdAt: now })),
    updatedAt: now,
  };
}

export async function saveMemoryRules(
  userId: string,
  rules: MemoryRule[]
): Promise<void> {
  await query(
    `INSERT INTO memory_rules (user_id, rules, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (user_id) DO UPDATE SET rules = EXCLUDED.rules, updated_at = now()`,
    [userId, JSON.stringify(rules)]
  );
}

export async function addMemoryRule(
  userId: string,
  rule: Omit<MemoryRule, "ruleId" | "createdAt">
): Promise<MemoryRule> {
  const newRule: MemoryRule = { ...rule, ruleId: uuidv4(), createdAt: new Date().toISOString() };
  const prefs = await getMemoryRules(userId);
  prefs.rules.push(newRule);
  await saveMemoryRules(userId, prefs.rules);
  return newRule;
}

export async function updateMemoryRule(
  userId: string,
  ruleId: string,
  updates: Partial<MemoryRule>
): Promise<void> {
  const prefs = await getMemoryRules(userId);
  const idx = prefs.rules.findIndex((r) => r.ruleId === ruleId);
  if (idx === -1) throw new Error("Rule not found");
  prefs.rules[idx] = { ...prefs.rules[idx], ...updates };
  await saveMemoryRules(userId, prefs.rules);
}

export async function deleteMemoryRule(
  userId: string,
  ruleId: string
): Promise<void> {
  const prefs = await getMemoryRules(userId);
  prefs.rules = prefs.rules.filter((r) => r.ruleId !== ruleId);
  await saveMemoryRules(userId, prefs.rules);
}

// ── Custom Projects ───────────────────────────────────────

export interface CustomProject {
  id: string;
  name: string;
  color: string;
}

export async function getCustomProjects(userId: string): Promise<CustomProject[]> {
  const rows = await query(
    `SELECT projects FROM custom_projects WHERE user_id = $1`,
    [userId]
  );
  return rows.length ? (rows[0].projects as CustomProject[]) : [];
}

export async function saveCustomProjects(
  userId: string,
  projects: CustomProject[]
): Promise<void> {
  await query(
    `INSERT INTO custom_projects (user_id, projects, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (user_id) DO UPDATE SET projects = EXCLUDED.projects, updated_at = now()`,
    [userId, JSON.stringify(projects)]
  );
}

// ── Orgs (Enterprise) ─────────────────────────────────────

function rowToOrg(row: Record<string, unknown>): Org {
  return {
    orgId: row.org_id as string,
    name: row.name as string,
    adminUserId: row.admin_user_id as string,
    memberIds: (row.member_ids as string[]) ?? [],
    sharedMemoryEnabled: row.shared_memory_enabled as boolean,
    createdAt: (row.created_at as Date).toISOString(),
    encryptedApiKey: (row.encrypted_api_key as string) ?? undefined,
  };
}

export async function createOrg(
  orgId: string,
  name: string,
  adminUserId: string,
  encryptedApiKey?: string
): Promise<Org> {
  const rows = await query(
    `INSERT INTO orgs (org_id, name, admin_user_id, member_ids, shared_memory_enabled, encrypted_api_key)
     VALUES ($1, $2, $3, ARRAY[$3]::STRING[], true, $4)
     RETURNING *`,
    [orgId, name, adminUserId, encryptedApiKey ?? null]
  );
  await getOrCreateUser(adminUserId);
  await query(
    `UPDATE users SET tier = 'enterprise', org_id = $2, org_role = 'admin' WHERE user_id = $1`,
    [adminUserId, orgId]
  );
  return rowToOrg(rows[0]);
}

export async function getOrg(orgId: string): Promise<Org | null> {
  const rows = await query(`SELECT * FROM orgs WHERE org_id = $1`, [orgId]);
  return rows.length ? rowToOrg(rows[0]) : null;
}

export async function addOrgMember(orgId: string, userId: string): Promise<void> {
  await query(
    `UPDATE orgs
        SET member_ids = array_append(member_ids, $2)
      WHERE org_id = $1 AND NOT ($2 = ANY(member_ids))`,
    [orgId, userId]
  );
  await getOrCreateUser(userId);
  await query(
    `UPDATE users SET tier = 'enterprise', org_id = $2, org_role = 'member' WHERE user_id = $1`,
    [userId, orgId]
  );
}

export async function saveOrgMemory(
  orgId: string,
  memory: Omit<Memory, "memoryId" | "createdAt" | "accessedAt" | "ttl" | "userId">
): Promise<Memory> {
  return saveMemory({ ...memory, userId: `org_${orgId}` });
}

export async function getOrgMemories(orgId: string, limit = 100): Promise<Memory[]> {
  return getMemories(`org_${orgId}`, undefined, limit);
}

export async function getMergedMemories(
  userId: string,
  orgId?: string,
  limit = 100
): Promise<Memory[]> {
  const personal = await getMemories(userId, undefined, limit);
  if (!orgId) return personal;
  const org = await getOrgMemories(orgId, limit);
  const pinnedOrg = org.filter((m) => m.pinned);
  const unpinnedOrg = org.filter((m) => !m.pinned);
  return [...pinnedOrg, ...personal, ...unpinnedOrg].slice(0, limit);
}

export async function incrementMessageCount(userId: string): Promise<boolean> {
  const user = await getOrCreateUser(userId);
  const today = new Date().toISOString().split("T")[0];
  const FREE_LIMIT = 20;

  if (user.resetDate !== today) {
    await query(
      `UPDATE users SET message_count = 1, reset_date = $2 WHERE user_id = $1`,
      [userId, today]
    );
    return true;
  }
  if (user.tier === "byok") return true;
  if (user.messageCount >= FREE_LIMIT) return false;

  await query(
    `UPDATE users SET message_count = message_count + 1 WHERE user_id = $1`,
    [userId]
  );
  return true;
}

// ── API keys (public /api/v1 surface) ─────────────────────

export async function getApiKey(userId: string): Promise<string | null> {
  const rows = await query<{ api_key: string | null }>(
    `SELECT api_key FROM users WHERE user_id = $1`,
    [userId]
  );
  return rows.length ? rows[0].api_key : null;
}

export async function setApiKey(userId: string, key: string): Promise<void> {
  await getOrCreateUser(userId);
  await query(`UPDATE users SET api_key = $2 WHERE user_id = $1`, [userId, key]);
}

export async function revokeApiKey(userId: string): Promise<void> {
  await query(`UPDATE users SET api_key = NULL WHERE user_id = $1`, [userId]);
}

export async function getUserIdFromApiKey(key: string): Promise<string | null> {
  if (!key.startsWith("imp_live_")) return null;
  const rows = await query<{ user_id: string }>(
    `SELECT user_id FROM users WHERE api_key = $1 LIMIT 1`,
    [key]
  );
  return rows.length ? rows[0].user_id : null;
}

// ── Sessions (dashboard timeline) ─────────────────────────

export interface Session {
  id: string;
  userId: string;
  title: string;
  startedAt: string;
  messageCount: number;
  memoriesExtracted: number;
  pinned: boolean;
}

function rowToSession(row: Record<string, unknown>): Session {
  return {
    id: row.id as string,
    userId: row.user_id as string,
    title: row.title as string,
    startedAt: (row.started_at as Date).toISOString(),
    messageCount: Number(row.message_count ?? 0),
    memoriesExtracted: Number(row.memories_extracted ?? 0),
    pinned: row.pinned as boolean,
  };
}

export async function listSessions(userId: string, limit = 50): Promise<Session[]> {
  const rows = await query(
    `SELECT * FROM sessions WHERE user_id = $1 ORDER BY started_at DESC LIMIT $2`,
    [userId, limit]
  );
  return rows.map(rowToSession);
}

export async function createSession(
  userId: string,
  title: string,
  messageCount = 0,
  memoriesExtracted = 0
): Promise<Session> {
  const rows = await query(
    `INSERT INTO sessions (user_id, title, message_count, memories_extracted)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [userId, title || "New session", messageCount, memoriesExtracted]
  );
  return rowToSession(rows[0]);
}

export async function updateSession(
  userId: string,
  sessionId: string,
  updates: { pinned?: boolean; title?: string }
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (updates.pinned !== undefined) {
    sets.push(`pinned = $${i}`);
    params.push(updates.pinned);
    i++;
  }
  if (updates.title !== undefined) {
    sets.push(`title = $${i}`);
    params.push(updates.title);
    i++;
  }
  if (!sets.length) return;
  params.push(sessionId, userId);
  await query(
    `UPDATE sessions SET ${sets.join(", ")} WHERE id = $${i} AND user_id = $${i + 1}`,
    params
  );
}

// ── Clerk webhook profile upsert ──────────────────────────
// Populate/refresh a user's profile from a Clerk user.created/updated event.
export async function upsertUserProfile(profile: {
  userId: string;
  email?: string;
  name?: string;
  image?: string;
  provider?: string;
}): Promise<void> {
  await getOrCreateUser(profile.userId);
  await query(
    `UPDATE users
        SET email = COALESCE($2, email),
            name = COALESCE($3, name),
            image = COALESCE($4, image),
            provider = COALESCE($5, provider)
      WHERE user_id = $1`,
    [
      profile.userId,
      profile.email ?? null,
      profile.name ?? null,
      profile.image ?? null,
      profile.provider ?? null,
    ]
  );
}

// Escape hatch for routes that need a raw client (transactions, ad-hoc SQL).
export async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export { query as rawQuery };
