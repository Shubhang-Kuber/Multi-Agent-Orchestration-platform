'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('startup exits 1 when GOOGLE_CLOUD_PROJECT is missing', () => {
  const env = {
    ...process.env,
    PORT: '0',
    PUBSUB_TOPIC_EXECUTION: 'tasks.execution',
    PUBSUB_TOPIC_DONE: 'tasks.done',
    LLM_MODEL: 'test-model',
    LLM_LOCATION: 'global',
  };
  delete env.GOOGLE_CLOUD_PROJECT;
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout + result.stderr, /GOOGLE_CLOUD_PROJECT/);
});
