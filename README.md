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

### Host-Provisioned Admin Credentials

Packagers and supervisors (such as StartOS, Umbrel, Docker Compose, or systemd)
can provision and rotate the admin password before the UI is first opened, so
the instance is never left unclaimed:

- **Password file (preferred):** set `SV2_UI_ADMIN_PASSWORD_FILE` to a file
  containing the admin password (minimum 8 characters; a single trailing
  newline is stripped). On startup, `sv2-ui` hashes the password into
  `CONFIG_DIR/credential.json` (`0600`) and updates it whenever the file
  changes on restart.
- **Environment variable:** set `SV2_UI_ADMIN_PASSWORD` (cleared from
  `process.env` immediately after hashing at startup). Set only one of
  `SV2_UI_ADMIN_PASSWORD_FILE` or `SV2_UI_ADMIN_PASSWORD`; if either variable
  is present but empty, startup fails rather than leaving the instance
  unclaimed.
- On an install that already has a password, the host-managed one replaces it
  at the next start, and the recovery key stops working.
- When either variable is used, in-app password changes and recovery keys are
  disabled so host-managed credentials cannot drift out of sync. **Reset
  setup** asks for the host-managed password, and leaves the credential and
  active session in place.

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

## Running Without Docker

By default `sv2-ui` starts Translator Proxy and JD Client itself, as Docker
containers. When something else already runs them (StartOS, Docker Compose,
systemd, Kubernetes), start `sv2-ui` with `SV2_UI_STACK=external`. It then only
reads their monitoring APIs: it never contacts a Docker daemon, and it never
starts, stops or restarts them, also not when it exits.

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

Replace `translator` and `jdc` with the names or addresses of your services.
With `--network host` on Linux they are `http://127.0.0.1:9092` and
`http://127.0.0.1:9091`. The volume keeps the admin password and the Telegram
settings.

| Variable | Value |
|---|---|
| `SV2_UI_STACK` | `docker` (the default) or `external`. |
| `TRANSLATOR_MONITORING_URL` | Required. The address of the Translator's monitoring API, without any `/api` path: `http://translator:9092`. |
| `JDC_MONITORING_URL` | Optional. The address of JD Client's monitoring API, in the same form. Leave it out when there is no JD Client. |

`sv2-ui` does not start when one of them is wrong: an unknown `SV2_UI_STACK`, a
missing or malformed address, an address that holds an `/api` path, or an
address given without `SV2_UI_STACK=external`.

**Translator Proxy and JD Client must be from sv2-apps v0.10.0 or newer.** From
that release on they say on `/api/v1/state` whether they are mining, which is
what the dashboard goes by. An older one is reported as too old.

To keep the first visitor from choosing the admin password, set it from the
host: see [Host-Provisioned Admin Credentials](#host-provisioned-admin-credentials).
`GET /api/health` answers without a login as soon as `sv2-ui` serves, and can be
used as its health check. It says nothing about mining.

### What the Dashboard Shows

- **Mining is running** while the Translator says it is ready, which is while
  it accepts miners. When it is not, the dashboard shows the reason the
  Translator gives, for example that no upstream is configured. A Translator
  that lost its pool is shown as reconnecting for two minutes and as offline
  after that, and the Telegram start and stop alerts follow the same rule.
- **A Translator that does not answer at all** is reported as stopped at once
  when there is no JD Client, without the two minutes: `sv2-ui` cannot tell a
  Translator that is down from a monitoring API it cannot reach. With JD
  Client in use, it is shown as reconnecting first.
- **JD Client is part of the setup** when `JDC_MONITORING_URL` is set and JD
  Client serves at least one client, be it the Translator or a miner connected
  to it directly. A JD Client that runs but that nothing connects to leaves
  the dashboard on the Translator alone. One that was in use is taken out of
  the picture once it has served no client for a minute while the Translator
  is ready.
- Without `JDC_MONITORING_URL`, miners connected directly to JD Client do not
  appear.

### What Is Not Available

The server reports what it can do on `/api/status`, and each control and API
route checks its own entry:

| Capability | Controls and routes | With Docker | `SV2_UI_STACK=external` |
|---|---|---|---|
| `setup` | Setup wizard, Reset setup, Bitcoin node discovery and validation | On | Off |
| `settings` | Settings > Configuration, **Point your miners to** | On | Off |
| `lifecycle` | Start, Stop, Restart, restart of a Translator that stopped | On | Off |
| `logs` | Settings > Logs and the log export | On | Off |
| `diagnostics` | Pool in use, fallback pool and solo fallback, failure banners read from the logs, Telegram **Pool failover** alert | On | Off |

So the dashboard does not show, until `sv2-apps` reports them on its monitoring
API:

- The pool in use, a switch to a fallback pool and the solo fallback, on the
  dashboard and in Telegram (the **Pool failover** toggle is hidden). The block
  found, best difficulty, start and stop, worker, rejected share and summary
  messages still work.
- The failure banners read from the container logs. The reason each
  application gives for not mining takes their place.
- **Point your miners to**: whoever runs the applications chooses their ports
  and JD Client's keys.
- The **Best Diff** column of the workers table, which is only right when the
  Translator runs with `aggregate_channels = false`, something `sv2-ui` cannot
  check here. The **Best Difficulty** tile still works.
- The `sv2-apps` versions on the Support page.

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
| Luxor | Pool (No-JD) | Available |
| [MiningHashPool Together](https://mininghashpool.com/together/btc/) | Pool (No-JD) | Available |
| SRI Solo Pool | Pool (JD) / Solo | Testing |
| Blitzpool | Solo | Available |
| [MiningHashPool SOLO](https://mininghashpool.com/pool/btc/) | Solo | Available |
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

JD mode supports Bitcoin Core 30.x, 31.x and 32.x over IPC. JDC reads the node's major version every time it connects to it, so there is no version to choose, and a node that changes version is picked up when it comes back.

On Bitcoin Core 32.x, JDC reads the version with the `getnetworkinfo` RPC, which it sends over the IPC socket under an empty user name. A node that sets `rpcwhitelist` has to allow that call with `rpcwhitelist=:getnetworkinfo`. Without it JDC cannot mine, and the dashboard says why. It does the same for a node on a version it does not support.

When JDC cannot reach the node, also after the node restarts, `sv2-ui` reports mining as stopped and starts it again, from new containers, once the node answers on its socket.

The setup wizard still looks for a running node over RPC in the default data directories. It prefills the connection from the node it finds, and does not go on while that node is syncing or on an unsupported version. Starting mining does not need that RPC access.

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
