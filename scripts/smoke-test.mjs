/**
 * End-to-end smoke test for the CockroachDB memory layer.
 * Runs against whatever DATABASE_URL points at (local single-node or Cloud).
 *
 * Usage:
 *   node scripts/setup-cockroach.mjs     # once, to create the schema
 *   node scripts/smoke-test.mjs
 *
 * Exercises: insert (with vector), fetch, keyword search, vector ANN search,
 * pin/TTL toggle, and delete. Uses a throwaway user id and cleans up after.
 */
import pg from "pg";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

const connectionString = process.env.DATABASE_URL || process.env.COCKROACH_URL;
if (!connectionString) {
  console.error("✗ DATABASE_URL (or COCKROACH_URL) is not set");
  process.exit(1);
}

const USER = `smoketest_${Math.floor(Date.now() / 1000)}`;
const DIM = 1024;

// Deterministic pseudo-embeddings so we can assert ranking without a Jina call.
function fakeEmbed(seed) {
  const v = new Array(DIM).fill(0);
  for (let i = 0; i < DIM; i++) v[i] = Math.sin(seed * 0.1 + i * 0.01);
  return `[${v.join(",")}]`;
}

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { console.log(`  ✓ ${name}`); pass++; }
  else { console.log(`  ✗ ${name}`); fail++; }
}

async function main() {
  const c = new pg.Client({
    connectionString,
    ssl: /sslmode=disable/.test(connectionString) ? false : { rejectUnauthorized: true },
  });
  await c.connect();
  console.log(`\n🪳 CockroachDB smoke test (user=${USER})\n`);

  try {
    // 1. Insert three memories with distinct embeddings.
    const facts = [
      { content: "User prefers dark mode", topic: "preferences", seed: 1 },
      { content: "User is building Imprint on CockroachDB", topic: "projects", seed: 2 },
      { content: "User lives in India", topic: "personal", seed: 3 },
    ];
    const ids = [];
    for (const f of facts) {
      const r = await c.query(
        `INSERT INTO memories (user_id, content, topic, embedding, keywords)
         VALUES ($1,$2,$3,$4::vector,$5) RETURNING id`,
        [USER, f.content, f.topic, fakeEmbed(f.seed), f.content.toLowerCase().split(" ")]
      );
      ids.push(r.rows[0].id);
    }
    check("insert 3 memories with VECTOR(1024)", ids.length === 3);

    // 2. Fetch newest-first.
    const all = await c.query(
      `SELECT content FROM memories WHERE user_id=$1 ORDER BY created_at DESC`, [USER]
    );
    check("fetch returns 3 rows", all.rows.length === 3);

    // 3. Keyword search (ILIKE).
    const kw = await c.query(
      `SELECT content FROM memories WHERE user_id=$1 AND content ILIKE '%cockroach%'`, [USER]
    );
    check("keyword search finds the CockroachDB memory", kw.rows.length === 1);

    // 4. Vector ANN search — query near seed=2 should rank that memory first.
    const vsearch = await c.query(
      `SELECT content, 1 - (embedding <=> $2::vector) AS score
         FROM memories WHERE user_id=$1 AND embedding IS NOT NULL
         ORDER BY embedding <=> $2::vector LIMIT 3`,
      [USER, fakeEmbed(2)]
    );
    check("vector search returns ranked rows", vsearch.rows.length === 3);
    check(
      "nearest vector is the seed=2 memory",
      vsearch.rows[0].content.includes("CockroachDB")
    );

    // 5. Pin toggle clears TTL (expires_at → NULL).
    await c.query(`UPDATE memories SET pinned=true, expires_at=NULL WHERE id=$1`, [ids[0]]);
    const pinned = await c.query(`SELECT expires_at FROM memories WHERE id=$1`, [ids[0]]);
    check("pinning clears expires_at (no TTL)", pinned.rows[0].expires_at === null);

    // 6. Unpinned rows carry a future TTL.
    await c.query(
      `UPDATE memories SET expires_at = now() + INTERVAL '30 days' WHERE id=$1`, [ids[1]]
    );
    const ttl = await c.query(`SELECT expires_at FROM memories WHERE id=$1`, [ids[1]]);
    check("unpinned row has a future expires_at", ttl.rows[0].expires_at > new Date());

    // 7. Delete.
    await c.query(`DELETE FROM memories WHERE user_id=$1`, [USER]);
    const after = await c.query(`SELECT count(*)::int AS n FROM memories WHERE user_id=$1`, [USER]);
    // CockroachDB INT = INT8, which node-postgres returns as a string — coerce.
    check("delete removes all rows", Number(after.rows[0].n) === 0);
  } finally {
    // Cleanup any leftovers.
    await c.query(`DELETE FROM memories WHERE user_id=$1`, [USER]).catch(() => {});
    await c.end();
  }

  console.log(`\n${fail === 0 ? "✅" : "❌"} ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
