import { randomUUID } from "node:crypto";

import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  ContentBlockParam,
  Message,
  MessageCreateParamsNonStreaming,
  MessageStreamParams,
  MessageParam,
  TextBlockParam,
  Tool as AnthropicTool,
  ToolChoice as AnthropicToolChoice,
  ToolUnion,
  ToolUseBlockParam,
  ToolResultBlockParam,
  ThinkingBlockParam,
  RedactedThinkingBlockParam,
  Usage as AnthropicUsage,
  WebFetchTool20260309,
  WebSearchTool20260209,
} from "@anthropic-ai/sdk/resources/messages/messages";
import type {
  FunctionTool,
  Response,
  ResponseCreateParamsNonStreaming,
  ResponseFunctionToolCall,
  ResponseFunctionWebSearch,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseReasoningItem,
} from "openai/resources/responses/responses";

import { env } from "../config/env";
import { logger } from "../util/logger";

import {
  AbortError,
  extractAssistantText,
  findFinalMessage,
  findFunctionCalls,
  isAbort,
  isFunctionCall,
  isMessage,
  isReasoning,
  type AgentLoopHandlers,
  type CreateResponseOptions,
  type JsonSchemaResponseFormat,
  type ManualLoopOptions,
  type ManualLoopResult,
  type PreviousResponseLoopOptions,
  type PreviousResponseLoopResult,
  type ReasoningEffort,
  type ReasoningRole,
} from "./openaiClient";

export const anthropic = new Anthropic({
  apiKey: env.ANTHROPIC_API_KEY || undefined,
});

/** Anthropic's adaptive thinking effort axis. */
type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Map the shared reasoning-effort axis to Anthropic's adaptive-thinking
 * levels. `minimal` collapses to `low` since Anthropic has no equivalent
 * rung; `none` is omitted so thinking stays on its default path.
 */
function toClaudeEffort(effort: ReasoningEffort | undefined): ClaudeEffort | undefined {
  if (!effort || effort === "none") return undefined;
  switch (effort) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    default:
      return "medium";
  }
}

const DEFAULT_RETRIES = 3;
const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
// Claude Sonnet 4.6 caps non-beta requests at 64K output tokens, and adaptive
// thinking is billed out of this same budget. We want the most headroom for
// long proofs, so pin to that ceiling rather than trimming for cost.
// const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 128_000;

// -------------------------------------------------------------------------
// Anthropic server-side web tools, enabled by `options.webSearch`.
//
// Both run on Anthropic's infrastructure inside a single Messages API call:
// the model searches / fetches, reads the results and keeps going without a
// round-trip through our agent loops. `web_fetch` only accepts URLs that
// already appeared in the conversation (user input or search results), so it
// complements search by letting the model read a full page or PDF instead of
// a snippet.
// -------------------------------------------------------------------------

const WEB_SEARCH_TOOL: WebSearchTool20260209 = {
  type: "web_search_20260209",
  name: "web_search",
};

const WEB_FETCH_TOOL: WebFetchTool20260309 = {
  type: "web_fetch_20260309",
  name: "web_fetch",
  // Fetched documents stay in context for every later turn; cap a single
  // page / PDF so one long paper cannot dominate the window.
  max_content_tokens: 50_000,
};

/**
 * The server-side tool loop stops with `pause_turn` after ~10 iterations; we
 * resend the partial assistant turn so the model can finish. Bounded so a
 * runaway search cannot loop forever inside one `createResponse` call.
 */
const MAX_PAUSE_TURN_CONTINUATIONS = 5;

// -------------------------------------------------------------------------
// previous_response_id cache.
//
// Anthropic has no server-side state, so we keep the conversation history
// in-process keyed by the synthetic response id we hand back. Each entry
// holds the FULL `MessageParam[]` up to and including the assistant turn
// that produced the id; the next call appends new (translated) input items
// before dispatching to the API.
// -------------------------------------------------------------------------

interface CachedConversation {
  messages: MessageParam[];
  /** Last time this entry was stored or recalled (drives LRU + TTL). */
  touchedAt: number;
}

const MAX_CONVERSATION_CACHE = 256;
/**
 * How long an unused chain is kept before it is swept. Callers that resend the
 * full input array each turn (main solver, full verification) never recall the
 * ids they produce, so without a TTL those would accumulate until they hit the
 * size cap; the sweep reclaims them promptly instead.
 */
const CONVERSATION_TTL_MS = 30 * 60_000;

// JavaScript `Map` preserves insertion order, so the first key is always the
// least-recently-used once we re-insert on every store/recall.
const conversationCache = new Map<string, CachedConversation>();

function sweepExpired(now: number): void {
  for (const [key, value] of conversationCache) {
    if (now - value.touchedAt > CONVERSATION_TTL_MS) {
      conversationCache.delete(key);
    }
  }
}

function rememberConversation(id: string, messages: MessageParam[]): void {
  const now = Date.now();
  sweepExpired(now);
  // Re-insert so this id moves to the most-recently-used end.
  conversationCache.delete(id);
  while (conversationCache.size >= MAX_CONVERSATION_CACHE) {
    const oldestKey = conversationCache.keys().next().value;
    if (oldestKey === undefined) break;
    conversationCache.delete(oldestKey);
  }
  conversationCache.set(id, { messages, touchedAt: now });
}

function recallConversation(id: string): MessageParam[] | undefined {
  const cached = conversationCache.get(id);
  if (!cached) return undefined;
  // LRU: mark most-recently-used and refresh its TTL window so an actively
  // chained conversation is never evicted out from under an in-flight run.
  conversationCache.delete(id);
  cached.touchedAt = Date.now();
  conversationCache.set(id, cached);
  return cached.messages;
}

/**
 * Drop a chain predecessor once it has been superseded by a newer response id.
 * The agent loops only ever recall the latest id in a chain, so the previous
 * one will never be needed again — forgetting it caps each active chain at a
 * single cached entry instead of one per turn.
 */
function forgetConversation(id: string): void {
  conversationCache.delete(id);
}

// -------------------------------------------------------------------------
// History fidelity.
//
// The loops keep the exchange as OpenAI-shaped items and send all of it again
// at each call. A thinking block is only valid after exactly what preceded it
// when the model produced it: the system prompt, the tools and every earlier
// message, block for block. Claude Fable 5.2 checks this on each request and
// answers 400 ("The block is bound to a different conversation") when a block
// comes back after anything else. The earlier models did not check.
//
// The items alone cannot give the model's turn back as it was: all the text
// of a turn is gathered in one message item placed last, citations are not
// kept, and a turn resumed after `pause_turn` was produced in two requests
// with a user nudge between them. So every item of a response also carries,
// in `__claudeTurn`, the messages that response added to the exchange as
// they went over the wire. When a loop sends its items back, the first item
// of a response puts these messages in the request and the others are
// skipped: the turn is sent exactly as it was received, whichever of its
// items the loop kept. Items without `__claudeTurn` (conversation messages
// read from the database, items of another provider) are translated one by
// one, as before.
//
// The user nudge that closes a trailing assistant turn has to stay in place
// too. It is not in the caller's items, so it is put back wherever a response
// follows an assistant turn directly, which is where it was sent.
//
// As a safety net, a request refused by that check is sent once more asking
// the API to leave out the thinking blocks it finds invalid (see
// `createResponse`). The run goes on, without that reasoning.
// -------------------------------------------------------------------------

/** What one response added to the exchange, exactly as it went over the wire. */
interface ClaudeTurn {
  /** Unique to the response, so that its items are recognised as one turn. */
  id: string;
  /** Assistant message(s), with the user nudge between two parts of a paused turn. */
  messages: MessageParam[];
}

type WithClaudeTurn = { __claudeTurn?: ClaudeTurn };

function claudeTurnOf(item: unknown): ClaudeTurn | undefined {
  const turn = (item as WithClaudeTurn | null | undefined)?.__claudeTurn;
  if (!turn || typeof turn.id !== "string" || !Array.isArray(turn.messages)) return undefined;
  return turn.messages.length > 0 ? turn : undefined;
}

// -------------------------------------------------------------------------
// Input translation: OpenAI ResponseInputItem[] → Anthropic system + messages.
// -------------------------------------------------------------------------

interface TranslatedInput {
  system: string | undefined;
  messages: MessageParam[];
}

/**
 * Group OpenAI-shaped input items into Anthropic `MessageParam` turns.
 * Developer / system messages are collected into the top-level `system`
 * prompt; assistant / user content is emitted as alternating message
 * params. The items of a response of this client are replaced by the turn
 * they carry (see "History fidelity"). Other reasoning items round-trip via
 * `thinking` blocks that preserve the Anthropic `signature` stashed on them.
 */
function translateInputItems(items: ResponseInputItem[]): TranslatedInput {
  const systemChunks: string[] = [];
  const messages: MessageParam[] = [];

  type PendingKind = "regular" | "tool_result";
  type Pending = {
    role: "user" | "assistant";
    kind: PendingKind;
    blocks: ContentBlockParam[];
  };
  let pending: Pending | null = null;

  const flush = () => {
    if (pending && pending.blocks.length > 0) {
      messages.push({ role: pending.role, content: pending.blocks });
    }
    pending = null;
  };

  const push = (
    role: "user" | "assistant",
    blocks: ContentBlockParam[],
    kind: PendingKind = "regular",
  ) => {
    if (blocks.length === 0) return;
    if (!pending || pending.role !== role || pending.kind !== kind) {
      flush();
      pending = { role, kind, blocks: [...blocks] };
    } else {
      pending.blocks.push(...blocks);
    }
  };

  const replayedTurns = new Set<string>();

  for (const raw of items) {
    const item = raw as ResponseInputItem & Record<string, unknown>;

    const turn = claudeTurnOf(item);
    if (turn) {
      if (replayedTurns.has(turn.id)) continue;
      replayedTurns.add(turn.id);
      flush();
      // A response that follows an assistant turn directly was asked for
      // with the user nudge after that turn. A turn that ends on tool calls
      // is closed by their results instead (see the sanitizer).
      const last = messages[messages.length - 1];
      if (last && last.role === "assistant" && collectToolUseIds(last).length === 0) {
        messages.push(CONTINUE_TURN_MESSAGE);
      }
      messages.push(...turn.messages);
      continue;
    }

    if (item.type === "message" || item.type === undefined) {
      const role = (item as { role?: string }).role;
      const content = (item as { content?: unknown }).content;
      if (role === "developer" || role === "system") {
        systemChunks.push(stringifyMessageContent(content));
        continue;
      }
      if (role === "assistant") {
        push("assistant", messageContentToBlocks(content, "assistant"), "regular");
        continue;
      }
      push("user", messageContentToBlocks(content, "user"), "regular");
      continue;
    }

    if (item.type === "function_call") {
      const call = item as unknown as ResponseFunctionToolCall;
      let parsedInput: unknown = {};
      try {
        parsedInput = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        parsedInput = { __raw: call.arguments };
      }
      const block: ToolUseBlockParam = {
        type: "tool_use",
        id: call.call_id,
        name: call.name,
        input: parsedInput,
      };
      push("assistant", [block], "regular");
      continue;
    }

    if (item.type === "function_call_output") {
      const callOut = item as unknown as { call_id: string; output: unknown };
      const block: ToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: callOut.call_id,
        content: toolResultContent(callOut.output),
      };
      // Keep tool_result blocks in a dedicated user message (or a dedicated
      // consecutive run of tool_result blocks), never mixed with regular
      // user text/image blocks. Anthropic requires strict adjacency between
      // assistant tool_use and the next user tool_result message.
      push("user", [block], "tool_result");
      continue;
    }

    if (item.type === "reasoning") {
      const reasoning = item as unknown as ResponseReasoningItem & {
        __claudeSignature?: string;
        __claudeRedactedData?: string;
      };
      if (reasoning.__claudeRedactedData) {
        push("assistant", [
          {
            type: "redacted_thinking",
            data: reasoning.__claudeRedactedData,
          } satisfies RedactedThinkingBlockParam,
        ], "regular");
        continue;
      }
      if (reasoning.__claudeSignature) {
        const text =
          (reasoning.content ?? [])
            .filter((c) => c.type === "reasoning_text")
            .map((c) => c.text)
            .join("") ||
          (reasoning.summary ?? [])
            .filter((s) => s.type === "summary_text")
            .map((s) => s.text)
            .join("");
        push("assistant", [
          {
            type: "thinking",
            thinking: text,
            signature: reasoning.__claudeSignature,
          } satisfies ThinkingBlockParam,
        ], "regular");
      }
      // Reasoning items without a signature originated from a different
      // provider (or were synthesized) — drop them since Anthropic rejects
      // unsigned thinking blocks.
      continue;
    }

    if (item.type === "web_search_call") {
      // Server-tool blocks (search / fetch calls and their encrypted results)
      // stashed by translateMessageToResponse. Calls without them came from
      // OpenAI's hosted tool and cannot be replayed to Anthropic.
      const blocks = (item as { __claudeBlocks?: ContentBlockParam[] }).__claudeBlocks;
      if (blocks && blocks.length > 0) {
        push("assistant", blocks, "regular");
      }
      continue;
    }

    // Other OpenAI-specific item types (computer_call, ...) are not produced
    // by this codebase, so we silently drop them.
  }

  flush();

  return {
    system: systemChunks.length > 0 ? systemChunks.join("\n\n") : undefined,
    messages,
  };
}

// -------------------------------------------------------------------------
// Defensive sanitizer.
//
// Anthropic enforces strict adjacency: every assistant `tool_use` block
// MUST be followed by a user message that begins with `tool_result` blocks
// covering each tool_use id. Any violation here causes a 400 from the
// Messages API ("messages.N: `tool_use` ids were found without
// `tool_result` blocks immediately after"). Despite our best efforts in
// the agent loops, edge cases (model emitting both tool_use and text in
// the same turn, recovered-after-restart inputs, etc.) can still produce
// orphan tool_use blocks. We patch up any orphans here by inserting
// synthetic `tool_result` blocks so the request stays valid, and log a
// warning so the surfacing issue can be investigated.
// -------------------------------------------------------------------------

function sanitizeMessagesForAnthropic(
  messages: MessageParam[],
  context: { previousResponseId?: string },
): MessageParam[] {
  const result: MessageParam[] = [];
  let repairs = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const current = messages[i];
    if (!current) continue;

    result.push(current);

    if (current.role !== "assistant") continue;
    const toolUseIds = collectToolUseIds(current);
    if (toolUseIds.length === 0) continue;

    const next = messages[i + 1];
    const nextToolResultIds =
      next && next.role === "user" ? collectToolResultIds(next) : new Set<string>();

    const missing = toolUseIds.filter((id) => !nextToolResultIds.has(id));
    if (missing.length === 0) continue;

    repairs += missing.length;
    const synthetic: ToolResultBlockParam[] = missing.map((id) => ({
      type: "tool_result",
      tool_use_id: id,
      is_error: true,
      content:
        "Tool result missing from the recorded conversation; synthesized to keep the protocol valid.",
    }));

    if (next && next.role === "user") {
      const existing = Array.isArray(next.content) ? [...next.content] : [];
      const merged: MessageParam = {
        role: "user",
        content: [...synthetic, ...existing],
      };
      result.push(merged);
      i += 1;
    } else {
      result.push({ role: "user", content: synthetic });
    }
  }

  if (repairs > 0) {
    logger.warn(
      {
        repairs,
        previousResponseId: context.previousResponseId,
        roles: result.map((m) => m.role),
      },
      "Claude client inserted synthetic tool_result blocks to satisfy Anthropic adjacency",
    );
  }

  return result;
}

function collectToolUseIds(message: MessageParam): string[] {
  if (!Array.isArray(message.content)) return [];
  const ids: string[] = [];
  for (const block of message.content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "tool_use") {
      const id = (block as { id?: string }).id;
      if (typeof id === "string" && id.length > 0) ids.push(id);
    }
  }
  return ids;
}

function collectToolResultIds(message: MessageParam): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(message.content)) return out;
  for (const block of message.content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: string }).type === "tool_result"
    ) {
      const id = (block as { tool_use_id?: string }).tool_use_id;
      if (typeof id === "string" && id.length > 0) out.add(id);
    }
  }
  return out;
}

function stringifyMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const p = part as { type?: string; text?: string };
      if (p.type === "input_text" || p.type === "output_text" || p.type === "text") {
        return p.text ?? "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function messageContentToBlocks(
  content: unknown,
  role: "user" | "assistant",
): ContentBlockParam[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content } satisfies TextBlockParam];
  }
  if (!Array.isArray(content)) return [];

  const blocks: ContentBlockParam[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as {
      type?: string;
      text?: string;
      image_url?: string;
      refusal?: string;
    };
    if (p.type === "input_text" || p.type === "output_text" || p.type === "text") {
      if (p.text) blocks.push({ type: "text", text: p.text });
      continue;
    }
    if (p.type === "refusal") {
      blocks.push({ type: "text", text: `[refusal] ${p.refusal ?? ""}` });
      continue;
    }
    if (p.type === "input_image" && role === "user" && typeof p.image_url === "string") {
      const block = imageBlockFromUrl(p.image_url);
      if (block) blocks.push(block);
      continue;
    }
  }
  return blocks;
}

function imageBlockFromUrl(url: string): ContentBlockParam | null {
  const m = /^data:([^;]+);base64,(.+)$/.exec(url);
  if (m) {
    const [, mediaType, data] = m;
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: mediaType as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
        data,
      },
    };
  }
  return {
    type: "image",
    source: { type: "url", url },
  };
}

function toolResultContent(
  output: unknown,
): ToolResultBlockParam["content"] {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const blocks: TextBlockParam[] = [];
    for (const part of output) {
      if (!part || typeof part !== "object") continue;
      const p = part as { type?: string; text?: string };
      if (p.type === "input_text" || p.type === "output_text" || p.type === "text") {
        if (p.text) blocks.push({ type: "text", text: p.text });
      }
    }
    return blocks.length > 0 ? blocks : "";
  }
  if (output == null) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

// -------------------------------------------------------------------------
// Tools translation: OpenAI FunctionTool → Anthropic Tool.
// -------------------------------------------------------------------------

function translateTools(
  tools: FunctionTool[] | undefined,
  webSearch: boolean | undefined,
): ToolUnion[] | undefined {
  const result: ToolUnion[] = (tools ?? []).map((t) => {
    const params = (t.parameters ?? {
      type: "object",
      properties: {},
    }) as AnthropicTool["input_schema"];
    const tool: AnthropicTool = {
      name: t.name,
      input_schema: params,
    };
    if (t.description) tool.description = t.description;
    return tool;
  });
  if (webSearch) {
    result.push(WEB_SEARCH_TOOL, WEB_FETCH_TOOL);
  }
  return result.length > 0 ? result : undefined;
}

function translateToolChoice(
  toolChoice: ResponseCreateParamsNonStreaming["tool_choice"] | undefined,
  parallelToolCalls: boolean | undefined,
): AnthropicToolChoice | undefined {
  const disableParallel = parallelToolCalls === false;
  if (toolChoice === undefined) {
    return disableParallel ? { type: "auto", disable_parallel_tool_use: true } : undefined;
  }
  if (toolChoice === "auto") {
    return { type: "auto", ...(disableParallel ? { disable_parallel_tool_use: true } : {}) };
  }
  if (toolChoice === "required") {
    return { type: "any", ...(disableParallel ? { disable_parallel_tool_use: true } : {}) };
  }
  if (toolChoice === "none") {
    return { type: "none" };
  }
  if (typeof toolChoice === "object" && toolChoice && (toolChoice as { type?: string }).type === "function") {
    const name = (toolChoice as { name?: string }).name;
    if (name) {
      return { type: "tool", name, ...(disableParallel ? { disable_parallel_tool_use: true } : {}) };
    }
  }
  return disableParallel ? { type: "auto", disable_parallel_tool_use: true } : undefined;
}

// -------------------------------------------------------------------------
// Response translation: Anthropic Message → OpenAI Response shape.
// -------------------------------------------------------------------------

type ClaudeWebSearchCall = ResponseFunctionWebSearch & {
  __claudeBlocks?: ContentBlockParam[];
};

/**
 * Server-tool blocks (`server_tool_use` plus every `*_tool_result` block the
 * web tools emit — including the code-execution blocks web search uses for
 * dynamic result filtering) are executed by Anthropic, not by our handlers.
 */
function isServerToolBlock(block: ContentBlock): boolean {
  return block.type === "server_tool_use" || block.type.endsWith("_tool_result");
}

/**
 * Wrap a contiguous run of server-tool blocks in an OpenAI `web_search_call`
 * item. The raw blocks ride along in `__claudeBlocks` so callers that re-feed
 * `web_search_call` items (side-talk, Reference Seeker) replay them verbatim:
 * Anthropic needs them to keep thinking signatures and citations valid.
 */
function toWebSearchCall(blocks: ContentBlock[], index: number): ClaudeWebSearchCall {
  const call = blocks.find(
    (b): b is Extract<ContentBlock, { type: "server_tool_use" }> =>
      b.type === "server_tool_use" && (b.name === "web_search" || b.name === "web_fetch"),
  );
  const input = (call?.input ?? {}) as { query?: unknown; url?: unknown };
  const action: ResponseFunctionWebSearch["action"] =
    call?.name === "web_fetch"
      ? { type: "open_page", url: typeof input.url === "string" ? input.url : null }
      : { type: "search", query: typeof input.query === "string" ? input.query : "" };
  return {
    id: call?.id ?? `claude_server_tool_${index}`,
    type: "web_search_call",
    status: "completed",
    action,
    __claudeBlocks: blocks as ContentBlockParam[],
  };
}

function translateMessageToResponse(message: Message, turn?: ClaudeTurn): Response {
  const output: ResponseOutputItem[] = [];
  const textParts: { type: "output_text"; text: string; annotations: [] }[] = [];
  let serverBlocks: ContentBlock[] = [];

  const flushServerBlocks = () => {
    if (serverBlocks.length === 0) return;
    output.push(toWebSearchCall(serverBlocks, output.length) as ResponseOutputItem);
    serverBlocks = [];
  };

  for (const block of message.content as ContentBlock[]) {
    if (isServerToolBlock(block)) {
      serverBlocks.push(block);
      continue;
    }
    flushServerBlocks();
    switch (block.type) {
      case "thinking": {
        const item: ResponseReasoningItem & { __claudeSignature?: string } = {
          id: `claude_thinking_${output.length}`,
          type: "reasoning",
          summary: block.thinking
            ? [{ type: "summary_text", text: block.thinking }]
            : [],
          content: block.thinking
            ? [{ type: "reasoning_text", text: block.thinking }]
            : [],
        };
        item.__claudeSignature = block.signature;
        output.push(item);
        break;
      }
      case "redacted_thinking": {
        const item: ResponseReasoningItem & { __claudeRedactedData?: string } = {
          id: `claude_redacted_${output.length}`,
          type: "reasoning",
          summary: [],
          content: [],
        };
        item.__claudeRedactedData = block.data;
        output.push(item);
        break;
      }
      case "text": {
        textParts.push({ type: "output_text", text: block.text, annotations: [] });
        break;
      }
      case "tool_use": {
        const call: ResponseFunctionToolCall = {
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
          id: block.id,
        };
        output.push(call as ResponseOutputItem);
        break;
      }
      default:
        // Other block types (container uploads, ...) are not produced by
        // the tools this codebase enables. Drop silently.
        break;
    }
  }
  flushServerBlocks();

  if (textParts.length > 0) {
    const msg: ResponseOutputMessage = {
      id: `claude_message_${message.id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: textParts,
    };
    output.push(msg);
  }

  // Each item can give the whole turn back (see "History fidelity").
  if (turn) {
    for (const item of output) {
      (item as WithClaudeTurn).__claudeTurn = turn;
    }
  }

  const aggregateText = textParts.map((p) => p.text).join("");

  // Map Anthropic usage into the OpenAI Responses `usage` shape so the shared
  // cost-tracking path in `llmClient.createResponse` works regardless of
  // provider. Anthropic reports cache reads separately and has no reasoning
  // token counter, and its `input_tokens` excludes cached reads, so fold the
  // cache-read count back in to mirror OpenAI's "cached is a subset of input".
  const u = message.usage;
  const cachedInput = u?.cache_read_input_tokens ?? 0;
  const inputTokens = (u?.input_tokens ?? 0) + cachedInput;
  const outputTokens = u?.output_tokens ?? 0;

  return {
    id: message.id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    output,
    output_text: aggregateText,
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: null,
    model: message.model,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    usage: {
      input_tokens: inputTokens,
      input_tokens_details: { cached_tokens: cachedInput },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: inputTokens + outputTokens,
    },
  } as unknown as Response;
}

// -------------------------------------------------------------------------
// createResponse – Claude implementation.
// -------------------------------------------------------------------------

export async function createResponse(options: CreateResponseOptions): Promise<Response> {
  const input = options.input;
  const newItems: ResponseInputItem[] = Array.isArray(input)
    ? input
    : [{ type: "message", role: "user", content: input } as ResponseInputItem];

  const prior =
    options.previousResponseId !== undefined
      ? recallConversation(options.previousResponseId)
      : undefined;
  if (options.previousResponseId !== undefined && !prior) {
    throw new Error(
      `claudeClient: unknown previousResponseId '${options.previousResponseId}'. ` +
        "The Anthropic provider keeps conversation state in-process; the cache may have been evicted.",
    );
  }

  const translatedNew = translateInputItems(newItems);
  const rawMessages: MessageParam[] = prior
    ? [...prior, ...translatedNew.messages]
    : translatedNew.messages;
  const messages = ensureEndsWithUserTurn(
    sanitizeMessagesForAnthropic(rawMessages, {
      ...(options.previousResponseId !== undefined
        ? { previousResponseId: options.previousResponseId }
        : {}),
    }),
    options.model,
  );
  const system = mergeSystem(
    options.instructions,
    translatedNew.system,
  );

  const claudeEffort = toClaudeEffort(
    (options.reasoning?.effort ?? undefined) as ReasoningEffort | undefined,
  );
  const tools = translateTools(options.tools, options.webSearch);
  // The web tools filter results via programmatic tool calling, which the API
  // refuses to combine with `disable_parallel_tool_use`. Every caller's loop
  // already dispatches all function calls of a turn, so dropping it is safe.
  const toolChoice = translateToolChoice(
    options.toolChoice,
    options.webSearch ? undefined : options.parallelToolCalls,
  );

  const body: MessageCreateParamsNonStreaming = {
    model: options.model,
    max_tokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    messages,
    ...(system ? { system } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    thinking: { type: "adaptive" },
    ...(options.responseFormat || claudeEffort
      ? {
          output_config: {
            ...(claudeEffort ? { effort: claudeEffort } : {}),
            ...(options.responseFormat
              ? { format: { type: "json_schema", schema: options.responseFormat.schema } }
              : {}),
          },
        }
      : {}),
    ...(options.promptCacheKey ? { metadata: { user_id: options.promptCacheKey } } : {}),
  };

  // A loop whose history failed the check on thinking blocks keeps asking
  // for the invalid ones to be left out: they stay in its history.
  const loopKey = Array.isArray(options.input) ? options.input : undefined;
  let dropInvalidThinking = loopKey !== undefined && loopsDroppingThinking.has(loopKey);
  const send = async (request: MessageCreateParamsNonStreaming): Promise<Message> => {
    if (!dropInvalidThinking) {
      try {
        return await sendMessage(request, options.signal);
      } catch (err) {
        if (!isThinkingPrefixMismatch(err)) throw err;
        dropInvalidThinking = true;
        if (loopKey) loopsDroppingThinking.add(loopKey);
        logger.error(
          { model: options.model, error: (err as { message?: string }).message },
          "Anthropic refused thinking blocks sent back after a changed history; " +
            "retrying with the invalid blocks left out (this loop continues without that reasoning)",
        );
      }
    }
    const reply = await sendMessage(request, options.signal, true);
    const dropped = (
      (reply as { input_transformations?: { type?: string; path?: string; reason?: string }[] | null })
        .input_transformations ?? []
    ).filter((t) => t.type === "thinking_dropped");
    if (dropped.length > 0) {
      logger.warn(
        {
          model: options.model,
          dropped: dropped.length,
          first: dropped.slice(0, 5).map((t) => `${t.path} (${t.reason})`),
        },
        "Anthropic left out thinking blocks that were no longer valid",
      );
    }
    return reply;
  };

  // What this response adds to the exchange, as it goes over the wire: the
  // assistant turn, in several parts when it was paused, each resumed after
  // a user nudge.
  const turnMessages: MessageParam[] = [];
  const addToTurn = (part: Message): void => {
    if (part.content.length === 0) return;
    if (turnMessages.length > 0) turnMessages.push(CONTINUE_TURN_MESSAGE);
    turnMessages.push({ role: "assistant", content: part.content as ContentBlockParam[] });
  };

  let message = await send(body);
  addToTurn(message);
  for (
    let continuation = 0;
    message.stop_reason === "pause_turn" && continuation < MAX_PAUSE_TURN_CONTINUATIONS;
    continuation += 1
  ) {
    // Recent models reject a trailing assistant message (no prefill), even
    // one that only holds the paused server-tool blocks, so the partial turn
    // is followed by an explicit user nudge.
    const next = await send({
      ...body,
      messages:
        turnMessages.length > 0
          ? [...messages, ...turnMessages, CONTINUE_TURN_MESSAGE]
          : messages,
      ...(message.container?.id ? { container: message.container.id } : {}),
    });
    addToTurn(next);
    message = mergePausedTurn(message, next);
  }
  if (message.stop_reason === "pause_turn") {
    logger.warn(
      { model: options.model, continuations: MAX_PAUSE_TURN_CONTINUATIONS },
      "Anthropic turn still paused after the continuation budget; returning partial turn",
    );
  }
  if ((message.stop_reason as string | null) === "refusal") {
    logger.warn(
      {
        model: options.model,
        stopDetails: (message as { stop_details?: unknown }).stop_details ?? null,
      },
      "Anthropic declined to answer (stop_reason 'refusal'); the turn may be empty",
    );
  }

  const response = translateMessageToResponse(
    message,
    turnMessages.length > 0 ? { id: randomUUID(), messages: turnMessages } : undefined,
  );
  rememberConversation(response.id, [...messages, ...turnMessages]);
  // The predecessor in this chain (if any) is now superseded and will
  // never be recalled again — drop it so the chain stays at one entry.
  if (options.previousResponseId !== undefined) {
    forgetConversation(options.previousResponseId);
  }
  return response;
}

const CONTINUE_TURN_MESSAGE: MessageParam = {
  role: "user",
  content: [{ type: "text", text: "Continue." }],
};

/**
 * Recent Claude models reject requests whose last message is an assistant
 * turn ("does not support assistant message prefill"). Nothing in this
 * codebase relies on prefill, so a trailing assistant turn (e.g. a loop that
 * re-calls after a response with neither tool calls nor a final message) is
 * closed with a user nudge instead of failing the whole run.
 */
function ensureEndsWithUserTurn(messages: MessageParam[], model: string): MessageParam[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return messages;
  logger.warn(
    {
      model,
      lastBlocks: Array.isArray(last.content) ? last.content.map((b) => b.type) : ["text"],
    },
    "Claude client appended a user nudge after a trailing assistant turn",
  );
  return [...messages, CONTINUE_TURN_MESSAGE];
}

/**
 * Fold a `pause_turn` continuation into the paused message, for the items
 * handed to the caller: the continuation only carries the blocks generated
 * after the pause, and each request is billed separately, so contents are
 * concatenated and usage summed. The history keeps the two parts apart.
 */
function mergePausedTurn(paused: Message, next: Message): Message {
  const sum = (a: number | null | undefined, b: number | null | undefined) =>
    (a ?? 0) + (b ?? 0);
  const p = paused.usage;
  const n = next.usage;
  const usage: AnthropicUsage = {
    ...n,
    input_tokens: sum(p?.input_tokens, n?.input_tokens),
    output_tokens: sum(p?.output_tokens, n?.output_tokens),
    cache_read_input_tokens: sum(p?.cache_read_input_tokens, n?.cache_read_input_tokens),
    cache_creation_input_tokens: sum(
      p?.cache_creation_input_tokens,
      n?.cache_creation_input_tokens,
    ),
    server_tool_use: {
      web_search_requests: sum(
        p?.server_tool_use?.web_search_requests,
        n?.server_tool_use?.web_search_requests,
      ),
      web_fetch_requests: sum(
        p?.server_tool_use?.web_fetch_requests,
        n?.server_tool_use?.web_fetch_requests,
      ),
    },
  };
  return { ...next, content: [...paused.content, ...next.content], usage };
}

/**
 * Beta that lets a request say what to do with thinking blocks that fail the
 * check described under "History fidelity".
 */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** The one part of that 400 error's message that is meant to be matched. */
const THINKING_PREFIX_MISMATCH = "The block is bound to a different conversation";

/** Input arrays of the loops that have to keep asking for invalid thinking blocks to be left out. */
const loopsDroppingThinking = new WeakSet<object>();

function isThinkingPrefixMismatch(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { status, message } = err as { status?: number; message?: unknown };
  return status === 400 && String(message ?? "").includes(THINKING_PREFIX_MISMATCH);
}

/**
 * Single Messages API call with retry on transient failures. With
 * `dropInvalidThinking`, the API leaves out the thinking blocks that fail its
 * check instead of refusing the request.
 */
async function sendMessage(
  body: MessageCreateParamsNonStreaming,
  signal: AbortSignal | undefined,
  dropInvalidThinking = false,
): Promise<Message> {
  // `block_binding` is not in the types of the installed SDK.
  const request = (
    dropInvalidThinking
      ? {
          ...body,
          thinking: {
            type: "adaptive",
            block_binding: { prefix_mismatch_behavior: "drop_block" },
          },
        }
      : body
  ) as MessageStreamParams;
  const requestOptions =
    signal || dropInvalidThinking
      ? {
          ...(signal ? { signal } : {}),
          ...(dropInvalidThinking ? { headers: { "anthropic-beta": THINKING_BINDING_BETA } } : {}),
        }
      : undefined;

  let attempt = 0;
  let lastError: unknown;
  while (attempt < DEFAULT_RETRIES) {
    attempt += 1;
    if (signal?.aborted) {
      throw new AbortError("Aborted before Anthropic Messages API call");
    }
    try {
      // Anthropic enforces streaming for large max_tokens requests. Use the
      // SDK stream helper and collect the final message to keep our existing
      // non-streaming call contract.
      const stream = anthropic.messages.stream(request, requestOptions);
      return (await stream.finalMessage()) as Message;
    } catch (err) {
      lastError = err;
      if (isAbort(err)) throw err;
      const status = (err as { status?: number }).status;
      const isRetryable = status !== undefined && RETRYABLE_STATUSES.has(status);
      if (!isRetryable || attempt >= DEFAULT_RETRIES) {
        throw err;
      }
      const delayMs = 250 * Math.pow(2, attempt - 1);
      logger.warn(
        { attempt, status, delayMs },
        "Anthropic Messages API call failed, retrying",
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastError;
}

function mergeSystem(
  instructions: string | undefined,
  systemFromInput: string | undefined,
): string | undefined {
  const chunks: string[] = [];
  if (instructions) chunks.push(instructions);
  if (systemFromInput) chunks.push(systemFromInput);
  return chunks.length > 0 ? chunks.join("\n\n") : undefined;
}

// -------------------------------------------------------------------------
// Generic agent loops — identical control flow to openaiClient, with the
// only difference being that createResponse is the Claude-backed one above.
// -------------------------------------------------------------------------

export async function runManualAgentLoop(
  options: ManualLoopOptions,
): Promise<ManualLoopResult> {
  const { handlers, maxTurns, input: initialInput, ...createOptions } = options;
  const input: ResponseInputItem[] = [...initialInput];
  const responses: Response[] = [];

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const response = await createResponse({ ...createOptions, input });
    responses.push(response);
    if (handlers.onTurn) {
      await handlers.onTurn(response);
    }

    for (const item of response.output) {
      if (
        item.type === "reasoning" ||
        item.type === "function_call" ||
        item.type === "message" ||
        item.type === "web_search_call"
      ) {
        input.push(item as ResponseInputItem);
      }
    }

    const calls = findFunctionCalls(response);
    if (calls.length === 0) {
      return { finalMessage: findFinalMessage(response), responses, finalInput: input };
    }

    for (const call of calls) {
      const output = await handlers.onToolCall(call);
      input.push({
        type: "function_call_output",
        call_id: call.call_id,
        output,
      });
    }
  }

  throw new Error(`Agent loop exceeded ${maxTurns} turns without producing a final message`);
}

export async function runPreviousResponseLoop(
  options: PreviousResponseLoopOptions,
): Promise<PreviousResponseLoopResult> {
  const { handlers, maxTurns, initialInput, ...createOptions } = options;

  let nextInput: string | ResponseInputItem[] = initialInput;
  let previousResponseId: string | undefined;
  const responses: Response[] = [];

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const response = await createResponse({
      ...createOptions,
      input: nextInput,
      ...(previousResponseId ? { previousResponseId } : {}),
      store: createOptions.store ?? true,
    });
    responses.push(response);
    if (handlers.onTurn) {
      await handlers.onTurn(response);
    }
    previousResponseId = response.id;

    const calls = findFunctionCalls(response);
    if (calls.length === 0) {
      return {
        finalMessage: findFinalMessage(response),
        responses,
        finalResponseId: response.id,
      };
    }

    const followUp: ResponseInputItem[] = [];
    for (const call of calls) {
      const output = await handlers.onToolCall(call);
      followUp.push({
        type: "function_call_output",
        call_id: call.call_id,
        output,
      });
    }
    nextInput = followUp;
  }

  throw new Error(
    `Sub-agent loop exceeded ${maxTurns} turns without producing a final message`,
  );
}

// Re-export the openai-side helpers so callers can import everything from a
// single module if they pick the Claude provider.
export {
  AbortError,
  extractAssistantText,
  findFinalMessage,
  findFunctionCalls,
  isAbort,
  isFunctionCall,
  isMessage,
  isReasoning,
};
export type {
  AgentLoopHandlers,
  CreateResponseOptions,
  JsonSchemaResponseFormat,
  ManualLoopOptions,
  ManualLoopResult,
  PreviousResponseLoopOptions,
  PreviousResponseLoopResult,
  ReasoningEffort,
  ReasoningRole,
};
