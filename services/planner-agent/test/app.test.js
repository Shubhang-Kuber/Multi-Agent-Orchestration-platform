'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp, parseSubtasks } = require('../src/app');

const TASK = '11111111-1111-4111-8111-111111111111';
const TRACE = '22222222-2222-4222-8222-222222222222';

function envelope(payload) {
  return {
    message: { data: Buffer.from(JSON.stringify(payload)).toString('base64'), messageId: 'm1', attributes: {} },
    subscription: 'projects/p/subscriptions/s',
  };
}

/** handlers: array of [regex, result] matched in order against SQL text. */
function mockDb(handlers) {
  const calls = [];
  return {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      for (const [re, result] of handlers) {
        if (re.test(text)) return typeof result === 'function' ? result(text, params) : result;
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
}

function mockTopic() {
  const published = [];
  return { published, async publishMessage(m) { published.push(m.json); return `id-${published.length}`; } };
}

async function post(app, body) {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/pubsub`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test('happy path: plans, inserts in one statement, publishes, marks in_progress', async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 1, rows: [{ id: TASK }] }],
    [/^SELECT id, status FROM subtasks/, { rowCount: 0, rows: [] }],
    [/^INSERT INTO subtasks/, { rowCount: 2, rows: [{ id: 'a' }, { id: 'b' }] }],
    [/status = 'in_progress'/, { rowCount: 1, rows: [] }],
  ]);
  const topic = mockTopic();
  const llm = { generateText: async () => '```json\n["step one", "step two"]\n```' };
  const res = await post(createApp({ db, llm, executionTopic: topic }), envelope({ taskId: TASK, goal: 'g', traceId: TRACE }));
  assert.equal(res.status, 200);
  const inserts = db.calls.filter((c) => c.text.startsWith('INSERT'));
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0].params, [TASK, 'step one', TRACE, TASK, 'step two', TRACE]);
  assert.deepEqual(topic.published, [
    { subtaskId: 'a', taskId: TASK, traceId: TRACE },
    { subtaskId: 'b', taskId: TASK, traceId: TRACE },
  ]);
});

test('redelivery: claim fails, subtasks exist -> republish only pending, 200, no LLM call', async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 0, rows: [] }],
    [/^SELECT id, status FROM tasks/, { rowCount: 1, rows: [{ id: TASK, status: 'in_progress' }] }],
    [/^SELECT id, status FROM subtasks/, { rowCount: 2, rows: [{ id: 'a', status: 'done' }, { id: 'b', status: 'pending' }] }],
  ]);
  const topic = mockTopic();
  let llmCalled = false;
  const llm = { generateText: async () => { llmCalled = true; return '[]'; } };
  const res = await post(createApp({ db, llm, executionTopic: topic }), envelope({ taskId: TASK, goal: 'g', traceId: TRACE }));
  assert.equal(res.status, 200);
  assert.equal(llmCalled, false);
  assert.deepEqual(topic.published, [{ subtaskId: 'b', taskId: TASK, traceId: TRACE }]);
});

test('claim fails, planning in flight, no subtasks -> 500', async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 0, rows: [] }],
    [/^SELECT id, status FROM tasks/, { rowCount: 1, rows: [{ id: TASK, status: 'planning' }] }],
    [/^SELECT id, status FROM subtasks/, { rowCount: 0, rows: [] }],
  ]);
  const res = await post(createApp({ db, llm: {}, executionTopic: mockTopic() }), envelope({ taskId: TASK, goal: 'g', traceId: TRACE }));
  assert.equal(res.status, 500);
});

test('missing task -> 200', async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 0, rows: [] }],
    [/^SELECT id, status FROM tasks/, { rowCount: 0, rows: [] }],
  ]);
  const res = await post(createApp({ db, llm: {}, executionTopic: mockTopic() }), envelope({ taskId: TASK, goal: 'g', traceId: TRACE }));
  assert.equal(res.status, 200);
});

test('malformed messages -> 400 and no DB access', async () => {
  const db = mockDb([]);
  const app = createApp({ db, llm: {}, executionTopic: mockTopic() });
  const bad = [
    {},
    { message: { data: 'not-base64-json!!' } },
    envelope({ taskId: 'nope', goal: 'g', traceId: TRACE }),
    envelope({ taskId: TASK, goal: '   ', traceId: TRACE }),
    envelope({ taskId: TASK, goal: 'g' }),
  ];
  for (const b of bad) assert.equal((await post(app, b)).status, 400);
  assert.equal(db.calls.length, 0);
});

test('LLM failure -> 500 and status reset to pending', async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 1, rows: [{ id: TASK }] }],
    [/^SELECT id, status FROM subtasks/, { rowCount: 0, rows: [] }],
    [/status = 'pending'/, { rowCount: 1, rows: [] }],
  ]);
  const topic = mockTopic();
  const llm = { generateText: async () => { throw new Error('MAX_TOKENS'); } };
  const res = await post(createApp({ db, llm, executionTopic: topic }), envelope({ taskId: TASK, goal: 'g', traceId: TRACE }));
  assert.equal(res.status, 500);
  const reset = db.calls.find((c) => /SET status = 'pending'/.test(c.text));
  assert.ok(reset, 'status reset to pending');
  assert.deepEqual(reset.params, [TASK]);
  assert.equal(topic.published.length, 0);
});

test('parseSubtasks rejects bad shapes', () => {
  assert.deepEqual(parseSubtasks('["a"]'), ['a']);
  for (const t of ['[]', '{"a":1}', '[1]', JSON.stringify(Array(9).fill('x')), JSON.stringify(['x'.repeat(501)]), 'prose']) {
    assert.throws(() => parseSubtasks(t));
  }
});

test("stale claim reclaimed with existing subtasks -> no LLM, no insert, republish pending, in_progress", async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 1, rows: [{ id: TASK }] }],
    [/^SELECT id, status FROM subtasks/, { rowCount: 2, rows: [{ id: "a", status: "done" }, { id: "b", status: "pending" }] }],
    [/SET status = 'in_progress'/, { rowCount: 1, rows: [] }],
  ]);
  const topic = mockTopic();
  let llmCalled = false;
  const llm = { generateText: async () => { llmCalled = true; return "[\"x\"]"; } };
  const res = await post(createApp({ db, llm, executionTopic: topic }), envelope({ taskId: TASK, goal: "g", traceId: TRACE }));
  assert.equal(res.status, 200);
  assert.equal(llmCalled, false);
  assert.match(db.calls[0].text, /status = 'planning' AND updated_at < now\(\) - \$2::interval/);
  assert.deepEqual(db.calls[0].params, [TASK, "5 minutes"]);
  assert.equal(db.calls.filter((c) => c.text.startsWith("INSERT")).length, 0);
  assert.deepEqual(topic.published, [{ subtaskId: "b", taskId: TASK, traceId: TRACE }]);
  assert.ok(db.calls.some((c) => /SET status = 'in_progress'/.test(c.text)));
});

test("redelivery: status planning with subtasks -> republish pending and set in_progress", async () => {
  const db = mockDb([
    [/^UPDATE tasks SET status = 'planning'/, { rowCount: 0, rows: [] }],
    [/^SELECT id, status FROM tasks/, { rowCount: 1, rows: [{ id: TASK, status: "planning" }] }],
    [/^SELECT id, status FROM subtasks/, { rowCount: 1, rows: [{ id: "a", status: "pending" }] }],
    [/SET status = 'in_progress'/, { rowCount: 1, rows: [] }],
  ]);
  const topic = mockTopic();
  const res = await post(createApp({ db, llm: {}, executionTopic: topic }), envelope({ taskId: TASK, goal: "g", traceId: TRACE }));
  assert.equal(res.status, 200);
  assert.deepEqual(topic.published, [{ subtaskId: "a", taskId: TASK, traceId: TRACE }]);
  const upd = db.calls.find((c) => /SET status = 'in_progress'/.test(c.text));
  assert.ok(upd);
  assert.match(upd.text, /WHERE id = \$1 AND status = 'planning'/);
  assert.deepEqual(upd.params, [TASK]);
});
