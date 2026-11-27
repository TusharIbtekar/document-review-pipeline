import type Anthropic from "@anthropic-ai/sdk";
import { FIELDS } from "@drp/core";
import { expect, test } from "vitest";
import { buildRequest, MODEL, readAnswer } from "./llm.js";

const message = (over: Partial<Anthropic.Message>) =>
  ({
    id: "msg",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
    ...over,
  }) as Anthropic.Message;

test("the request forces one strict tool whose schema requires every expected field", () => {
  const req = buildRequest("lease", FIELDS.lease, "the document text");
  const tool = req.tools![0] as Anthropic.Tool;

  expect(req.model).toBe("claude-haiku-5-5");
  expect(req.tool_choice).toEqual({ type: "tool", name: tool.name });
  expect(tool.strict).toBe(true);
  expect(tool.input_schema.required).toEqual(FIELDS.lease.map((f) => f.field));
  expect(JSON.stringify(req.messages)).toContain("<document>\\nthe document text\\n</document>");
});

test("the tool schema has no union-typed properties, even for the type with the most fields", () => {
  const widest = Object.values(FIELDS).reduce((a, b) => (b.length > a.length ? b : a));
  const schema = JSON.stringify((buildRequest("x", widest, "t").tools![0] as Anthropic.Tool).input_schema);
  expect(schema).not.toMatch(/"type":\[|anyOf|oneOf/);
});

test("readAnswer returns the tool input and rejects refusals, truncation and missing calls", () => {
  const input = { tenant_name: { value: "Dana Okafor", evidence_quote: "Dana Okafor", not_found_reason: null } };
  const call: Anthropic.ToolUseBlock = {
    type: "tool_use",
    id: "t",
    name: "record_fields",
    input,
    caller: { type: "direct" },
  };

  expect(readAnswer(message({ content: [call] }))).toEqual(input);
  expect(() => readAnswer(message({ stop_reason: "refusal" }))).toThrow(/refused/);
  expect(() => readAnswer(message({ stop_reason: "max_tokens", content: [call] }))).toThrow(/cut off/);
  expect(() => readAnswer(message({ stop_reason: "end_turn" }))).toThrow(/did not return/);
});
