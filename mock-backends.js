/**
 * mock-backends.js
 * Spins up four tiny HTTP servers (3000-3003) and one WebSocket server (3004)
 * so you can test the proxy end-to-end without any real microservices.
 * Run with:  node mock-backends.js
 */
"use strict";

const http = require("http");
const { WebSocketServer } = require("ws");

function makeService(port, name) {
  const srv = http.createServer((req, res) => {
    console.log(`[${name}] ${req.method} ${req.url}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie":   `${name.toLowerCase()}-session=abc123; HttpOnly; Path=/`,
    });
    res.end(JSON.stringify({
      service:   name,
      method:    req.method,
      url:       req.url,
      headers:   req.headers,
      timestamp: new Date().toISOString(),
    }));
  });
  srv.listen(port, "127.0.0.1", () =>
    console.log(`[${name}] listening on http://127.0.0.1:${port}`)
  );
  return srv;
}

makeService(3000, "Default");
makeService(3001, "Users");
makeService(3002, "Products");
makeService(3003, "Orders");

// WebSocket echo server on port 3004
const wss = new WebSocketServer({ port: 3004, host: "127.0.0.1" });
wss.on("listening", () =>
  console.log("[WS] echo server listening on ws://127.0.0.1:3004")
);
wss.on("connection", (ws, req) => {
  console.log(`[WS] client connected  ${req.socket.remoteAddress}`);
  ws.send(JSON.stringify({ event: "connected", timestamp: new Date().toISOString() }));
  ws.on("message", data => {
    console.log(`[WS] received: ${data}`);
    ws.send(JSON.stringify({ event: "echo", data: data.toString(), timestamp: new Date().toISOString() }));
  });
  ws.on("close",  ()  => console.log("[WS] client disconnected"));
  ws.on("error",  err => console.error("[WS] error:", err.message));
});
