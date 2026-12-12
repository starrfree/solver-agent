import type {
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";

import { env } from "../config/env";
import { DocumentAccess, ReasoningSpeed } from "../db/types";
import { runPython, RunnerArtifact, RunnerInputFile } from "../python/runner";
import { TimeoutError } from "../util/errors";
import { logger } from "../util/logger";
import {
  createResponse,
  effortFor,
  extractAssistantText,
  findFinalMessage,
  findFunctionCalls,
  isMissingPreviousResponseError,
  providerFor,
} from "./llmClient";
import type { ReasoningRole } from "./openaiClient";
import { SYMBOLIC_AGENT_PROMPT } from "./systemPrompts";
import { computationSubAgentResultSchema, computationSubAgentTools } from "./toolSchemas";

export interface ComputationResult {
  status: "success" | "timeout" | "error";
  result: string;
  summary: string;
  code: string;
  error: string | null;
  /** Aggregated stdout from the runner. */
  stdout: string;
  /** Aggregated stderr from the runner. */
  stderr: string;
  /** Files captured from the sandbox. */
  artifacts: RunnerArtifact[];
  /** Wall-clock duration of the last successful Python run, when applicable. */
  durationMs?: number;
  /** OpenAI response IDs the sub-agent produced. */
  openaiResponseIds: string[];
  /**
   * What the sub-agent was given from the attached documents. Only the
   * Document Reader sets it; saved on the ledger entry.
   */
  documentAccesses?: DocumentAccess[];
  /** More fields for the `details` of the ledger entry (the Reader's findings). */
  extraDetails?: Record<string, unknown>;
}

/**
 * Attached files placed in the sandbox for a computation (see
 * `documents/inputFiles.ts`).
 */
export interface ComputationInputs {
  files: RunnerInputFile[];
  /** Paragraph added to the task: the file names and how to open them. */
  note: string;
}

interface RunPythonArgs {
  code: string;
  purpose: string;
}

interface RunSymbolicAgentInput {
  task: string;
  /** Concatenated ledger context (entries this computation depends on). */
  context?: string;
  /** Reasoning speed inherited from the parent solver run. */
  reasoningSpeed: ReasoningSpeed;
  /** Optional abort signal forwarded from the orchestrator. */
  signal?: AbortSignal;
  /** Attached files the code may load. */
  inputs?: ComputationInputs;
}

const SYMBOLIC_OUTPUT_FORMAT = computationSubAgentResultSchema;

export async function runSymbolicAgent(
  input: RunSymbolicAgentInput,
): Promise<ComputationResult> {
  return runComputationSubAgent({
    instructions: SYMBOLIC_AGENT_PROMPT,
    promptCacheKey: "symbolic-agent",
    task: input.task,
    context: input.context,
    reasoningSpeed: input.reasoningSpeed,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.inputs ? { inputs: input.inputs } : {}),
  });
}

interface RunComputationSubAgentOptions {
  instructions: string;
  promptCacheKey: string;
  task: string;
  context?: string;
  reasoningSpeed: ReasoningSpeed;
  signal?: AbortSignal;
  /** Attached files placed in the sandbox of every run_python call. */
  inputs?: ComputationInputs;
  /**
   * Override for the per-run_python wall-clock cap. When omitted the runner
   * falls back to env.PYTHON_TIMEOUT_MS (halved in 'fast' mode). The numerical
   * sub-agent passes a larger budget so heavy C++ search has room to finish.
   */
  pythonTimeoutMs?: number;
  /**
   * LLM reasoning role used to resolve model / effort for this sub-agent.
   * Defaults to "computation" (shared by symbolic + numerical); the CY Analyst
   * passes "cy_analyst" so it can be tuned / cost-tracked independently.
   */
  reasoningRole?: ReasoningRole;
}

export async function runComputationSubAgent(
  options: RunComputationSubAgentOptions,
): Promise<ComputationResult> {
  const taskMessage = options.context
    ? `Task:\n${options.task}\n\nContext (ledger entries this depends on):\n${options.context}`
    : `Task:\n${options.task}`;
  const initialMessage = options.inputs
    ? `${taskMessage}\n\n${options.inputs.note}`
    : taskMessage;

  const reasoningRole: ReasoningRole = options.reasoningRole ?? "computation";

  // OpenAI keeps chained turns server-side via previous_response_id; the
  // Claude / HuggingFace / Gemini back-ends only emulate that with an
  // evictable in-process cache (and re-send the full history anyway), so for
  // them we carry the input array ourselves (manual state).
  const useServerState = providerFor(options.reasoningSpeed, reasoningRole) === "openai";

  const inputItems: ResponseInputItem[] = [
    { type: "message", role: "user", content: initialMessage } as ResponseInputItem,
  ];
  let nextInput: string | ResponseInputItem[] = initialMessage;
  let previousResponseId: string | undefined;
  const openaiResponseIds: string[] = [];
  let restarts = 0;
  let turn = 0;

  const aggregate: AggregateState = {
    runs: [],
    artifacts: [],
    lastAttemptedCode: "",
    timeouts: 0,
  };

  while (turn < env.SUB_AGENT_MAX_TURNS) {
    turn += 1;
    if (options.signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    let response;
    try {
      response = await createResponse({
        reasoningSpeed: options.reasoningSpeed,
        reasoningRole,
        instructions: options.instructions,
        input: useServerState ? nextInput : inputItems,
        tools: computationSubAgentTools,
        reasoning: {
          effort: effortFor(options.reasoningSpeed, reasoningRole),
          summary: "auto",
        },
        responseFormat: SYMBOLIC_OUTPUT_FORMAT,
        ...(useServerState && previousResponseId ? { previousResponseId } : {}),
        store: true,
        promptCacheKey: options.promptCacheKey,
        parallelToolCalls: false,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      // Safety net: a broken previous_response_id chain (expired, evicted, or
      // lost across a restart) is recoverable because the task is stateless —
      // restart once from the initial input instead of failing the tool call.
      if (
        useServerState &&
        previousResponseId !== undefined &&
        restarts < 1 &&
        isMissingPreviousResponseError(err)
      ) {
        restarts += 1;
        turn = 0;
        previousResponseId = undefined;
        nextInput = initialMessage;
        logger.warn(
          { task: options.task, err },
          "Computation sub-agent lost its previous response; restarting from the initial input",
        );
        continue;
      }
      throw err;
    }
    openaiResponseIds.push(response.id);
    previousResponseId = response.id;

    if (!useServerState) {
      for (const item of response.output) {
        if (
          item.type === "reasoning" ||
          item.type === "function_call" ||
          item.type === "message"
        ) {
          inputItems.push(item as ResponseInputItem);
        }
      }
    }

    const calls = findFunctionCalls(response);
    if (calls.length === 0) {
      const final = findFinalMessage(response);
      const parsed = parseStructuredOutput(final ? extractAssistantText(final) : "");
      const run = selectReportedRun(aggregate.runs, parsed.code);
      return {
        status: parsed.status,
        result: parsed.result,
        summary: parsed.summary,
        code: run?.code ?? (parsed.code || aggregate.lastAttemptedCode),
        error: parsed.error,
        stdout: run?.stdout ?? "",
        stderr: run?.stderr ?? "",
        artifacts: aggregate.artifacts,
        ...(run ? { durationMs: run.durationMs } : {}),
        openaiResponseIds,
      };
    }

    const followUp: ResponseInputItem[] = [];
    for (const call of calls) {
      const out = await dispatchSubAgentTool(
        call,
        aggregate,
        options.reasoningSpeed,
        options.pythonTimeoutMs,
        options.inputs?.files,
      );
      followUp.push(toFunctionCallOutput(call.call_id, out));
    }
    if (useServerState) {
      nextInput = followUp;
    } else {
      inputItems.push(...followUp);
    }
  }

  logger.warn(
    { task: options.task },
    "Computation sub-agent exhausted max turns without producing a verdict",
  );

  const lastRun = aggregate.runs[aggregate.runs.length - 1];
  return {
    status: "error",
    result: "",
    summary: "Sub-agent exhausted its turn budget.",
    code: lastRun?.code ?? aggregate.lastAttemptedCode,
    error: `Sub-agent exceeded ${env.SUB_AGENT_MAX_TURNS} turns without producing a final answer.`,
    stdout: lastRun?.stdout ?? "",
    stderr: lastRun?.stderr ?? "",
    artifacts: aggregate.artifacts,
    openaiResponseIds,
  };
}

/** One run_python call that ran to completion (did not time out). */
export interface ExecutedRun {
  code: string;
  stdout: string;
  stderr: string;
  durationMs: number;
}

interface AggregateState {
  runs: ExecutedRun[];
  /**
   * Files from every successful run, merged by name. Each run_python call
   * executes in a fresh sandbox directory, so a file is only reported if we
   * keep it here — a later sanity-check run must not discard an earlier plot.
   */
  artifacts: RunnerArtifact[];
  /** Code of the most recent run_python call, including one that timed out. */
  lastAttemptedCode: string;
  timeouts: number;
}

/**
 * Pick the run whose stdout / stderr should be shown next to the code: the
 * latest run of the script the model reported in its structured output, or
 * the latest run overall when that script never ran verbatim. Code and output
 * therefore always come from the same execution. Exported so the selection is
 * unit-testable.
 */
export function selectReportedRun(
  runs: ExecutedRun[],
  reportedCode: string,
): ExecutedRun | undefined {
  const target = normalizeCode(reportedCode);
  if (target) {
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i];
      if (run && normalizeCode(run.code) === target) return run;
    }
  }
  return runs[runs.length - 1];
}

function normalizeCode(code: string): string {
  return code
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/**
 * A later file with the same name replaces the earlier one. Exported so the
 * merge is unit-testable.
 */
export function mergeArtifacts(
  existing: RunnerArtifact[],
  incoming: RunnerArtifact[],
): RunnerArtifact[] {
  const incomingNames = new Set(incoming.map((a) => a.name));
  return [...existing.filter((a) => !incomingNames.has(a.name)), ...incoming];
}

async function dispatchSubAgentTool(
  call: ResponseFunctionToolCall,
  state: AggregateState,
  reasoningSpeed: ReasoningSpeed,
  pythonTimeoutMs?: number,
  inputFiles?: RunnerInputFile[],
): Promise<string> {
  if (call.name !== "run_python") {
    return JSON.stringify({
      ok: false,
      error: `Unknown tool '${call.name}'. The only available tool is run_python.`,
    });
  }

  let args: RunPythonArgs;
  try {
    args = JSON.parse(call.arguments) as RunPythonArgs;
  } catch (err) {
    return JSON.stringify({
      ok: false,
      error: `Invalid JSON in tool arguments: ${(err as Error).message}`,
    });
  }
  if (!args.code) {
    return JSON.stringify({ ok: false, error: "Field 'code' is required." });
  }

  state.lastAttemptedCode = args.code;
  try {
    const baseTimeoutMs = pythonTimeoutMs ?? env.PYTHON_TIMEOUT_MS;
    const timeoutMs =
      reasoningSpeed === "fast"
        ? Math.max(1, Math.floor(baseTimeoutMs / 2))
        : Math.max(1, Math.floor(baseTimeoutMs));
    const r = await runPython({
      code: args.code,
      timeoutMs,
      ...(inputFiles && inputFiles.length > 0 ? { inputFiles } : {}),
    });
    state.runs.push({
      code: args.code,
      stdout: r.stdout,
      stderr: r.stderr,
      durationMs: r.durationMs,
    });
    if (r.exitCode === 0) {
      state.artifacts = mergeArtifacts(state.artifacts, r.artifacts);
    }
    return JSON.stringify({
      ok: true,
      exitCode: r.exitCode,
      stdout: truncate(r.stdout, 16_000),
      stderr: truncate(r.stderr, 16_000),
      durationMs: r.durationMs,
      artifacts: r.artifacts.map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        skipped: a.skipped ?? false,
      })),
    });
  } catch (err) {
    if (err instanceof TimeoutError) {
      state.timeouts += 1;
      const exhausted = state.timeouts >= env.PYTHON_MAX_TIMEOUTS;
      return JSON.stringify({
        ok: false,
        error: "timeout",
        timeoutMs: err.timeoutMs,
        timeoutsSoFar: state.timeouts,
        exhausted,
        hint: exhausted
          ? "Timeout budget exhausted. Return status 'timeout' in your final structured output."
          : "Decompose the computation into smaller sub-tasks and try again with a different approach.",
      });
    }
    return JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function toFunctionCallOutput(call_id: string, output: string) {
  return {
    type: "function_call_output" as const,
    call_id,
    output,
  };
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}

interface ParsedComputationOutput {
  status: ComputationResult["status"];
  result: string;
  summary: string;
  code: string;
  error: string | null;
}

function parseStructuredOutput(text: string): ParsedComputationOutput {
  if (!text.trim()) {
    return {
      status: "error",
      result: "",
      summary: "Sub-agent returned an empty message.",
      code: "",
      error: "empty_response",
    };
  }
  try {
    const obj = JSON.parse(text) as Partial<ParsedComputationOutput>;
    return {
      status:
        obj.status === "success" || obj.status === "timeout" || obj.status === "error"
          ? obj.status
          : "error",
      result: typeof obj.result === "string" ? obj.result : "",
      summary: typeof obj.summary === "string" ? obj.summary : "",
      code: typeof obj.code === "string" ? obj.code : "",
      error: typeof obj.error === "string" ? obj.error : null,
    };
  } catch (err) {
    return {
      status: "error",
      result: "",
      summary: "Sub-agent produced unparsable structured output.",
      code: "",
      error: `parse_error: ${(err as Error).message}`,
    };
  }
}
