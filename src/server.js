import http from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { createClient } from "redis";
import * as client from "prom-client";

const PORT = Number(process.env.PORT ?? 3000);
const DRAIN_TIMEOUT_MS = Number(process.env.DRAIN_TIMEOUT_MS ?? 10000);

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

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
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

const server = http.createServer(async (req, res) => {
  const start = performance.now();
  const reqId = req.headers["x-request-id"] || crypto.randomUUID();
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  res.on("finish", () => {
    httpRequestsTotal.inc({
      method: req.method,
      route: url.pathname,
      status: res.statusCode,
    });

    demoTotal.inc();
  });


  res.setHeader("x-request-id", String(reqId));
  if (shuttingDown) res.setHeader("Connection", "close");

  const finish = (status, extra = {}) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ reqId, ...extra }));
    log("info", "request_complete", {
      reqId,
      method: req.method,
      path: url.pathname,
      status,
      durationMs: Math.round(performance.now() - start),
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
  await Promise.allSettled([pool.end(), redis.quit()]);
  clearTimeout(timer);
  log("info", "shutdown_complete");
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

await redis.connect();
server.listen(PORT, () => log("info", "server_listening", { port: PORT }));
