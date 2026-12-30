# Docker Swarm DevOps Guide

A step-by-step reference tailored to this repository (`Dockerfile`, `src/server.js`, and `stack.yml`).

---

## 1. Core Concepts

| Term | What it means | Example in this repo |
|---|---|---|
| **Image** | A frozen snapshot/template of your app, runtime, and dependencies. Built once; doesn't run on its own. | Built from `Dockerfile` |
| **Tag** | A label pointing to an image, written as `name:tag`. Rebuilding with the same tag moves the pointer to the new image. | `myapp-api:1.4` |
| **Container** | A running instance created from an image. Multiple containers can run from the same image. | 3 running copies of `myapp-api:1.4` |
| **Service** | A Swarm rule that maintains desired state (e.g., *"keep 3 copies of `myapp-api:1.4` running"*). | `app_api`, `app_postgres` |
| **Stack** | A group of services, networks, and volumes defined together in one file. | `stack.yml` deployed as `app` |

---

## 2. Build an Image

From the project root:

```bash
docker build -t myapp-api:1.4 .
```

- `-t myapp-api:1.4` sets the repository name (`myapp-api`) and tag (`1.4`), matching `stack.yml`.
- `.` tells Docker to use the `Dockerfile` and build context in the current directory.

What each step of `Dockerfile` does:

1. `FROM node:22-alpine` — lightweight base image with Node.js 22.
2. `RUN apk add --no-cache tini` — adds `tini` as PID 1 so `SIGTERM` shutdown signals reach Node cleanly.
3. `COPY package.json package-lock.json ./` & `RUN npm ci --omit=dev` — installed before copying `src/` so code-only changes reuse the cached layer.
4. `COPY src ./src` — adds application code.
5. `USER node` — runs as a non-root user.
6. `HEALTHCHECK ...` — checks `http://127.0.0.1:3000/healthz` every 10s.
7. `ENTRYPOINT ["/sbin/tini", "--"]` & `CMD ["node", "src/server.js"]` — starts the server.

Verify the image:

```bash
docker images myapp-api
```

---

## 3. Tagging Best Practices

You can add multiple tags to the same image without rebuilding:

```bash
docker tag myapp-api:1.4 myapp-api:latest
docker images myapp-api   # Both share the same IMAGE ID
```

- **Version tags (`1.4`, `1.5`, `1.6`)** — best for manual deploys; clear what's running and easy to roll back.
- **Git SHA tags (`a1b2c3d`)** — best for CI/CD (matches `.github/workflows/ci-cd.yml`).
- **Avoid relying on `:latest` alone:**
  - Overwriting `:latest` makes rollbacks harder.
  - Swarm compares the image string in `stack.yml`; if `:latest` didn't change, Swarm may skip updating unless you pass `--resolve-image always`.

---

## 4. One-Time Docker Swarm Setup

Check if Swarm is active:

```bash
docker info --format '{{.Swarm.LocalNodeState}}'
```

If `inactive`, initialize it:

```bash
docker swarm init
```

In `stack.yml`, `postgres`, `redis`, `prometheus`, `node-exporter`, and `grafana` all require:

```yaml
placement:
  constraints:
    - node.labels.data == true
```

Without that label, those services stay stuck at `0/1` (`Pending`).
In Swarm, a normal named volume is local to one node. If for ex. PSQL wrote its data on node A and later rescheduled to node B, data stays in node A. The constraint means "run this on a node labelled data=true"

Add the label to your node once:

```bash
docker node update --label-add data=true $(docker info --format '{{.Swarm.NodeID}}')
```

Confirm it:

```bash
docker node inspect self --format '{{.Spec.Labels}}'
# Expected: map[data:true]
```

---

## 5. Manual Deploy

Deploy `stack.yml` under a stack name (here, `app`):

```bash
docker stack deploy -c stack.yml app
```

Docker creates:

- **Network:** `app_backend` (overlay)
- **Volumes:** `app_pgdata`, `app_redisdata`
- **Services:** `app_api`, `app_postgres`, `app_redis`, `app_prometheus`, `app_node-exporter`, `app_grafana`

Inspect the deployment:

```bash
# Service summary (REPLICAS: 3/3 for api, 1/1 for others)
docker stack services app

# Every task/container (running, stopped, failed)
docker stack ps app

# Live logs across all api replicas
docker service logs -f app_api
```

Quick endpoint check:

```bash
curl http://localhost:3000/healthz
curl http://localhost:3000/readyz
```

---

## 6. Manual Redeploy (New Version)

> **Note:** Swarm does **not** automatically pull and deploy when a new image is pushed to a registry. Something must run `docker stack deploy` or `docker service update`.

Release loop:

1. Edit `src/server.js`.
2. Build with a **new tag** (do not overwrite `1.4`):
   ```bash
   docker build -t myapp-api:1.5 .
   ```
3. Update `image:` in `stack.yml`:
   ```yaml
   image: myapp-api:1.5
   ```
4. Redeploy:
   ```bash
   docker stack deploy -c stack.yml app
   ```
5. Watch the rolling update:
   ```bash
   docker service ps app_api
   ```

What Swarm does during `app_api` update (from `stack.yml`):

1. `order: start-first`, `parallelism: 1` — starts 1 new replica *before* stopping an old one.
2. `monitor: 15s` — watches the new replica for failures.
3. If it fails within 15s, `failure_action: rollback` automatically rolls back.
4. Otherwise, Swarm sends `SIGTERM` to 1 old replica (`stop_grace_period: 15s` > `DRAIN_TIMEOUT_MS: 10000`), waits `delay: 5s`, and repeats for replicas 2 and 3.

*Shortcut (quick test only — leaves `stack.yml` out of sync):*

```bash
docker service update --image myapp-api:1.5 app_api
```

---

## 7. Manual Rollback & Cleanup

Roll back the API to its previous version:

```bash
docker service rollback app_api
```

> If you manage versions in `stack.yml`, also change `image:` back so the next `docker stack deploy` doesn't re-apply the bad tag.

Remove the stack (named volumes are **preserved**):

```bash
docker stack rm app
```

---

## 8. Manually Stopping Containers vs Services

Swarm always reconciles **actual state** to **desired state**:

| Command | What happens |
|---|---|
| `docker stop <container-id>` | Swarm sees fewer replicas than desired and starts a replacement (after `delay: 5s`). |
| `docker kill <container-id>` | Same, except `SIGKILL` skips graceful shutdown in `server.js` (in-flight `/work` requests drop). |
| `docker service scale app_api=0` | Sets desired replicas to `0`; stops cleanly and does **not** restart. |
| `docker service rm app_api` | Deletes the service. |
| `docker stack rm app` | Deletes all services and the overlay network; **keeps named volumes**. |

---

## 9. Health vs Readiness Probes in This Repo

- `src/server.js`:
  - `/healthz` — always returns `200 { status: "alive", apiVersion }`.
  - `/readyz` — returns `503` when shutting down or if Postgres (`SELECT 1`) / Redis (`PING`) fail.
- `Dockerfile` defines `HEALTHCHECK` against **`/healthz`**.
- `stack.yml` has **no `healthcheck:` override** on `api`, so Swarm inherits `/healthz`.
- **`/readyz` is never called by Swarm.**

Important tradeoffs:

- Swarm only supports **one** healthcheck (no separate Kubernetes-style `readinessProbe`).
  - Leaving it on `/healthz` means a broken deploy that can't reach Postgres/Redis can still pass rollout checks.
  - Switching it to `/readyz` catches broken deploys, **but** a brief Postgres/Redis blip will mark all 3 API replicas unhealthy and trigger restarts.
- **Startup race:** `await redis.connect()` runs *before* `server.listen(PORT)` in `src/server.js`. Swarm ignores `depends_on`, so `api` may restart a couple of times until Redis is ready.
- **`API_VERSION`:** `src/server.js` reads `process.env.API_VERSION`, which isn't currently set in `stack.yml`.

---

## 10. Data Persistence Across Down & Redeploy

- **Named volumes survive `docker stack rm`:** `app_pgdata` and `app_redisdata` stay on disk until explicitly deleted with `docker volume rm`.
- **Postgres 18 mount path:** `/var/lib/postgresql` in `stack.yml` is correct for `postgres:18-alpine`.
- **Node-local storage:** Named volumes live on the specific machine. `node.labels.data == true` pins stateful services to that machine. If the node fails permanently, backups (`pg_dump`) or replicated/shared storage are still required.
- **Postgres update order:** `order: stop-first` + `replicas: 1` prevents two Postgres processes from writing to the same volume simultaneously.
- **Currently NOT persisted in `stack.yml`:**
  - `grafana` has no volume (add one at `/var/lib/grafana` to keep dashboards/users).
  - `prometheus` has no volume (add one at `/prometheus` to keep metrics history).
  - `./prometheus.yml` is a bind mount (only works on the node that has the file; Swarm `configs:` is better for multi-node).

---

## 11. Practice Checklist

```bash
# 1. Build & inspect
docker build -t myapp-api:1.4 .
docker images myapp-api

# 2. Deploy & verify
docker stack deploy -c stack.yml app
docker stack services app

# 3. Test manual stop vs scale-to-0
docker stop <one-api-container-id>
docker service ps app_api
docker service scale app_api=0
docker service scale app_api=3

# 4. Test graceful rolling update (run curl loop in a second terminal)
while true; do curl -s http://localhost:3000/readyz; echo; sleep 0.5; done
curl "http://localhost:3000/work?ms=5000"
docker service update --image myapp-api:1.5 app_api

# 5. Test Postgres persistence across stack rm + redeploy
docker exec -it $(docker ps -q -f name=app_postgres) psql -U app -d app \
  -c "CREATE TABLE IF NOT EXISTS notes (id serial, body text); INSERT INTO notes (body) VALUES ('survives-redeploy');"
docker stack rm app
docker volume ls | grep pgdata
docker stack deploy -c stack.yml app
docker exec -it $(docker ps -q -f name=app_postgres) psql -U app -d app \
  -c "SELECT * FROM notes;"
```

---

## Other Gotchas Noted in This Repo

- **Prometheus scraping:** `targets: ['api:3000']` in `prometheus.yml` hits one random replica per scrape via Swarm VIP. Use `dns_sd_configs` with `tasks.api` on port `3000` to scrape all 3 replicas.
- **Secrets:** `POSTGRES_PASSWORD: app` and `GF_SECURITY_ADMIN_PASSWORD=admin` are plaintext in `stack.yml`; use Swarm `secrets:` in production.
- **Redis durability:** Default `redis:8-alpine` uses RDB snapshots; add `--appendonly yes` for AOF durability.


## Extra
- With docker buildx, we can build images regardless of our underlying arch. Like we can build x86 images on apple silicon. Tara slower.
