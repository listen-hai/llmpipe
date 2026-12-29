import type { BackendId, NormalizedUsage } from '../types.js';

export interface TokenPricingRate {
  /** USD per 1M uncached input tokens */
  inputPerM: number;
  /** USD per 1M cached input tokens */
  cachedInputPerM: number;
  /** USD per 1M output (including reasoning) tokens */
  outputPerM: number;
}

/**
 * Published API list rates used to estimate equivalent API dollar value
 * for subscription usage displayed in monitoring views.
 */
export function resolvePricingRate(backend: BackendId, model: string): TokenPricingRate | null {
  const m = model.toLowerCase();

  // Check explicit free tiers first (e.g. opencode/deepseek-v4-flash-free, kimi-*-free)
  if (/(?:^|[-_/])free(?:$|[-_/])/.test(m)) {
    return { inputPerM: 0, cachedInputPerM: 0, outputPerM: 0 };
  }

  // Anthropic Claude models
  if (backend === 'claude' || m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) {
    if (m.includes('haiku')) return { inputPerM: 1.0, cachedInputPerM: 0.1, outputPerM: 5.0 };
    if (m.includes('opus')) return { inputPerM: 5.0, cachedInputPerM: 0.5, outputPerM: 25.0 };
    return { inputPerM: 3.0, cachedInputPerM: 0.3, outputPerM: 15.0 }; // Sonnet default
  }

  // OpenAI / Codex models (supports both bare `o3` and prefixed `openai/o3`)
  if (backend === 'codex' || m.includes('gpt-') || /(?:^|\/)o[134](?:$|-)/.test(m)) {
    if (m.includes('nano')) return { inputPerM: 0.1, cachedInputPerM: 0.01, outputPerM: 0.4 };
    if (m.includes('mini')) return { inputPerM: 0.4, cachedInputPerM: 0.04, outputPerM: 1.6 };
    if (m.includes('pro') || /(?:^|\/)o1(?:$|-)/.test(m)) {
      return { inputPerM: 10.0, cachedInputPerM: 2.5, outputPerM: 40.0 };
    }
    return { inputPerM: 2.5, cachedInputPerM: 0.25, outputPerM: 10.0 };
  }

  // Google Gemini / Antigravity models
  if (backend === 'agy' || m.includes('gemini')) {
    if (m.includes('flash') || m.includes('lite')) {
      return { inputPerM: 0.3, cachedInputPerM: 0.03, outputPerM: 2.5 };
    }
    return { inputPerM: 2.0, cachedInputPerM: 0.2, outputPerM: 12.0 };
  }

  // xAI Grok models
  if (backend === 'grok' || m.includes('grok')) {
    if (m.includes('mini') || m.includes('fast')) {
      return { inputPerM: 0.3, cachedInputPerM: 0.05, outputPerM: 0.5 };
    }
    return { inputPerM: 2.0, cachedInputPerM: 0.2, outputPerM: 10.0 };
  }

  // Common OpenCode / OpenRouter families
  if (m.includes('deepseek')) return { inputPerM: 0.28, cachedInputPerM: 0.028, outputPerM: 0.42 };
  if (m.includes('kimi') || m.includes('qwen')) return { inputPerM: 0.6, cachedInputPerM: 0.15, outputPerM: 2.5 };

  return null;
}

export function estimateUsageCostUsd(
  backend: BackendId,
  model: string,
  usage?: NormalizedUsage,
): number | undefined {
  if (!usage) return undefined;
  const rate = resolvePricingRate(backend, model);
  if (!rate) return undefined;

  const prompt = Math.max(0, usage.prompt_tokens || 0);
  const cached = Math.min(prompt, Math.max(0, usage.prompt_tokens_details?.cached_tokens || 0));
  const uncached = Math.max(0, prompt - cached);
  const completion = Math.max(0, usage.completion_tokens || 0);

  const usd =
    (uncached * rate.inputPerM + cached * rate.cachedInputPerM + completion * rate.outputPerM) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
