#!/usr/bin/env node
// Local development database: PGlite (Postgres compiled to WASM) exposed on
// a real Postgres socket, so the app and `pg` talk to it unchanged.
// Single connection only: run the app with DB_POOL_MAX=1.
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const port = Number(process.env.PORT ?? 54329);
const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1" });
await server.start();
console.log(`PGlite listening on postgres://postgres@127.0.0.1:${port}/postgres`);
process.on("SIGINT", async () => { await server.stop(); await db.close(); process.exit(0); });
