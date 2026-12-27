import crypto from 'node:crypto';
import type { BackendId, ModelTurnResult, OpenAIMessage, OpenAIToolDefinition } from './types.js';

export interface ReplayEntry {
  key: string;
  createdAt: number;
  inFlight?: Promise<ModelTurnResult>;
  completed?: ModelTurnResult;
}

export interface ToolCallOwner {
  backend: BackendId;
  model: string;
  sessionKey: string;
  callIds: string[];
  createdAt: number;
}

export interface CheckpointRecord {
  backend: BackendId;
  sessionId: string;
  model: string;
  effort: string;
  systemHash: string;
  toolsHash: string;
  prefixHash: string;
  messageCount: number;
  updatedAt: number;
}

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return '[' + val.map(stableStringify).join(',') + ']';
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeMessageForHash(m: OpenAIMessage): Record<string, unknown> {
  let contentNorm: unknown = '';
  if (typeof m.content === 'string') {
    contentNorm = m.content;
  } else if (Array.isArray(m.content)) {
    const cleaned = m.content.map((part) => {
      const copy = { ...part };
      delete copy.cache_control;
      return copy;
    });
    if (cleaned.length === 1 && cleaned[0]?.type === 'text' && typeof cleaned[0].text === 'string') {
      contentNorm = cleaned[0].text;
    } else {
      contentNorm = cleaned;
    }
  }
  const out: Record<string, unknown> = {
    role: m.role,
    content: contentNorm,
  };
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (m.tool_calls && m.tool_calls.length > 0) {
    out.tool_calls = m.tool_calls.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments,
    }));
  }
  return out;
}

export function hashMessagesPrefix(messages: OpenAIMessage[]): string {
  return sha256(stableStringify(messages.map(normalizeMessageForHash)));
}

export function hashTools(tools: OpenAIToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return 'no-tools';
  return sha256(stableStringify(tools));
}

export function extractSystemPrompt(messages: OpenAIMessage[]): { systemPrompt: string; nonSystem: OpenAIMessage[] } {
  const sysParts: string[] = [];
  const nonSystem: OpenAIMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      if (typeof m.content === 'string') {
        sysParts.push(m.content);
      } else if (Array.isArray(m.content)) {
        const text = m.content
          .filter((p) => p.type === 'text' && typeof p.text === 'string')
          .map((p) => String(p.text))
          .join('');
        if (text) sysParts.push(text);
      }
    } else {
      nonSystem.push(m);
    }
  }
  return { systemPrompt: sysParts.join('\n\n'), nonSystem };
}

export function extractTrailingToolResults(messages: OpenAIMessage[]): Array<{ callId: string; content: string }> {
  const results: Array<{ callId: string; content: string }> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'tool') break;
    let text = '';
    if (typeof m.content === 'string') {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      text = m.content
        .map((p) => (typeof p.text === 'string' ? p.text : JSON.stringify(p)))
        .join('\n');
    }
    results.unshift({ callId: m.tool_call_id || '', content: text });
  }
  return results;
}

export function isOneShotRequest(messages: OpenAIMessage[], tools: OpenAIToolDefinition[] | undefined): boolean {
  if (tools && tools.length > 0) return false;
  const { nonSystem } = extractSystemPrompt(messages);
  return nonSystem.length === 1 && nonSystem[0]?.role === 'user';
}

export function computeRequestHash(
  model: string,
  effort: string,
  messages: OpenAIMessage[],
  tools: OpenAIToolDefinition[] | undefined,
  toolChoice?: unknown,
  outputSchema?: Record<string, unknown>,
): string {
  return sha256(
    stableStringify({
      model,
      effort,
      tools: tools ?? [],
      toolChoice: toolChoice ?? 'auto',
      outputSchema: outputSchema ?? null,
      messages: messages.map(normalizeMessageForHash),
    }),
  );
}

export interface StoredResponseRecord {
  responseId: string;
  requestedModel: string;
  backend: BackendId;
  model: string;
  instructions?: string;
  /** Conversation messages WITHOUT top-level `instructions` (re-applied cleanly per turn). */
  messages: OpenAIMessage[];
  tools?: OpenAIToolDefinition[];
  byteSize: number;
  createdAt: number;
}

export type ReplayClaimResult =
  | { role: 'completed'; result: ModelTurnResult }
  | { role: 'waiter'; promise: Promise<ModelTurnResult> }
  | { role: 'owner'; resolve: (result: ModelTurnResult) => void; reject: (err: Error) => void };

/**
 * In-memory Native Ledger + atomic Idempotency-Key Replay store + bounded Responses API history store.
 */
export class NativeLedger {
  private readonly toolOwners = new Map<string, ToolCallOwner>();
  private readonly checkpoints = new Map<string, CheckpointRecord>();
  private readonly replays = new Map<string, ReplayEntry>();
  private readonly responses = new Map<string, StoredResponseRecord>();
  private responseBytesTotal = 0;
  private readonly replayTtlMs: number;
  private readonly responseTtlMs: number;
  private readonly maxEntries: number;
  private readonly maxResponseBytes: number;
  private readonly maxSingleResponseBytes: number;

  constructor(
    replayTtlMs = 5 * 60_000,
    maxEntries = 256,
    responseTtlMs = 30 * 60_000,
    maxResponseBytes = 64 * 1024 * 1024,
    maxSingleResponseBytes = 16 * 1024 * 1024,
  ) {
    this.replayTtlMs = replayTtlMs;
    this.maxEntries = maxEntries;
    this.responseTtlMs = responseTtlMs;
    this.maxResponseBytes = maxResponseBytes;
    this.maxSingleResponseBytes = maxSingleResponseBytes;
  }

  registerPendingToolCalls(owner: ToolCallOwner): void {
    for (const id of owner.callIds) {
      this.toolOwners.set(id, owner);
    }
  }

  findToolOwner(callIds: string[]): ToolCallOwner | null {
    if (callIds.length === 0) return null;
    for (const id of callIds) {
      const found = this.toolOwners.get(id);
      if (found) return found;
    }
    return null;
  }

  clearPendingToolCalls(callIds: string[]): void {
    for (const id of callIds) {
      this.toolOwners.delete(id);
    }
  }

  saveCheckpoint(record: CheckpointRecord): void {
    this.checkpoints.set(this.checkpointKey(record), record);
    this.pruneCheckpoints();
  }

  findCheckpoint(
    backend: BackendId,
    model: string,
    effort: string,
    systemHash: string,
    toolsHash: string,
    prefixHash: string,
  ): CheckpointRecord | null {
    const key = `${backend}|${model}|${effort}|${systemHash}|${toolsHash}|${prefixHash}`;
    return this.checkpoints.get(key) ?? null;
  }

  deleteCheckpointsForSession(sessionId: string): void {
    for (const [k, v] of this.checkpoints.entries()) {
      if (v.sessionId === sessionId) this.checkpoints.delete(k);
    }
  }

  getReplay(key: string): ReplayEntry | null {
    const entry = this.replays.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this.replayTtlMs && !entry.inFlight) {
      this.replays.delete(key);
      return null;
    }
    return entry;
  }

  setInFlightReplay(key: string, promise: Promise<ModelTurnResult>): void {
    const entry: ReplayEntry = { key, createdAt: Date.now(), inFlight: promise };
    this.replays.set(key, entry);
    promise
      .then((completed) => {
        if (this.replays.get(key)?.inFlight === promise) {
          this.replays.set(key, { key, createdAt: Date.now(), completed });
          this.pruneReplays();
        }
      })
      .catch(() => {
        if (this.replays.get(key)?.inFlight === promise) {
          this.replays.delete(key);
        }
      });
  }

  /**
   * Atomically claim ownership of an idempotency key or join an existing in-flight/completed entry (P1-2).
   */
  claimOrJoinReplay(key: string): ReplayClaimResult {
    const existing = this.getReplay(key);
    if (existing?.completed) {
      return { role: 'completed', result: existing.completed };
    }
    if (existing?.inFlight) {
      return { role: 'waiter', promise: existing.inFlight };
    }
    let resolveFn!: (r: ModelTurnResult) => void;
    let rejectFn!: (e: Error) => void;
    const promise = new Promise<ModelTurnResult>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    promise.catch(() => {});
    this.setInFlightReplay(key, promise);
    return { role: 'owner', resolve: resolveFn, reject: rejectFn };
  }

  saveResponse(record: Omit<StoredResponseRecord, 'byteSize'>): void {
    const byteSize = Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (byteSize > this.maxSingleResponseBytes) {
      console.warn(
        `[ledger] skipping response storage for ${record.responseId}: ${byteSize} bytes exceeds single-entry cap (${this.maxSingleResponseBytes})`,
      );
      return;
    }
    const existing = this.responses.get(record.responseId);
    if (existing) {
      this.responseBytesTotal -= existing.byteSize;
      this.responses.delete(record.responseId);
    }
    const stored: StoredResponseRecord = { ...record, byteSize };
    this.responses.set(record.responseId, stored);
    this.responseBytesTotal += byteSize;
    this.pruneResponses();
  }

  getResponse(responseId: string): StoredResponseRecord | null {
    const rec = this.responses.get(responseId);
    if (!rec) return null;
    if (Date.now() - rec.createdAt > this.responseTtlMs) {
      this.responses.delete(responseId);
      this.responseBytesTotal = Math.max(0, this.responseBytesTotal - rec.byteSize);
      return null;
    }
    return rec;
  }

  private pruneResponses(): void {
    const now = Date.now();
    for (const [k, v] of this.responses.entries()) {
      if (now - v.createdAt > this.responseTtlMs) {
        this.responses.delete(k);
        this.responseBytesTotal = Math.max(0, this.responseBytesTotal - v.byteSize);
      }
    }
    if (this.responses.size <= this.maxEntries && this.responseBytesTotal <= this.maxResponseBytes) return;
    const sorted = [...this.responses.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [k, v] of sorted) {
      if (this.responses.size <= this.maxEntries && this.responseBytesTotal <= this.maxResponseBytes) break;
      this.responses.delete(k);
      this.responseBytesTotal = Math.max(0, this.responseBytesTotal - v.byteSize);
    }
  }

  private checkpointKey(r: CheckpointRecord): string {
    return `${r.backend}|${r.model}|${r.effort}|${r.systemHash}|${r.toolsHash}|${r.prefixHash}`;
  }

  private pruneCheckpoints(): void {
    if (this.checkpoints.size <= this.maxEntries) return;
    const sorted = [...this.checkpoints.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const excess = this.checkpoints.size - this.maxEntries;
    for (let i = 0; i < excess; i++) {
      const k = sorted[i]?.[0];
      if (k) this.checkpoints.delete(k);
    }
  }

  private pruneReplays(): void {
    const now = Date.now();
    for (const [k, v] of this.replays.entries()) {
      if (!v.inFlight && now - v.createdAt > this.replayTtlMs) {
        this.replays.delete(k);
      }
    }
    if (this.replays.size <= this.maxEntries) return;
    const sorted = [...this.replays.entries()]
      .filter(([, v]) => !v.inFlight)
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    const excess = this.replays.size - this.maxEntries;
    for (let i = 0; i < excess; i++) {
      const k = sorted[i]?.[0];
      if (k) this.replays.delete(k);
    }
  }
}
