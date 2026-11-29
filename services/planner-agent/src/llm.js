'use strict';

// The only file that touches the LLM SDK. Swap the backend here.
const { GoogleGenAI, ThinkingLevel, FinishReason } = require('@google/genai');

const LLM_TIMEOUT_MS = 60_000;

let client = null;

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
}

function getClient() {
  if (!client) {
    // Vertex mode, Application Default Credentials for auth. The SDK does not infer the
    // project from ADC, so project and location are passed explicitly.
    client = new GoogleGenAI({
      vertexai: true,
      project: requireEnv('GOOGLE_CLOUD_PROJECT'),
      location: requireEnv('LLM_LOCATION'),
    });
  }
  return client;
}

/**
 * @param {{system: string, prompt: string}} args
 * @returns {Promise<string>}
 */
async function generateText({ system, prompt }) {
  const response = await getClient().models.generateContent({
    model: requireEnv('LLM_MODEL'),
    contents: prompt,
    config: {
      systemInstruction: system,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      // Client-side cap so a hung call cannot outlive the planner's stale-claim window.
      abortSignal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    },
  });

  const candidate = response.candidates && response.candidates[0];
  const finishReason = candidate && candidate.finishReason;
  if (finishReason !== FinishReason.STOP) {
    throw new Error(`LLM did not finish normally (finishReason=${finishReason || 'none'})`);
  }
  const text = response.text;
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('LLM returned empty text');
  }
  return text;
}

module.exports = { generateText };
