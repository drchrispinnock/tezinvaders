// Plain Node HTTP server for the verifier. Node 22.18+ runs it directly:
//   VERIFIER_SECRET_KEY=edsk… [PORT=8787] node verifier/server.ts
// Put it behind HTTPS (a reverse proxy or a Lambda, see verifier/lambda.ts) and point the site's
// VITE_VERIFIER_URL at it.

import { createServer } from "node:http";
import { CORS_HEADERS, MAX_BODY_BYTES, MemoryLimiter, handle, keysFromEnv } from "./http.ts";

const keys = keysFromEnv();
const port = Number(process.env.PORT ?? 8787);
const limiter = new MemoryLimiter();

createServer((req, res) => {
  let body = "";
  let tooLarge = false;
  req.on("data", (chunk: Buffer) => {
    if (tooLarge) return;
    if (body.length + chunk.length > MAX_BODY_BYTES) {
      // Answer 413 now and stop reading; the connection closes once the reply is sent.
      tooLarge = true;
      body = "";
      res.writeHead(413, { ...CORS_HEADERS, Connection: "close" });
      res.end(JSON.stringify({ error: "request too large" }), () => req.destroy());
      return;
    }
    body += chunk.toString("utf8");
  });
  req.on("end", () => {
    if (tooLarge) return;
    void handle(req.method ?? "GET", new URL(req.url ?? "/", "http://x").pathname, body, keys, { ip: req.socket.remoteAddress ?? "unknown", limiter })
      .then((r) => { res.writeHead(r.status, CORS_HEADERS); res.end(r.body); });
  });
}).listen(port, () => console.log(`verifier listening on http://localhost:${port}`));
