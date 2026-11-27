import Anthropic from "@anthropic-ai/sdk";
import type { FieldDef, FieldType } from "@drp/core";
import type { ModelField } from "./values.js";

export const MODEL = "claude-haiku-5-5";
const TOOL_NAME = "record_fields";

const SYSTEM = `You extract fields from the text of a business document for a human reviewer, who checks every value against the passage it came from.

For each requested field:
- value: copy it exactly as written in the document, character for character. Do not reformat, convert or compute it.
- evidence_quote: the shortest passage that contains the value, copied exactly and contiguously from the document text (usually the line or sentence it appears in).
- not_found_reason: an empty string when you found the value.

If the document does not state a field, set value and evidence_quote to empty strings and say briefly in not_found_reason what is missing. Never guess, infer or calculate a value that is not written in the document.`;

const TYPE_HINTS: Record<FieldType, string> = {
  string: "text",
  date: "a date, as written",
  money: "an amount of money, as written",
  number: "a number, as written",
  percent: "a percentage, as written",
};

export type CallModel = (
  params: Anthropic.MessageCreateParamsNonStreaming,
  signal: AbortSignal,
) => Promise<Anthropic.Message>;

export function anthropicCaller(apiKey: string): CallModel {
  const client = new Anthropic({ apiKey, timeout: 60_000 });
  return (params, signal) => client.messages.create(params, { signal });
}

export function buildRequest(
  documentType: string,
  fields: readonly FieldDef[],
  text: string,
): Anthropic.MessageCreateParamsNonStreaming {
  // Plain strings, "" for not found: strict schemas allow at most 16 nullable (union) properties in total.
  const fieldSchema = {
    type: "object",
    additionalProperties: false,
    required: ["value", "evidence_quote", "not_found_reason"],
    properties: {
      value: { type: "string" },
      evidence_quote: { type: "string" },
      not_found_reason: { type: "string" },
    },
  };
  const fieldList = fields.map((f) => `- ${f.field}: ${TYPE_HINTS[f.type]}`).join("\n");
  return {
    model: MODEL,
    max_tokens: 4096,
    thinking: { type: "disabled" },
    system: SYSTEM,
    tools: [
      {
        name: TOOL_NAME,
        description: "Record every requested field, found or not.",
        strict: true,
        input_schema: {
          type: "object",
          additionalProperties: false,
          required: fields.map((f) => f.field),
          properties: Object.fromEntries(fields.map((f) => [f.field, fieldSchema])),
        },
      },
    ],
    tool_choice: { type: "tool", name: TOOL_NAME },
    messages: [
      {
        role: "user",
        content: `Document type: ${documentType}\n\nFields:\n${fieldList}\n\n<document>\n${text}\n</document>`,
      },
    ],
  };
}

export function readAnswer(response: Anthropic.Message): Partial<Record<string, ModelField>> {
  if (response.stop_reason === "refusal") throw new Error("the model refused to extract this document");
  if (response.stop_reason === "max_tokens") throw new Error("the model's answer was cut off (max_tokens)");
  const call = response.content.find((b) => b.type === "tool_use" && b.name === TOOL_NAME);
  if (call?.type !== "tool_use" || typeof call.input !== "object" || call.input === null) {
    throw new Error("the model did not return the fields");
  }
  return call.input;
}
