import multipart from "@fastify/multipart";
import { DOCUMENT_TYPES, isDocumentType } from "@drp/core";
import { createDocument, type Db, getDocument, listDocuments, retryVersion } from "@drp/db";
import Fastify from "fastify";

export interface Deps {
  db: Db;
  enqueue: (versionId: number) => Promise<unknown>;
}

const isPdf = (buf: Buffer) => buf.subarray(0, 5).toString("latin1") === "%PDF-";

export function buildApp(deps: Deps) {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  void app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

  app.get("/health", () => ({ ok: true }));

  app.post("/documents", async (req, reply) => {
    const fields: Record<string, unknown> = {};
    let pdf: Buffer | undefined;
    let filename: string | undefined;
    for await (const part of req.parts()) {
      if (part.type === "file") {
        pdf = await part.toBuffer();
        filename = part.filename;
      } else {
        fields[part.fieldname] = part.value;
      }
    }

    const { type, title } = fields;
    if (!isDocumentType(type)) {
      return reply.code(400).send({ error: `type must be one of: ${DOCUMENT_TYPES.join(", ")}` });
    }
    if (!pdf || !isPdf(pdf)) return reply.code(400).send({ error: "file must be a PDF" });

    const created = await createDocument(deps.db, {
      type,
      title: typeof title === "string" && title.trim() ? title.trim() : (filename ?? type),
      pdf,
    });
    deps.enqueue(created.versionId).catch((err: unknown) => {
      req.log.warn({ err, versionId: created.versionId }, "enqueue failed; the sweeper will retry");
    });
    return reply.code(201).send({ ...created, status: "queued" });
  });

  app.get("/documents", () => listDocuments(deps.db));

  app.post<{ Params: { id: string } }>("/versions/:id/retry", async (req, reply) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return reply.code(404).send({ error: "version not found" });
    const versionId = Number(req.params.id);
    const result = await retryVersion(deps.db, versionId);
    if (result === "not_found") return reply.code(404).send({ error: "version not found" });
    if (result === "not_failed") {
      return reply.code(409).send({ error: "only a failed version can be retried" });
    }
    if (result === "not_newest") {
      return reply.code(409).send({ error: "a newer version of this document exists" });
    }
    deps.enqueue(versionId).catch((err: unknown) => {
      req.log.warn({ err, versionId }, "enqueue failed; the sweeper will retry");
    });
    return { versionId, status: "queued" };
  });

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>(
    "/documents/:id",
    async (req, reply) => {
      const { version } = req.query;
      if (version !== undefined && !/^[1-9]\d*$/.test(version)) {
        return reply.code(400).send({ error: "version must be a positive integer" });
      }
      const doc = await getDocument(deps.db, req.params.id, version ? Number(version) : undefined);
      if (!doc) return reply.code(404).send({ error: "document not found" });
      if (version && !doc.versions.some((v) => v.number === Number(version))) {
        return reply.code(404).send({ error: "version not found" });
      }
      return doc;
    },
  );

  return app;
}
