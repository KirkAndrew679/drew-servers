<p align="center">
  <img src="assets/logo.svg" width="120" alt="Drew Servers logo">
</p>

<h1 align="center">Drew Servers</h1>

<p align="center">
  A self-built, read-only VPS status panel.<br>
  Cloudflare Worker + D1 dashboard &middot; dependency-free Python probe agent.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F6821F?logo=cloudflare&logoColor=white" alt="Cloudflare Workers">
  <img src="https://img.shields.io/badge/Cloudflare-D1-F6821F?logo=cloudflare&logoColor=white" alt="Cloudflare D1">
  <img src="https://img.shields.io/badge/Python-3-3776AB?logo=python&logoColor=white" alt="Python 3">
  <img src="https://img.shields.io/badge/Deps-0-3f9e4d" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/License-MIT-8b8478" alt="MIT">
</p>

## What it does

- **Live status for every node** — CPU, memory, disk, load, traffic rates and latency, refreshed every 15 seconds.
- **World map** — Robinson silhouette of the continents. Countries with nodes are a shade deeper; online nodes are red and offline nodes are hollow.
- **Traffic sparkline** — the last 10 minutes of up/down traffic across the whole fleet.
- **Monthly & total traffic** — per-node counters computed from each node's first reported cumulative total.
- **Read-only by design** — no remote terminal, no remote execution, no admin API. It only displays what the probes report.

## How it fits together

```mermaid
flowchart LR
    A[Probe agent\nagent.py\non each VPS] -- HTTPS POST /ingest\nX-Probe-Token --> W[Cloudflare Worker\nworker.js]
    W -- SQL --> D[(D1 database\nnodes + reports)]
    B[Browser] -- GET /api/nodes --> W
    W -- JSON --> B
```

| File | What it is |
| --- | --- |
| `worker.js` | Cloudflare Worker: serves the dashboard HTML, the `/api/nodes` JSON feed, and the `/ingest` endpoint probes POST to. Binds one D1 database as `DB`. |
| `agent.py` | Probe agent (Python 3 stdlib only, no dependencies). Collects metrics every 15 s and POSTs them to `/ingest`. Runs on each node. |
| `schema.sql` | D1 tables (`nodes`, `reports`) and indexes. |
| `config.example.json` | Example per-node agent config. Copy to `/opt/probe/config.json` on the node and fill in real values. |
| `assets/logo.svg` | Project logo. |

## Deploy

### 1. D1 database

```bash
npx wrangler d1 create drew-servers
npx wrangler d1 execute drew-servers --file=schema.sql
```

### 2. Worker

Upload `worker.js` as an ES module Worker with a D1 binding named `DB`
pointing at the database above. Set one secret per node:

```bash
npx wrangler secret put PROBE_TOKEN_GREEN   # one per node, e.g. PROBE_TOKEN_VOYRA
```

The secret names are mapped in `TOKEN_ENV` at the top of `worker.js` — add
your own nodes there (name, country, city, coordinates, traffic quota,
expiry) and a matching `PROBE_TOKEN_*` entry.

### 3. Probe agent (on each node)

```bash
mkdir -p /opt/probe
cp agent.py /opt/probe/agent.py
# copy config.example.json to /opt/probe/config.json and fill in
# node_id, token (the matching PROBE_TOKEN_* value), endpoint
chmod 600 /opt/probe/config.json
(crontab -l 2>/dev/null | grep -v "probe/agent.py"; echo "@reboot sleep 10; python3 /opt/probe/agent.py >> /opt/probe/agent.log 2>&1") | crontab -
cd /opt/probe && nohup python3 agent.py >> agent.log 2>&1 < /dev/null &
```

Config keys: `node_id`, `token`, `endpoint` (required). Optional, for
container nodes: `cpu_mode: "cgroup"` (CPU% from the container's own cgroup),
`mem_total` (RAM bytes, used when the cgroup has no memory limit), `cores`
(display core count).

Reports are kept for 30 days (the ingest path prunes older rows).

## Access control

Put the dashboard (`/` and `/api/nodes`) behind Cloudflare Access so only
your email can open it. Leave `/ingest` outside Access (or bypass it) and
let the per-node `X-Probe-Token` header authenticate the probes.

## Notes

- The dashboard refreshes every 15 s, matching the probe interval.
- **Keep the `reports(ts)` index.** The sparkline query reads only the last
  10 minutes, but without that index it scans the whole `reports` table on
  every refresh — that burned through the D1 free-tier read quota
  (5M rows/day) in hours. With the index a refresh reads ~250 rows.
- The dashboard's "This month / Total" traffic is computed from each node's
  first reported cumulative counter, labelled with the date collection
  started. It does not backfill history.
- On container nodes, load average, disk size and (before a reboot) uptime
  may be the host's values — CPU%, memory and disk usage are the container's
  own. On hosts without systemd/cron, restart the agent manually after a
  reboot (the `@reboot` line above only works if a cron daemon is running).

## Security

- **Never commit real tokens or `config.json`.** Tokens live only in Worker
  secrets and in `/opt/probe/config.json` (mode 600) on each node.
- The Worker has no write/admin endpoints besides `/ingest`, and ingest
  rejects unknown nodes and wrong tokens with 401.
- This repository contains no credentials. The node list in `worker.js` is
  the author's own fleet — replace it with yours.

## License

MIT — do what you want with it, just keep the notice.
