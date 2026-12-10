'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp, MAX_ATTEMPTS } = require('../src/app');

const SUB = '33333333-3333-4333-8333-333333333333';
const TASK = '11111111-1111-4111-8111-111111111111';
const TRACE = '22222222-2222-4222-8222-222222222222';
const PAYLOAD = { subtaskId: SUB, taskId: TASK, traceId: TRACE };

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

function mockTopic({ fail = false } = {}) {
  const published = [];
  return {
    published,
    async publishMessage(m) {
      if (fail) throw new Error('publish failed');
      published.push(m.json);
      return `id-${published.length}`;
    },
  };
}

function mockLlm(output = '{"approved": true, "feedback": ""}') {
  const calls = [];
  return { calls, async generateText(a) { calls.push(a); return output; } };
}

const reject = (feedback = 'remove the invented URL') => JSON.stringify({ approved: false, feedback });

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

function run({ db, llm = mockLlm(), exec = mockTopic(), done = mockTopic() }) {
  return post(createApp({ db, llm, executionTopic: exec, doneTopic: done }), envelope(PAYLOAD));
}

const subtask = (status, attempt_count = 1) => [
  /^SELECT id, task_id, description, result, status, attempt_count FROM subtasks/,
  {
    rowCount: 1,
    rows: [{ id: SUB, task_id: TASK, description: 'write the intro', result: 'the intro text', status, attempt_count }],
  },
];
const GOAL = [/^SELECT goal FROM tasks/, { rowCount: 1, rows: [{ goal: 'write a blog post' }] }];
const VERDICT_RE = /^UPDATE subtasks SET status/;
const VERDICT = [VERDICT_RE, { rowCount: 1, rows: [] }];
const COMPLETE_RE = /^UPDATE tasks SET status = CASE/;
const NOT_COMPLETE = [COMPLETE_RE, { rowCount: 0, rows: [] }];
const COMPLETE_DONE = [COMPLETE_RE, { rowCount: 1, rows: [{ id: TASK, status: 'done' }] }];
const isWrite = (c) => /^UPDATE/.test(c.text);
const verdictCall = (db) => db.calls.find((c) => VERDICT_RE.test(c.text));
const completeCalls = (db) => db.calls.filter((c) => COMPLETE_RE.test(c.text));

test('approve: subtask done, feedback cleared, completion check run', async () => {
  const db = mockDb([subtask('executed'), GOAL, VERDICT, NOT_COMPLETE]);
  const llm = mockLlm();
  const exec = mockTopic();
  const done = mockTopic();
  const res = await run({ db, llm, exec, done });
  assert.equal(res.status, 200);
  assert.match(llm.calls[0].prompt, /write a blog post/);
  assert.match(llm.calls[0].prompt, /write the intro/);
  assert.match(llm.calls[0].prompt, /the intro text/);
  const v = verdictCall(db);
  assert.match(v.text, /SET status = 'done', feedback = NULL/);
  assert.match(v.text, /WHERE id = \$1 AND status = 'executed'/);
  assert.deepEqual(v.params, [SUB]);
  const c = completeCalls(db);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].params, [TASK]);
  assert.match(c[0].text, /status = 'in_progress' AND NOT EXISTS/);
  assert.equal(exec.published.length, 0);
  assert.equal(done.published.length, 0);
});

test('reject with attempt_count 1: pending with feedback, republished to execution', async () => {
  const db = mockDb([subtask('executed', 1), GOAL, VERDICT]);
  const exec = mockTopic();
  const res = await run({ db, llm: mockLlm(reject()), exec });
  assert.equal(res.status, 200);
  const v = verdictCall(db);
  assert.match(v.text, /AND status = 'executed'/);
  assert.deepEqual(v.params, ['pending', 'remove the invented URL', SUB]);
  assert.deepEqual(exec.published, [PAYLOAD]);
  assert.equal(completeCalls(db).length, 0);
});

test('reject with attempt_count 3: failed, no republish, completion check run', async () => {
  assert.equal(MAX_ATTEMPTS, 3);
  const db = mockDb([subtask('executed', 3), GOAL, VERDICT, NOT_COMPLETE]);
  const exec = mockTopic();
  const res = await run({ db, llm: mockLlm(reject('still vague')), exec });
  assert.equal(res.status, 200);
  assert.deepEqual(verdictCall(db).params, ['failed', 'still vague', SUB]);
  assert.equal(exec.published.length, 0);
  assert.equal(completeCalls(db).length, 1);
});

test('last subtask approved: task finished and published to done', async () => {
  const db = mockDb([subtask('executed'), GOAL, VERDICT, COMPLETE_DONE]);
  const done = mockTopic();
  const res = await run({ db, done });
  assert.equal(res.status, 200);
  assert.deepEqual(done.published, [{ taskId: TASK, traceId: TRACE, status: 'done' }]);
});

test('tasks-done publish failure: still 200', async () => {
  const db = mockDb([subtask('executed'), GOAL, VERDICT, COMPLETE_DONE]);
  const res = await run({ db, done: mockTopic({ fail: true }) });
  assert.equal(res.status, 200);
  assert.equal(completeCalls(db).length, 1);
});

test("subtask 'pending' on delivery: republish to execution, no llm, 200", async () => {
  const db = mockDb([subtask('pending', 2)]);
  const llm = mockLlm();
  const exec = mockTopic();
  const res = await run({ db, llm, exec });
  assert.equal(res.status, 200);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(exec.published, [PAYLOAD]);
  assert.equal(db.calls.filter(isWrite).length, 0);
});

test("subtask 'done' on delivery: completion check only, no llm, 200", async () => {
  const db = mockDb([subtask('done'), NOT_COMPLETE]);
  const llm = mockLlm();
  const exec = mockTopic();
  const res = await run({ db, llm, exec });
  assert.equal(res.status, 200);
  assert.equal(llm.calls.length, 0);
  assert.equal(exec.published.length, 0);
  assert.equal(completeCalls(db).length, 1);
  assert.equal(verdictCall(db), undefined);
});

test("missing subtask: 200; subtask 'running': 200 no-op, no llm", async () => {
  const missing = mockDb([[/^SELECT id, task_id/, { rowCount: 0, rows: [] }]]);
  const llm = mockLlm();
  assert.equal((await run({ db: missing, llm })).status, 200);
  const running = mockDb([subtask('running')]);
  const exec = mockTopic();
  assert.equal((await run({ db: running, llm, exec })).status, 200);
  assert.equal(llm.calls.length, 0);
  assert.equal(exec.published.length, 0);
  assert.equal(running.calls.filter(isWrite).length, 0);
});

test('verdict UPDATE rowCount 0: 200, no publish, no completion check', async () => {
  for (const output of [undefined, reject()]) {
    const db = mockDb([subtask('executed'), GOAL, [VERDICT_RE, { rowCount: 0, rows: [] }]]);
    const exec = mockTopic();
    const done = mockTopic();
    const res = await run({ db, llm: mockLlm(output), exec, done });
    assert.equal(res.status, 200);
    assert.equal(exec.published.length, 0);
    assert.equal(done.published.length, 0);
    assert.equal(completeCalls(db).length, 0);
  }
});

test('invalid LLM JSON or wrong shape: 500, no DB writes', async () => {
  const outputs = ['not json', '{"approved": "yes", "feedback": ""}', '{"approved": true}', '[]', 'null'];
  for (const output of outputs) {
    const db = mockDb([subtask('executed'), GOAL]);
    const res = await run({ db, llm: mockLlm(output) });
    assert.equal(res.status, 500, output);
    assert.equal(db.calls.filter(isWrite).length, 0);
  }
});

test('malformed envelope or non-UUID payload: 400, no DB access', async () => {
  const db = mockDb([]);
  const app = createApp({ db, llm: mockLlm(), executionTopic: mockTopic(), doneTopic: mockTopic() });
  const bad = [
    {},
    { message: { data: 'not-base64-json!!' } },
    envelope({ ...PAYLOAD, subtaskId: 'nope' }),
    envelope({ ...PAYLOAD, taskId: 'nope' }),
    envelope({ ...PAYLOAD, traceId: 123 }),
    envelope({ subtaskId: SUB, taskId: TASK }),
  ];
  for (const b of bad) assert.equal((await post(app, b)).status, 400);
  assert.equal(db.calls.length, 0);
});

test('reject-path publish failure: 500 (subtask stays pending)', async () => {
  const db = mockDb([subtask('executed', 1), GOAL, VERDICT]);
  const res = await run({ db, llm: mockLlm(reject()), exec: mockTopic({ fail: true }) });
  assert.equal(res.status, 500);
  assert.equal(verdictCall(db).params[0], 'pending');
  assert.equal(completeCalls(db).length, 0);
});
