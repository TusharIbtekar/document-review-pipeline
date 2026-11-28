import type Anthropic from "@anthropic-ai/sdk";
import { setTimeout as sleep } from "node:timers/promises";
import type { CallModel } from "./llm.js";
import type { ModelField } from "./values.js";

// Stands in for Claude in FAKE_LLM mode: it reads only the request a real model would get, and answers each
// field with the first line naming its label ("due_date" matches "Due Date: 2025-10-14"), the value being
// what follows the colon. Everything around it (parsing, evidence checks, normalization, run log) is real.
export function cannedModel(delayMs: number, opts: { fail?: boolean } = {}): CallModel {
  return async (request, signal) => {
    await sleep(delayMs, undefined, { signal });
    if (opts.fail) throw new Error("fake model failure (FAKE_LLM_FAIL=1)");

    const tool = request.tools![0] as Anthropic.Tool;
    const content = request.messages[0]!.content as string;
    const lines = (/<document>\n([\s\S]*)\n<\/document>/.exec(content)?.[1] ?? "").split("\n");
    const answer: Record<string, ModelField> = {};
    for (const field of tool.input_schema.required ?? []) {
      const label = field.replaceAll("_", " ");
      const line = lines.find((l) => l.toLowerCase().includes(label))?.trim();
      answer[field] = line
        ? { value: line.slice(line.indexOf(":") + 1).trim() || line, evidence_quote: line, not_found_reason: "" }
        : { value: "", evidence_quote: "", not_found_reason: `fake model: no line mentions "${label}"` };
    }

    return {
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model: request.model,
      content: [{ type: "tool_use", id: "toolu_fake", name: tool.name, input: answer, caller: { type: "direct" } }],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    } as Anthropic.Message;
  };
}
