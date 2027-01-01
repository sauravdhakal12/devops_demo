import http from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { createClient } from "redis";
import * as client from "prom-client";

const PORT = Number(process.env.PORT ?? 3000);
const DRAIN_TIMEOUT_MS = Number(process.env.DRAIN_TIMEOUT_MS ?? 10000);
const PG_POOL_MAX = Number(process.env.PG_POOL_MAX ?? 10);
const PG_CONNECTION_TIMEOUT_MS = Number(process.env.PG_CONNECTION_TIMEOUT_MS ?? 3000);
const SCHEMA_MODE = process.env.SCHEMA_MODE ?? "v1"; // v1 (points), v2 (dual-write), v3 (score_value)

const VERSION = process.env.API_VERSION;

// Updated for newer version

client.collectDefaultMetrics();

const httpRequestsTotal = new client.Counter({
  name: "http_requests_total",
  help: "Total number of HTTP requests",
  labelNames: ["method", "route", "status"],
});

const demoTotal = new client.Counter({
  name: "demo_total",
  help: "Demo total",
});

const dbReadsTotal = new client.Counter({
  name: "db_reads_total",
  help: "Total number of database read queries by backend role",
  labelNames: ["target"],
});

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: PG_POOL_MAX,
  connectionTimeoutMillis: PG_CONNECTION_TIMEOUT_MS,
  idleTimeoutMillis: 30000,
});
pool.on("error", (err) => log("error", "pg_pool_error", { error: err.message }));

const readPool = new pg.Pool({
  connectionString: process.env.DATABASE_READ_URL ?? process.env.DATABASE_URL,
  max: PG_POOL_MAX,
  connectionTimeoutMillis: PG_CONNECTION_TIMEOUT_MS,
  idleTimeoutMillis: 30000,
});
readPool.on("error", (err) => log("error", "pg_read_pool_error", { error: err.message }));
const redis = createClient({ url: process.env.REDIS_URL });
redis.on("error", (err) => log("error", "redis_error", { error: err.message }));

let shuttingDown = false;

function log(level, msg, meta = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...meta }));
}

async function checkDependencies() {
  const dbRes = await pool.query("SELECT 1 AS ok");
  if (dbRes.rows?.[0]?.ok !== 1) throw new Error("pg_check_failed");
  const pong = await redis.ping();
  if (pong !== "PONG") throw new Error("redis_check_failed");
}

const KNOWN_ROUTES = new Set([
  "/healthz",
  "/readyz",
  "/metrics",
  "/ping",
  "/work",
  "/scores",
]);

function normalizeRoute(pathname) {
  return KNOWN_ROUTES.has(pathname) ? pathname : "/other";
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) reject(new Error("payload_too_large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const start = performance.now();
  const reqId = req.headers["x-request-id"] || crypto.randomUUID();
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  res.on("finish", () => {
    httpRequestsTotal.inc({
      method: req.method,
      route: normalizeRoute(url.pathname),
      status: res.statusCode,
    });

    demoTotal.inc();
  });


  res.setHeader("x-request-id", String(reqId));
  if (shuttingDown) res.setHeader("Connection", "close");

  const finish = (status, extra = {}, logMeta = {}) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ reqId, ...extra }));
    log("info", "request_complete", {
      reqId,
      method: req.method,
      path: url.pathname,
      status,
      durationMs: Math.round(performance.now() - start),
      ...logMeta,
    });
  };

  try {
    if (url.pathname === "/healthz") {
      return finish(200, { status: "alive", apiVersion: VERSION });
    }

    if (url.pathname === "/readyz") {
      if (shuttingDown) return finish(503, { status: "draining" });
      await checkDependencies();
      return finish(200, { status: "ready", apiVersion: VERSION });
    }

    if (url.pathname === "/metrics") {
      const metrics = await client.register.metrics();
      res.writeHead(200, { "content-type": client.register.contentType });
      return res.end(metrics);
    }

    if(url.pathname === "/ping") {
      return finish(200, {data: "pong",hi: "hello", apiVersion: VERSION})
    }

    if (url.pathname === "/work") {
      const ms = Math.min(Number(url.searchParams.get("ms") ?? 1500), 15000);
      await new Promise((r) => setTimeout(r, ms));
      return finish(200, { status: "done", sleptMs: ms });
    }

    if (url.pathname === "/scores" && req.method === "POST") {
      const body = await readJsonBody(req);
      const player = String(body.player ?? "").trim();
      const points = Number(body.points);
      if (!player || !Number.isInteger(points) || points < 0) {
        return finish(400, { error: "player (non-empty) and points (integer >= 0) required" });
      }
      let result;
      if (SCHEMA_MODE === "v2") {
        result = await pool.query(
          "INSERT INTO scores (player, points, score_value) VALUES ($1, $2, $2) RETURNING id, player, score_value AS points, created_at",
          [player, points]
        );
      } else if (SCHEMA_MODE === "v3") {
        result = await pool.query(
          "INSERT INTO scores (player, score_value) VALUES ($1, $2) RETURNING id, player, score_value AS points, created_at",
          [player, points]
        );
      } else {
        result = await pool.query(
          "INSERT INTO scores (player, points) VALUES ($1, $2) RETURNING id, player, points, created_at",
          [player, points]
        );
      }
      return finish(201, { score: result.rows[0], schemaMode: SCHEMA_MODE });
    }

    if (url.pathname === "/scores" && req.method === "GET") {
      const holdMs = Math.max(0, Math.min(Number(url.searchParams.get("holdMs") ?? 0), 5000));
      const dbClient = await readPool.connect();
      try {
        // Use a transaction so PgBouncer transaction-pooling behavior is exercised cleanly.
        await dbClient.query("BEGIN");
        if (holdMs > 0) {
          await dbClient.query("SELECT pg_sleep($1)", [holdMs / 1000]);
        }
        const roleResult = await dbClient.query("SELECT pg_is_in_recovery() AS is_replica");
        const dbRole = roleResult.rows[0]?.is_replica ? "replica" : "primary";
        let selectQuery;
        if (SCHEMA_MODE === "v2") {
          selectQuery =
            "SELECT id, player, COALESCE(score_value, points) AS points, created_at FROM scores ORDER BY COALESCE(score_value, points) DESC, id DESC LIMIT 20";
        } else if (SCHEMA_MODE === "v3") {
          selectQuery =
            "SELECT id, player, score_value AS points, created_at FROM scores ORDER BY score_value DESC, id DESC LIMIT 20";
        } else {
          selectQuery =
            "SELECT id, player, points, created_at FROM scores ORDER BY points DESC, id DESC LIMIT 20";
        }
        const result = await dbClient.query(selectQuery);
        await dbClient.query("COMMIT");
        dbReadsTotal.inc({ target: dbRole });
        res.setHeader("x-db-role", dbRole);
        return finish(
          200,
          { scores: result.rows, holdMs, schemaMode: SCHEMA_MODE, dbRole },
          { dbRole }
        );
      } catch (err) {
        await dbClient.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        dbClient.release();
      }
    }


    return finish(404, { error: "not_found" });
  } catch (err) {
    log("error", "request_error", { reqId, error: err.message });
    return finish(503, { status: "not_ready", error: err.message });
  }
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("warn", "shutdown_started", { signal });

  const timer = setTimeout(() => {
    log("error", "shutdown_timeout_forcing_exit", { timeoutMs: DRAIN_TIMEOUT_MS });
    server.closeAllConnections?.();
    process.exit(1);
  }, DRAIN_TIMEOUT_MS);
  timer.unref();

  await new Promise((resolve) => server.close(() => resolve()));
  await Promise.allSettled([pool.end(), readPool.end(), redis.quit()]);
  clearTimeout(timer);
  log("info", "shutdown_complete");
  process.exit(0);
}

async function connectWithRetry(name, fn, { initialDelayMs = 500, maxDelayMs = 10000 } = {}) {
  let attempt = 0;
  while (!shuttingDown) {
    attempt += 1;
    try {
      await fn();
      log("info", "dependency_connected", { dependency: name, attempt });
      return;
    } catch (err) {
      const baseDelay = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs);
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = baseDelay + jitter;
      log("warn", "dependency_connect_retry", {
        dependency: name,
        attempt,
        delayMs,
        error: err.message,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

await connectWithRetry("redis", async () => {
  if (!redis.isOpen) await redis.connect();
  await redis.ping();
});
await connectWithRetry("postgres", async () => {
  await pool.query("SELECT 1");
});

if (!shuttingDown) {
  server.listen(PORT, () => log("info", "server_listening", { port: PORT, schemaMode: SCHEMA_MODE }));
}
