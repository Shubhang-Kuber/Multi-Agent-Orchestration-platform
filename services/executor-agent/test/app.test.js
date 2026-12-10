'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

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

function mockLlm(impl = async () => 'the result') {
  const calls = [];
  return { calls, async generateText(a) { calls.push(a); return impl(a); } };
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

const CLAIM_RE = /^UPDATE subtasks SET status = 'running'/;
const claimed = (feedback = null) => ({
  rowCount: 1,
  rows: [{ id: SUB, task_id: TASK, description: 'write the intro', feedback, attempt_count: 1 }],
});
const GOAL = [/^SELECT goal FROM tasks/, { rowCount: 1, rows: [{ goal: 'write a blog post' }] }];
const STORE = [/SET result = \$1, status = 'executed'/, { rowCount: 1, rows: [] }];
const RESET = [/SET status = 'pending'/, { rowCount: 1, rows: [] }];
const isReset = (c) => /SET status = 'pending'/.test(c.text);

test('happy path: claim, llm with goal+description, store, publish review, 200', async () => {
  const db = mockDb([[CLAIM_RE, claimed()], GOAL, STORE]);
  const llm = mockLlm();
  const topic = mockTopic();
  const res = await post(createApp({ db, llm, reviewTopic: topic }), envelope(PAYLOAD));
  assert.equal(res.status, 200);
  assert.match(db.calls[0].text, /status = 'running' AND updated_at < now\(\) - \$2::interval/);
  assert.deepEqual(db.calls[0].params, [SUB, '5 minutes']);
  assert.equal(llm.calls.length, 1);
  assert.match(llm.calls[0].prompt, /write a blog post/);
  assert.match(llm.calls[0].prompt, /write the intro/);
  assert.doesNotMatch(llm.calls[0].prompt, /reviewer rejected/);
  const store = db.calls.find((c) => /status = 'executed'/.test(c.text));
  assert.deepEqual(store.params, ['the result', SUB]);
  assert.match(store.text, /AND status = 'running'/);
  assert.deepEqual(topic.published, [PAYLOAD]);
});

test('feedback present: prompt contains the feedback', async () => {
  const db = mockDb([[CLAIM_RE, claimed('too vague, add numbers')], GOAL, STORE]);
  const llm = mockLlm();
  const res = await post(createApp({ db, llm, reviewTopic: mockTopic() }), envelope(PAYLOAD));
  assert.equal(res.status, 200);
  assert.match(llm.calls[0].prompt, /reviewer rejected your previous attempt/);
  assert.match(llm.calls[0].prompt, /too vague, add numbers/);
});

test("redelivery when 'executed': publish only, no llm, 200", async () => {
  const db = mockDb([
    [CLAIM_RE, { rowCount: 0, rows: [] }],
    [/^SELECT status FROM subtasks/, { rowCount: 1, rows: [{ status: 'executed' }] }],
  ]);
  const llm = mockLlm();
  const topic = mockTopic();
  const res = await post(createApp({ db, llm, reviewTopic: topic }), envelope(PAYLOAD));
  assert.equal(res.status, 200);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(topic.published, [PAYLOAD]);
});

test("claim fails while 'running': 500, no llm", async () => {
  const db = mockDb([
    [CLAIM_RE, { rowCount: 0, rows: [] }],
    [/^SELECT status FROM subtasks/, { rowCount: 1, rows: [{ status: 'running' }] }],
  ]);
  const llm = mockLlm();
  const topic = mockTopic();
  const res = await post(createApp({ db, llm, reviewTopic: topic }), envelope(PAYLOAD));
  assert.equal(res.status, 500);
  assert.equal(llm.calls.length, 0);
  assert.equal(topic.published.length, 0);
});

test('missing subtask: 200, no llm', async () => {
  const db = mockDb([
    [CLAIM_RE, { rowCount: 0, rows: [] }],
    [/^SELECT status FROM subtasks/, { rowCount: 0, rows: [] }],
  ]);
  const llm = mockLlm();
  const res = await post(createApp({ db, llm, reviewTopic: mockTopic() }), envelope(PAYLOAD));
  assert.equal(res.status, 200);
  assert.equal(llm.calls.length, 0);
});

test('malformed envelope or non-UUID payload: 400, no DB access', async () => {
  const db = mockDb([]);
  const app = createApp({ db, llm: mockLlm(), reviewTopic: mockTopic() });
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

test('llm failure after claim: 500 and reset to pending', async () => {
  const db = mockDb([[CLAIM_RE, claimed()], GOAL, RESET]);
  const llm = mockLlm(async () => { throw new Error('MAX_TOKENS'); });
  const topic = mockTopic();
  const res = await post(createApp({ db, llm, reviewTopic: topic }), envelope(PAYLOAD));
  assert.equal(res.status, 500);
  const reset = db.calls.find(isReset);
  assert.ok(reset, 'status reset to pending');
  assert.match(reset.text, /WHERE id = \$1 AND status = 'running'/);
  assert.deepEqual(reset.params, [SUB]);
  assert.equal(topic.published.length, 0);
});

test('publish failure after store: 500 and NO reset to pending', async () => {
  const db = mockDb([[CLAIM_RE, claimed()], GOAL, STORE, RESET]);
  const res = await post(
    createApp({ db, llm: mockLlm(), reviewTopic: mockTopic({ fail: true }) }),
    envelope(PAYLOAD),
  );
  assert.equal(res.status, 500);
  assert.ok(db.calls.some((c) => /status = 'executed'/.test(c.text)));
  assert.equal(db.calls.filter(isReset).length, 0);
});
