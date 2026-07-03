# Deploying Imprint on AWS

Satisfies the hackathon's **"deploy on AWS (≥1 service)"** requirement. The app
is a containerized Next.js server (standalone output) talking to CockroachDB
Cloud. Two supported paths — pick one.

## Option A — AWS App Runner (simplest, recommended)

App Runner runs the container directly from ECR, no cluster to manage.

```bash
# 1. Build the image
docker build -t imprint-cockroach .

# 2. Push to Amazon ECR
aws ecr create-repository --repository-name imprint-cockroach
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin <ACCOUNT>.dkr.ecr.us-east-1.amazonaws.com
docker tag imprint-cockroach <ACCOUNT>.dkr.ecr.us-east-1.amazonaws.com/imprint-cockroach:latest
docker push <ACCOUNT>.dkr.ecr.us-east-1.amazonaws.com/imprint-cockroach:latest

# 3. Create the App Runner service (console or CLI), port 3000, with env vars:
#    DATABASE_URL, JINA_API_KEY, GROQ_API_KEY, ANTHROPIC_API_KEY, AUTH_SECRET, ...
```

Store secrets in **AWS Secrets Manager** and reference them from the App Runner
service config rather than pasting plaintext (production-readiness points).

## Option B — ECS Fargate

Same image, run as a Fargate task behind an ALB. Use a task definition with the
container port 3000 and the env vars above (secrets via Secrets Manager). Good
when you want autoscaling and VPC control.

## Option C — Lambda (OpenNext)

For a fully serverless footprint, `@opennextjs/aws` packages the Next.js app for
Lambda + CloudFront. Heavier setup than App Runner; use if the judges weight
"serverless" specifically.

## Database

Point `DATABASE_URL` at a **CockroachDB Cloud** cluster (v25.2+ for native
VECTOR support). Run the schema once:

```bash
DATABASE_URL=... node scripts/setup-cockroach.mjs
DATABASE_URL=... node scripts/smoke-test.mjs   # optional: verify end-to-end
```

## CockroachDB Cloud MCP Server (2nd required CockroachDB feature)

Register the CockroachDB Cloud MCP Server so the agent can query its memory DB
directly. Get the connection details from **CockroachDB Cloud console →
Connect → MCP**, then add it to your MCP client (Claude Code / Cursor):

```jsonc
// ~/.claude/mcp.json (or the equivalent for your client)
{
  "mcpServers": {
    "cockroachdb": {
      "command": "npx",
      "args": ["-y", "@cockroachdb/mcp-server"],   // exact package per Cloud console
      "env": { "COCKROACH_URL": "postgresql://...cockroachlabs.cloud:26257/imprint?sslmode=verify-full" }
    }
  }
}
```

This gives the agent a direct agent→database channel alongside Imprint's own
memory API — the two CockroachDB features the hackathon asks for:
**Distributed Vector Indexing** (semantic recall) + **Cloud MCP Server**.
