'use strict';

/**
 * Live Model Quota & Rate-Limit Diagnostic Script
 * Probes all configured Groq, Cloudflare Workers AI, and Google Gemini models
 * with minimal-token requests (max_tokens: 1) and prints exact HTTP status,
 * latency, remaining quota/rate-limit headers, and upstream error messages.
 *
 * Usage:
 *   Set-Location backend; node tests/check_model_quotas.js
 */

const env = require('../src/config/env');

const TIMEOUT_MS = 12000;

function uniqueModels(list) {
  return Array.from(new Set(list.map((m) => String(m || '').trim()).filter(Boolean)));
}

function collectRateHeaders(headers) {
  const keys = [
    'x-ratelimit-limit-requests',
    'x-ratelimit-remaining-requests',
    'x-ratelimit-reset-requests',
    'x-ratelimit-limit-tokens',
    'x-ratelimit-remaining-tokens',
    'x-ratelimit-reset-tokens',
    'retry-after',
    'cf-ray',
  ];
  const out = {};
  for (const k of keys) {
    const val = headers.get(k);
    if (val !== null && val !== undefined && String(val).trim() !== '') {
      out[k] = val;
    }
  }
  return out;
}

function extractErrorMessage(bodyText) {
  if (!bodyText) return '';
  try {
    const parsed = JSON.parse(bodyText);
    if (typeof parsed?.error === 'string') return parsed.error;
    if (parsed?.error?.message) return parsed.error.message;
    if (Array.isArray(parsed?.errors) && parsed.errors[0]?.message) {
      return parsed.errors[0].message;
    }
    return bodyText.slice(0, 260);
  } catch {
    return bodyText.slice(0, 260);
  }
}

async function probeOpenAICompatible({ provider, baseUrl, apiKey, model }) {
  if (!baseUrl || !apiKey) {
    return {
      provider,
      model,
      status: 'UNCONFIGURED',
      httpStatus: null,
      latencyMs: 0,
      headers: {},
      error: 'Missing baseUrl or apiKey in .env',
    };
  }

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const t0 = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ok' }],
        max_tokens: 1,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const latencyMs = Date.now() - t0;
    const headers = collectRateHeaders(res.headers);
    const bodyText = await res.text();

    let usage = null;
    if (res.ok) {
      try {
        usage = JSON.parse(bodyText)?.usage || null;
      } catch {
        usage = null;
      }
    }

    const error = res.ok ? '' : extractErrorMessage(bodyText);
    let status = res.ok ? 'AVAILABLE' : 'ERROR';
    if (res.status === 429) {
      status = /daily free allocation|10,000 neurons|tokens per day|requests per day|quota/i.test(error)
        ? 'DAILY_QUOTA_EXHAUSTED'
        : 'RATE_LIMITED_429';
    } else if (res.status === 503) {
      status = 'OVERLOADED_503';
    }

    return {
      provider,
      model,
      status,
      httpStatus: res.status,
      latencyMs,
      headers,
      usage,
      error,
    };
  } catch (err) {
    return {
      provider,
      model,
      status: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      httpStatus: null,
      latencyMs: Date.now() - t0,
      headers: {},
      usage: null,
      error: err?.message || String(err),
    };
  }
}

async function probeGeminiGenerate({ model, apiKey }) {
  if (!apiKey) {
    return {
      provider: 'gemini',
      model,
      status: 'UNCONFIGURED',
      httpStatus: null,
      latencyMs: 0,
      headers: {},
      error: 'Missing GEMINI_API_KEY in .env',
    };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const t0 = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'ok' }] }],
        generationConfig: { maxOutputTokens: 1, temperature: 0 },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const latencyMs = Date.now() - t0;
    const headers = collectRateHeaders(res.headers);
    const bodyText = await res.text();

    let usage = null;
    if (res.ok) {
      try {
        usage = JSON.parse(bodyText)?.usageMetadata || null;
      } catch {
        usage = null;
      }
    }

    const error = res.ok ? '' : extractErrorMessage(bodyText);
    let status = res.ok ? 'AVAILABLE' : 'ERROR';
    if (res.status === 429) {
      status = /quota|per day|exceeded/i.test(error) ? 'DAILY_QUOTA_EXHAUSTED' : 'RATE_LIMITED_429';
    } else if (res.status === 503) {
      status = 'OVERLOADED_503';
    }

    return {
      provider: 'gemini',
      model,
      status,
      httpStatus: res.status,
      latencyMs,
      headers,
      usage,
      error,
    };
  } catch (err) {
    return {
      provider: 'gemini',
      model,
      status: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      httpStatus: null,
      latencyMs: Date.now() - t0,
      headers: {},
      usage: null,
      error: err?.message || String(err),
    };
  }
}

async function probeGeminiEmbed({ model = 'gemini-embedding-001', apiKey }) {
  if (!apiKey) {
    return {
      provider: 'gemini-embed',
      model,
      status: 'UNCONFIGURED',
      httpStatus: null,
      latencyMs: 0,
      headers: {},
      error: 'Missing GEMINI_API_KEY in .env',
    };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:embedContent?key=${encodeURIComponent(apiKey)}`;
  const t0 = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `models/${model}`,
        content: { parts: [{ text: 'ok' }] },
        outputDimensionality: 768,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const latencyMs = Date.now() - t0;
    const headers = collectRateHeaders(res.headers);
    const bodyText = await res.text();
    const error = res.ok ? '' : extractErrorMessage(bodyText);
    let status = res.ok ? 'AVAILABLE' : 'ERROR';
    if (res.status === 429) {
      status = /quota|per day|exceeded/i.test(error) ? 'DAILY_QUOTA_EXHAUSTED' : 'RATE_LIMITED_429';
    } else if (res.status === 503) {
      status = 'OVERLOADED_503';
    }

    return {
      provider: 'gemini-embed',
      model,
      status,
      httpStatus: res.status,
      latencyMs,
      headers,
      usage: null,
      error,
    };
  } catch (err) {
    return {
      provider: 'gemini-embed',
      model,
      status: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      httpStatus: null,
      latencyMs: Date.now() - t0,
      headers: {},
      usage: null,
      error: err?.message || String(err),
    };
  }
}

function formatGroqQuota(h) {
  const rpd =
    h['x-ratelimit-remaining-requests'] !== undefined
      ? `${h['x-ratelimit-remaining-requests']}/${h['x-ratelimit-limit-requests'] || '?'} req (reset: ${h['x-ratelimit-reset-requests'] || 'n/a'})`
      : 'n/a';
  const tpm =
    h['x-ratelimit-remaining-tokens'] !== undefined
      ? `${h['x-ratelimit-remaining-tokens']}/${h['x-ratelimit-limit-tokens'] || '?'} tok (reset: ${h['x-ratelimit-reset-tokens'] || 'n/a'})`
      : 'n/a';
  return { rpd, tpm };
}

function printResultSection(title, results, note) {
  console.log(`\n=== ${title} ===`);
  if (note) console.log(`Note: ${note}`);
  for (const r of results) {
    console.log(`\n  Model: ${r.model}`);
    console.log(`  Status: ${r.status}${r.httpStatus !== null ? ` (HTTP ${r.httpStatus})` : ''} | Latency: ${r.latencyMs}ms`);
    if (r.provider === 'groq') {
      const q = formatGroqQuota(r.headers);
      console.log(`  Remaining Requests (RPD): ${q.rpd}`);
      console.log(`  Remaining Tokens   (TPM): ${q.tpm}`);
    } else if (Object.keys(r.headers).length > 0) {
      console.log(`  Rate Headers: ${JSON.stringify(r.headers)}`);
    } else {
      console.log('  Rate Headers: (none returned by upstream)');
    }
    if (r.headers['retry-after']) {
      console.log(`  Retry-After: ${r.headers['retry-after']}`);
    }
    if (r.usage) {
      console.log(`  Probe Usage: ${JSON.stringify(r.usage)}`);
    }
    if (r.error) {
      console.log(`  Upstream Error: ${r.error}`);
    }
  }
}

async function main() {
  const checkedAt = new Date().toISOString();
  console.log(`================================================================`);
  console.log(`  MODEL QUOTA & AVAILABILITY REPORT (${checkedAt})`);
  console.log(`================================================================`);

  const groqModels = uniqueModels([
    env.groqFastModel,
    env.groqReasoningModel,
    env.groqReasoningBackupModel,
  ]);
  const cfModels = uniqueModels([
    env.cloudflareFastModel,
    env.cloudflareReasoningModel,
  ]);

  const groqResults = [];
  for (const model of groqModels) {
    groqResults.push(
      await probeOpenAICompatible({
        provider: 'groq',
        baseUrl: env.groqBaseUrl,
        apiKey: env.groqApiKey,
        model,
      })
    );
  }

  const cfResults = [];
  for (const model of cfModels) {
    cfResults.push(
      await probeOpenAICompatible({
        provider: 'cloudflare',
        baseUrl: env.cloudflareBaseUrl,
        apiKey: env.cloudflareApiKey,
        model,
      })
    );
  }

  const geminiResults = [
    await probeGeminiGenerate({
      model: env.geminiModel,
      apiKey: env.geminiApiKey,
    }),
    await probeGeminiEmbed({
      model: 'gemini-embedding-001',
      apiKey: env.geminiApiKey,
    }),
  ];

  printResultSection(
    'GROQ',
    groqResults,
    'Groq returns live remaining RPD and TPM headers on every response.'
  );
  printResultSection(
    'CLOUDFLARE WORKERS AI',
    cfResults,
    'Cloudflare REST API does not return remaining-neurons headers on 200 OK; daily 10,000-neuron exhaustion surfaces as HTTP 429.'
  );
  printResultSection(
    'GOOGLE GEMINI',
    geminiResults,
    'Gemini REST API does not return remaining RPD/RPM headers on 200 OK; quota/capacity issues surface as HTTP 429 or 503.'
  );

  const all = [...groqResults, ...cfResults, ...geminiResults];
  console.log('\n=== SUMMARY TABLE ===');
  console.log('Provider      | Model                               | Status                 | HTTP | Latency | Remaining Quota / Key Detail');
  console.log('--------------|-------------------------------------|------------------------|------|---------|----------------------------------------------');
  for (const r of all) {
    const prov = r.provider.padEnd(13);
    const mod = r.model.slice(0, 35).padEnd(35);
    const st = r.status.slice(0, 22).padEnd(22);
    const code = String(r.httpStatus ?? '-').padEnd(4);
    const lat = `${r.latencyMs}ms`.padEnd(7);
    let detail = '';
    if (r.provider === 'groq' && r.headers['x-ratelimit-remaining-requests'] !== undefined) {
      const q = formatGroqQuota(r.headers);
      detail = `RPD ${q.rpd} | TPM ${q.tpm}`;
    } else if (r.error) {
      detail = r.error.slice(0, 90);
    } else {
      detail = 'OK (no remaining-quota header returned)';
    }
    console.log(`${prov} | ${mod} | ${st} | ${code} | ${lat} | ${detail}`);
  }
  console.log('');
}

main().catch((err) => {
  console.error('[check_model_quotas] Fatal error:', err);
  process.exit(1);
});
