'use strict';

// The only file that touches the LLM SDK. Swap the backend here.
const { GoogleGenAI, ThinkingLevel, FinishReason } = require('@google/genai');

let client = null;

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
}

function getClient() {
  if (!client) {
    // Vertex mode, Application Default Credentials; project resolved from ADC.
    client = new GoogleGenAI({ vertexai: true, location: requireEnv('LLM_LOCATION') });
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
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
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
