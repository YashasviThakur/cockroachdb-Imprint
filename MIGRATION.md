# Imprint → CockroachDB Migration

Adapting Imprint (persistent agentic memory layer) for the
**CockroachDB × AWS Hackathon: Build with Agentic Memory**.

## Why Imprint fits

The hackathon asks for *"an agentic application that uses CockroachDB as its
persistent memory layer, deployed on AWS."* Imprint already **is** a persistent
memory layer for AI agents (Claude Code / Cursor / Codex via MCP). The work is
re-plumbing the storage backend onto CockroachDB + AWS — not inventing a concept.

## What changed

| Layer | Before | After |
|-------|--------|-------|
| Store | DynamoDB (single-table PK/SK) | **CockroachDB** (relational, `db/schema.sql`) |
| Data layer | `lib/dynamodb.ts` (AWS SDK) | `lib/cockroach.ts` (`pg`), identical function signatures |
| Embeddings | Jina → stored in-row, ranked by **loading the whole pool + cosine in JS** | Jina → stored in `VECTOR(1024)` column, ranked by **CockroachDB distributed vector index** |
| TTL | DynamoDB per-item `ttl` attribute | CockroachDB **row-level TTL** (`ttl_expiration_expression`) |
| Async contradiction check | DynamoDB Streams → Lambda | inline on the save path (Streams removed); CDC changefeed optional |
| Setup | `scripts/setup-dynamo.mjs` | `scripts/setup-cockroach.mjs` |

The migration is transparent to callers: `lib/cockroach.ts` preserves every
exported signature the ~25 API routes imported, so no route logic changed except
the 5 that used the raw DynamoDB client (rewritten: `digest`, `keys`,
`v1/memories`, `webhooks/clerk`, `sessions`).

## Hackathon requirement mapping

- **CockroachDB feature 1 — Distributed Vector Indexing**: `db/schema.sql`
  defines `embedding VECTOR(1024)` + a vector index; `vectorSearchMemories()`
  in `lib/cockroach.ts` does server-side ANN ranking (cosine `<=>`). This is the
  fix `lib/pool.ts` explicitly deferred.
- **CockroachDB feature 2 — Cloud MCP Server**: agent↔DB access (see task below).
- **AWS requirement**: deploy the Next.js API on AWS (Lambda/ECS) — pending.

## Status

- [x] `pg` dependency + env config (`.env.example`, `DATABASE_URL`)
- [x] `lib/cockroach.ts` data layer (drop-in for `dynamodb.ts`) + `vectorSearchMemories`
- [x] `db/schema.sql` + `scripts/setup-cockroach.mjs`
- [x] Repointed all imports; removed `lib/dynamodb.ts` shim + AWS SDK deps
- [x] Rewrote the 5 raw-DynamoDB routes
- [x] `tsc --noEmit` clean + `next build` passes
- [x] Wired `vectorSearchMemories` into the read paths (`api/memories` semantic +
      `api/ask`) — ANN via the vector index, keyword union for un-embedded rows.
      Write path (`api/memories` POST dedup/contradiction) keeps the bounded pool
      it already needs; `api/duplicates` stays pairwise (maintenance sweep).
- [x] **Validated end-to-end** against a real CockroachDB v25.3 node:
      `setup-cockroach` (schema + VECTOR index) ✓, `smoke-test` 8/8 ✓
      (insert-with-vector, keyword search, **vector ANN ranking**, pin/TTL, delete),
      and live API round-trips (save → fetch → search → delete) through the app.
- [x] AWS deploy scaffolding: `Dockerfile` (standalone), `.dockerignore`,
      `output: "standalone"`, `deploy/aws.md` (App Runner/ECS/Lambda + Cloud MCP)
- [ ] Actual AWS deploy + CockroachDB Cloud MCP registration (needs AWS/CRDB Cloud
      accounts) + demo/video for submission

### Local dev / test

```bash
# with a local CockroachDB v25.2+ node running on :26257 (insecure)
export DATABASE_URL="postgresql://root@localhost:26257/imprint?sslmode=disable"
node scripts/setup-cockroach.mjs   # apply schema (enable: SET CLUSTER SETTING feature.vector_index.enabled = true)
node scripts/smoke-test.mjs        # 8/8
```

## Local setup

```bash
cp .env.example .env.local        # fill in DATABASE_URL + JINA/GROQ keys
npm install
npm run setup:cockroach           # applies db/schema.sql
npm run dev
```
