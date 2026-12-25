# Deploy a Prism host

Use `prism new host server my-api --deploy` for a Docker image and a Compose stack with
PostgreSQL. The `cli` shape gets the image recipe and the `worker` shape also gets a systemd unit.
Create the scaffold with Bun 1.4.4 or newer. If you used `--no-install`, run the dependency install
command printed by the scaffolder first. Commit `bun.lock` alongside `package.json`.

## Run the server with Compose

1. In the generated `host.json`, set `"hostname": "0.0.0.0"`, `"port": 8787`, and
   `"databaseUrl": "env:PRISM_DATABASE_URL"`. Keep the model and bearer credentials as
   `env:OPENAI_API_KEY` and `env:PRISM_HOST_TOKEN`. Leave `storePath` in the file for the SQLite
   configuration schema.
2. Fill in `POSTGRES_PASSWORD` in `.env.postgres`, and set `PRISM_DATABASE_URL` in
   `.env.host` to `postgresql://prism:<encoded-password>@postgres:5432/prism`. Use the same
   password in both files and URL-encode it in the connection string. The server passes
   the ref to [the Postgres store](../packages/extensions/store-postgres/README.md), which
   resolves it through Prism's credential slot and creates its schema at startup.
3. Fill in `OPENAI_API_KEY` and a strong `PRISM_HOST_TOKEN` in `.env.host`. Limit access
   to the two env files on disk. The scaffold ignores them in Git and excludes them from
   the Docker build context.

```bash
cd my-api
docker compose up --build --detach
curl --fail http://127.0.0.1:8787/healthz
```

Compose binds the published port to loopback, mounts `host.json` read-only, and keeps database
files in the `postgres-data` volume. `GET /healthz` returns a process health response without
credentials. Keep `127.0.0.1:8787` in `allowedHosts` if you customize that list, so the image
health probe continues to work. The AG-UI route requires the bearer token. The server closes its
listener on SIGTERM and cancels in-flight HTTP requests during shutdown.

## Build and run an image directly

```bash
docker build --target server -t my-api .
```

The `server` target includes the `/healthz` check on container port 8787. For a `cli` or `worker`
image, run `docker build -t my-host .` from that scaffold to use the default target. The image
runs as the unprivileged `bun` user and installs production dependencies from the frozen lockfile
with lifecycle scripts disabled.

Mount `host.json` at `/app/host.json` and pass credentials via `--env-file`. For a host that
uses SQLite, set `"storePath": "data/sessions.db"` and give the container a named volume so
sessions survive container replacement. For example, from a generated CLI host:

```bash
docker run --rm --env-file .env \
  --mount "type=bind,source=$PWD/host.json,target=/app/host.json,readonly" \
  --mount type=volume,source=prism-cli-data,target=/app/data \
  my-host run "Hello"
```

## Run a scheduled worker under systemd

Generate the worker with `prism new host worker my-worker --deploy` and put the project at
`/opt/prism-worker`. Create a dedicated `prism-worker` service account with read access to the
project. Adjust `ExecStart` if Bun is installed outside `/usr/bin/bun`. In `host.json`, configure
the job schedule and set `"storePath": "/var/lib/prism-worker/sessions.db"`. systemd creates that
directory for the service account. Put `OPENAI_API_KEY` in a root-owned
`/etc/prism-worker.env` with mode `0600`.

```bash
sudo install -m 0644 prism-worker.service /etc/systemd/system/prism-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now prism-worker.service
```

On SIGTERM the worker stops scheduling new jobs and waits for active firings to settle. The unit
allows 16 minutes for shutdown, above the default 15-minute Prism run wall-time limit. Increase
`TimeoutStopSec` if you increase the worker's run limit or add lengthy cleanup. After a successful
drain, the worker emits its `host.exit` record and exits normally.

## Replicas and deployment scope

Start with one replica of each host. Postgres gives multiple processes shared durable state.
Before scaling, design for ownership, leases, fencing, and idempotent side effects. See the
[operations runbook](operations.md) for the lease and checkpoint model and the behavior of
protocol-local registries. The worker recipe uses local SQLite.

The recipes cover local image builds, a single Compose deployment, and a systemd worker.
Provide TLS termination and an image registry through your deployment environment.
