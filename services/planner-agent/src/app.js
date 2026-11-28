'use strict';

const express = require('express');
const log = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SUBTASKS = 8;
const MAX_DESC_LEN = 500;
// A 'planning' claim older than this is treated as abandoned (crashed instance).
// Must stay well above the LLM timeout in llm.js (60s).
const STALE_CLAIM_INTERVAL = '5 minutes';

const SYSTEM_PROMPT =
  'You are a planning agent. Split the user goal into 1 to 8 concrete, independent subtasks. ' +
  'Respond with ONLY a JSON array of strings, each at most 500 characters. No prose.';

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
  const { taskId, goal, traceId } = payload;
  if (typeof taskId !== 'string' || !UUID_RE.test(taskId)) return null;
  if (typeof traceId !== 'string' || !UUID_RE.test(traceId)) return null;
  if (typeof goal !== 'string' || goal.trim().length === 0) return null;
  return { taskId, goal, traceId };
}

/** Parse LLM output into 1-8 strings. Throws on anything else. */
function parseSubtasks(text) {
  let s = text.trim();
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1];
  const arr = JSON.parse(s);
  if (!Array.isArray(arr) || arr.length < 1 || arr.length > MAX_SUBTASKS) {
    throw new Error(`LLM output must be an array of 1-${MAX_SUBTASKS} items`);
  }
  return arr.map((d, i) => {
    if (typeof d !== 'string' || d.trim().length === 0 || d.length > MAX_DESC_LEN) {
      throw new Error(`invalid subtask description at index ${i}`);
    }
    return d.trim();
  });
}

/**
 * @param {{
 *   db: { query: (text: string, params?: any[]) => Promise<{rows: any[], rowCount: number}> },
 *   llm: { generateText: (a: {system: string, prompt: string}) => Promise<string> },
 *   executionTopic: { publishMessage: (m: object) => Promise<string> },
 * }} deps
 */
function createApp({ db, llm, executionTopic }) {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  async function publishSubtasks(subtaskIds, taskId, traceId) {
    // Sequential keeps ordering simple; at most 8 messages.
    for (const subtaskId of subtaskIds) {
      const messageId = await executionTopic.publishMessage({
        json: { subtaskId, taskId, traceId },
        attributes: { traceId, taskId, subtaskId },
      });
      log.info('subtask published to execution', { taskId, traceId, subtaskId, messageId });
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
    const { taskId, goal, traceId } = msg;
    const ctx = { taskId, traceId, messageId };

    // 1. Atomic claim (fresh, or reclaim of an abandoned 'planning' claim).
    const claim = await db.query(
      "UPDATE tasks SET status = 'planning', updated_at = now() WHERE id = $1 AND (status = 'pending' " +
        "OR (status = 'planning' AND updated_at < now() - $2::interval)) RETURNING id",
      [taskId, STALE_CLAIM_INTERVAL],
    );

    if (claim.rowCount === 0) {
      // 2. Redelivery / concurrent delivery path.
      const task = await db.query('SELECT id, status FROM tasks WHERE id = $1', [taskId]);
      if (task.rowCount === 0) {
        log.error('task not found, acking', ctx);
        return res.status(200).json({ status: 'ignored' });
      }
      const subs = await db.query(
        'SELECT id, status FROM subtasks WHERE task_id = $1 ORDER BY created_at ASC',
        [taskId],
      );
      if (subs.rowCount > 0) {
        const pending = subs.rows.filter((r) => r.status === 'pending').map((r) => r.id);
        await publishSubtasks(pending, taskId, traceId);
        if (task.rows[0].status === 'planning') {
          // Previous delivery inserted subtasks but died before marking in_progress.
          await db.query(
            "UPDATE tasks SET status = 'in_progress', updated_at = now() WHERE id = $1 AND status = 'planning'",
            [taskId],
          );
        }
        log.info('redelivery: re-published pending subtasks', { ...ctx, count: pending.length });
        return res.status(200).json({ status: 'republished', count: pending.length });
      }
      if (task.rows[0].status === 'planning') {
        log.warn('planning in flight by another delivery, nacking', ctx);
        return res.status(500).json({ error: 'planning in progress' });
      }
      log.warn('task not claimable and has no subtasks, acking', { ...ctx, status: task.rows[0].status });
      return res.status(200).json({ status: 'ignored' });
    }

    // 3. Plan, persist, publish.
    try {
      // A reclaimed stale claim may already have subtasks: never plan twice.
      const existing = await db.query(
        'SELECT id, status FROM subtasks WHERE task_id = $1 ORDER BY created_at ASC',
        [taskId],
      );
      if (existing.rowCount > 0) {
        const pending = existing.rows.filter((r) => r.status === 'pending').map((r) => r.id);
        await publishSubtasks(pending, taskId, traceId);
        await db.query(
          "UPDATE tasks SET status = 'in_progress', updated_at = now() WHERE id = $1",
          [taskId],
        );
        log.info('claimed task already had subtasks, re-published pending', { ...ctx, count: pending.length });
        return res.status(200).json({ status: 'republished', count: pending.length });
      }

      const text = await llm.generateText({ system: SYSTEM_PROMPT, prompt: `Goal:\n${goal}` });
      const descriptions = parseSubtasks(text);

      const params = [];
      const values = descriptions.map((d, i) => {
        params.push(taskId, d, traceId);
        const b = i * 3;
        return `($${b + 1}, $${b + 2}, $${b + 3})`;
      });
      const inserted = await db.query(
        `INSERT INTO subtasks (task_id, description, trace_id) VALUES ${values.join(', ')} RETURNING id`,
        params,
      );
      const ids = inserted.rows.map((r) => r.id);
      log.info('subtasks stored', { ...ctx, count: ids.length });

      await publishSubtasks(ids, taskId, traceId);
      await db.query(
        "UPDATE tasks SET status = 'in_progress', updated_at = now() WHERE id = $1",
        [taskId],
      );
      log.info('planning complete', ctx);
      return res.status(200).json({ status: 'planned', count: ids.length });
    } catch (err) {
      // 4. Release the claim so the retry can plan again.
      log.error('planning failed', { ...ctx, err });
      try {
        await db.query(
          "UPDATE tasks SET status = 'pending', updated_at = now() WHERE id = $1 AND status = 'planning'",
          [taskId],
        );
      } catch (resetErr) {
        log.error('failed to reset task to pending', { ...ctx, err: resetErr });
      }
      return res.status(500).json({ error: 'planning failed' });
    }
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

module.exports = { createApp, parseSubtasks, decodeEnvelope };
