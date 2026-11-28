import { FIELDS, type FieldType, isDocumentType, parseValue } from "@drp/core";
import { addReview, getProgress, type ReviewInput } from "@drp/db";
import type { FastifyInstance } from "fastify";
import type { Deps } from "./app.js";

const FORMAT: Record<Exclude<FieldType, "string">, string> = {
  date: "a date like 2025-10-14, October 14, 2025 or 14 October 2025",
  money: "an amount like 5230.29 or $5,230.29",
  percent: "a percentage like 4.2 or 4.2%",
  number: "a number like 24 or 1,200",
};

function normalize(documentType: string, fieldKey: string, raw: string): { value: string } | { error: string } {
  const field = isDocumentType(documentType)
    ? FIELDS[documentType].find((f) => f.field === fieldKey)
    : undefined;
  if (!field || field.type === "string") return { value: raw.trim() };
  const value = parseValue(field.type, raw);
  return value === null ? { error: `${fieldKey} must be ${FORMAT[field.type]}` } : { value };
}

function parseReview(body: unknown): ReviewInput | string {
  const { action, correctedValue, note } = (body ?? {}) as Record<string, unknown>;
  if (note !== undefined && note !== null && typeof note !== "string") return "note must be a string";
  const trimmedNote = typeof note === "string" && note.trim() ? note.trim() : null;
  if (action === "approve") return { action, note: trimmedNote };
  if (action !== "correct") return 'action must be "approve" or "correct"';
  if (typeof correctedValue !== "string" || !correctedValue.trim()) {
    return "correctedValue is required to correct a value";
  }
  return { action, correctedValue: correctedValue.trim(), note: trimmedNote };
}

export function registerReviewRoutes(app: FastifyInstance, deps: Deps) {
  app.post<{ Params: { id: string } }>("/values/:id/review", async (req, reply) => {
    if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(Number(req.params.id))) {
      return reply.code(400).send({ error: "value id must be a positive integer" });
    }
    const input = parseReview(req.body);
    if (typeof input === "string") return reply.code(400).send({ error: input });

    const result = await addReview(deps.db, Number(req.params.id), input, normalize);
    if (result === "not_found") return reply.code(404).send({ error: "value not found" });
    if (typeof result === "object" && "error" in result) return reply.code(400).send(result);
    if (result === "not_newest") {
      return reply
        .code(409)
        .send({ error: "only values of the document's newest extracted version can be reviewed" });
    }
    return reply.code(201).send(result);
  });

  app.get<{ Params: { id: string } }>("/documents/:id/progress", async (req, reply) => {
    const progress = await getProgress(deps.db, req.params.id);
    if (!progress) return reply.code(404).send({ error: "document not found" });
    return progress;
  });
}
