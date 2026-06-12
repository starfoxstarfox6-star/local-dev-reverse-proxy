"use strict";

require("dotenv").config();
const http      = require("http");
const https     = require("https");
const fs        = require("fs");
const path      = require("path");
const httpProxy = require("http-proxy");
const chalk     = require("chalk");

// ─────────────────────────────────────────────────────────────────────────────
// 1.  CONFIGURATION
// ─────────────────────────────────────────────────────────────────────────────

const CONFIG = {
  proxy: {
    port:      Number(process.env.PROXY_PORT)   || 8080,
    host:      process.env.PROXY_HOST            || "127.0.0.1",
    timeout:   Number(process.env.PROXY_TIMEOUT) || 10_000,
    keepAlive: true,
  },

  // Route table: path-prefix → upstream target (longest prefix wins)
  routes: {
    "/api/users":    process.env.USERS_SERVICE    || "http://127.0.0.1:3001",
    "/api/products": process.env.PRODUCTS_SERVICE || "http://127.0.0.1:3002",
    "/api/orders":   process.env.ORDERS_SERVICE   || "http://127.0.0.1:3003",
    "/ws":           process.env.WS_SERVICE        || "http://127.0.0.1:3004",
    "/":             process.env.DEFAULT_SERVICE   || "http://127.0.0.1:3000",
  },

  cors: {
    allowedOrigins: (process.env.CORS_ORIGINS || "http://localhost:3000,http://127.0.0.1:3000").split(","),
    allowedMethods: "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS",
    allowedHeaders: "Content-Type,Authorization,X-Requested-With,X-Request-ID",
    exposedHeaders: "X-Request-ID,X-Response-Time",
    maxAge:         "86400",
    credentials:    true,
  },

  tls: {
    enabled: process.env.TLS_ENABLED === "true",
    key:     process.env.TLS_KEY  || path.join(__dirname, "certs", "key.pem"),
    cert:    process.env.TLS_CERT || path.join(__dirname, "certs", "cert.pem"),
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// 2.  LOGGER
// ─────────────────────────────────────────────────────────────────────────────

const log = {
  info:  (...a) => console.log (chalk.cyan  ("[INFO] "), new Date().toISOString(), ...a),
  warn:  (...a) => console.warn(chalk.yellow("[WARN] "), new Date().toISOString(), ...a),
  error: (...a) => console.error(chalk.red  ("[ERROR]"), new Date().toISOString(), ...a),
  debug: (...a) => process.env.DEBUG && console.log(chalk.gray("[DEBUG]"), ...a),
};

// ─────────────────────────────────────────────────────────────────────────────
// 3.  ROUTE RESOLVER  (longest-prefix match)
// ─────────────────────────────────────────────────────────────────────────────

function resolveTarget(pathname) {
  const prefixes = Object.keys(CONFIG.routes).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (pathname.startsWith(prefix)) return CONFIG.routes[prefix];
  }
  return CONFIG.routes["/"];
}

// ─────────────────────────────────────────────────────────────────────────────
// 4.  CORS HEADERS
// ─────────────────────────────────────────────────────────────────────────────

function buildCorsHeaders(requestOrigin) {
  const { allowedOrigins, allowedMethods, allowedHeaders,
          exposedHeaders, maxAge, credentials } = CONFIG.cors;

  const origin = allowedOrigins.includes(requestOrigin)
    ? requestOrigin
    : allowedOrigins[0];

  return {
    "Access-Control-Allow-Origin":      origin,
    "Access-Control-Allow-Methods":     allowedMethods,
    "Access-Control-Allow-Headers":     allowedHeaders,
    "Access-Control-Expose-Headers":    exposedHeaders,
    "Access-Control-Max-Age":           maxAge,
    "Access-Control-Allow-Credentials": String(credentials),
    "Vary": "Origin",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5.  HEADER MANIPULATION
// ─────────────────────────────────────────────────────────────────────────────

function rewriteRequestHeaders(req, target) {
  const targetUrl  = new URL(target);
  const requestId  = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  req.headers["host"] = targetUrl.host;

  if (req.headers["origin"]) {
    req.headers["origin"] = targetUrl.origin;
  }
  if (req.headers["referer"]) {
    req.headers["referer"] = req.headers["referer"]
      .replace(/^https?:\/\/[^/]+/, targetUrl.origin);
  }

  req.headers["x-forwarded-for"]   = req.socket?.remoteAddress || "unknown";
  req.headers["x-forwarded-proto"] = req.socket?.encrypted ? "https" : "http";
  req.headers["x-forwarded-host"]  = req.headers["host"];
  req.headers["x-request-id"]      = requestId;

  // Strip hop-by-hop headers
  ["connection","keep-alive","proxy-authenticate","proxy-authorization",
   "te","trailers","transfer-encoding","upgrade"]
    .forEach(h => delete req.headers[h]);

  log.debug(`[REQ] ${req.method} ${req.url} → ${target}  id=${requestId}`);
  return requestId;
}

function rewriteResponseHeaders(proxyRes, req, requestId, startTime) {
  const cors = buildCorsHeaders(req.headers["origin"] || "");
  Object.entries(cors).forEach(([k, v]) => proxyRes.headers[k] = v);

  delete proxyRes.headers["x-powered-by"];
  delete proxyRes.headers["server"];

  proxyRes.headers["x-response-time"] = `${Date.now() - startTime}ms`;
  proxyRes.headers["x-request-id"]    = requestId;

  log.debug(`[RES] ${proxyRes.statusCode} id=${requestId} ` +
            `time=${proxyRes.headers["x-response-time"]}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 6.  COOKIE FORWARDING
//     Strips Domain binding and relaxes flags for localhost development.
// ─────────────────────────────────────────────────────────────────────────────

function rewriteSetCookieHeaders(proxyRes) {
  const setCookie = proxyRes.headers["set-cookie"];
  if (!setCookie) return;
  proxyRes.headers["set-cookie"] = setCookie.map(c =>
    c.replace(/;\s*Domain=[^;]*/gi,  "")   // remove domain lock
     .replace(/;\s*Secure/gi,         "")   // allow http://localhost
     .replace(/;\s*SameSite=\w+/gi,   "; SameSite=Lax")
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 7.  PROXY INSTANCE
// ─────────────────────────────────────────────────────────────────────────────

const proxy = httpProxy.createProxyServer({
  changeOrigin:            false,
  preserveHeaderKeyCase:   true,
  proxyTimeout:            CONFIG.proxy.timeout,
  timeout:                 CONFIG.proxy.timeout,
  agent: new http.Agent({
    keepAlive:      CONFIG.proxy.keepAlive,
    keepAliveMsecs: 1_000,
    maxSockets:     256,
    maxFreeSockets: 32,
    timeout:        CONFIG.proxy.timeout,
  }),
});

proxy.on("proxyRes", (proxyRes, req) => {
  rewriteSetCookieHeaders(proxyRes);
  rewriteResponseHeaders(proxyRes, req, req.__requestId, req.__startTime);
});

proxy.on("error", (err, req, res) => {
  log.error(`Proxy error [${err.code || err.message}] ${req.method} ${req.url}`);

  if (res.destroyed || res.headersSent) {
    if (!res.destroyed) res.destroy();
    return;
  }

  const map = {
    ECONNREFUSED: [503, "Service Unavailable — upstream refused connection"],
    ECONNRESET:   [502, "Bad Gateway — connection reset by upstream"],
    ETIMEDOUT:    [504, "Gateway Timeout"],
    ENOTFOUND:    [502, "Bad Gateway — upstream hostname not resolved"],
  };
  const [statusCode, message] = map[err.code] || [502, "Bad Gateway"];

  res.writeHead(statusCode, {
    "Content-Type":  "application/json",
    "Cache-Control": "no-store",
    ...buildCorsHeaders(req.headers["origin"] || ""),
  });
  res.end(JSON.stringify({ error: message, code: err.code, requestId: req.__requestId }));
});

// ─────────────────────────────────────────────────────────────────────────────
// 8.  HTTP REQUEST HANDLER
// ─────────────────────────────────────────────────────────────────────────────

function handleRequest(req, res) {
  req.__startTime = Date.now();

  if (req.url === "/__proxy/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", uptime: process.uptime(), routes: CONFIG.routes }));
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, buildCorsHeaders(req.headers["origin"] || ""));
    res.end();
    return;
  }

  const target    = resolveTarget(req.url);
  req.__requestId = rewriteRequestHeaders(req, target);

  log.info(`${req.method.padEnd(7)} ${req.url.padEnd(40)} → ${target}`);
  proxy.web(req, res, { target });
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.  WEBSOCKET UPGRADE HANDLER
// ─────────────────────────────────────────────────────────────────────────────

function handleUpgrade(req, socket, head) {
  const target    = resolveTarget(req.url);
  req.__requestId = rewriteRequestHeaders(req, target);

  log.info(`WS     ${req.url.padEnd(40)} → ${target}`);

  socket.on("error", err => {
    log.warn(`WS socket error [${err.code || err.message}] id=${req.__requestId}`);
    if (!socket.destroyed) socket.destroy();
  });

  proxy.ws(req, socket, head, { target }, err => {
    if (!err) return;
    log.error(`WS proxy error [${err.code || err.message}] on ${req.url}`);
    if (!socket.destroyed) {
      socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      socket.destroy();
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. SERVER CREATION
// ─────────────────────────────────────────────────────────────────────────────

let server;
if (CONFIG.tls.enabled) {
  server = https.createServer(
    { key: fs.readFileSync(CONFIG.tls.key), cert: fs.readFileSync(CONFIG.tls.cert) },
    handleRequest
  );
  log.info("TLS termination enabled");
} else {
  server = http.createServer(handleRequest);
}

server.on("upgrade", handleUpgrade);

// ─────────────────────────────────────────────────────────────────────────────
// 11. SOCKET-LEVEL RESILIENCE
// ─────────────────────────────────────────────────────────────────────────────

server.keepAliveTimeout = 65_000;
server.headersTimeout   = 66_000;

server.on("connection", socket => {
  socket.setTimeout(CONFIG.proxy.timeout);
  socket.on("timeout", () => {
    log.warn(`Idle socket timeout — destroying ${socket.remoteAddress}`);
    socket.destroy();
  });
  socket.on("error", err => {
    if (err.code !== "ECONNRESET") log.error(`Socket error: ${err.message}`);
  });
});

server.on("clientError", (err, socket) => {
  log.warn(`Client error [${err.code}]`);
  if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. PROCESS-LEVEL GUARDS + GRACEFUL SHUTDOWN
// ─────────────────────────────────────────────────────────────────────────────

process.on("uncaughtException",   err     => { log.error(`Uncaught exception: ${err.message}\n${err.stack}`); });
process.on("unhandledRejection",  reason  => { log.error(`Unhandled rejection: ${reason}`); });

function shutdown(signal) {
  log.info(`${signal} received — draining connections…`);
  server.close(() => { log.info("All connections closed. Bye."); process.exit(0); });
  setTimeout(() => { log.warn("Force-exit after drain timeout."); process.exit(1); }, 10_000);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));

// ─────────────────────────────────────────────────────────────────────────────
// 13. START
// ─────────────────────────────────────────────────────────────────────────────

server.listen(CONFIG.proxy.port, CONFIG.proxy.host, () => {
  log.info(`Reverse proxy listening → http${CONFIG.tls.enabled ? "s" : ""}://${CONFIG.proxy.host}:${CONFIG.proxy.port}`);
  log.info("Route table:");
  Object.entries(CONFIG.routes).forEach(([p, t]) => log.info(`  ${p.padEnd(20)} → ${t}`));
});
