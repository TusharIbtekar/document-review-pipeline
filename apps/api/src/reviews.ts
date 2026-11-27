import { FIELDS, isDocumentType, normalizeValue } from "@drp/core";
import { addReview, getProgress, type ReviewInput } from "@drp/db";
import type { FastifyInstance } from "fastify";
import type { Deps } from "./app.js";

function normalize(documentType: string, fieldKey: string, raw: string): string {
  const field = isDocumentType(documentType)
    ? FIELDS[documentType].find((f) => f.field === fieldKey)
    : undefined;
  return field ? normalizeValue(field.type, raw) : raw.trim();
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
