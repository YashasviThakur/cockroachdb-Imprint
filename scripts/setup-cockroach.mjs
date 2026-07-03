/**
 * Apply the CockroachDB schema (db/schema.sql).
 * Usage: node scripts/setup-cockroach.mjs
 *
 * Requires DATABASE_URL (or COCKROACH_URL) in .env.local pointing at a
 * CockroachDB Cloud cluster (v25.2+, for native VECTOR support).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import dotenv from "dotenv";

dotenv.config({ path: ".env.local" });

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(__dirname, "..", "db", "schema.sql");

const connectionString = process.env.DATABASE_URL || process.env.COCKROACH_URL;
if (!connectionString) {
  console.error("✗ DATABASE_URL (or COCKROACH_URL) is not set in .env.local");
  process.exit(1);
}

async function main() {
  console.log("\n🪳 Setting up CockroachDB schema...\n");
  const client = new pg.Client({
    connectionString,
    ssl: /sslmode=disable/.test(connectionString) ? false : { rejectUnauthorized: true },
  });
  await client.connect();

  const sql = readFileSync(schemaPath, "utf8");
  try {
    await client.query(sql);
    console.log("✓ Applied db/schema.sql");
  } catch (err) {
    // Vector index / VECTOR type needs CockroachDB v25.2+. Surface a clear hint.
    if (/vector/i.test(err.message)) {
      console.error(
        "\n✗ VECTOR support failed. Ensure your cluster is CockroachDB v25.2+ " +
          "(Cloud clusters are; self-hosted may need an upgrade).\n"
      );
    }
    throw err;
  }

  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' ORDER BY table_name`
  );
  console.log(
    "\n✅ Setup complete. Tables:\n" +
      rows.map((r) => `  - ${r.table_name}`).join("\n")
  );
  console.log(`
Next steps:
  1. Deploy this app (AWS Lambda / ECS) with DATABASE_URL set.
  2. Register the CockroachDB Cloud MCP Server for agent→DB access.
  3. Point the MCP client / dashboard at the deployed API.
`);
  await client.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
