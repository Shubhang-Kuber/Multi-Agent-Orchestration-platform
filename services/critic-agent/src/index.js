'use strict';

const log = require('./logger');

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    log.error(`missing required env var ${name}`);
    process.exit(1);
  }
  return value;
}

const port = Number(requireEnv('PORT'));
const executionTopicName = requireEnv('PUBSUB_TOPIC_EXECUTION');
const doneTopicName = requireEnv('PUBSUB_TOPIC_DONE');
requireEnv('LLM_MODEL');
requireEnv('LLM_LOCATION');
requireEnv('GOOGLE_CLOUD_PROJECT');

const { PubSub } = require('@google-cloud/pubsub');
const { createApp } = require('./app');
const db = require('./db');
const llm = require('./llm');

const pubsub = new PubSub();
const executionTopic = pubsub.topic(executionTopicName);
const doneTopic = pubsub.topic(doneTopicName);

const app = createApp({ db, llm, executionTopic, doneTopic });
const server = app.listen(port, () => {
  log.info('critic-agent listening', {
    port,
    executionTopic: executionTopicName,
    doneTopic: doneTopicName,
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  server.close();
  let exitCode = 0;
  try {
    await db.close();
  } catch (err) {
    log.error('db close failed', { err });
    exitCode = 1;
  }
  try {
    await pubsub.close();
  } catch (err) {
    log.error('pubsub close failed', { err });
    exitCode = 1;
  }
  process.exit(exitCode);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
