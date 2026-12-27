import crypto from 'node:crypto';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import type { TurnRunner } from '../runtime/turnRunner.js';
import {
  GatewayError,
  type BackendId,
  type ChatCompletionRequest,
  type ModelTurnEvent,
  type ModelTurnResult,
  type NormalizedUsage,
  type OpenAIToolCall,
  type SessionMode,
} from '../types.js';

export interface OpenAIHandlerDeps {
  cfg: AppConfig;
  runner: TurnRunner;
  telemetry: TelemetryHub;
}

const ChatCompletionSchema = z.object({
  model: z.string().nullish(),
  messages: z
    .array(
      z.object({
        role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
        content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]).optional(),
        name: z.string().nullish(),
        tool_call_id: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              id: z.string(),
              type: z.literal('function'),
              function: z.object({ name: z.string(), arguments: z.string() }),
            }),
          )
          .nullish(),
        reasoning_content: z.string().nullish(),
      }),
    )
    .min(1),
  tools: z
    .array(
      z.object({
        type: z.literal('function'),
        function: z.object({
          name: z.string().min(1),
          description: z.string().nullish(),
          parameters: z.record(z.string(), z.unknown()).nullish(),
          strict: z.boolean().nullish(),
        }),
      }),
    )
    .nullish(),
  tool_choice: z.unknown().optional(),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().nullish() }).nullish(),
  reasoning_effort: z.string().nullish(),
  n: z.number().int().nullish(),
  max_tokens: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  stop: z.union([z.string(), z.array(z.string())]).nullish(),
  response_format: z.record(z.string(), z.unknown()).nullish(),
  user: z.string().nullish(),
});

function detectIgnoredSamplingParams(req: ChatCompletionRequest): string[] {
  const unsupported: string[] = [];
  if (req.temperature !== undefined) unsupported.push('temperature');
  if (req.top_p !== undefined) unsupported.push('top_p');
  if (req.stop !== undefined) unsupported.push('stop');
  if (req.max_tokens !== undefined || req.max_completion_tokens !== undefined) unsupported.push('max_tokens');
  return unsupported;
}

function extractOutputSchemaFromResponseFormat(rf: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!rf || !rf.type || rf.type === 'text') return undefined;
  if (rf.type === 'json_schema') {
    const js = rf.json_schema as { schema?: Record<string, unknown> } | undefined;
    if (js?.schema && typeof js.schema === 'object') {
      return js.schema;
    }
    throw new GatewayError(400, 'invalid_request', 'response_format.json_schema.schema must be an object');
  }
  throw new GatewayError(
    400,
    'unsupported_parameter',
    `response_format "${String(rf.type)}" is not supported (use json_schema on codex/* or text)`,
  );
}

function buildCompletionObject(id: string, created: number, model: string, res: ModelTurnResult): Record<string, unknown> {
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: res.toolCalls.length > 0 && !res.text ? null : res.text,
  };
  if (res.reasoning) message.reasoning_content = res.reasoning;
  if (res.toolCalls.length > 0) message.tool_calls = res.toolCalls;
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: res.finishReason }],
    ...(res.usage ? { usage: res.usage } : {}),
  };
}

function buildChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): string {
  return JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

function applyDiagnosticHeaders(
  c: Context,
  reqId: string,
  backend: BackendId,
  model: string,
  sessionMode: SessionMode,
  fallbackFrom: string | null,
  unsupported: string[],
  overage?: boolean,
): void {
  c.header('x-llmpipe-request-id', reqId);
  c.header('x-llmpipe-backend', backend);
  c.header('x-llmpipe-model', model);
  c.header('x-llmpipe-session-mode', sessionMode);
  if (fallbackFrom) c.header('x-llmpipe-fallback-from', fallbackFrom);
  if (unsupported.length > 0) c.header('x-llmpipe-unsupported-params', unsupported.join(','));
  if (overage) c.header('x-llmpipe-overage', 'true');
}

export async function handleChatCompletions(c: Context, deps: OpenAIHandlerDeps): Promise<Response> {
  let rawJson: unknown;
  try {
    rawJson = await c.req.json();
  } catch {
    return c.json(
      { error: { message: 'Invalid JSON request body', type: 'invalid_request_error', code: 'invalid_json' } },
      400,
    );
  }

  const parsed = ChatCompletionSchema.safeParse(rawJson);
  if (!parsed.success) {
    return c.json(
      {
        error: {
          message: `Invalid request payload: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}`,
          type: 'invalid_request_error',
          code: 'invalid_request',
        },
      },
      400,
    );
  }
  const raw = parsed.data;

  if (raw.n !== undefined && raw.n !== null && raw.n !== 1) {
    return c.json(
      { error: { message: 'Only n=1 is supported', type: 'invalid_request_error', code: 'unsupported_parameter' } },
      400,
    );
  }

  let outputSchema: Record<string, unknown> | undefined;
  try {
    outputSchema = extractOutputSchemaFromResponseFormat(raw.response_format ?? undefined);
  } catch (err) {
    const gwErr = err instanceof GatewayError ? err : new GatewayError(400, 'invalid_request', String(err));
    return c.json({ error: { message: gwErr.message, type: 'invalid_request_error', code: gwErr.code } }, 400);
  }

  const body: ChatCompletionRequest = {
    model: raw.model ?? undefined,
    messages: raw.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.name ? { name: m.name } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      ...(m.tool_calls && m.tool_calls.length > 0 ? { tool_calls: m.tool_calls } : {}),
      ...(m.reasoning_content ? { reasoning_content: m.reasoning_content } : {}),
    })),
    tools: raw.tools
      ? raw.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.function.name,
            description: t.function.description ?? undefined,
            parameters: t.function.parameters ?? undefined,
            strict: t.function.strict ?? undefined,
          },
        }))
      : undefined,
    tool_choice: raw.tool_choice === null ? undefined : raw.tool_choice,
    stream: raw.stream ?? false,
    stream_options: raw.stream_options ? { include_usage: raw.stream_options.include_usage ?? false } : undefined,
    reasoning_effort: raw.reasoning_effort ?? undefined,
    max_tokens: raw.max_tokens ?? undefined,
    max_completion_tokens: raw.max_completion_tokens ?? undefined,
    temperature: raw.temperature ?? undefined,
    top_p: raw.top_p ?? undefined,
    stop: raw.stop ?? undefined,
    response_format: raw.response_format ?? undefined,
    output_schema: outputSchema,
    user: raw.user ?? undefined,
  };

  if (body.tool_choice !== undefined && body.tool_choice !== 'auto' && body.tool_choice !== 'none') {
    return c.json(
      {
        error: {
          message: 'Only tool_choice "auto" and "none" are supported (forced tool_choice cannot be guaranteed)',
          type: 'invalid_request_error',
          code: 'unsupported_parameter',
        },
      },
      400,
    );
  }

  const t0 = Date.now();
  const reqId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const requestedModel = body.model?.trim() || deps.cfg.defaultModel;
  const unsupported = detectIgnoredSamplingParams(body);
  const isStreaming = body.stream === true;
  const rawIdemKey = c.req.header('idempotency-key')?.trim() || null;

  let idemClaim;
  let replayed;
  try {
    const acquired = await deps.runner.acquireIdempotency(rawIdemKey, requestedModel, body, c.req.raw.signal);
    idemClaim = acquired.claim;
    replayed = acquired.replayed;
  } catch (err) {
    const finalErr = err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err));
    return c.json(
      { error: { message: finalErr.message, type: 'api_error', code: finalErr.code } },
      finalErr.status as 400 | 401 | 403 | 429 | 500 | 501 | 502 | 503 | 504,
    );
  }
  if (replayed) {
    deps.telemetry.recordRequestFinish({
      id: reqId,
      api: 'chat',
      backend: replayed.backend,
      model: replayed.model,
      sessionMode: 'replayed',
      stream: isStreaming,
      status: 200,
      durationMs: Date.now() - t0,
      usage: replayed.usage,
      finishReason: replayed.finishReason,
    });
    applyDiagnosticHeaders(c, reqId, replayed.backend, replayed.model, 'replayed', null, unsupported, replayed.overage);
    if (!isStreaming) return c.json(buildCompletionObject(reqId, created, requestedModel, replayed));
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { role: 'assistant' }) });
      if (replayed.reasoning) {
        await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { reasoning_content: replayed.reasoning }) });
      }
      if (replayed.text) {
        await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { content: replayed.text }) });
      }
      if (replayed.toolCalls.length > 0) {
        await stream.writeSSE({
          data: buildChunk(reqId, created, requestedModel, {
            tool_calls: replayed.toolCalls.map((tc, index) => ({ index, id: tc.id, type: 'function', function: tc.function })),
          }),
        });
      }
      await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, {}, replayed.finishReason) });
      if (body.stream_options?.include_usage && replayed.usage) {
        await stream.writeSSE({
          data: JSON.stringify({
            id: reqId,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [],
            usage: replayed.usage,
          }),
        });
      }
      await stream.writeSSE({ data: '[DONE]' });
    });
  }

  let targets;
  try {
    targets = deps.runner.resolveTargets(requestedModel, body);
  } catch (err) {
    const gwErr = err instanceof GatewayError ? err : new GatewayError(400, 'invalid_model', String(err));
    idemClaim?.reject(gwErr);
    return c.json({ error: { message: gwErr.message, type: 'invalid_request_error', code: gwErr.code } }, 400);
  }

  const primaryTarget = targets[0]!;
  deps.telemetry.recordRequestStart({
    id: reqId,
    api: 'chat',
    backend: primaryTarget.backend,
    model: primaryTarget.model,
    stream: isStreaming,
  });

  if (!isStreaming) {
    try {
      const result = await deps.runner.runCollect({
        requestedModel,
        req: body,
        targets,
        idemClaim,
        clientSignal: c.req.raw.signal,
      });
      applyDiagnosticHeaders(
        c,
        reqId,
        result.backend,
        result.model,
        result.sessionMode,
        result.fallbackFrom ?? null,
        unsupported,
        result.overage,
      );
      deps.telemetry.recordRequestFinish({
        id: reqId,
        api: 'chat',
        backend: result.backend,
        model: result.model,
        sessionMode: result.sessionMode,
        stream: false,
        status: 200,
        durationMs: Date.now() - t0,
        usage: result.usage,
        finishReason: result.finishReason,
        fallbackFrom: result.fallbackFrom,
      });
      if (!process.env.LLMPIPE_TUI_MODE) {
        console.log(
          `[req] id=${reqId} api=chat backend=${result.backend} model=${result.model} mode=${result.sessionMode} finish=${result.finishReason} in=${result.usage?.prompt_tokens ?? 0} out=${result.usage?.completion_tokens ?? 0}`,
        );
      }
      return c.json(buildCompletionObject(reqId, created, requestedModel, result));
    } catch (err) {
      const finalErr = err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err));
      deps.telemetry.recordRequestFinish({
        id: reqId,
        api: 'chat',
        backend: primaryTarget.backend,
        model: primaryTarget.model,
        sessionMode: 'one-shot',
        stream: false,
        status: finalErr.status,
        durationMs: Date.now() - t0,
        error: `${finalErr.code}: ${finalErr.message}`,
      });
      return c.json(
        { error: { message: finalErr.message, type: 'api_error', code: finalErr.code } },
        finalErr.status as 400 | 401 | 403 | 429 | 500 | 501 | 502 | 503 | 504,
      );
    }
  }

  let handle;
  try {
    handle = await deps.runner.startStream({
      requestedModel,
      req: body,
      targets,
      idemClaim,
      clientSignal: c.req.raw.signal,
    });
  } catch (err) {
    const finalErr = err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err));
    deps.telemetry.recordRequestFinish({
      id: reqId,
      api: 'chat',
      backend: primaryTarget.backend,
      model: primaryTarget.model,
      sessionMode: 'one-shot',
      stream: true,
      status: finalErr.status,
      durationMs: Date.now() - t0,
      error: `${finalErr.code}: ${finalErr.message}`,
    });
    return c.json(
      { error: { message: finalErr.message, type: 'api_error', code: finalErr.code } },
      finalErr.status as 400 | 401 | 403 | 429 | 500 | 501 | 502 | 503 | 504,
    );
  }

  applyDiagnosticHeaders(
    c,
    reqId,
    handle.target.backend,
    handle.target.model,
    handle.sessionMode,
    handle.fallbackFrom,
    unsupported,
    handle.overage,
  );

  return streamSSE(c, async (stream) => {
    let text = '';
    let reasoning = '';
    let toolCalls: OpenAIToolCall[] = [];
    let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop';
    let usage: NormalizedUsage | undefined;
    let roleSent = false;

    const emitEvent = async (ev: ModelTurnEvent) => {
      if (!roleSent && (ev.type === 'text_delta' || ev.type === 'reasoning_delta' || ev.type === 'tool_calls')) {
        roleSent = true;
        await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { role: 'assistant' }) });
      }
      if (ev.type === 'text_delta') {
        text += ev.text;
        await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { content: ev.text }) });
      } else if (ev.type === 'reasoning_delta') {
        reasoning += ev.text;
        await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { reasoning_content: ev.text }) });
      } else if (ev.type === 'tool_calls') {
        toolCalls = ev.calls;
        await stream.writeSSE({
          data: buildChunk(reqId, created, requestedModel, {
            tool_calls: ev.calls.map((tc, index) => ({ index, id: tc.id, type: 'function', function: tc.function })),
          }),
        });
      } else if (ev.type === 'usage') {
        usage = ev.usage;
      } else if (ev.type === 'done') {
        finishReason = ev.finishReason;
      }
    };

    let telemetryRecorded = false;
    try {
      for (const ev of handle.firstEvents) {
        await emitEvent(ev);
      }
      while (true) {
        const next = await handle.nextEvent();
        if (!next) break;
        await emitEvent(next);
      }

      const final = await handle.finalize();
      if (final.error) {
        handle.failReplay(final.error);
        telemetryRecorded = true;
        deps.telemetry.recordRequestFinish({
          id: reqId,
          api: 'chat',
          backend: handle.target.backend,
          model: handle.target.model,
          sessionMode: final.sessionMode,
          stream: true,
          status: final.error.status,
          durationMs: Date.now() - t0,
          fallbackFrom: handle.fallbackFrom,
          error: `${final.error.code}: ${final.error.message}`,
        });
        await stream.writeSSE({
          data: JSON.stringify({ error: { message: final.error.message, code: final.error.code } }),
        });
      } else {
        const finalUsage = final.usage ?? usage;
        if (!roleSent) {
          await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, { role: 'assistant' }) });
        }
        await stream.writeSSE({ data: buildChunk(reqId, created, requestedModel, {}, finishReason) });
        if (body.stream_options?.include_usage && finalUsage) {
          await stream.writeSSE({
            data: JSON.stringify({
              id: reqId,
              object: 'chat.completion.chunk',
              created,
              model: requestedModel,
              choices: [],
              usage: finalUsage,
            }),
          });
        }
        await stream.writeSSE({ data: '[DONE]' });
        handle.completeReplay({
          backend: handle.target.backend,
          model: handle.target.model,
          sessionMode: final.sessionMode,
          text,
          reasoning,
          toolCalls,
          finishReason,
          usage: finalUsage,
          overage: final.overage,
        });
        telemetryRecorded = true;
        deps.telemetry.recordRequestFinish({
          id: reqId,
          api: 'chat',
          backend: handle.target.backend,
          model: handle.target.model,
          sessionMode: final.sessionMode,
          stream: true,
          status: 200,
          durationMs: Date.now() - t0,
          usage: finalUsage,
          finishReason,
          fallbackFrom: handle.fallbackFrom,
        });
        if (!process.env.LLMPIPE_TUI_MODE) {
          console.log(
            `[req] id=${reqId} api=chat backend=${handle.target.backend} model=${handle.target.model} mode=${final.sessionMode} stream=true finish=${finishReason} in=${finalUsage?.prompt_tokens ?? 0} out=${finalUsage?.completion_tokens ?? 0}`,
          );
        }
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      handle.failReplay(e);
      if (!telemetryRecorded) {
        telemetryRecorded = true;
        deps.telemetry.recordRequestFinish({
          id: reqId,
          api: 'chat',
          backend: handle.target.backend,
          model: handle.target.model,
          sessionMode: handle.sessionMode,
          stream: true,
          status: c.req.raw.signal.aborted ? 499 : 502,
          durationMs: Date.now() - t0,
          fallbackFrom: handle.fallbackFrom,
          error: e.message,
        });
      }
    } finally {
      handle.cleanup();
    }
  });
}
