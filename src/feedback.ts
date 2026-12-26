import { MCP_OPS } from "./args.js";
import {
  asEnvelope, batchErrorUnknown, extractRawPayload, invokeTool, isInputValidationErrorText, type ExecutionOutput,
} from "./execution.js";
import type { McpInvoker } from "./mcp.js";

export interface Feedback {
  type: string;
  title: string;
  body: string;
  tool?: string;
  request_id?: string;
}

function unknownFeedback(error: unknown): ExecutionOutput {
  return {
    exitCode: 2,
    data: { error, next_step: "Retry with exactly the same content on the same UTC day. It does not count twice." },
  };
}

export async function executeFeedback(invoker: McpInvoker, { feedback, apply }: { feedback: Feedback; apply: boolean }): Promise<ExecutionOutput> {
  if (!apply) {
    return {
      exitCode: 0,
      data: {
        preview: true, feedback,
        notes: [
          "This goes to the APM team. Do not include keys, seed phrases, tokens or whole conversations.",
          "Limit of 5 submissions per account per UTC day.",
        ],
        next_step: "Show this exact preview to the user. Only after they agree, repeat the command with --apply.",
      },
    };
  }

  // Feedback's 429 lasts until midnight UTC. Never wait and replay it automatically.
  let invoked;
  try {
    invoked = await invokeTool(invoker, MCP_OPS.feedback, { body: { ...feedback, confirmed: true } });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return batchErrorUnknown(err) ? unknownFeedback(error) : { exitCode: 1, data: { error } };
  }
  if (invoked.missingScope) return invoked.missingScope;
  const result = invoked.result!;
  const payload = extractRawPayload(result);
  const envelope = asEnvelope(payload);
  if (result.isError && typeof payload === "string" && isInputValidationErrorText(payload)) {
    return { exitCode: 1, data: { error: payload } };
  }
  if (envelope && envelope.status >= 400 && envelope.status < 500) return { exitCode: 1, data: payload };
  if (envelope?.status === 200 && !result.isError) {
    const data = (envelope.response as { data?: { reference: string; status: string; reply_via: string } })?.data;
    if (data?.reference && data.status && data.reply_via) {
      const { reference, status, reply_via } = data;
      return { exitCode: 0, data: { reference, status, reply_via } };
    }
  }
  return unknownFeedback(payload);
}
