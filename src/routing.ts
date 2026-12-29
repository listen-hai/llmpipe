import type { BackendId } from './types.js';
import { GatewayError } from './types.js';

export interface ResolvedTarget {
  requested: string;
  resolved: string;
  backend: BackendId;
  model: string;
}

export function parseBackendModel(spec: string): { backend: BackendId; model: string } {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new GatewayError(400, 'invalid_model', 'Model name cannot be empty');
  }
  if (trimmed.startsWith('codex/')) {
    return { backend: 'codex', model: trimmed.slice('codex/'.length) };
  }
  if (trimmed.startsWith('claude/')) {
    return { backend: 'claude', model: trimmed.slice('claude/'.length) };
  }
  if (trimmed.startsWith('agy/')) {
    return { backend: 'agy', model: trimmed.slice('agy/'.length) };
  }
  if (trimmed.startsWith('opencode/')) {
    return { backend: 'opencode', model: trimmed.slice('opencode/'.length) };
  }
  if (trimmed.startsWith('grok/')) {
    return { backend: 'grok', model: trimmed.slice('grok/'.length) };
  }
  // Bare gpt-*/o1/o3/o4 route to codex; bare Claude names (sonnet, opus, haiku, claude-*) route to claude
  const lc = trimmed.toLowerCase();
  if (lc.startsWith('gpt-') || lc.startsWith('o1') || lc.startsWith('o3') || lc.startsWith('o4')) {
    return { backend: 'codex', model: trimmed };
  }
  return { backend: 'claude', model: trimmed };
}

export function resolveBackendTarget(requested: string): ResolvedTarget {
  const trimmed = requested.trim();
  const { backend, model } = parseBackendModel(trimmed);
  return {
    requested,
    resolved: `${backend}/${model}`,
    backend,
    model,
  };
}
