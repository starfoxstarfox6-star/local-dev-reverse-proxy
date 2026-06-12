# Local Dev Reverse Proxy

A self-hosted, educational reverse proxy for local microservices development,
built with Node.js and `http-proxy`.

## Quick Start

```bash
npm install          # install dependencies
npm run dev:all      # start mock backends + proxy (with auto-reload)
```

## Scripts

| Command         | Description                                    |
|-----------------|------------------------------------------------|
| `npm start`     | Start the proxy (production)                   |
| `npm run dev`   | Start the proxy with nodemon (auto-reload)     |
| `npm run mock`  | Start mock backend services on ports 3000-3004 |
| `npm run dev:all` | Start everything together                    |

## Route Table (default)

| Prefix          | Upstream                  |
|-----------------|---------------------------|
| `/api/users`    | `http://127.0.0.1:3001`   |
| `/api/products` | `http://127.0.0.1:3002`   |
| `/api/orders`   | `http://127.0.0.1:3003`   |
| `/ws`           | `http://127.0.0.1:3004`   |
| `/`             | `http://127.0.0.1:3000`   |

## Health Check

```bash
curl http://127.0.0.1:8080/__proxy/health
```

## TLS (optional)

```bash
mkdir certs
openssl req -x509 -newkey rsa:4096 -keyout certs/key.pem \
  -out certs/cert.pem -days 365 -nodes -subj "/CN=localhost"
```

Then set `TLS_ENABLED=true` in `.env`.

## Testing WebSocket

```js
const ws = new WebSocket("ws://127.0.0.1:8080/ws");
ws.onmessage = e => console.log(JSON.parse(e.data));
ws.onopen    = () => ws.send("hello proxy");
```
