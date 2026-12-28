import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomicFile } from './config.js';
import type { BackendId } from './types.js';
import { GatewayError } from './types.js';

export const RoutingConfigSchema = z.object({
  aliases: z.record(z.string(), z.string()).default({}),
  fallbacks: z.record(z.string(), z.array(z.string())).default({}),
});

export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;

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
  // Bare Claude aliases (sonnet, opus, haiku, claude-*) route to claude; bare gpt-* route to codex
  const lc = trimmed.toLowerCase();
  if (lc.startsWith('gpt-') || lc.startsWith('o1') || lc.startsWith('o3') || lc.startsWith('o4')) {
    return { backend: 'codex', model: trimmed };
  }
  return { backend: 'claude', model: trimmed };
}

export class RoutingStore {
  private readonly filePath: string;
  private config: RoutingConfig;

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'routing.json');
    this.config = this.loadFromDisk();
  }

  private loadFromDisk(): RoutingConfig {
    if (!fs.existsSync(this.filePath)) {
      return { aliases: {}, fallbacks: {} };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return RoutingConfigSchema.parse(raw);
    } catch (err) {
      console.error(`[routing] failed to parse ${this.filePath}, using empty routing:`, err);
      return { aliases: {}, fallbacks: {} };
    }
  }

  get(): RoutingConfig {
    return structuredClone(this.config);
  }

  update(next: unknown): RoutingConfig {
    const parsed = RoutingConfigSchema.parse(next);
    // Reject alias cycles
    for (const start of Object.keys(parsed.aliases)) {
      const seen = new Set<string>([start]);
      let cur = Object.hasOwn(parsed.aliases, start) ? parsed.aliases[start] : undefined;
      while (cur && Object.hasOwn(parsed.aliases, cur)) {
        if (seen.has(cur)) {
          throw new GatewayError(400, 'invalid_routing', `Alias cycle detected at "${start}"`);
        }
        seen.add(cur);
        cur = parsed.aliases[cur];
      }
    }
    writeAtomicFile(this.filePath, JSON.stringify(parsed, null, 2) + '\n', 0o600);
    this.config = parsed;
    return this.get();
  }

  resolve(requested: string): ResolvedTarget {
    let cur = requested.trim();
    const seen = new Set<string>();
    while (Object.hasOwn(this.config.aliases, cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = this.config.aliases[cur]!;
    }
    const { backend, model } = parseBackendModel(cur);
    return { requested, resolved: cur, backend, model };
  }

  resolveChain(requested: string, allowFallbacks: boolean): ResolvedTarget[] {
    const primary = this.resolve(requested);
    if (!allowFallbacks) return [primary];

    const fb = this.config.fallbacks;
    const candidates =
      (Object.hasOwn(fb, primary.resolved) ? fb[primary.resolved] : undefined) ??
      (Object.hasOwn(fb, requested) ? fb[requested] : undefined) ??
      (Object.hasOwn(fb, `${primary.backend}/*`) ? fb[`${primary.backend}/*`] : undefined) ??
      (Object.hasOwn(fb, '*') ? fb['*'] : undefined) ??
      [];

    const chain: ResolvedTarget[] = [primary];
    const seen = new Set<string>([`${primary.backend}:${primary.model}`]);
    for (const c of candidates) {
      const t = this.resolve(c);
      const key = `${t.backend}:${t.model}`;
      if (!seen.has(key)) {
        seen.add(key);
        chain.push(t);
      }
    }
    return chain;
  }
}
