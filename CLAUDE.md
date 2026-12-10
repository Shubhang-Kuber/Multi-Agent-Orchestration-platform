# Multi-Agent Orchestration Platform

## What this is
Four specialised AI agents (planner, executor, critic, plus an API gateway)
coordinate on a task via Pub/Sub. Postgres is the source of truth for state.
Resume project. Must stay inside the GCP free-tier credit.

## Architecture
- 4 Cloud Run services: api-gateway, planner-agent, executor-agent, critic-agent
- Pub/Sub topics: tasks.planning, tasks.execution, tasks.review, tasks.done, tasks.dead-letter
- Push subscriptions with OIDC auth (private services, run.invoker on a service account)
- Cloud SQL for PostgreSQL, db-f1-micro. Services connect with @google-cloud/cloud-sql-connector
  using IAM database authentication over the instance's public IP with TLS (no password, no
  --add-cloudsql-instances); db.js is copied into each service.
- Tables: tasks, subtasks (attempt_count and trace_id live in subtasks)

## Status vocabulary
- subtasks: pending -> running -> executed -> done|failed (critic may send back to pending)
- tasks: pending -> planning -> in_progress -> done|failed

## Critic verdict rules
- Approve -> subtask done (feedback cleared).
- Reject -> subtask pending with feedback and republished to execution, until
  attempt_count reaches 3 (MAX_ATTEMPTS); then failed.
- Task goes done only when every subtask is done or failed; failed if any subtask failed.

## Rules
- Region is asia-south1 for everything. Never mix regions.
- Agents are stateless. State lives in Postgres, never in memory.
- At-least-once delivery: every handler must be idempotent.
- Pub/Sub push payload is base64 in message.data. Decode before parsing.
- Return 200 only on success. Do NOT catch errors and return 200 (breaks retries).
- Never hardcode secrets. Use Secret Manager.
- Min instances 0, agent concurrency 1.

## Stack
Node.js, PostgreSQL, Cloud Run, Pub/Sub, Secret Manager.

## Working style
Small steps. Explain tradeoffs briefly. Point out bugs directly.

## Git
- Never run git add, git commit, git push, or create branches. I do all git operations myself.
- You may run read-only commands: git status, git diff, git log.


## LLM rules
- Agents call the LLM only through src/llm.js (generateText). No SDK imports elsewhere.
- Backend: Vertex AI Gemini, auth via Application Default Credentials only, no API keys.
  LLM_MODEL=gemini-3.5-flash, LLM_LOCATION=global (both from env vars, never hardcoded).
- Cost cap in llm.js: maxOutputTokens 2048, and keep thinking minimal using the SDK's
  thinking config. Check the SDK docs for the exact option name; do not guess it.
- Vertex mode needs GOOGLE_CLOUD_PROJECT and LLM_LOCATION passed explicitly; the SDK does not infer the project from ADC.
  Cloud Run does not set GOOGLE_CLOUD_PROJECT, so set it as an env var at deploy.
- Node engines must be "22.x" (20.x is unavailable in Cloud Run buildpacks).