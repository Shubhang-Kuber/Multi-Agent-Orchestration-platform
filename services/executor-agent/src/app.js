'use strict';

const express = require('express');
const log = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A 'running' claim older than this is treated as abandoned (crashed instance).
// Must stay well above the LLM timeout in llm.js (60s).
const STALE_CLAIM_INTERVAL = '5 minutes';

const SYSTEM_PROMPT =
  'You are the executor agent in a multi-agent system. Complete ONLY the subtask you are given. ' +
  'Be concrete and concise, under 300 words, plain text, no preamble.';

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

function buildPrompt(goal, description, feedback) {
  let prompt = `Overall goal:\n${goal}\n\nYour subtask:\n${description}`;
  if (feedback != null) {
    prompt +=
      '\n\nA reviewer rejected your previous attempt with this feedback. Address it:\n' + feedback;
  }
  return prompt;
}

/**
 * @param {{
 *   db: { query: (text: string, params?: any[]) => Promise<{rows: any[], rowCount: number}> },
 *   llm: { generateText: (a: {system: string, prompt: string}) => Promise<string> },
 *   reviewTopic: { publishMessage: (m: object) => Promise<string> },
 * }} deps
 */
function createApp({ db, llm, reviewTopic }) {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  async function publishReview(subtaskId, taskId, traceId) {
    const messageId = await reviewTopic.publishMessage({
      json: { subtaskId, taskId, traceId },
      attributes: { traceId, taskId, subtaskId },
    });
    log.info('subtask published to review', { subtaskId, taskId, traceId, messageId });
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

    // 1. Atomic claim (fresh, or reclaim of an abandoned 'running' claim).
    const claim = await db.query(
      "UPDATE subtasks SET status = 'running', attempt_count = attempt_count + 1, updated_at = now() " +
        "WHERE id = $1 AND (status = 'pending' OR (status = 'running' AND updated_at < now() - $2::interval)) " +
        'RETURNING id, task_id, description, feedback, attempt_count',
      [subtaskId, STALE_CLAIM_INTERVAL],
    );

    if (claim.rowCount === 0) {
      // 2. Redelivery / concurrent delivery path.
      const cur = await db.query('SELECT status FROM subtasks WHERE id = $1', [subtaskId]);
      if (cur.rowCount === 0) {
        log.warn('subtask not found, acking', ctx);
        return res.status(200).json({ status: 'ignored' });
      }
      const { status } = cur.rows[0];
      if (status === 'running') {
        log.warn('execution in flight by another delivery, nacking', ctx);
        return res.status(500).json({ error: 'execution in progress' });
      }
      if (status === 'executed') {
        // The earlier publish to review may have been lost.
        await publishReview(subtaskId, taskId, traceId);
        log.info('redelivery: re-published executed subtask to review', ctx);
        return res.status(200).json({ status: 'republished' });
      }
      log.info('subtask not claimable, acking', { ...ctx, status });
      return res.status(200).json({ status: 'ignored' });
    }

    const row = claim.rows[0];
    const attempt = row.attempt_count;

    // 3. Load the task goal.
    let goal;
    try {
      const task = await db.query('SELECT goal FROM tasks WHERE id = $1', [row.task_id]);
      if (task.rowCount === 0) {
        log.error('parent task not found, acking', { ...ctx, attempt });
        return res.status(200).json({ status: 'ignored' });
      }
      goal = task.rows[0].goal;

      // 4. Execute and 5. store.
      const result = await llm.generateText({
        system: SYSTEM_PROMPT,
        prompt: buildPrompt(goal, row.description, row.feedback),
      });
      const stored = await db.query(
        "UPDATE subtasks SET result = $1, status = 'executed', updated_at = now() WHERE id = $2 AND status = 'running'",
        [result, subtaskId],
      );
      if (stored.rowCount === 0) {
        throw new Error('subtask no longer running when storing result');
      }
      log.info('subtask result stored', { ...ctx, attempt });
    } catch (err) {
      // 6a. Release the claim so the retry can execute again.
      log.error('execution failed', { ...ctx, attempt, err });
      try {
        await db.query(
          "UPDATE subtasks SET status = 'pending', updated_at = now() WHERE id = $1 AND status = 'running'",
          [subtaskId],
        );
      } catch (resetErr) {
        log.error('failed to reset subtask to pending', { ...ctx, err: resetErr });
      }
      return res.status(500).json({ error: 'execution failed' });
    }

    // 6b. Result is stored; on publish failure stay 'executed' so redelivery re-publishes.
    try {
      await publishReview(subtaskId, taskId, traceId);
    } catch (err) {
      log.error('publish to review failed, result kept', { ...ctx, attempt, err });
      return res.status(500).json({ error: 'publish failed' });
    }
    log.info('execution complete', { ...ctx, attempt });
    return res.status(200).json({ status: 'executed' });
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

module.exports = { createApp, decodeEnvelope, buildPrompt, STALE_CLAIM_INTERVAL };
