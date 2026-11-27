import { connect } from "@drp/db";
import { buildApp } from "./app.js";
import { createEnqueue } from "./queue.js";

const db = connect(process.env.DATABASE_URL ?? "postgres://drp@localhost:5432/drp");
const queue = createEnqueue(process.env.REDIS_URL ?? "redis://localhost:6379");
const app = buildApp({ db, enqueue: queue.enqueue });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app
      .close()
      .then(() => Promise.all([queue.close(), db.$client.end()]))
      .then(() => process.exit(0));
  });
}

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
