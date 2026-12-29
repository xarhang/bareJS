# Deploy BareJS

Take an app from your computer to production: with Docker, on your own server, on Cloudflare Workers or on AWS Lambda.

| You want | Use |
| :--- | :--- |
| A container for any host that runs images | [Docker](#2-docker) |
| One server that you manage | [VPS with systemd and Caddy](#3-vps-with-systemd-and-caddy) |
| One server, everything in containers | [Docker Compose and Caddy](#4-docker-compose-with-caddy) |
| No server, close to the users | [Cloudflare Workers](#5-cloudflare-workers) |
| No server, inside AWS | [AWS Lambda](#6-aws-lambda) |

WebSocket, `app.cron()`, `barejs/queue` `barejs/grpc` and `listenCluster()` need a process that keeps running, so use Docker or a VPS for them.

The examples continue the app from [Getting Started](start.md): `app.ts` describes the app and `server.ts` starts it.

---

## 1. Before you deploy

- **Set `NODE_ENV=production`.** It turns off the start banner, the devtools and the hints for developers.
- **Pin the versions.** Commit `bun.lock` or `package-lock.json`, and install with `bun install --frozen-lockfile` or `npm ci`.
- **Keep secrets out of the code and out of the image.** Read them from `process.env`, and stop at the start when one is missing.
- **Add a health check.** `app.use(healthcheck())` answers on `/health`.
- **Tell BareJS about your proxy.** Without `trustProxy`, every visitor has the address of the proxy, so `rateLimit()` counts them all as one.
- **Add the protection that every public app needs:** [`securityHeaders()`, `cors()` and `rateLimit()`](start.md#6-add-what-every-app-needs).
- **Keep state outside the app** when you run several copies. `rateLimit()`, `idempotency()` and `memoryStore()` use the memory of one machine unless you pass a [`store`](guide.md#what-the-workers-share).

Add the health check to `app.ts`:

```typescript
import { BareJS, healthcheck } from 'barejs';

export const app = new BareJS();

app.use(healthcheck());
app.get('/', () => ({ hello: 'world' }));
```

This `server.ts` works in every section with a server. `TRUST_PROXY` and `HOST` are set below, where they are needed:

<!-- docs-check: skip imports the file above -->
```typescript
import { app } from './app.ts';

// The addresses of your proxy, for example TRUST_PROXY=127.0.0.1
if (process.env.TRUST_PROXY) app.trustProxy(process.env.TRUST_PROXY.split(','));

await app.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '0.0.0.0');
```

### What happens at a stop

`docker stop` and `systemctl restart` send `SIGTERM`. BareJS then takes no new requests, gives the running ones up to 5 seconds, and ends with exit code 0. WebSocket clients get close code `1001`.

An SSE stream that never ends holds up the stop for those 5 seconds. End it with [`app.shutdownSignal`](reference.md#2-barejs-application--routing-methods).

---

## 2. Docker

There is no build step: Bun and Node.js 24 run the TypeScript files directly. `Dockerfile` for Bun:

```dockerfile
FROM oven/bun:1.4-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
ENV NODE_ENV=production
USER bun
EXPOSE 3000
HEALTHCHECK --start-period=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["bun", "server.ts"]
```

`Dockerfile` for Node.js:

```dockerfile
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
USER node
EXPOSE 3000
HEALTHCHECK --start-period=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "server.ts"]
```

Add a `.dockerignore`, so that secrets and local packages stay out of the image:

```text
node_modules
.git
.env*
```

Build and run it:

```bash
docker build -t notes .
docker run -d --name notes -p 127.0.0.1:3000:3000 --env-file .env notes
curl http://localhost:3000/health
# {"status":"ok","uptimeMs":1382,"timestamp":"..."}
```

- **Start the program itself**, as in `CMD ["bun", "server.ts"]`. Behind `npm start` or a shell script, `SIGTERM` may not reach the app.
- **`-p 3000:3000` opens the port to the whole internet**, also past `ufw`. Keep `127.0.0.1:` in front when a proxy on the same machine serves the visitors.
- **Several CPU cores:** use [`listenCluster()`](guide.md#several-cpu-cores). It starts as many workers as the container has CPUs: two with `--cpus=2`, and with `--cpus=1` the app runs in one process, without extra workers.
- **uWebSockets.js** needs glibc 2.38 or later, so it does not run on `node:24-alpine` or `node:24-slim`. Use `node:24-trixie`, which also has the `git` that npm needs to install it.

---

## 3. VPS with systemd and Caddy

systemd starts the app with the machine and again after a crash. [Caddy](https://caddyserver.com/docs/install) gets the HTTPS certificate and passes the requests on. You need a server with Ubuntu or Debian, a domain whose DNS record points to it, and ports 80 and 443 open.

**1. Put the app on the server.** Install [Bun](https://bun.sh/docs/installation) so that `/usr/local/bin/bun` exists, then:

```bash
sudo useradd --system --home-dir /srv/notes --shell /usr/sbin/nologin notes
sudo git clone https://github.com/you/notes.git /srv/notes
cd /srv/notes && sudo bun install --frozen-lockfile --production
```

The files belong to `root` and the app runs as `notes`, so the app cannot change its own code. Give it a folder of its own for files that it writes, with `StateDirectory=notes` in the service (`/var/lib/notes`).

**2. Write the secrets** to `/etc/notes.env`, one `NAME=value` on each line, and close the file for others:

```bash
sudo touch /etc/notes.env && sudo chmod 600 /etc/notes.env
sudo nano /etc/notes.env
```

**3. Create the service** `/etc/systemd/system/notes.service`:

```ini
[Unit]
Description=Notes API
After=network-online.target
Wants=network-online.target

[Service]
User=notes
WorkingDirectory=/srv/notes
Environment=NODE_ENV=production PORT=3000 HOST=127.0.0.1 TRUST_PROXY=127.0.0.1
EnvironmentFile=/etc/notes.env
ExecStart=/usr/local/bin/bun server.ts
Restart=always
RestartSec=1
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

For Node.js, write `ExecStart=/usr/bin/node server.ts`. `HOST=127.0.0.1` keeps the app reachable only through Caddy.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now notes
systemctl status notes
journalctl -u notes -f      # the log
```

**4. Set up Caddy** in `/etc/caddy/Caddyfile`:

```text
api.example.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000 {
		lb_try_duration 10s
	}
}
```

```bash
sudo systemctl reload caddy
curl https://api.example.com/health
```

`lb_try_duration` lets a request wait while the app restarts, so visitors see no error. Caddy compresses the replies here, so the app does not need `compress()`.

**5. Update the app** later:

```bash
cd /srv/notes && sudo git pull
sudo bun install --frozen-lockfile --production
sudo systemctl restart notes
```

### Behind another proxy

`trustProxy` takes the addresses of the proxies, and `ctx.ip` becomes the last address in `X-Forwarded-For` that is not one of them. A visitor who sends a false `X-Forwarded-For` does not get through. Avoid `trustProxy(true)`: it takes the first address, which a visitor can write unless the proxy replaces the header.

When a CDN is in front of Caddy, set [`trusted_proxies`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies) in Caddy and add the address ranges of the CDN to `TRUST_PROXY`.

### gRPC next to the app

An app with [`barejs/grpc`](guide.md#grpc) has two ports: one for HTTP, one for gRPC. Caddy can show both as one address. It knows the gRPC calls by the name of the service in the path:

```text
api.example.com {
	encode zstd gzip
	@grpc path /shop.Orders/*
	reverse_proxy @grpc h2c://127.0.0.1:50051
	reverse_proxy 127.0.0.1:3000 {
		lb_try_duration 10s
	}
}
```

`h2c` is HTTP/2 without TLS: Caddy holds the certificate, so `grpc()` needs no `tls`. A client then calls `api.example.com:443` with TLS.

- **With `samePort: true`** there is one port. Keep the `@grpc` lines and write the port of the app in both places. Without them, Caddy sends the calls as HTTP/1.1, and gRPC does not work.
- **nginx and Kubernetes**: the settings are in the [reference](reference.md#grpc-same-port).
- **Docker**: with Bun, use `oven/bun:1.5-alpine`, because gRPC needs Bun 1.5. Without a proxy in the same network, open the second port as well: `-p 127.0.0.1:50051:50051`.
- **A load balancer in front** has to speak HTTP/2 to the app for gRPC. Many speak only HTTP/1.1 unless you switch it on.

---

## 4. Docker Compose with Caddy

The same on one server, with both parts in containers. Use the `Dockerfile` from [section 2](#2-docker). `compose.yaml`:

```yaml
services:
  app:
    build: .
    restart: unless-stopped
    env_file: .env
    environment:
      TRUST_PROXY: 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports: ['80:80', '443:443']
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data

volumes:
  caddy_data:
```

`Caddyfile`:

```text
api.example.com {
	encode zstd gzip
	reverse_proxy app:3000 {
		lb_try_duration 10s
	}
}
```

```bash
docker compose up -d --build        # start, and later update
docker compose logs -f app
```

- `TRUST_PROXY` holds the private ranges that Docker uses for its networks. This is safe because `app` has no `ports`: only Caddy can reach it.
- Keep the `caddy_data` volume. It holds the certificates.

---

## 5. Cloudflare Workers

Workers run `barejs/edge`, which has no `listen()`: export the app. `src/index.ts`:

```typescript
import { BareJS, healthcheck, securityHeaders } from 'barejs/edge';

interface Env {
  API_KEY: string;
}

const app = new BareJS<Env>()
  .use(securityHeaders(), healthcheck())
  .get('/', (ctx) => ({ hello: 'world', hasKey: Boolean(ctx.env.API_KEY) }));

export default app;
```

`wrangler.jsonc`:

```json
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "notes",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "secrets": { "required": ["API_KEY"] }
}
```

Try it on your computer. The local secrets are in `.dev.vars`, which does not belong in git:

```bash
npm install barejs
npm install --save-dev wrangler
echo 'API_KEY=dev-key' > .dev.vars
npx wrangler dev
```

Then deploy:

```bash
npx wrangler login
npx wrangler secret put API_KEY
npx wrangler deploy
```

For your own domain, add `"routes": [{ "pattern": "api.example.com", "custom_domain": true }]` to `wrangler.jsonc`.

- **Secrets are in `ctx.env`**, not in `process.env`.
- **Memory is not shared.** Cloudflare runs many copies of a Worker and ends them at any time. Give `rateLimit()` and `idempotency()` a [`store`](guide.md#what-the-workers-share).
- **`ctx.ip` works without `trustProxy`.**

More about this build is in the [guide](guide.md#edge-and-serverless). For Cloudflare Pages and Netlify, see the [adapters](guide.md#aws-lambda-cloudflare-pages--netlify-adapters).

---

## 6. AWS Lambda

`awsLambda()` turns an app into a Lambda handler. It works with function URLs, API Gateway (REST and HTTP) and load balancers. `index.ts`:

```typescript
import { BareJS, healthcheck } from 'barejs';
import { awsLambda } from 'barejs/aws-lambda';

const app = new BareJS();

app.use(healthcheck());
app.get('/', () => ({ hello: 'world' }));

export const handler = awsLambda(app);
```

This `template.yaml` for [AWS SAM](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) bundles the code and gives it a public URL:

```yaml
AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31

Resources:
  Api:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: .
      Handler: index.handler
      Runtime: nodejs24.x
      MemorySize: 512
      Timeout: 15
      Environment:
        Variables:
          NODE_ENV: production
      FunctionUrlConfig:
        AuthType: NONE # public: the app itself checks who may do what
    Metadata:
      BuildMethod: esbuild
      BuildProperties:
        EntryPoints: [index.ts]
        Format: esm
        OutExtension: [.js=.mjs]
        Target: node24

Outputs:
  Url:
    Value: !GetAtt ApiUrl.FunctionUrl
```

```bash
npm install barejs esbuild
sam build
sam deploy --guided       # prints the URL at the end
```

`esbuild` is a normal dependency here, because `sam build` does not install development packages. It does not end up in the bundle.

- **`ctx.ip` works without `trustProxy`.** It comes from the event.
- **A reply is sent when it is complete.** An SSE stream arrives in one piece at its end, and there is no WebSocket.
- **Work after the reply stops**, because Lambda freezes the process. Send it to a queue such as SQS.
- **Memory is not shared** between the copies that Lambda starts, so pass a [`store`](guide.md#what-the-workers-share) here too.

---

## 7. Vercel Functions & Edge

`barejs/vercel` adapts any `BareEdge` (or `BareJS`) app to Vercel's Web Fetch handler format (`{ fetch }` or named HTTP method exports). `api/index.ts`:

```typescript
import { BareEdge } from 'barejs/edge';
import { handle } from 'barejs/vercel';

const app = new BareEdge();

app.get('/api/hello', () => ({ hello: 'vercel' }));
app.post('/api/echo', async (ctx) => ctx.json(await ctx.jsonBody()));

export const GET = handle(app);
export const POST = handle(app);
```

To route every path through one function, export `{ fetch: handle(app) }` and add a `vercel.json` rewrite:

```json
{
  "rewrites": [{ "source": "/api/(.*)", "destination": "/api/index" }]
}
```

- `ctx.ip` is the address that Vercel reports, so `rateLimit()` needs no `trustProxy`. `ctx.env` holds `process.env`.
- `context.waitUntil` is forwarded to `ctx.executionCtx.waitUntil` when present.
- Use `barejs/edge` for Vercel Edge Runtime (zero `node:*` imports).

---

## 8. Cloud Run & Fly.io

Both platforms run the Docker images from [Docker](#2-docker) and pass the listening port through `PORT`.

### Google Cloud Run (HTTP + optional gRPC on one port)

Deploy the container with `--use-http2` when serving HTTP and gRPC together via `grpc({ samePort: true, services })`:

```bash
gcloud run deploy my-api \
  --source . \
  --region asia-southeast1 \
  --port 8080 \
  --use-http2 \
  --set-env-vars NODE_ENV=production
```

### Fly.io

`fly.toml`:

```toml
app = "my-barejs-api"
primary_region = "sin"

[env]
  NODE_ENV = "production"
  PORT = "3000"

[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true

[[http_service.checks]]
  path = "/health"
  interval = "15s"
  timeout = "2s"
```

- **Shared state across instances**: use `redisClientStore(redis)` or `upstashStore(...)` from `barejs/store` for `cache()`, `app.cron()` and `defineWorkflow()`, and `redisStore(redis)` from `barejs` for `rateLimit()` and `idempotency()`. [Which one to choose](guide.md#choose-a-store).
- **Multi-vCPU containers**: use `listenCluster()`, which follows the container CPU quota automatically.

---

## What we tested

With BareJS 0.3.16: both Docker images, the Compose setup and the systemd service behind Caddy, including restarts under traffic without a failed request. The Worker ran in `wrangler dev`, and the Lambda bundle from `sam build` answered test events on Node.js 24.

The Caddy settings for gRPC ran with BareJS 0.90.0 and Caddy 2.10, with one port and with two.

Not tested: the upload to a real Cloudflare or AWS account, and the certificate for a real domain. If a step does not work for you, please [open an issue](https://github.com/xarhang/bareJS/issues).
