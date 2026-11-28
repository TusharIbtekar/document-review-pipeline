import multipart from "@fastify/multipart";
import { DOCUMENT_TYPES, isDocumentType } from "@drp/core";
import { createDocument, createVersion, type Db, getDocument, listDocuments, listRuns, retryVersion } from "@drp/db";
import Fastify, { type FastifyError, type FastifyRequest } from "fastify";
import { registerReviewRoutes } from "./reviews.js";

export interface Deps {
  db: Db;
  enqueue: (versionId: number) => Promise<unknown>;
}

const isPdf = (buf: Buffer) => buf.subarray(0, 5).toString("latin1") === "%PDF-";

const versionIdParam = (raw: string) =>
  /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;

async function readUpload(req: FastifyRequest) {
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
  return { fields, pdf: pdf && isPdf(pdf) ? pdf : undefined, filename };
}

export function buildApp(deps: Deps) {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  void app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

  // Driver errors carry the SQL and its parameters (an upload's include the PDF), so they stay in the log.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err.statusCode !== undefined && err.statusCode < 500) return reply.send(err);
    req.log.error(err);
    return reply.code(500).send({ error: "internal error; the details are in the API log" });
  });

  app.get("/health", () => ({ ok: true }));

  const enqueueLater = (req: FastifyRequest, versionId: number) => {
    deps.enqueue(versionId).catch((err: unknown) => {
      req.log.warn({ err, versionId }, "enqueue failed; the sweeper will retry");
    });
  };

  app.post("/documents", async (req, reply) => {
    const { fields, pdf, filename } = await readUpload(req);
    const { type, title } = fields;
    if (!isDocumentType(type)) {
      return reply.code(400).send({ error: `type must be one of: ${DOCUMENT_TYPES.join(", ")}` });
    }
    if (!pdf) return reply.code(400).send({ error: "file must be a PDF" });

    const created = await createDocument(deps.db, {
      type,
      title: typeof title === "string" && title.trim() ? title.trim() : (filename ?? type),
      pdf,
    });
    enqueueLater(req, created.versionId);
    return reply.code(201).send({ ...created, status: "queued" });
  });

  app.post<{ Params: { id: string } }>("/documents/:id/versions", async (req, reply) => {
    const { pdf } = await readUpload(req);
    if (!pdf) return reply.code(400).send({ error: "file must be a PDF" });
    const created = await createVersion(deps.db, req.params.id, pdf);
    if (!created) return reply.code(404).send({ error: "document not found" });
    enqueueLater(req, created.versionId);
    return reply.code(201).send({ ...created, status: "queued" });
  });

  app.get("/documents", () => listDocuments(deps.db));

  app.post<{ Params: { id: string } }>("/versions/:id/retry", async (req, reply) => {
    const versionId = versionIdParam(req.params.id);
    if (versionId === null) return reply.code(404).send({ error: "version not found" });
    const result = await retryVersion(deps.db, versionId);
    if (result === "not_found") return reply.code(404).send({ error: "version not found" });
    if (result === "not_failed") {
      return reply.code(409).send({ error: "only a failed version can be retried" });
    }
    if (result === "not_newest") {
      return reply.code(409).send({ error: "a newer version of this document exists" });
    }
    enqueueLater(req, versionId);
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

  app.get<{ Params: { id: string } }>("/versions/:id/runs", async (req, reply) => {
    const versionId = versionIdParam(req.params.id);
    const runs = versionId === null ? null : await listRuns(deps.db, versionId);
    if (!runs) return reply.code(404).send({ error: "version not found" });
    return runs;
  });

  registerReviewRoutes(app, deps);

  return app;
}
