import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../src/args.js";
import { executeFeedback } from "../src/feedback.js";
import { PreSendError } from "../src/mcp.js";
import refused from "./fixtures/recorded-feedback-400.json" with { type: "json" };
import invalid from "./fixtures/recorded-feedback-invalid-args.json" with { type: "json" };

const feedback = { type: "bug", title: "Task issue", body: "Details\n", tool: "listStrategyTasks", request_id: "req_test" };
const apply = (callTool: ReturnType<typeof vi.fn>) => executeFeedback({ listTools: vi.fn(), callTool }, { feedback, apply: true });

describe("feedback", () => {
  it.each(["-", "@report", feedback.body])("previews %s verbatim without signing in or sending", async source => {
    const cmd = await parseCliArgs(["feedback", "--type", "bug", "--title", feedback.title, "--body", source,
      "--tool", feedback.tool, "--request-id", feedback.request_id], {
      readStdin: async () => feedback.body,
      readFile: async path => { expect(path).toBe("report"); return feedback.body; },
    });
    if (cmd.kind !== "feedback") throw new Error("expected feedback");
    const callTool = vi.fn();
    const out = await executeFeedback({ listTools: vi.fn(), callTool }, cmd);
    expect(out).toMatchObject({ exitCode: 0, data: { preview: true, feedback, next_step: expect.stringContaining("--apply") } });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("requires flags but lets the server reject an unknown type", async () => {
    const args = ["feedback", "--type", "other", "--title", "Title"];
    await expect(parseCliArgs(args)).rejects.toThrow("--body");
    expect(await parseCliArgs([...args, "--body", "x", "--apply"])).toEqual({
      kind: "feedback", feedback: { type: "other", title: "Title", body: "x" }, apply: true,
    });
  });

  // Success, quota and unavailable responses follow feedback/register.ts and register.test.ts.
  it("sends the confirmed content once and gives reply instructions", async () => {
    const data = { reference: "fb_0123456789abcdef01234567", status: "submitted", reply_via: "Read replies with listInbox and getInboxMessage." };
    const callTool = vi.fn().mockResolvedValue({ isError: false, structuredContent: { status: 200, headers: {}, response: { data } } });
    expect(await apply(callTool)).toEqual({ exitCode: 0, data });
    expect(callTool.mock.calls).toEqual([["submitFeedback", { body: { ...feedback, confirmed: true } }]]);
    expect(feedback).not.toHaveProperty("confirmed");
  });

  it("returns 400 and daily 429 refusals intact without waiting", async () => {
    for (const payload of [refused, { status: 429, headers: { "retry-after": "7200" }, response: { error: { code: "rate_limited" } } }]) {
      const callTool = vi.fn().mockResolvedValue({ isError: true, structuredContent: payload });
      expect(await apply(callTool)).toEqual({ exitCode: 1, data: payload });
      expect(callTool).toHaveBeenCalledOnce();
    }
  });

  it("recognises input validation and pre-send errors as definite failures", async () => {
    const result = { isError: true, content: [{ type: "text", text: invalid }] };
    expect(await apply(vi.fn().mockResolvedValue(result))).toEqual({ exitCode: 1, data: { error: invalid } });
    for (const err of [new PreSendError("Not logged in"), new McpError(ErrorCode.InvalidParams, "Invalid arguments")]) {
      expect((await apply(vi.fn().mockRejectedValue(err))).exitCode).toBe(1);
    }
  });

  it("gives same-day retry guidance for 503, lost and unrecognisable answers", async () => {
    const error = { code: "feedback_unavailable", message: "Feedback unavailable. Retry later with the same content." };
    for (const callTool of [
      vi.fn().mockResolvedValue({ isError: true, structuredContent: { status: 503, headers: {}, response: { error } } }),
      vi.fn().mockRejectedValue(new McpError(ErrorCode.RequestTimeout, "Request timed out")),
      vi.fn().mockResolvedValue({ content: [] }),
    ]) {
      expect(await apply(callTool)).toMatchObject({ exitCode: 2, data: { next_step: expect.stringMatching(/same content.*same UTC day/) } });
      expect(callTool).toHaveBeenCalledOnce();
    }
  });
});
