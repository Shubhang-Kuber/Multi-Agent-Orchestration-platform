'use strict';

const express = require('express');
const log = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A rejected subtask whose attempt_count has reached this is failed instead of retried.
const MAX_ATTEMPTS = 3;

const SYSTEM_PROMPT =
  'You are a strict reviewer of one subtask result in a multi-agent system. ' +
  'Approve only if the result (a) addresses the subtask, (b) is concrete and usable, and (c) is honest. ' +
  'REJECT if it claims to have performed real-world actions (booking, publishing, sending, deploying, ' +
  'configuring a platform, creating accounts) because the executor can only produce text, or if it ' +
  'presents invented specifics as fact (URLs, dates, names, statistics, quotes). ' +
  'Respond ONLY as JSON: {"approved": boolean, "feedback": string}. When rejecting, the feedback must ' +
  'say precisely what to fix, in under 60 words. When approving, feedback is an empty string.';

const COMPLETE_TASK_SQL =
  'UPDATE tasks SET status = CASE WHEN EXISTS (SELECT 1 FROM subtasks WHERE task_id = $1 AND status = \'failed\') ' +
  "THEN 'failed' ELSE 'done' END, updated_at = now() " +
  "WHERE id = $1 AND status = 'in_progress' AND NOT EXISTS " +
  "(SELECT 1 FROM subtasks WHERE task_id = $1 AND status NOT IN ('done', 'failed')) " +
  'RETURNING id, status';

/** Decode and validate a Pub/Sub push envelope. Returns payload or null. */
function decodeEnvelope(body) {
  const data = body && body.message && body.message.data;
  if (typeof data !== 'string') return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const { subtaskId, taskId, traceId } = payload;
  for (const v of [subtaskId, taskId, traceId]) {
    if (typeof v !== 'string' || !UUID_RE.test(v)) return null;
  }
  return { subtaskId, taskId, traceId };
}

function buildPrompt(goal, description, result) {
  return `Overall goal:\n${goal}\n\nSubtask:\n${description}\n\nResult to review:\n${result}`;
}

/** Parse the LLM verdict. Returns {approved, feedback} or null if invalid. */
function parseVerdict(text) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || typeof v.approved !== 'boolean' || typeof v.feedback !== 'string') {
    return null;
  }
  return { approved: v.approved, feedback: v.feedback };
}

/**
 * @param {{
 *   db: { query: (text: string, params?: any[]) => Promise<{rows: any[], rowCount: number}> },
 *   llm: { generateText: (a: {system: string, prompt: string}) => Promise<string> },
 *   executionTopic: { publishMessage: (m: object) => Promise<string> },
 *   doneTopic: { publishMessage: (m: object) => Promise<string> },
 * }} deps
 */
function createApp({ db, llm, executionTopic, doneTopic }) {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  async function publishExecution(subtaskId, taskId, traceId) {
    const messageId = await executionTopic.publishMessage({
      json: { subtaskId, taskId, traceId },
      attributes: { traceId, taskId, subtaskId },
    });
    log.info('subtask published to execution', { subtaskId, taskId, traceId, messageId });
  }

  /** Finish the parent task if every subtask is terminal. DB errors propagate. */
  async function completeTaskIfDone(ctx) {
    const { taskId, traceId } = ctx;
    const r = await db.query(COMPLETE_TASK_SQL, [taskId]);
    if (r.rowCount === 0) return;
    const { status } = r.rows[0];
    log.info('task finished', { ...ctx, status });
    try {
      // Best-effort: the topic has no subscriber yet; the database is the source of truth.
      const messageId = await doneTopic.publishMessage({
        json: { taskId, traceId, status },
        attributes: { traceId, taskId },
      });
      log.info('task published to done', { ...ctx, status, messageId });
    } catch (err) {
      log.error('publish to done failed, task state kept', { ...ctx, status, err });
    }
  }

  app.get('/healthz', (_req, res) => res.status(200).json({ status: 'ok' }));

  app.post('/pubsub', async (req, res) => {
    const messageId = req.body && req.body.message && req.body.message.messageId;
    const msg = decodeEnvelope(req.body);
    if (!msg) {
      log.error('malformed pubsub message', { messageId });
      return res.status(400).json({ error: 'malformed message' });
    }
    const { subtaskId, taskId, traceId } = msg;
    const ctx = { subtaskId, taskId, traceId, messageId };

    // 1. Load the subtask and branch on its status.
    const cur = await db.query(
      'SELECT id, task_id, description, result, status, attempt_count FROM subtasks WHERE id = $1',
      [subtaskId],
    );
    if (cur.rowCount === 0) {
      log.warn('subtask not found, acking', ctx);
      return res.status(200).json({ status: 'ignored' });
    }
    const row = cur.rows[0];
    if (row.status === 'pending') {
      // An earlier reject's publish to execution may have been lost.
      await publishExecution(subtaskId, taskId, traceId);
      log.info('redelivery: re-published pending subtask to execution', ctx);
      return res.status(200).json({ status: 'republished' });
    }
    if (row.status === 'done' || row.status === 'failed') {
      // Verdict already applied; the completion check may not have run.
      await completeTaskIfDone(ctx);
      return res.status(200).json({ status: 'already-reviewed' });
    }
    if (row.status !== 'executed') {
      log.info('subtask not reviewable, acking', { ...ctx, status: row.status });
      return res.status(200).json({ status: 'ignored' });
    }

    const attempt = row.attempt_count;

    // 2. Load the goal and ask the LLM for a verdict.
    const task = await db.query('SELECT goal FROM tasks WHERE id = $1', [row.task_id]);
    if (task.rowCount === 0) {
      log.error('parent task not found, acking', { ...ctx, attempt });
      return res.status(200).json({ status: 'ignored' });
    }
    const text = await llm.generateText({
      system: SYSTEM_PROMPT,
      prompt: buildPrompt(task.rows[0].goal, row.description, row.result),
    });

    // 3. Validate the verdict. Nothing has been written yet, so a 500 is a clean retry.
    const verdict = parseVerdict(text);
    if (!verdict) {
      log.error('invalid LLM verdict', { ...ctx, attempt, output: text.slice(0, 500) });
      return res.status(500).json({ error: 'invalid verdict' });
    }

    // 4. Apply the verdict with one guarded statement.
    let update;
    let outcome;
    if (verdict.approved) {
      outcome = 'done';
      update = await db.query(
        "UPDATE subtasks SET status = 'done', feedback = NULL, updated_at = now() " +
          "WHERE id = $1 AND status = 'executed'",
        [subtaskId],
      );
    } else {
      outcome = attempt >= MAX_ATTEMPTS ? 'failed' : 'pending';
      update = await db.query(
        'UPDATE subtasks SET status = $1, feedback = $2, updated_at = now() ' +
          "WHERE id = $3 AND status = 'executed'",
        [outcome, verdict.feedback, subtaskId],
      );
    }
    if (update.rowCount === 0) {
      log.info('verdict already applied by another delivery, acking', { ...ctx, attempt });
      return res.status(200).json({ status: 'ignored' });
    }
    log.info('verdict applied', { ...ctx, attempt, outcome, feedback: verdict.feedback || undefined });

    if (outcome === 'pending') {
      try {
        await publishExecution(subtaskId, taskId, traceId);
      } catch (err) {
        // Stay 'pending': redelivery hits the pending branch and republishes.
        log.error('publish to execution failed', { ...ctx, attempt, err });
        return res.status(500).json({ error: 'publish failed' });
      }
      return res.status(200).json({ status: 'rejected' });
    }

    // 5. Approved or failed: the task may now be complete.
    await completeTaskIfDone(ctx);
    return res.status(200).json({ status: outcome });
  });

  app.use((_req, res) => res.status(404).json({ error: 'not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      log.error('invalid request body', { path: req.path, err });
      return res.status(400).json({ error: 'invalid request body' });
    }
    log.error('unhandled request error', { method: req.method, path: req.path, err });
    return res.status(500).json({ error: 'internal error' });
  });

  return app;
}

module.exports = {
  createApp,
  decodeEnvelope,
  buildPrompt,
  parseVerdict,
  MAX_ATTEMPTS,
  SYSTEM_PROMPT,
  COMPLETE_TASK_SQL,
};
