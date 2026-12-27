import crypto from 'node:crypto';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { NativeLedger } from '../ledger.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import type { TurnRunner } from '../runtime/turnRunner.js';
import {
  GatewayError,
  type ChatCompletionRequest,
  type ModelTurnEvent,
  type ModelTurnResult,
  type NormalizedUsage,
  type OpenAIMessage,
  type OpenAIToolCall,
  type OpenAIToolDefinition,
} from '../types.js';

export interface ResponsesHandlerDeps {
  cfg: AppConfig;
  ledger: NativeLedger;
  runner: TurnRunner;
  telemetry: TelemetryHub;
}

const ResponsesRequestSchema = z.object({
  model: z.string().nullish(),
  input: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
  instructions: z.string().nullish(),
  previous_response_id: z.string().nullish(),
  conversation: z.unknown().optional(),
  background: z.boolean().nullish(),
  store: z.boolean().nullish(),
  tools: z.array(z.record(z.string(), z.unknown())).nullish(),
  tool_choice: z.unknown().optional(),
  stream: z.boolean().nullish(),
  reasoning: z.object({ effort: z.string().nullish(), summary: z.string().nullish() }).nullish(),
  text: z.object({ format: z.record(z.string(), z.unknown()).nullish() }).nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  user: z.string().nullish(),
});

function convertResponsesTools(rawTools: Array<Record<string, unknown>> | null | undefined): OpenAIToolDefinition[] | undefined {
  if (rawTools === undefined || rawTools === null) return undefined;
  if (rawTools.length === 0) return [];
  const out: OpenAIToolDefinition[] = [];
  for (const t of rawTools) {
    const type = String(t.type || '');
    if (type !== 'function') {
      throw new GatewayError(
        400,
        'unsupported_tool_type',
        `Hosted/built-in Responses tool type "${type}" is not supported in Mode A; only type="function" is supported`,
      );
    }
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!name) throw new GatewayError(400, 'invalid_tool', 'Function tool must have a non-empty name');
    out.push({
      type: 'function',
      function: {
        name,
        description: typeof t.description === 'string' ? t.description : undefined,
        parameters:
          t.parameters && typeof t.parameters === 'object'
            ? (t.parameters as Record<string, unknown>)
            : { type: 'object', properties: {} },
        strict: typeof t.strict === 'boolean' ? t.strict : undefined,
      },
    });
  }
  return out;
}

function convertInputContent(content: unknown): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: Array<Record<string, unknown>> = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') {
      throw new GatewayError(400, 'invalid_input_part', 'Content part must be an object');
    }
    const p = raw as Record<string, unknown>;
    const type = String(p.type || '');
    if ((type === 'input_text' || type === 'output_text' || type === 'text') && typeof p.text === 'string') {
      parts.push({ type: 'text', text: p.text });
    } else if (type === 'input_image') {
      if (typeof p.image_url === 'string' && p.image_url.trim()) {
        parts.push({ type: 'image_url', image_url: { url: p.image_url } });
      } else {
        throw new GatewayError(
          400,
          'unsupported_input_part',
          'input_image requires an inline image_url (file_id references are not supported)',
        );
      }
    } else if (type === 'image_url') {
      parts.push(p);
    } else if (type === 'input_file') {
      if (typeof p.file_data === 'string' && p.file_data.trim()) {
        parts.push({ type: 'file', file: { file_data: p.file_data, ...(typeof p.filename === 'string' ? { filename: p.filename } : {}) } });
      } else {
        throw new GatewayError(
          400,
          'unsupported_input_part',
          'input_file requires inline base64 file_data (file_id / file_url references are not supported)',
        );
      }
    } else if (type === 'file') {
      parts.push(p);
    } else {
      throw new GatewayError(
        400,
        'unsupported_input_part',
        `Unsupported Responses input content part type "${type}"`,
      );
    }
  }
  if (parts.length === 1 && parts[0]?.type === 'text' && typeof parts[0].text === 'string') {
    return parts[0].text;
  }
  return parts;
}

/**
 * Convert Responses API `input` items ONLY (without prepending top-level `instructions`).
 * Validates `call_id` (P2-5) and rejects `item_reference` and unsupported parts (P1-8).
 */
export function convertResponsesInputItems(input: string | Array<Record<string, unknown>>): OpenAIMessage[] {
  const msgs: OpenAIMessage[] = [];
  if (typeof input === 'string') {
    msgs.push({ role: 'user', content: input });
    return msgs;
  }

  for (const item of input) {
    const type = typeof item.type === 'string' ? item.type : 'message';
    if (type === 'item_reference') {
      throw new GatewayError(
        400,
        'unsupported_item',
        'item_reference is not supported; pass previous_response_id or explicit input items',
      );
    }
    if (type === 'function_call') {
      const callId = typeof item.call_id === 'string' ? item.call_id.trim() : '';
      if (!callId) {
        throw new GatewayError(400, 'invalid_item', 'function_call item requires a non-empty call_id');
      }
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name) {
        throw new GatewayError(400, 'invalid_item', 'function_call item requires a non-empty name');
      }
      const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
      const prev = msgs[msgs.length - 1];
      if (prev && prev.role === 'assistant' && prev.tool_calls) {
        prev.tool_calls.push({ id: callId, type: 'function', function: { name, arguments: args } });
      } else {
        msgs.push({
          role: 'assistant',
          content: null,
          tool_calls: [{ id: callId, type: 'function', function: { name, arguments: args } }],
        });
      }
      continue;
    }
    if (type === 'function_call_output') {
      const callId = typeof item.call_id === 'string' ? item.call_id.trim() : '';
      if (!callId) {
        throw new GatewayError(400, 'invalid_item', 'function_call_output item requires a non-empty call_id');
      }
      if (Array.isArray(item.output)) {
        const hasNonText = item.output.some(
          (p) => !p || typeof p !== 'object' || ((p as { type?: string }).type !== 'input_text' && (p as { type?: string }).type !== 'text'),
        );
        if (hasNonText) {
          throw new GatewayError(
            400,
            'unsupported_input_part',
            'Non-text content inside function_call_output is not supported in Mode A',
          );
        }
        const text = item.output.map((p) => String((p as { text?: string }).text ?? '')).join('\n');
        msgs.push({ role: 'tool', tool_call_id: callId, content: text });
      } else {
        const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        msgs.push({ role: 'tool', tool_call_id: callId, content: output });
      }
      continue;
    }
    if (type === 'reasoning') {
      continue;
    }
    const roleRaw = String(item.role || 'user');
    const role: OpenAIMessage['role'] =
      roleRaw === 'system' || roleRaw === 'developer' || roleRaw === 'assistant' || roleRaw === 'tool'
        ? roleRaw
        : 'user';
    msgs.push({ role, content: convertInputContent(item.content) });
  }

  return msgs;
}

/**
 * Convert Responses API `input` + optional `instructions` into canonical `OpenAIMessage[]`.
 */
export function convertResponsesInputToMessages(
  input: string | Array<Record<string, unknown>>,
  instructions: string | null | undefined,
): OpenAIMessage[] {
  const items = convertResponsesInputItems(input);
  if (instructions && instructions.trim()) {
    return [{ role: 'system', content: instructions }, ...items];
  }
  return items;
}

function toResponsesUsage(u: NormalizedUsage | undefined): Record<string, unknown> | undefined {
  if (!u) return undefined;
  return {
    input_tokens: u.prompt_tokens,
    output_tokens: u.completion_tokens,
    total_tokens: u.total_tokens,
    input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? 0 },
  };
}

function buildResponsesObject(
  responseId: string,
  createdAt: number,
  model: string,
  res: ModelTurnResult,
  previousResponseId?: string | null,
  explicitOutput?: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const isIncomplete = res.finishReason === 'length';
  const itemStatus = isIncomplete ? 'incomplete' : 'completed';

  let output: Array<Record<string, unknown>>;
  if (explicitOutput) {
    output = explicitOutput;
  } else {
    output = [];
    if (res.reasoning) {
      output.push({
        id: `rs_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: res.reasoning }],
      });
    }
    if (res.text || res.toolCalls.length === 0) {
      output.push({
        id: `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
        type: 'message',
        role: 'assistant',
        status: itemStatus,
        content: [{ type: 'output_text', text: res.text, annotations: [] }],
      });
    }
    for (const tc of res.toolCalls) {
      output.push({
        id: `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
        type: 'function_call',
        call_id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
        status: 'completed',
      });
    }
  }

  return {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status: isIncomplete ? 'incomplete' : 'completed',
    ...(isIncomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    model,
    ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
    output,
    output_text: res.text,
    ...(res.usage ? { usage: toResponsesUsage(res.usage) } : {}),
  };
}

function appendAssistantResult(messages: OpenAIMessage[], res: ModelTurnResult): OpenAIMessage[] {
  const assistant: OpenAIMessage = {
    role: 'assistant',
    content: res.toolCalls.length > 0 && !res.text ? null : res.text,
    ...(res.toolCalls.length > 0 ? { tool_calls: res.toolCalls } : {}),
  };
  return [...messages, assistant];
}

function detectIgnoredResponsesParams(raw: z.infer<typeof ResponsesRequestSchema>): string[] {
  const out: string[] = [];
  if (raw.temperature !== undefined && raw.temperature !== null) out.push('temperature');
  if (raw.top_p !== undefined && raw.top_p !== null) out.push('top_p');
  if (raw.max_output_tokens !== undefined && raw.max_output_tokens !== null) out.push('max_output_tokens');
  return out;
}

/**
 * Emit a complete spec-compliant SSE sequence for a materialized/replayed response (P1-1).
 */
async function writeCompletedResponseSse(
  writeSSE: (msg: { event: string; data: string }) => Promise<void>,
  responseId: string,
  createdAt: number,
  requestedModel: string,
  res: ModelTurnResult,
  previousResponseId?: string | null,
): Promise<void> {
  let seq = 0;
  let outputIndex = 0;
  const outputItems: Array<Record<string, unknown>> = [];
  const isIncomplete = res.finishReason === 'length';
  const msgStatus = isIncomplete ? 'incomplete' : 'completed';

  const emit = async (event: string, payload: Record<string, unknown>) => {
    await writeSSE({ event, data: JSON.stringify({ type: event, sequence_number: seq++, ...payload }) });
  };

  const baseResponse = {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status: 'in_progress',
    model: requestedModel,
    ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
    output: [],
  };

  await emit('response.created', { response: baseResponse });
  await emit('response.in_progress', { response: baseResponse });

  if (res.reasoning) {
    const rsId = `rs_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const idx = outputIndex++;
    await emit('response.output_item.added', {
      output_index: idx,
      item: { id: rsId, type: 'reasoning', status: 'in_progress', summary: [] },
    });
    await emit('response.reasoning_summary_part.added', {
      item_id: rsId,
      output_index: idx,
      summary_index: 0,
      part: { type: 'summary_text', text: '' },
    });
    await emit('response.reasoning_summary_text.delta', {
      item_id: rsId,
      output_index: idx,
      summary_index: 0,
      delta: res.reasoning,
    });
    await emit('response.reasoning_summary_text.done', {
      item_id: rsId,
      output_index: idx,
      summary_index: 0,
      text: res.reasoning,
    });
    await emit('response.reasoning_summary_part.done', {
      item_id: rsId,
      output_index: idx,
      summary_index: 0,
      part: { type: 'summary_text', text: res.reasoning },
    });
    const doneRs = { id: rsId, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: res.reasoning }] };
    outputItems.push(doneRs);
    await emit('response.output_item.done', { output_index: idx, item: doneRs });
  }

  if (res.text) {
    const msgId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const idx = outputIndex++;
    await emit('response.output_item.added', {
      output_index: idx,
      item: { id: msgId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    });
    await emit('response.content_part.added', {
      item_id: msgId,
      output_index: idx,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    await emit('response.output_text.delta', {
      item_id: msgId,
      output_index: idx,
      content_index: 0,
      delta: res.text,
    });
    await emit('response.output_text.done', {
      item_id: msgId,
      output_index: idx,
      content_index: 0,
      text: res.text,
    });
    await emit('response.content_part.done', {
      item_id: msgId,
      output_index: idx,
      content_index: 0,
      part: { type: 'output_text', text: res.text, annotations: [] },
    });
    const doneMsg = {
      id: msgId,
      type: 'message',
      role: 'assistant',
      status: msgStatus,
      content: [{ type: 'output_text', text: res.text, annotations: [] }],
    };
    outputItems.push(doneMsg);
    await emit('response.output_item.done', { output_index: idx, item: doneMsg });
  }

  for (const tc of res.toolCalls) {
    const fcId = `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const idx = outputIndex++;
    await emit('response.output_item.added', {
      output_index: idx,
      item: { id: fcId, type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: '', status: 'in_progress' },
    });
    await emit('response.function_call_arguments.delta', {
      item_id: fcId,
      output_index: idx,
      delta: tc.function.arguments,
    });
    await emit('response.function_call_arguments.done', {
      item_id: fcId,
      output_index: idx,
      arguments: tc.function.arguments,
    });
    const doneFc = {
      id: fcId,
      type: 'function_call',
      call_id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments,
      status: 'completed',
    };
    outputItems.push(doneFc);
    await emit('response.output_item.done', { output_index: idx, item: doneFc });
  }

  const finalObj = buildResponsesObject(responseId, createdAt, requestedModel, res, previousResponseId, outputItems);
  await emit(isIncomplete ? 'response.incomplete' : 'response.completed', { response: finalObj });
}

/**
 * `POST /v1/responses` — OpenAI Responses API over shared `TurnRunner`.
 * Supports `previous_response_id` (clean separate `instructions` storage so systemHash never drifts),
 * native function calls (`call_id` separated from item `id`), Codex `outputSchema`, PDF/image inputs,
 * and spec-compliant SSE with matching item IDs & monotonic `sequence_number`.
 */
export async function handleResponses(c: Context, deps: ResponsesHandlerDeps): Promise<Response> {
  let rawJson: unknown;
  try {
    rawJson = await c.req.json();
  } catch {
    return c.json(
      { error: { message: 'Invalid JSON request body', type: 'invalid_request_error', code: 'invalid_json' } },
      400,
    );
  }

  const parsed = ResponsesRequestSchema.safeParse(rawJson);
  if (!parsed.success) {
    return c.json(
      {
        error: {
          message: `Invalid Responses payload: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}`,
          type: 'invalid_request_error',
          code: 'invalid_request',
        },
      },
      400,
    );
  }
  const raw = parsed.data;

  // P2-2: Reject stateful unsupported fields explicitly
  if (raw.conversation !== undefined && raw.conversation !== null) {
    return c.json(
      {
        error: {
          message: 'conversation is not supported; use previous_response_id instead',
          type: 'invalid_request_error',
          code: 'unsupported_parameter',
        },
      },
      400,
    );
  }
  if (raw.background === true) {
    return c.json(
      {
        error: {
          message: 'background=true is not supported on /v1/responses (use Mode B agent_start for background agent runs)',
          type: 'invalid_request_error',
          code: 'unsupported_parameter',
        },
      },
      400,
    );
  }

  // Validate text.format
  let outputSchema: Record<string, unknown> | undefined;
  const fmt = raw.text?.format;
  if (fmt && fmt.type && fmt.type !== 'text') {
    if (fmt.type === 'json_schema' && fmt.schema && typeof fmt.schema === 'object') {
      outputSchema = fmt.schema as Record<string, unknown>;
    } else {
      return c.json(
        {
          error: {
            message: `text.format "${String(fmt.type)}" is not supported (use json_schema with schema on codex/* or text)`,
            type: 'invalid_request_error',
            code: 'unsupported_parameter',
          },
        },
        400,
      );
    }
  }

  let parsedTools: OpenAIToolDefinition[] | undefined;
  let deltaMessages: OpenAIMessage[];
  try {
    parsedTools = convertResponsesTools(raw.tools);
    deltaMessages = convertResponsesInputItems(raw.input);
  } catch (err) {
    const gwErr = err instanceof GatewayError ? err : new GatewayError(400, 'invalid_request', String(err));
    return c.json({ error: { message: gwErr.message, type: 'invalid_request_error', code: gwErr.code } }, 400);
  }

  // P0-1 + P1-5 + P2-1: Reconstruct prior conversation cleanly without accumulating `instructions`.
  // `StoredResponseRecord.messages` NEVER stores top-level `instructions`; we apply `effectiveInstructions`
  // once at the front so `systemHash` stays identical when clients resend `instructions` on every turn
  // or omit it on continuation turns.
  let priorMessages: OpenAIMessage[] = [];
  let effectiveInstructions: string | undefined =
    typeof raw.instructions === 'string' && raw.instructions.trim() ? raw.instructions : undefined;
  let effectiveTools: OpenAIToolDefinition[] | undefined =
    parsedTools && parsedTools.length > 0 ? parsedTools : undefined;
  let stickyTarget: { backend: 'codex' | 'claude' | 'agy'; model: string } | null = null;
  const explicitModel = raw.model?.trim() || '';

  if (raw.previous_response_id) {
    const prev = deps.ledger.getResponse(raw.previous_response_id);
    if (!prev) {
      return c.json(
        {
          error: {
            message: `Unknown or expired previous_response_id: ${raw.previous_response_id}`,
            type: 'invalid_request_error',
            code: 'previous_response_not_found',
          },
        },
        400,
      );
    }
    priorMessages = prev.messages;
    // P0-1: Replace instructions if caller provided a new string (even "" to clear); inherit only when omitted
    if (raw.instructions === undefined || raw.instructions === null) {
      effectiveInstructions = prev.instructions;
    } else {
      effectiveInstructions = raw.instructions.trim() ? raw.instructions : undefined;
    }
    // P2-1: Only inherit prev.tools when `raw.tools` is omitted/null; `tools: []` explicitly clears tools!
    if (raw.tools === undefined || raw.tools === null) {
      effectiveTools = prev.tools && prev.tools.length > 0 ? prev.tools : undefined;
    }
    // P1-5: Only pin stickyTarget if caller omitted model OR requested the same model as previous turn
    if (!explicitModel || explicitModel === prev.requestedModel) {
      stickyTarget = { backend: prev.backend, model: prev.model };
    }
  }

  if (raw.tool_choice !== undefined && raw.tool_choice !== null && raw.tool_choice !== 'auto' && raw.tool_choice !== 'none') {
    return c.json(
      {
        error: {
          message: 'Only tool_choice "auto" and "none" are supported',
          type: 'invalid_request_error',
          code: 'unsupported_parameter',
        },
      },
      400,
    );
  }

  const conversationWithoutInstructions = [...priorMessages, ...deltaMessages];
  const combinedMessages: OpenAIMessage[] = effectiveInstructions
    ? [{ role: 'system', content: effectiveInstructions }, ...conversationWithoutInstructions]
    : conversationWithoutInstructions;

  const t0 = Date.now();
  const responseId = `resp_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const requestedModel = explicitModel || deps.cfg.defaultModel;
  const isStreaming = raw.stream === true;
  const shouldStore = raw.store !== false;
  const unsupportedParams = detectIgnoredResponsesParams(raw);

  const canonicalReq: ChatCompletionRequest = {
    model: requestedModel,
    messages: combinedMessages,
    tools: effectiveTools,
    tool_choice: raw.tool_choice === null ? undefined : raw.tool_choice,
    stream: isStreaming,
    reasoning_effort: raw.reasoning?.effort ?? undefined,
    temperature: raw.temperature ?? undefined,
    top_p: raw.top_p ?? undefined,
    max_tokens: raw.max_output_tokens ?? undefined,
    output_schema: outputSchema,
    user: raw.user ?? undefined,
  };

  const applyHeaders = (
    backend: string,
    model: string,
    sessionMode: string,
    fallbackFrom?: string | null,
    overage?: boolean,
  ) => {
    c.header('x-llmpipe-request-id', responseId);
    c.header('x-llmpipe-backend', backend);
    c.header('x-llmpipe-model', model);
    c.header('x-llmpipe-session-mode', sessionMode);
    if (fallbackFrom) c.header('x-llmpipe-fallback-from', fallbackFrom);
    if (unsupportedParams.length > 0) c.header('x-llmpipe-unsupported-params', unsupportedParams.join(','));
    if (overage) c.header('x-llmpipe-overage', 'true');
  };

  const rawIdemKey = c.req.header('idempotency-key')?.trim() || null;
  let idemClaim;
  let replayed;
  try {
    const acquired = await deps.runner.acquireIdempotency(rawIdemKey, requestedModel, canonicalReq, c.req.raw.signal);
    idemClaim = acquired.claim;
    replayed = acquired.replayed;
  } catch (err) {
    const finalErr = err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err));
    return c.json(
      { error: { message: finalErr.message, type: 'api_error', code: finalErr.code } },
      finalErr.status as 400 | 401 | 403 | 429 | 500 | 501 | 502 | 503 | 504,
    );
  }

  // P1-1: Save replayed response under `responseId` (so previous_response_id works!) and emit full SSE lifecycle
  if (replayed) {
    if (shouldStore) {
      deps.ledger.saveResponse({
        responseId,
        requestedModel,
        backend: replayed.backend,
        model: replayed.model,
        instructions: effectiveInstructions,
        messages: appendAssistantResult(conversationWithoutInstructions, replayed),
        tools: effectiveTools,
        createdAt: Date.now(),
      });
    }
    deps.telemetry.recordRequestFinish({
      id: responseId,
      api: 'responses',
      backend: replayed.backend,
      model: replayed.model,
      sessionMode: 'replayed',
      stream: isStreaming,
      status: 200,
      durationMs: Date.now() - t0,
      usage: replayed.usage,
      finishReason: replayed.finishReason,
    });
    applyHeaders(replayed.backend, replayed.model, 'replayed', null, replayed.overage);
    if (!isStreaming) {
      return c.json(buildResponsesObject(responseId, createdAt, requestedModel, replayed, raw.previous_response_id));
    }
    return streamSSE(c, async (stream) => {
      await writeCompletedResponseSse(
        (m) => stream.writeSSE(m),
        responseId,
        createdAt,
        requestedModel,
        replayed,
        raw.previous_response_id,
      );
    });
  }

  let targets;
  try {
    targets = deps.runner.resolveTargets(requestedModel, canonicalReq, stickyTarget);
  } catch (err) {
    const gwErr = err instanceof GatewayError ? err : new GatewayError(400, 'invalid_model', String(err));
    idemClaim?.reject(gwErr);
    return c.json({ error: { message: gwErr.message, type: 'invalid_request_error', code: gwErr.code } }, 400);
  }

  const primaryTarget = targets[0]!;
  deps.telemetry.recordRequestStart({
    id: responseId,
    api: 'responses',
    backend: primaryTarget.backend,
    model: primaryTarget.model,
    stream: isStreaming,
  });

  // Non-streaming Responses API
  if (!isStreaming) {
    try {
      const result = await deps.runner.runCollect({
        requestedModel,
        req: canonicalReq,
        targets,
        idemClaim,
        clientSignal: c.req.raw.signal,
      });
      if (shouldStore) {
        deps.ledger.saveResponse({
          responseId,
          requestedModel,
          backend: result.backend,
          model: result.model,
          instructions: effectiveInstructions,
          messages: appendAssistantResult(conversationWithoutInstructions, result),
          tools: effectiveTools,
          createdAt: Date.now(),
        });
      }
      applyHeaders(result.backend, result.model, result.sessionMode, result.fallbackFrom, result.overage);
      deps.telemetry.recordRequestFinish({
        id: responseId,
        api: 'responses',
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
          `[req] id=${responseId} api=responses backend=${result.backend} model=${result.model} mode=${result.sessionMode} finish=${result.finishReason} in=${result.usage?.prompt_tokens ?? 0} out=${result.usage?.completion_tokens ?? 0}`,
        );
      }
      return c.json(buildResponsesObject(responseId, createdAt, requestedModel, result, raw.previous_response_id));
    } catch (err) {
      const finalErr = err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err));
      deps.telemetry.recordRequestFinish({
        id: responseId,
        api: 'responses',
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

  // Streaming Responses API (spec-compliant event lifecycle + matching item IDs + monotonic sequence_number)
  let handle;
  try {
    handle = await deps.runner.startStream({
      requestedModel,
      req: canonicalReq,
      targets,
      idemClaim,
      clientSignal: c.req.raw.signal,
    });
  } catch (err) {
    const finalErr = err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err));
    deps.telemetry.recordRequestFinish({
      id: responseId,
      api: 'responses',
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

  applyHeaders(handle.target.backend, handle.target.model, handle.sessionMode, handle.fallbackFrom, handle.overage);

  return streamSSE(c, async (stream) => {
    let seq = 0;
    let outputIndex = 0;
    const outputItems: Array<Record<string, unknown>> = [];
    let text = '';
    let reasoning = '';
    let toolCalls: OpenAIToolCall[] = [];
    let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop';
    let usage: NormalizedUsage | undefined;

    let msgItemId: string | null = null;
    let msgOutputIndex = -1;
    let reasoningItemId: string | null = null;
    let reasoningOutputIndex = -1;

    const writeEvent = async (event: string, payload: Record<string, unknown>) => {
      await stream.writeSSE({
        event,
        data: JSON.stringify({ type: event, sequence_number: seq++, ...payload }),
      });
    };

    const baseResponse = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status: 'in_progress',
      model: requestedModel,
      ...(raw.previous_response_id ? { previous_response_id: raw.previous_response_id } : {}),
      output: [],
    };

    const emitEvent = async (ev: ModelTurnEvent) => {
      if (ev.type === 'reasoning_delta') {
        if (!reasoningItemId) {
          reasoningItemId = `rs_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
          reasoningOutputIndex = outputIndex++;
          const placeholder = { id: reasoningItemId, type: 'reasoning', status: 'in_progress', summary: [] };
          outputItems[reasoningOutputIndex] = placeholder;
          await writeEvent('response.output_item.added', {
            output_index: reasoningOutputIndex,
            item: placeholder,
          });
          await writeEvent('response.reasoning_summary_part.added', {
            item_id: reasoningItemId,
            output_index: reasoningOutputIndex,
            summary_index: 0,
            part: { type: 'summary_text', text: '' },
          });
        }
        reasoning += ev.text;
        await writeEvent('response.reasoning_summary_text.delta', {
          item_id: reasoningItemId,
          output_index: reasoningOutputIndex,
          summary_index: 0,
          delta: ev.text,
        });
      } else if (ev.type === 'text_delta') {
        if (!msgItemId) {
          msgItemId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
          msgOutputIndex = outputIndex++;
          const placeholder = { id: msgItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
          outputItems[msgOutputIndex] = placeholder;
          await writeEvent('response.output_item.added', {
            output_index: msgOutputIndex,
            item: placeholder,
          });
          await writeEvent('response.content_part.added', {
            item_id: msgItemId,
            output_index: msgOutputIndex,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
        text += ev.text;
        await writeEvent('response.output_text.delta', {
          item_id: msgItemId,
          output_index: msgOutputIndex,
          content_index: 0,
          delta: ev.text,
        });
      } else if (ev.type === 'tool_calls') {
        toolCalls = ev.calls;
        for (const tc of ev.calls) {
          const fcItemId = `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
          const idx = outputIndex++;
          await writeEvent('response.output_item.added', {
            output_index: idx,
            item: {
              id: fcItemId,
              type: 'function_call',
              call_id: tc.id,
              name: tc.function.name,
              arguments: '',
              status: 'in_progress',
            },
          });
          await writeEvent('response.function_call_arguments.delta', {
            item_id: fcItemId,
            output_index: idx,
            delta: tc.function.arguments,
          });
          await writeEvent('response.function_call_arguments.done', {
            item_id: fcItemId,
            output_index: idx,
            arguments: tc.function.arguments,
          });
          const doneFc = {
            id: fcItemId,
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            status: 'completed',
          };
          outputItems[idx] = doneFc;
          await writeEvent('response.output_item.done', { output_index: idx, item: doneFc });
        }
      } else if (ev.type === 'usage') {
        usage = ev.usage;
      } else if (ev.type === 'done') {
        finishReason = ev.finishReason;
      }
    };

    let telemetryRecorded = false;
    try {
      await writeEvent('response.created', { response: baseResponse });
      await writeEvent('response.in_progress', { response: baseResponse });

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
          id: responseId,
          api: 'responses',
          backend: handle.target.backend,
          model: handle.target.model,
          sessionMode: final.sessionMode,
          stream: true,
          status: final.error.status,
          durationMs: Date.now() - t0,
          fallbackFrom: handle.fallbackFrom,
          error: `${final.error.code}: ${final.error.message}`,
        });
        await writeEvent('response.failed', {
          response: {
            ...baseResponse,
            status: 'failed',
            error: { code: final.error.code, message: final.error.message },
          },
        });
        return;
      }

      const finalUsage = final.usage ?? usage;
      const result: ModelTurnResult = {
        backend: handle.target.backend,
        model: handle.target.model,
        sessionMode: final.sessionMode,
        text,
        reasoning,
        toolCalls,
        finishReason,
        usage: finalUsage,
        overage: final.overage,
      };
      const isIncomplete = result.finishReason === 'length';

      if (reasoningItemId) {
        await writeEvent('response.reasoning_summary_text.done', {
          item_id: reasoningItemId,
          output_index: reasoningOutputIndex,
          summary_index: 0,
          text: reasoning,
        });
        await writeEvent('response.reasoning_summary_part.done', {
          item_id: reasoningItemId,
          output_index: reasoningOutputIndex,
          summary_index: 0,
          part: { type: 'summary_text', text: reasoning },
        });
        const doneRs = {
          id: reasoningItemId,
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: reasoning }],
        };
        outputItems[reasoningOutputIndex] = doneRs;
        await writeEvent('response.output_item.done', { output_index: reasoningOutputIndex, item: doneRs });
      }
      if (msgItemId) {
        await writeEvent('response.output_text.done', {
          item_id: msgItemId,
          output_index: msgOutputIndex,
          content_index: 0,
          text,
        });
        await writeEvent('response.content_part.done', {
          item_id: msgItemId,
          output_index: msgOutputIndex,
          content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        });
        const doneMsg = {
          id: msgItemId,
          type: 'message',
          role: 'assistant',
          status: isIncomplete ? 'incomplete' : 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        };
        outputItems[msgOutputIndex] = doneMsg;
        await writeEvent('response.output_item.done', { output_index: msgOutputIndex, item: doneMsg });
      }

      if (shouldStore) {
        deps.ledger.saveResponse({
          responseId,
          requestedModel,
          backend: result.backend,
          model: result.model,
          instructions: effectiveInstructions,
          messages: appendAssistantResult(conversationWithoutInstructions, result),
          tools: effectiveTools,
          createdAt: Date.now(),
        });
      }

      // P1-7: Pass exact streamed `outputItems` (identical IDs, exact output_index order, no phantom empty msg!)
      const completedObj = buildResponsesObject(
        responseId,
        createdAt,
        requestedModel,
        result,
        raw.previous_response_id,
        outputItems,
      );
      await writeEvent(isIncomplete ? 'response.incomplete' : 'response.completed', { response: completedObj });
      handle.completeReplay(result);
      telemetryRecorded = true;
      deps.telemetry.recordRequestFinish({
        id: responseId,
        api: 'responses',
        backend: result.backend,
        model: result.model,
        sessionMode: result.sessionMode,
        stream: true,
        status: 200,
        durationMs: Date.now() - t0,
        usage: finalUsage,
        finishReason: result.finishReason,
        fallbackFrom: handle.fallbackFrom,
      });
      if (!process.env.LLMPIPE_TUI_MODE) {
        console.log(
          `[req] id=${responseId} api=responses backend=${result.backend} model=${result.model} mode=${result.sessionMode} stream=true finish=${result.finishReason} in=${finalUsage?.prompt_tokens ?? 0} out=${finalUsage?.completion_tokens ?? 0}`,
        );
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      handle.failReplay(e);
      if (!telemetryRecorded) {
        telemetryRecorded = true;
        deps.telemetry.recordRequestFinish({
          id: responseId,
          api: 'responses',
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
