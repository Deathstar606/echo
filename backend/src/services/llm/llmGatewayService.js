const env = require('../../config/env');
const AppError = require('../../utils/AppError');
const {
  callOpenAICompatible,
  callGeminiFallback,
  modelHealthRegistry,
  getGatewayHealthSnapshot,
  resetGatewayHealth,
} = require('./providerAdapters');

const MAX_DIAGNOSTICS_BUFFER = 50;
const recentDiagnostics = [];
let adapterOverrides = null;

/**
 * Allows injecting deterministic mock adapters for Phase 3 failover drills.
 *
 * @param {{ callOpenAICompatible?: Function, callGeminiFallback?: Function } | null} overrides
 */
function setAdapterOverrides(overrides) {
  adapterOverrides =
    overrides && typeof overrides === 'object' ? overrides : null;
}

function recordDiagnostic(entry) {
  recentDiagnostics.push({
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (recentDiagnostics.length > MAX_DIAGNOSTICS_BUFFER) {
    recentDiagnostics.splice(0, recentDiagnostics.length - MAX_DIAGNOSTICS_BUFFER);
  }
}

function getRecentLLMDiagnostics(limit = MAX_DIAGNOSTICS_BUFFER) {
  const n = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(MAX_DIAGNOSTICS_BUFFER, Math.round(Number(limit)))
    : MAX_DIAGNOSTICS_BUFFER;
  return recentDiagnostics.slice(-n);
}

function clearRecentLLMDiagnostics() {
  recentDiagnostics.length = 0;
}

function candidateKey(candidate) {
  return `${candidate.provider}:${candidate.model}`;
}

function buildGroqCandidate(model, defaultMaxTokens, defaultTimeoutMs) {
  if (!env.groqApiKey || !env.groqBaseUrl || !model) return null;
  return {
    provider: 'groq',
    model,
    baseUrl: env.groqBaseUrl,
    apiKey: env.groqApiKey,
    defaultMaxTokens,
    defaultTimeoutMs,
  };
}

function buildCloudflareCandidate(model, defaultMaxTokens, defaultTimeoutMs) {
  if (!env.cloudflareApiKey || !env.cloudflareBaseUrl || !model) return null;
  return {
    provider: 'cloudflare',
    model,
    baseUrl: env.cloudflareBaseUrl,
    apiKey: env.cloudflareApiKey,
    defaultMaxTokens,
    defaultTimeoutMs,
  };
}

function buildGeminiCandidate(defaultMaxTokens, defaultTimeoutMs, modelOverride = null) {
  const model = modelOverride || env.geminiModel || 'gemini-3.5-flash';
  if (!env.geminiApiKey || !model) return null;
  return {
    provider: 'gemini',
    model,
    apiKey: env.geminiApiKey,
    defaultMaxTokens,
    defaultTimeoutMs,
  };
}

const DAILY_EXHAUSTED_KEYS = new Set();
const GROQ_LAST_LARGE_CALL_MS = new Map();

function markDailyExhausted(key, flag) {
  if (!key) return;
  if (flag) DAILY_EXHAUSTED_KEYS.add(key);
  else DAILY_EXHAUSTED_KEYS.delete(key);
}

/**
 * Dynamically constructs the ordered 2-tier failover waterfall from `.env` config
 * plus verified live fallback models on existing provider keys (deprecated models excluded).
 *
 * @param {'fast' | 'reasoning'} [tier='fast']
 * @returns {Array<object>}
 */
function getTierWaterfall(tier = 'fast') {
  const normalizedTier = tier === 'reasoning' ? 'reasoning' : 'fast';
  const rawList =
    normalizedTier === 'reasoning'
      ? [
          buildGroqCandidate(env.groqReasoningModel, 3072, 22000),
          // Cap backup model output tokens <= 900 to fit Groq's 1000 OTPM free-tier bucket
          buildGroqCandidate(env.groqReasoningBackupModel, 900, 18000),
          buildCloudflareCandidate(env.cloudflareReasoningModel, 4096, 28000),
          buildGeminiCandidate(3072, 22000, 'gemini-3-flash-preview'),
          buildCloudflareCandidate('@cf/meta/llama-3.3-70b-instruct-fp8-fast', 3072, 24000),
          buildGeminiCandidate(3072, 18000, 'gemini-3.1-flash-lite'),
          buildGeminiCandidate(3072, 18000, 'gemini-3.5-flash-lite'),
          buildGeminiCandidate(3072, 16000),
        ]
      : [
          buildGroqCandidate(env.groqFastModel, 1536, 12000),
          buildGeminiCandidate(1536, 14000, 'gemini-3.5-flash-lite'),
          buildGroqCandidate(env.groqReasoningBackupModel, 900, 16000),
          buildCloudflareCandidate('@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1536, 20000),
          buildCloudflareCandidate('@cf/openai/gpt-oss-20b', 1536, 20000),
          buildGeminiCandidate(1536, 16000, 'gemini-3.1-flash-lite'),
          buildCloudflareCandidate(env.cloudflareReasoningModel, 4096, 28000),
          buildGroqCandidate(env.groqReasoningModel, 3072, 20000),
          buildGeminiCandidate(1536, 18000, 'gemini-3-flash-preview'),
        ];

  const deduped = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item) continue;
    const key = candidateKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...item, key });
  }

  const override = String(env.llmProviderOverride || '').trim().toLowerCase();
  if (override && ['groq', 'cloudflare', 'gemini'].includes(override)) {
    const filtered = deduped.filter((item) => item.provider === override);
    if (filtered.length > 0) {
      return filtered;
    }
  }

  return deduped;
}

function isValidJsonText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

async function executeCandidateCall(candidate, params) {
  const invokeOpenAI =
    adapterOverrides?.callOpenAICompatible || callOpenAICompatible;
  const invokeGemini =
    adapterOverrides?.callGeminiFallback || callGeminiFallback;

  const effectiveMaxTokens =
    Number.isFinite(Number(params.maxTokens)) && Number(params.maxTokens) > 0
      ? Math.min(Math.round(Number(params.maxTokens)), candidate.defaultMaxTokens)
      : candidate.defaultMaxTokens;
  const effectiveTimeoutMs =
    Number.isFinite(Number(params.timeoutMs)) && Number(params.timeoutMs) > 0
      ? Math.round(Number(params.timeoutMs))
      : candidate.defaultTimeoutMs;

  if (candidate.provider === 'gemini') {
    return invokeGemini({
      model: candidate.model,
      apiKey: candidate.apiKey,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      expectJson: params.expectJson,
      jsonSchema: params.jsonSchema,
      schemaHint: params.schemaHint || null,
      temperature: params.temperature,
      maxTokens: effectiveMaxTokens,
      timeoutMs: effectiveTimeoutMs,
      thinkingBudget: params.thinkingBudget,
    });
  }

  return invokeOpenAI({
    provider: candidate.provider,
    baseUrl: candidate.baseUrl,
    apiKey: candidate.apiKey,
    model: candidate.model,
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    expectJson: params.expectJson,
    // Non-Gemini endpoints have no native responseSchema: fall back to a Zod-derived hint.
    jsonSchema: params.jsonSchema || params.schemaHint || null,
    temperature: params.temperature,
    maxTokens: effectiveMaxTokens,
    timeoutMs: effectiveTimeoutMs,
  });
}

function isDailyQuotaExhaustedError(err) {
  const msg = String(err?.message || '');
  return /daily free allocation|exceeded your current quota|plan and billing|10,000 neurons|tokens per day|requests per day/i.test(
    msg
  );
}

function parseRetryAfterFromMessage(msg = '') {
  const s = String(msg || '');
  const minSecMatch = s.match(/try again in\s+(\d+)m\s*(\d+(?:\.\d+)?)s\b/i);
  if (minSecMatch) {
    return Math.ceil((Number(minSecMatch[1]) * 60 + Number(minSecMatch[2])) * 1000);
  }
  const secMatch = s.match(/try again in\s+(\d+(?:\.\d+)?)\s*s\b/i);
  if (secMatch) {
    return Math.ceil(Number(secMatch[1]) * 1000);
  }
  const msMatch = s.match(/try again in\s+(\d+(?:\.\d+)?)\s*ms\b/i);
  if (msMatch) {
    return Math.ceil(Number(msMatch[1]));
  }
  return null;
}

function recordCandidateFailure(key, err) {
  const status = err?.upstreamStatus;
  const code = err?.code;
  if (isDailyQuotaExhaustedError(err)) {
    markDailyExhausted(key, true);
    const parsedWait = parseRetryAfterFromMessage(err?.message);
    const cooldownMs =
      parsedWait && parsedWait > 0
        ? Math.min(30 * 60 * 1000, parsedWait + 5000)
        : 30 * 60 * 1000;
    modelHealthRegistry.markAuthOrConfigFailure(
      key,
      status || 429,
      err?.message,
      cooldownMs
    );
    return;
  }
  if (status === 429 || code === 'RATE_LIMITED') {
    const msgWaitMs = parseRetryAfterFromMessage(err?.message) || 0;
    const headerWaitMs = Number(err?.retryAfterMs) || 0;
    const waitMs = Math.max(msgWaitMs, headerWaitMs) || undefined;
    modelHealthRegistry.markRateLimited(key, waitMs);
    return;
  }
  if (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 410 ||
    code === 'AUTH_OR_CONFIG_ERROR'
  ) {
    modelHealthRegistry.markAuthOrConfigFailure(key, status, err?.message);
    return;
  }
  modelHealthRegistry.markTransientFailure(key, status || code, err?.message);
}

/**
 * Multi-provider 2-tier LLM Gateway executing:
 * Groq -> Cloudflare Workers AI -> Google Gemini with automatic circuit breaking,
 * cooldown management, KV-cache friendly prompt ordering, and rolling diagnostics.
 *
 * @param {object} params
 * @returns {Promise<{
 *   text: string,
 *   provider: string,
 *   model: string,
 *   candidateKey: string,
 *   tier: string,
 *   fallbackUsed: boolean,
 *   attemptedCandidates: Array<{ key: string, status: string, reason?: string }>,
 *   usage: { inputTokens: number, outputTokens: number, cachedTokens: number },
 *   durationMs: number
 * }>}
 */
async function invokeLLM({
  tier = 'fast',
  systemPrompt = '',
  userPrompt = '',
  expectJson = false,
  jsonSchema = null,
  temperature = 0.1,
  maxTokens = null,
  operationName = 'llm_call',
  timeoutMs = null,
  thinkingBudget = null,
  excludeCandidates = [],
  schemaHint = null,
}) {
  const normalizedTier = tier === 'reasoning' ? 'reasoning' : 'fast';
  const baseWaterfall = getTierWaterfall(normalizedTier);
  const excludeSet = new Set(
    Array.isArray(excludeCandidates) ? excludeCandidates.filter(Boolean) : []
  );
  const eligible = baseWaterfall.filter((c) => !excludeSet.has(c.key));
  const waterfall = eligible.length > 0 ? eligible : baseWaterfall;

  if (waterfall.length === 0) {
    throw new AppError(
      'No LLM providers are configured. Set GROQ_API_KEY, CLOUDFLARE_API_KEY, or GEMINI_API_KEY in .env.',
      500
    );
  }

  const nowMs = Date.now();
  const available = waterfall.filter((c) => modelHealthRegistry.isAvailable(c.key));
  const coolingDown = waterfall.filter(
    (c) => !modelHealthRegistry.isAvailable(c.key)
  );
  // Skip long-cooled daily-exhausted providers whenever short-cooldown or healthy candidates exist
  const shortCooling = coolingDown.filter(
    (c) => modelHealthRegistry.getCooldownUntil(c.key) <= nowMs + 120000
  );

  const estPromptTokens = Math.ceil((String(systemPrompt || '').length + String(userPrompt || '').length) / 3);
  let orderedCandidates;
  let skippedCooldownCount = coolingDown.length;
  if (available.length > 0) {
    // Lightweight Groq TPM pacing (live calls only): rotate away from a Groq model that just handled
    // a large (>2500 tok) request <4s ago so we don't slam the same 8K TPM bucket back-to-back.
    const pacedFresh = [];
    const pacedRecent = [];
    for (const c of available) {
      const lastLargeMs = GROQ_LAST_LARGE_CALL_MS.get(c.key) || 0;
      if (!adapterOverrides && c.provider === 'groq' && estPromptTokens > 2500 && nowMs - lastLargeMs < 4000) {
        pacedRecent.push(c);
      } else {
        pacedFresh.push(c);
      }
    }
    const sortedShortCool = [...shortCooling].sort(
      (a, b) =>
        modelHealthRegistry.getCooldownUntil(a.key) -
        modelHealthRegistry.getCooldownUntil(b.key)
    );
    orderedCandidates = [...pacedFresh, ...pacedRecent, ...sortedShortCool];
  } else if (shortCooling.length > 0) {
    orderedCandidates = [...shortCooling].sort(
      (a, b) =>
        modelHealthRegistry.getCooldownUntil(a.key) -
        modelHealthRegistry.getCooldownUntil(b.key)
    );
    skippedCooldownCount = coolingDown.length - shortCooling.length;
  } else {
    // Deadlock guard: every model in the tier is long-cooled; order by earliest cooldown expiry.
    orderedCandidates = [...coolingDown].sort(
      (a, b) =>
        modelHealthRegistry.getCooldownUntil(a.key) -
        modelHealthRegistry.getCooldownUntil(b.key)
    );
    skippedCooldownCount = 0;
  }

  const attemptedCandidates = [];
  const transientTpmCandidates = [];
  const transientTimeoutCandidates = [];
  let lastError = null;

  const isTransientTimeoutOr5xx = (err) => {
    const code = String(err?.code || '').toUpperCase();
    const status = Number(err?.upstreamStatus || 0);
    if (isDailyQuotaExhaustedError(err) || status === 401 || status === 403 || status === 400) {
      return false;
    }
    return code === 'LLM_TIMEOUT' || (status >= 500 && status < 600);
  };

  const tryExecuteAndRecord = async (candidate, attemptIndex, overrideTimeoutMs = null) => {
    const callStart = Date.now();
    const response = await executeCandidateCall(candidate, {
      systemPrompt,
      userPrompt,
      expectJson,
      jsonSchema,
      temperature,
      maxTokens,
      timeoutMs: overrideTimeoutMs || timeoutMs,
      thinkingBudget,
      schemaHint,
    });

    const text = String(response?.text ?? '').trim();
    if (!text) {
      const emptyErr = new AppError(
        `[${candidate.key}] Returned an empty response.`,
        502
      );
      emptyErr.code = 'INVALID_JSON_OUTPUT';
      emptyErr.provider = candidate.provider;
      emptyErr.model = candidate.model;
      emptyErr.retryable = true;
      throw emptyErr;
    }

    if (expectJson && !isValidJsonText(text)) {
      const jsonErr = new AppError(
        `[${candidate.key}] Returned non-JSON output when expectJson=true.`,
        502
      );
      jsonErr.code = 'INVALID_JSON_OUTPUT';
      jsonErr.provider = candidate.provider;
      jsonErr.model = candidate.model;
      jsonErr.retryable = true;
      throw jsonErr;
    }

    modelHealthRegistry.markSuccess(candidate.key);
    markDailyExhausted(candidate.key, false);
    const usageIn = Number(response?.usage?.inputTokens) || estPromptTokens;
    if (!adapterOverrides && candidate.provider === 'groq' && usageIn > 2500) {
      GROQ_LAST_LARGE_CALL_MS.set(candidate.key, Date.now());
    }
    attemptedCandidates.push({ key: candidate.key, status: 'ok' });

    const durationMs = Date.now() - callStart;
    const usage = {
      inputTokens: Number(response?.usage?.inputTokens) || 0,
      outputTokens: Number(response?.usage?.outputTokens) || 0,
      cachedTokens: Number(response?.usage?.cachedTokens) || 0,
    };
    const primaryKey = waterfall[0]?.key || candidate.key;
    const fallbackUsed =
      candidate.key !== primaryKey ||
      attemptIndex > 0 ||
      (available.length > 0 && skippedCooldownCount > 0 && attemptIndex === 0 && candidate.key !== primaryKey);

    console.info(
      `[LLMGateway] op=${operationName} tier=${normalizedTier} provider=${candidate.provider} model=${candidate.model} fallback=${fallbackUsed} in=${usage.inputTokens} cached=${usage.cachedTokens} out=${usage.outputTokens} ms=${durationMs}`
    );

    recordDiagnostic({
      operationName,
      tier: normalizedTier,
      provider: candidate.provider,
      model: candidate.model,
      fallbackUsed,
      attemptedCandidates: attemptedCandidates.map((a) => `${a.key}:${a.status}`),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      durationMs,
      status: 'ok',
    });

    return {
      text,
      provider: candidate.provider,
      model: candidate.model,
      candidateKey: candidate.key,
      tier: normalizedTier,
      fallbackUsed,
      attemptedCandidates,
      usage,
      durationMs,
    };
  };

  for (let i = 0; i < orderedCandidates.length; i += 1) {
    const candidate = orderedCandidates[i];
    try {
      return await tryExecuteAndRecord(candidate, i);
    } catch (err) {
      lastError = err;
      recordCandidateFailure(candidate.key, err);
      if (
        !adapterOverrides &&
        !isDailyQuotaExhaustedError(err) &&
        (err?.upstreamStatus === 429 || err?.code === 'RATE_LIMITED')
      ) {
        const msgWaitMs = parseRetryAfterFromMessage(err?.message) || 0;
        const headerWaitMs = Number(err?.retryAfterMs) || 0;
        const waitMs = Math.max(msgWaitMs, headerWaitMs) || 8000;
        if (Number.isFinite(waitMs) && waitMs <= 42000) {
          transientTpmCandidates.push({ candidate, waitMs, index: i });
        }
      }
      if (isTransientTimeoutOr5xx(err)) {
        transientTimeoutCandidates.push({ candidate, tierDowngraded: false, priority: i });
      }
      const reason = String(err?.code || err?.upstreamStatus || err?.message || 'error');
      attemptedCandidates.push({
        key: candidate.key,
        status: 'failed',
        reason: String(err?.message || reason).slice(0, 180),
      });

      const nextCandidate = orderedCandidates[i + 1];
      console.warn(
        `[LLMGateway][Failover] op=${operationName} tier=${normalizedTier} failed=${candidate.key} reason=${reason} detail=${JSON.stringify(String(err?.message || '').slice(0, 140))} next=${nextCandidate ? nextCandidate.key : 'none'}`
      );
    }
  }

  // Up to 4 bounded live TPM-backoff retries (total wait <= 90s) when daily-quota providers are exhausted
  // and Groq's 8K TPM bucket needs a rolling reset before servicing the request.
  if (!adapterOverrides && transientTpmCandidates.length > 0) {
    transientTpmCandidates.sort((a, b) => a.waitMs - b.waitMs);
    let candidateEntry = transientTpmCandidates[0];
    let totalBackoffWaitMs = 0;
    for (let retryHop = 1; retryHop <= 4; retryHop += 1) {
      const sleepMs = Math.min(35000, Math.max(3000, candidateEntry.waitMs + 1000));
      if (totalBackoffWaitMs + sleepMs > 90000) break;
      totalBackoffWaitMs += sleepMs;
      console.warn(
        `[LLMGateway][TPM-Backoff#${retryHop}] op=${operationName} waiting ${sleepMs}ms before retrying ${candidateEntry.candidate.key}`
      );
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
      try {
        return await tryExecuteAndRecord(candidateEntry.candidate, orderedCandidates.length + retryHop - 1);
      } catch (retryErr) {
        lastError = retryErr;
        recordCandidateFailure(candidateEntry.candidate.key, retryErr);
        attemptedCandidates.push({
          key: `${candidateEntry.candidate.key}:retry${retryHop}`,
          status: 'failed',
          reason: String(retryErr?.message || 'retry failed').slice(0, 180),
        });
        const nextWaitMs =
          Math.max(
            parseRetryAfterFromMessage(retryErr?.message) || 0,
            Number(retryErr?.retryAfterMs) || 0
          ) || 0;
        if (retryHop < 4) {
          const altEntry = transientTpmCandidates.find(
            (t) => t.candidate.key !== candidateEntry.candidate.key
          );
          if (
            !isDailyQuotaExhaustedError(retryErr) &&
            (retryErr?.upstreamStatus === 429 || retryErr?.code === 'RATE_LIMITED') &&
            nextWaitMs > 0 &&
            nextWaitMs <= 45000
          ) {
            candidateEntry =
              altEntry && altEntry.waitMs < nextWaitMs && retryHop === 1
                ? altEntry
                : { candidate: candidateEntry.candidate, waitMs: nextWaitMs };
            continue;
          }
          if (altEntry) {
            candidateEntry = altEntry;
            continue;
          }
        }
        break;
      }
    }
  }

  // Retry reasoning/primary transient timeout / 5xx candidates up to 2 times with 38s timeout BEFORE downgrading to tiny fast models
  const retriedTimeoutKeys = new Set();
  if (!adapterOverrides && transientTimeoutCandidates.length > 0) {
    transientTimeoutCandidates.sort((a, b) => a.priority - b.priority);
    const maxTimeoutHops = 2;
    for (let tHop = 0; tHop < maxTimeoutHops; tHop += 1) {
      const chosen = transientTimeoutCandidates[tHop % transientTimeoutCandidates.length];
      retriedTimeoutKeys.add(chosen.candidate.key);
      const extendedTimeoutMs = Math.max(Number(timeoutMs) || 0, 38000);
      const backoffMs = tHop === 0 ? 2000 : 4000;
      console.warn(
        `[LLMGateway][TimeoutRetry#${tHop + 1}] op=${operationName} retrying ${chosen.candidate.key} after ${backoffMs}ms with ${extendedTimeoutMs}ms timeout`
      );
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      try {
        const retryResult = await tryExecuteAndRecord(
          chosen.candidate,
          orderedCandidates.length + tHop + 1,
          extendedTimeoutMs
        );
        return {
          ...retryResult,
          fallbackUsed: true,
          ...(chosen.tierDowngraded ? { tierDowngraded: true } : {}),
        };
      } catch (timeoutRetryErr) {
        lastError = timeoutRetryErr;
        recordCandidateFailure(chosen.candidate.key, timeoutRetryErr);
        attemptedCandidates.push({
          key: `${chosen.candidate.key}:timeoutRetry${tHop + 1}`,
          status: 'failed',
          reason: String(timeoutRetryErr?.message || 'timeout retry failed').slice(0, 180),
        });
        if (!isTransientTimeoutOr5xx(timeoutRetryErr) && transientTimeoutCandidates.length === 1) {
          break;
        }
      }
    }
  }

  // Cross-tier lower-model fallback: if all reasoning candidates are exhausted/cooling,
  // fall back automatically to fast/lower-tier models not yet tried so workflows complete.
  if (!adapterOverrides && normalizedTier === 'reasoning') {
    const attemptedKeySet = new Set(orderedCandidates.map((c) => c.key));
    const lowerPool = getTierWaterfall('fast').filter(
      (c) => !attemptedKeySet.has(c.key) && !excludeSet.has(c.key)
    );
    if (lowerPool.length > 0) {
      const checkNow = Date.now();
      const lowerAvailable = lowerPool.filter((c) => modelHealthRegistry.isAvailable(c.key));
      const lowerCooling = lowerPool.filter((c) => !modelHealthRegistry.isAvailable(c.key));
      const lowerShortCool = lowerCooling.filter(
        (c) => modelHealthRegistry.getCooldownUntil(c.key) <= checkNow + 120000
      );
      const orderedLower =
        lowerAvailable.length > 0 || lowerShortCool.length > 0
          ? [
              ...lowerAvailable,
              ...[...lowerShortCool].sort(
                (a, b) =>
                  modelHealthRegistry.getCooldownUntil(a.key) -
                  modelHealthRegistry.getCooldownUntil(b.key)
              ),
            ]
          : [...lowerCooling].sort(
              (a, b) =>
                modelHealthRegistry.getCooldownUntil(a.key) -
                modelHealthRegistry.getCooldownUntil(b.key)
            );

      const lowerTpmCandidates = [];
      const lowerTimeoutCandidates = [];
      for (let j = 0; j < orderedLower.length; j += 1) {
        const lowerCandidate = orderedLower[j];
        console.warn(
          `[LLMGateway][TierDowngrade] op=${operationName} tier=reasoning->fast trying=${lowerCandidate.key}`
        );
        try {
          const downgradedResult = await tryExecuteAndRecord(
            lowerCandidate,
            orderedCandidates.length + j
          );
          return {
            ...downgradedResult,
            fallbackUsed: true,
            tierDowngraded: true,
          };
        } catch (lowerErr) {
          lastError = lowerErr;
          recordCandidateFailure(lowerCandidate.key, lowerErr);
          if (
            !isDailyQuotaExhaustedError(lowerErr) &&
            (lowerErr?.upstreamStatus === 429 || lowerErr?.code === 'RATE_LIMITED')
          ) {
            const msgWaitMs = parseRetryAfterFromMessage(lowerErr?.message) || 0;
            const headerWaitMs = Number(lowerErr?.retryAfterMs) || 0;
            const waitMs = Math.max(msgWaitMs, headerWaitMs) || 8000;
            if (Number.isFinite(waitMs) && waitMs <= 42000) {
              lowerTpmCandidates.push({ candidate: lowerCandidate, waitMs });
            }
          }
          if (isTransientTimeoutOr5xx(lowerErr) && !retriedTimeoutKeys.has(lowerCandidate.key)) {
            lowerTimeoutCandidates.push({
              candidate: lowerCandidate,
              tierDowngraded: true,
              priority: orderedCandidates.length + j,
            });
          }
          attemptedCandidates.push({
            key: lowerCandidate.key,
            status: 'failed',
            reason: String(lowerErr?.message || lowerErr?.code || 'error').slice(0, 180),
          });
        }
      }

      const recoverablePool = [...lowerTpmCandidates, ...transientTpmCandidates].filter(
        (entry) => Number.isFinite(entry?.waitMs) && entry.waitMs <= 42000
      );
      if (recoverablePool.length > 0) {
        recoverablePool.sort((a, b) => a.waitMs - b.waitMs);
        let entry = recoverablePool[0];
        for (let downHop = 1; downHop <= 2; downHop += 1) {
          const remainingCooldown = Math.max(
            0,
            modelHealthRegistry.getCooldownUntil(entry.candidate.key) - Date.now()
          );
          const rawWait = remainingCooldown > 0 ? Math.min(entry.waitMs, remainingCooldown) : entry.waitMs;
          const sleepMs = Math.min(35000, Math.max(2500, rawWait + 1000));
          console.warn(
            `[LLMGateway][TierDowngrade][TPM-Backoff#${downHop}] op=${operationName} waiting ${sleepMs}ms before retrying ${entry.candidate.key}`
          );
          await new Promise((resolve) => setTimeout(resolve, sleepMs));
          try {
            const retriedResult = await tryExecuteAndRecord(
              entry.candidate,
              orderedCandidates.length + orderedLower.length + downHop - 1
            );
            return {
              ...retriedResult,
              fallbackUsed: true,
              tierDowngraded: true,
            };
          } catch (retryLowerErr) {
            lastError = retryLowerErr;
            recordCandidateFailure(entry.candidate.key, retryLowerErr);
            attemptedCandidates.push({
              key: `${entry.candidate.key}:retry${downHop}`,
              status: 'failed',
              reason: String(retryLowerErr?.message || 'retry failed').slice(0, 180),
            });
            const nextWaitMs =
              Math.max(
                parseRetryAfterFromMessage(retryLowerErr?.message) || 0,
                Number(retryLowerErr?.retryAfterMs) || 0
              ) || 0;
            if (
              downHop < 2 &&
              !isDailyQuotaExhaustedError(retryLowerErr) &&
              (retryLowerErr?.upstreamStatus === 429 || retryLowerErr?.code === 'RATE_LIMITED') &&
              nextWaitMs > 0 &&
              nextWaitMs <= 42000
            ) {
              entry = { candidate: entry.candidate, waitMs: nextWaitMs };
              continue;
            }
            break;
          }
        }
      }

      if (lowerTimeoutCandidates.length > 0) {
        lowerTimeoutCandidates.sort((a, b) => a.priority - b.priority);
        const chosenLower = lowerTimeoutCandidates[0];
        const extendedLowerTimeoutMs = Math.max(Number(timeoutMs) || 0, 38000);
        console.warn(
          `[LLMGateway][TierDowngrade][TimeoutRetry#1] op=${operationName} retrying ${chosenLower.candidate.key} with ${extendedLowerTimeoutMs}ms timeout`
        );
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          const retryLowerResult = await tryExecuteAndRecord(
            chosenLower.candidate,
            orderedCandidates.length + orderedLower.length + 1,
            extendedLowerTimeoutMs
          );
          return {
            ...retryLowerResult,
            fallbackUsed: true,
            tierDowngraded: true,
          };
        } catch (lowerTimeoutErr) {
          lastError = lowerTimeoutErr;
          recordCandidateFailure(chosenLower.candidate.key, lowerTimeoutErr);
          attemptedCandidates.push({
            key: `${chosenLower.candidate.key}:timeoutRetry1`,
            status: 'failed',
            reason: String(lowerTimeoutErr?.message || 'timeout retry failed').slice(0, 180),
          });
        }
      }
    }
  }

  recordDiagnostic({
    operationName,
    tier: normalizedTier,
    provider: 'none',
    model: 'none',
    fallbackUsed: true,
    attemptedCandidates: attemptedCandidates.map((a) => `${a.key}:${a.status}`),
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    durationMs: 0,
    status: 'exhausted',
    error: String(lastError?.message || 'All providers exhausted').slice(0, 200),
  });

  const exhaustedErr = new AppError(
    `All configured LLM providers failed for operation "${operationName}" (${normalizedTier} tier). Last error: ${lastError?.message || 'unknown error'}`,
    503
  );
  exhaustedErr.code = 'LLM_GATEWAY_EXHAUSTED';
  exhaustedErr.attemptedCandidates = attemptedCandidates;
  throw exhaustedErr;
}

function areAllTierModelsDailyExhausted(tier = 'reasoning') {
  const wf = getTierWaterfall(tier);
  if (wf.length === 0) return true;
  return wf.every((c) => DAILY_EXHAUSTED_KEYS.has(c.key));
}

function getExtendedGatewayHealthSnapshot() {
  return {
    ...getGatewayHealthSnapshot(),
    __meta: {
      dailyExhaustedKeys: Array.from(DAILY_EXHAUSTED_KEYS),
      allDailyQuotaExhausted:
        areAllTierModelsDailyExhausted('reasoning') &&
        areAllTierModelsDailyExhausted('fast'),
    },
  };
}

function resetAllGatewayHealth() {
  DAILY_EXHAUSTED_KEYS.clear();
  GROQ_LAST_LARGE_CALL_MS.clear();
  resetGatewayHealth();
}

module.exports = {
  invokeLLM,
  getTierWaterfall,
  getGatewayHealthSnapshot: getExtendedGatewayHealthSnapshot,
  resetGatewayHealth: resetAllGatewayHealth,
  getRecentLLMDiagnostics,
  clearRecentLLMDiagnostics,
  setAdapterOverrides,
  parseRetryAfterFromMessage,
  isDailyQuotaExhaustedError,
  areAllTierModelsDailyExhausted,
};
