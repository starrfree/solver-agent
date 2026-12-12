import { isAbort } from "../agents/openaiClient";
import { runStepVerificationAgent } from "../agents/stepVerificationAgent";
import { expandDocumentReads } from "../documents/access";
import { eventBus, trackAgentActivity } from "../events/eventBus";
import { ledgerRepo } from "../repositories/ledgerRepo";
import { logger } from "../util/logger";
import {
  documentTraceArtifacts,
  newDocumentTrace,
  recordUnfinishedDocumentAccesses,
} from "./documentTools";
import { ToolContext, ToolHandler } from "./types";

interface VerifyStepArgs {
  entryId: string;
  focus: string;
}

export const verifyStepHandler: ToolHandler = async (
  ctx: ToolContext,
  call,
) => {
  let args: VerifyStepArgs;
  try {
    args = JSON.parse(call.arguments) as VerifyStepArgs;
  } catch (err) {
    return JSON.stringify({ ok: false, error: `Invalid JSON: ${(err as Error).message}` });
  }
  if (!args.entryId) {
    return JSON.stringify({ ok: false, error: "Field 'entryId' is required." });
  }

  // Everything the verifier is given from the attached documents is collected
  // here and saved with its verdict.
  const trace = newDocumentTrace("step_verification");
  try {
    const target = await ledgerRepo.findEntry(args.entryId);
    if (!target || target.ledgerId !== ctx.ledger._id) {
      return JSON.stringify({
        ok: false,
        error: `Entry ${args.entryId} not found in this ledger.`,
      });
    }
    const dependencies =
      target.dependsOn.length > 0
        ? await ledgerRepo.findEntries(ctx.ledger._id, target.dependsOn)
        : [];
    // The pages behind the 'document_read' entries involved are handed to the
    // verifier as text. They are counted among what it was given.
    const documentTexts = await expandDocumentReads(ctx.conversation._id, [
      target,
      ...dependencies,
    ]);
    for (const entry of [target, ...dependencies]) {
      if (!documentTexts.has(entry._id)) continue;
      for (const access of entry.artifacts?.documentAccesses ?? []) {
        if (access.kind === "text") trace.accesses.push({ ...access, agent: trace.agent });
      }
    }

    const verdict = await trackAgentActivity(
      {
        ledgerId: ctx.ledger._id,
        conversationId: ctx.conversation._id,
        tool: "step_verification",
      },
      () =>
        runStepVerificationAgent(
          {
            target,
            dependencies,
            focus: args.focus ?? "",
            documentTexts,
          },
          { ...ctx, documentTrace: trace },
        ),
    );

    const verificationEntry = await ledgerRepo.appendEntry({
      ledgerId: ctx.ledger._id,
      type: "verification",
      status: verdict.verdict === "accepted" ? "accepted" : "rejected",
      dependsOn: [target._id, ...target.dependsOn],
      content: {
        summary: `Step verification of ${target._id}: ${verdict.verdict}`,
        verdict: verdict.verdict,
        justification: verdict.justification,
        details: {
          targetEntryId: target._id,
          method: verdict.method,
          counterExample: verdict.counterExample,
          focus: args.focus,
        },
      },
      tool: "step_verification",
      artifacts: {
        openaiResponseIds: verdict.openaiResponseIds,
        ...documentTraceArtifacts(trace),
      },
      reasoningSpeed: ctx.reasoningSpeed,
    });
    trace.accesses.length = 0;
    eventBus.emit({
      type: "ledger.entry.added",
      ledgerId: ctx.ledger._id,
      conversationId: ctx.conversation._id,
      entry: verificationEntry,
    });

    if (verdict.verdict === "rejected" && target.status === "accepted") {
      const updated = await ledgerRepo.setEntryStatus(target._id, "rejected");
      eventBus.emit({
        type: "ledger.entry.updated",
        ledgerId: ctx.ledger._id,
        conversationId: ctx.conversation._id,
        entry: updated,
      });
    }

    return JSON.stringify({
      ok: true,
      verdict: verdict.verdict,
      verificationEntryId: verificationEntry._id,
      justification: verdict.justification,
      method: verdict.method,
      counterExample: verdict.counterExample,
    });
  } catch (err) {
    // No 'verification' entry was written (or the failure came after it, in
    // which case the trace is already empty): record what was read.
    await recordUnfinishedDocumentAccesses(
      ctx,
      trace.agent,
      trace.accesses,
      "a step verification",
    );
    if (isAbort(err)) throw err;
    logger.error({ err }, "verify_step failed");
    return JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
