-- Imprint on CockroachDB — persistent agentic memory layer
-- Requires CockroachDB v25.2+ (native VECTOR type + vector index).
--
-- This schema replaces the single-table DynamoDB design (PK/SK) with a
-- relational model that CockroachDB serves natively:
--   • embeddings live in a VECTOR(1024) column, searched by a vector index
--     (the "Distributed Vector Indexing" hackathon feature) — replacing the
--     old "load the whole pool + cosine in JS" hack documented in lib/pool.ts
--   • row-level TTL replaces DynamoDB's per-item `ttl` attribute
--
-- Apply with:  node scripts/setup-cockroach.mjs   (or psql < db/schema.sql)

-- ── Memories ──────────────────────────────────────────────────────────────
-- Personal memories use user_id = the user's id.
-- Shared org memories reuse this table with user_id = 'org_<orgId>'
-- (mirrors saveOrgMemory in the data layer).
CREATE TABLE IF NOT EXISTS memories (
    id               UUID          NOT NULL DEFAULT gen_random_uuid(),
    user_id          STRING        NOT NULL,
    content          STRING        NOT NULL,
    topic            STRING        NOT NULL DEFAULT 'general',
    keywords         STRING[]      NOT NULL DEFAULT ARRAY[]::STRING[],
    created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
    accessed_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
    -- NULL = never expires (pinned). A non-NULL past timestamp is reaped by TTL.
    expires_at       TIMESTAMPTZ,
    pinned           BOOL          NOT NULL DEFAULT false,
    contradicts      STRING[]      NOT NULL DEFAULT ARRAY[]::STRING[],
    conflict_reasons JSONB         NOT NULL DEFAULT '{}'::JSONB,
    confidence       FLOAT8        NOT NULL DEFAULT 1.0,
    access_count     INT8          NOT NULL DEFAULT 0,
    embedding        VECTOR(1024),
    source           STRING,
    tags             STRING[]      NOT NULL DEFAULT ARRAY[]::STRING[],
    CONSTRAINT pk_memories PRIMARY KEY (id),
    -- Hot path: fetch a user's memories newest-first.
    INDEX idx_memories_user_created (user_id, created_at DESC)
) WITH (
    ttl_expiration_expression = 'expires_at',
    ttl_job_cron = '@hourly'
);

-- Distributed vector index for semantic search / dedup / contradiction ranking.
-- Cosine distance (<=>) is Imprint's similarity metric throughout the codebase.
CREATE VECTOR INDEX IF NOT EXISTS idx_memories_embedding
    ON memories (embedding);

-- ── Users ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
    user_id           STRING      NOT NULL,
    tier              STRING      NOT NULL DEFAULT 'free',   -- free | byok | enterprise
    encrypted_api_key STRING,
    message_count     INT8        NOT NULL DEFAULT 0,
    reset_date        STRING      NOT NULL DEFAULT '',
    org_id            STRING,
    org_role          STRING,                                 -- admin | member
    sync_enabled      BOOL        NOT NULL DEFAULT true,
    name              STRING,
    image             STRING,
    age               STRING,
    role              STRING,
    -- Programmatic API key (imp_live_…) for the public /api/v1 surface.
    api_key           STRING,
    -- Extra profile fields populated by the Clerk webhook.
    email             STRING,
    provider          STRING,
    CONSTRAINT pk_users PRIMARY KEY (user_id),
    -- Reverse lookup: Bearer token → user.
    INDEX idx_users_api_key (api_key)
);

-- Per-user memory rules (what gets auto-saved) — one JSON row per user.
CREATE TABLE IF NOT EXISTS memory_rules (
    user_id    STRING       NOT NULL,
    rules      JSONB        NOT NULL DEFAULT '[]'::JSONB,
    updated_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT pk_memory_rules PRIMARY KEY (user_id)
);

-- Per-user custom project groupings — one JSON row per user.
CREATE TABLE IF NOT EXISTS custom_projects (
    user_id    STRING       NOT NULL,
    projects   JSONB        NOT NULL DEFAULT '[]'::JSONB,
    updated_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT pk_custom_projects PRIMARY KEY (user_id)
);

-- ── Sessions ──────────────────────────────────────────────────────────────
-- Conversation sessions recorded by the Stop hook (dashboard timeline).
CREATE TABLE IF NOT EXISTS sessions (
    id                 UUID          NOT NULL DEFAULT gen_random_uuid(),
    user_id            STRING        NOT NULL,
    title              STRING        NOT NULL DEFAULT 'New session',
    started_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    message_count      INT8          NOT NULL DEFAULT 0,
    memories_extracted INT8          NOT NULL DEFAULT 0,
    pinned             BOOL          NOT NULL DEFAULT false,
    CONSTRAINT pk_sessions PRIMARY KEY (id),
    INDEX idx_sessions_user_started (user_id, started_at DESC)
);

-- ── Orgs (Enterprise) ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS orgs (
    org_id                STRING     NOT NULL,
    name                  STRING     NOT NULL,
    admin_user_id         STRING     NOT NULL,
    member_ids            STRING[]   NOT NULL DEFAULT ARRAY[]::STRING[],
    shared_memory_enabled BOOL       NOT NULL DEFAULT true,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    encrypted_api_key     STRING,
    CONSTRAINT pk_orgs PRIMARY KEY (org_id)
);
