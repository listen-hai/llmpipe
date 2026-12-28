import type { ClaudeAdapter } from '../adapters/claude.js';
import type { CodexAdapter } from '../adapters/codex.js';
import type { AppConfig } from '../config.js';
import {
  computeRequestHash,
  extractSystemPrompt,
  extractTrailingToolResults,
  type NativeLedger,
} from '../ledger.js';
import type { ResolvedTarget, RoutingStore } from '../routing.js';
import {
  GatewayError,
  type ChatCompletionRequest,
  type ModelTurnEvent,
  type ModelTurnResult,
  type NormalizedUsage,
  type OpenAIToolCall,
  type SessionMode,
} from '../types.js';

export interface TurnRunnerDeps {
  cfg: AppConfig;
  routing: RoutingStore;
  ledger: NativeLedger;
  codex: CodexAdapter;
  claude: ClaudeAdapter;
}

export interface IdempotencyOwnerClaim {
  resolve: (result: ModelTurnResult) => void;
  reject: (err: Error) => void;
}

export interface StreamRunHandle {
  target: ResolvedTarget;
  sessionMode: SessionMode;
  fallbackFrom: string | null;
  overage?: boolean;
  firstEvents: ModelTurnEvent[];
  nextEvent: () => Promise<ModelTurnEvent | null>;
  finalize: () => Promise<{ usage?: NormalizedUsage; overage?: boolean; sessionMode: SessionMode; error: GatewayError | null }>;
  completeReplay: (result: ModelTurnResult) => void;
  failReplay: (err: Error) => void;
  cleanup: () => void;
}

interface StreamAttemptState {
  target: ResolvedTarget;
  sessionMode: SessionMode;
  overage?: boolean;
  firstEvents: ModelTurnEvent[];
  liveEventQueue: ModelTurnEvent[];
  notifyQueue: (() => void) | null;
  done: boolean;
  error: GatewayError | null;
  peekSettled: boolean;
  runPromise: Promise<{
    sessionMode: SessionMode;
    usage?: NormalizedUsage;
    overage?: boolean;
  }>;
}

function awaitWithSignalAndTimeout<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new GatewayError(499, 'client_closed', 'Client disconnected'));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      reject(new GatewayError(504, 'waiter_timeout', 'Request timed out waiting for in-flight idempotent turn', false));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GatewayError(499, 'client_closed', 'Client disconnected'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Shared TurnRunner orchestrating routing, sticky tool-loop continuation, capability filtering,
 * fallback chains, isolated per-attempt streaming peek, timeouts (504) vs client abort (499),
 * and atomic Idempotency-Key replay.
 * Used identically by both `POST /v1/chat/completions` and `POST /v1/responses`.
 */
export class TurnRunner {
  private readonly deps: TurnRunnerDeps;

  constructor(deps: TurnRunnerDeps) {
    this.deps = deps;
  }

  resolveTargets(
    requestedModel: string,
    req: ChatCompletionRequest,
    stickyBackendModel?: { backend: 'codex' | 'claude' | 'agy' | 'opencode'; model: string } | null,
  ): ResolvedTarget[] {
    const { nonSystem } = extractSystemPrompt(req.messages);
    const trailingTools = extractTrailingToolResults(nonSystem);
    const toolOwner =
      trailingTools.length > 0 ? this.deps.ledger.findToolOwner(trailingTools.map((t) => t.callId)) : null;

    let candidates: ResolvedTarget[];
    if (toolOwner) {
      candidates = [
        {
          requested: requestedModel,
          resolved: `${toolOwner.backend}/${toolOwner.model}`,
          backend: toolOwner.backend,
          model: toolOwner.model,
        },
      ];
    } else if (stickyBackendModel) {
      candidates = [
        {
          requested: requestedModel,
          resolved: `${stickyBackendModel.backend}/${stickyBackendModel.model}`,
          backend: stickyBackendModel.backend,
          model: stickyBackendModel.model,
        },
      ];
    } else {
      const allowFallbacks = nonSystem.length <= 1;
      candidates = this.deps.routing.resolveChain(requestedModel, allowFallbacks);
    }

    // P1-6: Filter targets by requested capability BEFORE running fallback chain so
    // Claude->Codex fallback succeeds for `output_schema` and Codex->Claude never masks a 429/502 with 400!
    if (req.output_schema) {
      const supported = candidates.filter((t) => t.backend === 'codex');
      if (supported.length === 0) {
        throw new GatewayError(
          400,
          'unsupported_parameter',
          'Structured json_schema output_schema is currently supported on codex/* models only',
          false,
        );
      }
      return supported;
    }

    return candidates;
  }

  /**
   * Atomically claim ownership of an Idempotency-Key or wait for an existing in-flight turn (P1-2/P1-3/P1-4).
   * If a previous owner fails, at most one waiter atomically claims ownership on the next iteration.
   */
  async acquireIdempotency(
    rawIdemKey: string | null,
    requestedModel: string,
    req: ChatCompletionRequest,
    clientSignal: AbortSignal,
  ): Promise<{ claim: IdempotencyOwnerClaim | null; replayed: ModelTurnResult | null }> {
    if (clientSignal.aborted) {
      throw new GatewayError(499, 'client_closed', 'Client disconnected');
    }
    if (!rawIdemKey) return { claim: null, replayed: null };

    const reqHash = computeRequestHash(
      requestedModel,
      req.reasoning_effort ?? '',
      req.messages,
      req.tools,
      req.tool_choice,
      req.output_schema,
    );
    const storageKey = `${rawIdemKey}:${reqHash}`;

    while (true) {
      if (clientSignal.aborted) {
        throw new GatewayError(499, 'client_closed', 'Client disconnected');
      }
      const res = this.deps.ledger.claimOrJoinReplay(storageKey);
      if (res.role === 'completed') {
        return { claim: null, replayed: res.result };
      }
      if (res.role === 'owner') {
        return {
          claim: { resolve: res.resolve, reject: res.reject },
          replayed: null,
        };
      }
      try {
        const result = await awaitWithSignalAndTimeout(res.promise, clientSignal, this.deps.cfg.requestTimeoutMs);
        return { claim: null, replayed: result };
      } catch (err) {
        // P1-5: Only abort waiter if THIS client disconnected or THIS waiter timed out —
        // if the previous owner aborted (499) or timed out (504), let this waiter loop and claim ownership!
        if (clientSignal.aborted) {
          throw new GatewayError(499, 'client_closed', 'Client disconnected');
        }
        if (err instanceof GatewayError && err.code === 'waiter_timeout') {
          throw new GatewayError(504, 'request_timeout', err.message, false);
        }
        // Previous owner failed; loop around to atomically claim ownership if still alive
      }
    }
  }

  private runOnTarget(
    target: ResolvedTarget,
    req: ChatCompletionRequest,
    onEvent: (ev: ModelTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<{ sessionMode: SessionMode; usage?: NormalizedUsage; overage?: boolean }> {
    if (target.backend === 'codex') {
      return this.deps.codex.runModelTurn(target.model, req, onEvent, signal);
    }
    if (target.backend === 'claude') {
      return this.deps.claude.runModelTurn(target.model, req, onEvent, signal);
    }
    return Promise.reject(
      new GatewayError(
        400,
        'mode_not_supported',
        `${target.backend} backend is Mode B (Native ACP Agent via /mcp or /v1/agents/run) only; Mode A is intentionally disabled for ${target.backend}.`,
        false,
      ),
    );
  }

  /** Non-streaming execution with fallback chain & atomic idempotency replay. */
  async runCollect(params: {
    req: ChatCompletionRequest;
    targets: ResolvedTarget[];
    idemClaim: IdempotencyOwnerClaim | null;
    clientSignal: AbortSignal;
  }): Promise<ModelTurnResult> {
    const { req, targets, idemClaim, clientSignal } = params;

    // P1-4: Check pre-aborted signal BEFORE launching any turn!
    if (clientSignal.aborted) {
      const abortErr = new GatewayError(499, 'client_closed', 'Client disconnected');
      idemClaim?.reject(abortErr);
      throw abortErr;
    }

    const parentAc = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      parentAc.abort(new GatewayError(504, 'request_timeout', 'Request timed out'));
    }, this.deps.cfg.requestTimeoutMs);
    const onClientAbort = () => parentAc.abort(new GatewayError(499, 'client_closed', 'Client disconnected'));
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
    if (clientSignal.aborted) onClientAbort();

    let lastErr: GatewayError | null = null;
    const primarySpec = targets[0]!.resolved;

    try {
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i]!;
        let text = '';
        let reasoning = '';
        let toolCalls: OpenAIToolCall[] = [];
        let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop';
        let usage: NormalizedUsage | undefined;
        let overage: boolean | undefined;

        try {
          const meta = await this.runOnTarget(
            target,
            req,
            (ev) => {
              if (ev.type === 'text_delta') text += ev.text;
              else if (ev.type === 'reasoning_delta') reasoning += ev.text;
              else if (ev.type === 'tool_calls') toolCalls = ev.calls;
              else if (ev.type === 'usage') usage = ev.usage;
              else if (ev.type === 'quota' && ev.overage !== undefined) overage = ev.overage;
              else if (ev.type === 'done') finishReason = ev.finishReason;
            },
            parentAc.signal,
          );
          const result: ModelTurnResult = {
            backend: target.backend,
            model: target.model,
            sessionMode: meta.sessionMode,
            text,
            reasoning,
            toolCalls,
            finishReason,
            usage: meta.usage ?? usage,
            overage: meta.overage ?? overage,
            fallbackFrom: i > 0 ? primarySpec : null,
          };
          idemClaim?.resolve(result);
          return result;
        } catch (err) {
          const gwErr = timedOut
            ? new GatewayError(504, 'request_timeout', 'Request timed out', false)
            : err instanceof GatewayError
              ? err
              : new GatewayError(502, 'upstream_error', err instanceof Error ? err.message : String(err), true);
          lastErr = gwErr;
          if (!gwErr.retryable || i === targets.length - 1 || parentAc.signal.aborted) break;
          if (gwErr.status === 401 && targets[i + 1]?.backend === target.backend) break;
        }
      }

      const finalErr = lastErr ?? new GatewayError(502, 'upstream_error', 'All targets failed');
      idemClaim?.reject(finalErr);
      throw finalErr;
    } finally {
      clearTimeout(timeout);
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  }

  /** Streaming execution with per-attempt isolated state & pre-content fallback peek. */
  async startStream(params: {
    req: ChatCompletionRequest;
    targets: ResolvedTarget[];
    idemClaim: IdempotencyOwnerClaim | null;
    clientSignal: AbortSignal;
  }): Promise<StreamRunHandle> {
    const { req, targets, idemClaim, clientSignal } = params;

    if (clientSignal.aborted) {
      const abortErr = new GatewayError(499, 'client_closed', 'Client disconnected');
      idemClaim?.reject(abortErr);
      throw abortErr;
    }

    const parentAc = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      parentAc.abort(new GatewayError(504, 'request_timeout', 'Request timed out'));
    }, this.deps.cfg.requestTimeoutMs);
    const onClientAbort = () => parentAc.abort(new GatewayError(499, 'client_closed', 'Client disconnected'));
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
    if (clientSignal.aborted) onClientAbort();

    const primarySpec = targets[0]!.resolved;
    let chosenIdx = 0;
    let winningAttempt: StreamAttemptState | null = null;
    let lastPreErr: GatewayError | null = null;

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const childAbort = new AbortController();
      const forwardParentAbort = () => childAbort.abort(parentAc.signal.reason);
      parentAc.signal.addEventListener('abort', forwardParentAbort, { once: true });
      if (parentAc.signal.aborted) forwardParentAbort();

      const attempt: StreamAttemptState = {
        target,
        sessionMode: 'live',
        firstEvents: [],
        liveEventQueue: [],
        notifyQueue: null,
        done: false,
        error: null,
        peekSettled: false,
        runPromise: Promise.resolve({ sessionMode: 'live' }),
      };

      let peekResolve!: (ok: boolean) => void;
      const peekPromise = new Promise<boolean>((r) => {
        peekResolve = r;
      });
      const settlePeek = (ok: boolean) => {
        if (attempt.peekSettled) return;
        attempt.peekSettled = true;
        peekResolve(ok);
      };

      attempt.runPromise = this.runOnTarget(
        target,
        req,
        (ev) => {
          if (!attempt.peekSettled) {
            if (ev.type === 'meta') {
              attempt.sessionMode = ev.sessionMode;
              return;
            }
            if (ev.type === 'quota' && ev.overage !== undefined) {
              attempt.overage = ev.overage;
              return;
            }
            if (ev.type === 'error') {
              attempt.error ??= new GatewayError(ev.status, ev.code, ev.message, ev.retryable);
              settlePeek(false);
              return;
            }
            attempt.firstEvents.push(ev);
            if (ev.type === 'text_delta' || ev.type === 'reasoning_delta' || ev.type === 'tool_calls' || ev.type === 'done') {
              settlePeek(true);
            }
          } else {
            attempt.liveEventQueue.push(ev);
            if (attempt.notifyQueue) {
              const fn = attempt.notifyQueue;
              attempt.notifyQueue = null;
              fn();
            }
          }
        },
        childAbort.signal,
      );

      attempt.runPromise
        .then((meta) => {
          attempt.sessionMode = meta.sessionMode;
          if (meta.overage !== undefined) attempt.overage = meta.overage;
          attempt.done = true;
          settlePeek(true);
          if (attempt.notifyQueue) {
            const fn = attempt.notifyQueue;
            attempt.notifyQueue = null;
            fn();
          }
        })
        .catch((err) => {
          const gwErr = timedOut
            ? new GatewayError(504, 'request_timeout', 'Request timed out', false)
            : err instanceof GatewayError
              ? err
              : new GatewayError(502, 'upstream_error', err instanceof Error ? err.message : String(err), true);
          attempt.error ??= gwErr;
          attempt.done = true;
          settlePeek(false);
          if (attempt.notifyQueue) {
            const fn = attempt.notifyQueue;
            attempt.notifyQueue = null;
            fn();
          }
        });

      const ok = await peekPromise;
      if (ok) {
        chosenIdx = i;
        winningAttempt = attempt;
        lastPreErr = null;
        break;
      }

      childAbort.abort();
      parentAc.signal.removeEventListener('abort', forwardParentAbort);
      await attempt.runPromise.catch(() => {});

      lastPreErr = attempt.error ?? new GatewayError(502, 'upstream_error', 'Stream failed before first token');
      if (!lastPreErr.retryable || i === targets.length - 1 || parentAc.signal.aborted) break;
      if (lastPreErr.status === 401 && targets[i + 1]?.backend === target.backend) break;
    }

    if (!winningAttempt || lastPreErr) {
      clearTimeout(timeout);
      clientSignal.removeEventListener('abort', onClientAbort);
      const err = lastPreErr ?? new GatewayError(502, 'upstream_error', 'All targets failed');
      idemClaim?.reject(err);
      throw err;
    }

    const chosen = winningAttempt;
    return {
      target: chosen.target,
      sessionMode: chosen.sessionMode,
      fallbackFrom: chosenIdx > 0 ? primarySpec : null,
      overage: chosen.overage,
      firstEvents: chosen.firstEvents,
      nextEvent: async () => {
        while (chosen.liveEventQueue.length === 0) {
          if (chosen.done) return null;
          await new Promise<void>((r) => {
            chosen.notifyQueue = r;
          });
        }
        return chosen.liveEventQueue.shift() ?? null;
      },
      finalize: async () => {
        const meta = await chosen.runPromise.catch(() => null);
        return {
          usage: meta?.usage,
          overage: meta?.overage ?? chosen.overage,
          sessionMode: meta?.sessionMode ?? chosen.sessionMode,
          error: chosen.error,
        };
      },
      completeReplay: (result) => idemClaim?.resolve(result),
      failReplay: (err) => idemClaim?.reject(err),
      cleanup: () => {
        clearTimeout(timeout);
        clientSignal.removeEventListener('abort', onClientAbort);
      },
    };
  }
}
