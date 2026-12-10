# SV2 UI

A unified setup wizard and monitoring dashboard for Stratum V2 mining.

## Quick Start (Docker)

```bash
docker run --rm \
  --name sv2-ui \
  -p 8080:8080 \
  -e HOST_HOME=$HOME \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v sv2-config:/app/data/config \
  stratumv2/sv2-ui:main
```

Then open **http://localhost:8080**. On first run, you'll be guided through the setup wizard.

**Flags explained:**
- `--rm` removes the container on exit so you can re-run without conflicts
- `-e HOST_HOME=$HOME` is required for JD mode to locate your Bitcoin Core socket
- `-v /var/run/docker.sock:...` lets sv2-ui manage Translator and JDC containers
- `-v sv2-config:/app/data/config` persists your configuration across restarts

Stopping with **Ctrl+C** will also stop the Translator and JDC containers automatically.

To fully remove sv2-ui, delete the container together with its config volume:

```bash
docker rm -f sv2-ui && docker volume rm sv2-config
```

## Authentication

sv2-ui requires an admin password before it exposes any control over the mining
stack. This protects your payout address and pool credentials from anyone who
can reach the device's web interface.

- On first launch, sv2-ui asks you to **create an admin password**. It also
  generates a one-time **recovery key** — save it somewhere safe.
- Sessions are kept in memory and last **12 hours**; they are cleared on server
  restart, at which point you simply log in again. This means sv2-ui updates or
  Umbrel reboots will log everyone out — if the dashboard is left open on a
  screen, it will show the login form on the next request.
- **Forgot the password?** On the unlock screen, choose **Forgot password?** and
  enter your recovery key. This resets the password **while keeping your mining
  configuration**. You then choose a new
  password and get a fresh recovery key. You can also (re)generate a recovery key
  any time from **Settings > Security** when signed in, by entering your
  current password.
- **Lost your recovery key?** Delete the credential file and reload the app.
  You'll be prompted to create a new password; your mining configuration is
  kept. The file location depends on your setup:
  - **Docker:** `docker exec sv2-ui rm -f /app/data/config/credential.json`
  - **Umbrel:** Settings > Advanced > Terminal > select the Stratum V2 UI app >
    `rm -f /app/data/config/credential.json`
  - **Dev:** delete `data/config/credential.json` from the project root

## External Stack Mode (No Docker)

If another supervisor already runs Translator Proxy (and optionally JD Client)
— for example StartOS, Docker Compose, systemd, Kubernetes, or Umbrel without
Docker-in-Docker — run `sv2-ui` with `SV2_UI_STACK=external` so it never
contacts a Docker daemon or stops your services on exit.

Example against services on a shared Docker network (replace `translator` and
`jdc` with your service hostnames, or use `--network host` on Linux with
`http://127.0.0.1:9092` / `http://127.0.0.1:9091`):

```bash
docker run --rm \
  --name sv2-ui \
  --network my-sv2-network \
  -p 8080:8080 \
  -e SV2_UI_STACK=external \
  -e TRANSLATOR_MONITORING_URL=http://translator:9092 \
  -e JDC_MONITORING_URL=http://jdc:9091 \
  -v sv2-config:/app/data/config \
  stratumv2/sv2-ui:main
```

- `TRANSLATOR_MONITORING_URL` and `JDC_MONITORING_URL` must be **base URLs**
  without `/api` or `/api/v1` (e.g. `http://translator:9092`), and are accepted
  only when `SV2_UI_STACK=external`.
- `TRANSLATOR_MONITORING_URL` is required in external mode.
- `JDC_MONITORING_URL` is optional: omit it for Translator-only (No-JD) stacks.
  **Packagers:** any setup that runs a JD Client **must** set
  `JDC_MONITORING_URL` — without it, `sv2-ui` treats the setup as
  Translator-only and miners connected directly to the JD Client will not
  appear.
- Service status reflects monitoring API reachability (`/api/v1/health`) rather
  than upstream pool state (since JDC also serves `/api/v1/health` during solo
  mining or solo fallback).

### Capabilities by Mode

The server reports its available capabilities on `/api/status`, and each UI
control and API route checks its own capability:

| Capability | Controls & routes | Docker (`default`) | External (`SV2_UI_STACK=external`) |
|---|---|---|---|
| `setup` | Setup wizard, Reset setup, Bitcoin node discovery/validation | On | Off |
| `settings` | Settings > Configuration editor, `Point your miners to` | On | Off |
| `lifecycle` | Start, Stop, Restart, automatic Translator recovery | On | Off |
| `logs` | Settings > Logs viewer and log export | On | Off |
| `diagnostics` | Active pool / fallback / solo-fallback status, log-derived failure banners, Telegram **Pool failover** alert | On | Off |

What is not shown in external mode today (until `sv2-apps` exposes this state on
its monitoring API):

- Active upstream pool name, fallback-pool switches, and solo fallback on the
  dashboard and in Telegram alerts (the **Pool failover** toggle is hidden;
  block found, best difficulty, start/stop, worker, rejected-share, and summary
  updates still work).
- Log-derived connection failure reasons, the **Logs** tab, and Start / Stop /
  Restart / Reset setup controls.
- **Point your miners to** (the external supervisor owns listener ports and JDC
  Noise keys).
- The per-worker **Best Diff** column in the workers table (hidden when
  `sv2-ui` cannot verify whether the Translator runs with
  `aggregate_channels = false`; the top-level **Best Difficulty** tile still
  works).
- Running `sv2-apps` image versions on the Support page.

### macOS (Docker Desktop)

```bash
docker run --rm --name sv2-ui -p 8080:8080 \
  -e HOST_HOME=$HOME \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v sv2-config:/app/data/config \
  stratumv2/sv2-ui:main
```

### macOS (Colima / OrbStack)

Mount the appropriate Docker socket for your setup:

```bash
# Colima
docker run --rm --name sv2-ui -p 8080:8080 \
  -e HOST_HOME=$HOME \
  -v $HOME/.colima/default/docker.sock:/var/run/docker.sock \
  -v sv2-config:/app/data/config \
  stratumv2/sv2-ui:main

# OrbStack
docker run --rm --name sv2-ui -p 8080:8080 \
  -e HOST_HOME=$HOME \
  -v $HOME/.orbstack/run/docker.sock:/var/run/docker.sock \
  -v sv2-config:/app/data/config \
  stratumv2/sv2-ui:main
```

## Development

```bash
# Install dependencies (includes server workspace)
npm install

# Make sure Docker Desktop / Docker Engine is running

# Start frontend + backend
npm run dev
```

Then open **http://localhost:5173**. On first run, you'll be guided through the setup wizard.

The backend auto-detects common local Docker sockets, including `/var/run/docker.sock` and `~/.docker/run/docker.sock`. To override detection, set `DOCKER_SOCKET_PATH` or `DOCKER_HOST` before starting the server.

### Regtest (development only)

Regtest is offered when the server runs outside production, or when
`ENABLE_REGTEST=1` is set. The Docker image runs with `NODE_ENV=production`, so
the option stays hidden there unless the flag is set explicitly. Set
`ENABLE_REGTEST=0` to hide it in a development checkout.

Start a regtest node with IPC in a separate terminal:

```bash
bitcoin -m node -regtest -ipcbind=unix
```

A fresh regtest node reports initial block download until it has a block. Mine
one so the setup wizard can continue:

```bash
bitcoin-cli -regtest generatetoaddress 1 <bcrt1-address>
```

Choose **Regtest** in the setup wizard, point it at
`~/.bitcoin/regtest/node.sock`, and use `bcrt1...` addresses for payouts. A
saved regtest setup keeps working when the option is hidden again; the flag
only controls discovery and what the wizard offers.

## What It Does

1. **Setup Wizard** - Guides you through configuration
   - Choose Solo or Pool mining
   - Choose whether templates come from your own node or from a pool
   - Select a pool when using pool-provided templates
   - Set the expected hashrate for initial difficulty tuning
   - Configure your username/Bitcoin address
   - For JD mode: select OS, Bitcoin network, and auto-compute the IPC socket path
   - Bitcoin Core IPC is currently supported on Linux and macOS only; Windows is not supported yet

2. **Docker Orchestration** - Starts and manages containers
   - Translator Proxy (SV1 to SV2 translation)
   - JD Client (for custom block templates, optional)
   - Graceful shutdown: Ctrl+C stops all containers

3. **Monitoring Dashboard** - Real-time stats
   - Pool connection status (e.g. "Connected to Braiins")
   - Total hashrate from connected miners
   - Active workers
   - Shares to pool
   - Hashrate history chart

## Deployment Modes

**Pool Mining (No-JD)**
```
Pool ← Translator ← SV1 Miners
```

**Pool Mining with Job Declaration**
```
Pool ← JDC ← Translator ← SV1 Miners
        ↑
   Bitcoin Core (your node creates block templates)
```

**Solo Mining**
```
Solo Pool ← Translator ← SV1 Miners
```

**Sovereign Solo Mining**
```
Bitcoin Core ← JDC ← Translator ← SV1 Miners
```

## Supported Pools

| Pool | Mode | Status |
|------|------|--------|
| Braiins Pool | Pool (No-JD) | Available |
| DMND | Pool (No-JD) | Available |
| SRI Solo Pool | Pool (JD) / Solo | Testing |
| Blitzpool | Solo | Available |
| Sovereign Solo Mining | Solo (JD) | Available |

## Building the Docker Image

```bash
docker build -t sv2-ui:test .

docker run --rm --name sv2-ui -p 8080:8080 \
  -e HOST_HOME=$HOME \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v sv2-config:/app/data/config \
  sv2-ui:test
```

## Project Structure

```
sv2-ui/
├── src/                    # React frontend
│   ├── components/
│   │   ├── setup/          # Setup wizard steps
│   │   ├── settings/       # Settings page components
│   │   ├── data/           # Dashboard components
│   │   └── ui/             # Base UI primitives
│   ├── hooks/              # React hooks
│   └── pages/              # Page components
├── server/                 # Node.js backend
│   └── src/
│       ├── index.ts        # Express API + graceful shutdown
│       ├── docker.ts       # Docker orchestration
│       └── config-generator.ts  # TOML config generation
├── Dockerfile              # Multi-stage build (with tini for signal handling)
└── public/                 # Static assets
```

## Docker Images Used

`sv2-ui` uses `stratumv2/translator_sv2:main` for no-JD stacks on development branches. JD stacks use `stratumv2/jd_client_sv2:main` and `stratumv2/translator_sv2:main`.

Release branches should pin all sv2-apps image tags in `shared/src/images.ts` before publishing.

## Bitcoin Core IPC Support

JD mode supports Bitcoin Core 30.x, 31.x and 32.x over IPC. `sv2-ui` reads the node's major version over RPC before every start, stores it, and writes it to the generated JDC config, so a node that changes version is picked up on its next start.

Mining does not start if the version cannot be read, because a JDC configured for the wrong version can lose the blocks it finds. The version is read through the data directory that holds the IPC socket, which ties the answer to the node JDC will use. So the socket has to stay in that directory, the RPC server has to be on, Bitcoin Core has to use its default RPC port or set `rpcport` or `rpcbind` in that directory's `bitcoin.conf`, and `sv2-ui` has to be able to read its cookie file, or `rpcuser` and `rpcpassword` in that `bitcoin.conf`. Settings passed on the command line, or kept in a file named by `-conf` or `includeconf`, are not picked up, and neither is a cookie moved with `-rpccookiefile`.

## Monitoring API Notes

- [Monitoring API contract](docs/monitoring-api-compatibility.md) - How `sv2-ui` should handle JDC and Translator Proxy monitoring API changes.

## Ports

| Port | Service | Description |
|------|---------|-------------|
| 8080 | sv2-ui (Docker) | Web UI |
| 5173 | sv2-ui (dev) | Vite dev server |
| 3001 | sv2-ui (dev) | Backend API |
| 34255 | Translator | SV1 miners connect here |
| 9092 | Translator | Monitoring API |
| 34265 | JDC | Translator connects here (JD mode) |
| 9091 | JDC | Monitoring API (JD mode) |

## Tech Stack

- **React 18** + **TypeScript** - Frontend
- **Vite** - Build tool
- **Tailwind CSS** - Styling
- **React Query** - Data fetching
- **Express** - Backend API
- **Dockerode** - Docker orchestration

## Related Projects

- [stratum-mining/sv2-apps](https://github.com/stratum-mining/sv2-apps) - Translator, JDC, Pool, JDS
- [stratum-mining/stratum](https://github.com/stratum-mining/stratum) - SV2 protocol implementation

## License

MIT OR Apache-2.0
