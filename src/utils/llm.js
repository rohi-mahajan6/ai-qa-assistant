// Small wrapper around an OpenAI-compatible chat completions API.
// Uses the built-in fetch, so there is no SDK to install or keep updated.

const path = require('path');
const fs = require('fs');

function loadEnv() {
  const file = path.join(process.cwd(), '.env');
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

function getConfig() {
  loadEnv();
  const cfg = {
    baseUrl: (process.env.LLM_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
    apiKey: process.env.LLM_API_KEY,
    model: process.env.AI_MODEL,
    timeoutMs: Number(process.env.LLM_TIMEOUT || 60) * 1000,
    // A spec file is a few hundred tokens. Without a cap some providers
    // reserve the model's full output limit and reject low-credit accounts.
    maxTokens: Number(process.env.LLM_MAX_TOKENS || 4096),
  };
  const missing = [];
  if (!cfg.apiKey) missing.push('LLM_API_KEY');
  if (!cfg.model) missing.push('AI_MODEL');
  if (missing.length) {
    throw new Error(`Missing ${missing.join(' and ')}. Set them in .env or the CI environment (see .env.example).`);
  }
  return cfg;
}

// Sends one system + user message pair and returns the reply text.
async function ask(system, user) {
  const cfg = getConfig();
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0,
      max_tokens: cfg.maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });

  if (!res.ok) {
    // Only show the error message. The raw body can carry account details
    // (OpenRouter includes a user_id) and CI logs are often public.
    const body = await res.text();
    let msg;
    try {
      msg = JSON.parse(body).error?.message;
    } catch {}
    throw new Error(`LLM request failed (${res.status}): ${msg || body.slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  // Some providers return 200 with an empty message when the model refuses
  // or runs out of tokens. Fail loudly so CI doesn't write an empty spec.
  if (!text || !text.trim()) {
    throw new Error(`Model ${cfg.model} returned an empty reply.`);
  }
  return text;
}

// Models often wrap code in ``` fences even when told not to.
function stripFences(text) {
  const m = text.match(/```(?:[a-z]*)\n([\s\S]*?)```/i);
  return (m ? m[1] : text).trim() + '\n';
}

module.exports = { ask, stripFences, getConfig };
