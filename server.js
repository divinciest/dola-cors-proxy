/**
 * Generic CORS-forwarding proxy — no dependencies, Node built-ins + global fetch only (Node 18+).
 *
 * Why this exists: some OpenAI-compatible LLM APIs (NVIDIA NIM's integrate.api.nvidia.com is the first
 * confirmed case) send NO `Access-Control-Allow-Origin` header at all, so a browser blocks the request
 * before it ever reaches the network tab — no amount of client-side header tweaking fixes that, the
 * FORBIDDEN response never even arrives. The only fix is a server-side hop that isn't subject to CORS,
 * which re-adds permissive CORS headers on the way back to the browser.
 *
 * Contract (kept 1:1 with DOLA Hover's client, src/hover/lib/omniRouteEngine.ts's proxyFetch()):
 *   POST/GET/... to  ANY path on this server, with header:
 *     X-Target-Url: <the exact full URL to forward to>
 *   All other request headers (Authorization, Content-Type, Client-Agent, etc.) and the body are
 *   forwarded verbatim. The response status/body come back unchanged, with CORS headers added.
 *
 * This makes the proxy fully generic — it doesn't know about NVIDIA, OpenAI, or any specific provider;
 * it just relays whatever URL the caller names. That's also why SSRF_GUARD (below) exists: an open relay
 * MUST refuse to forward to internal/loopback/cloud-metadata addresses, or it becomes a way for anyone on
 * the internet to probe this server's own private network.
 */

const http = require("http");

const PORT = process.env.PORT || 8787;

// Optional hostname allowlist (comma-separated, e.g. "integrate.api.nvidia.com,api.some-other.com"). When
// set, ONLY these hosts may be forwarded to — recommended once you know which provider(s) you're proxying
// for. Left unset by default so this works immediately for any provider without extra config.
const ALLOWED_HOSTS = (process.env.ALLOWED_TARGET_HOSTS || "")
  .split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

// Minimal SSRF guard: block loopback/private/link-local/cloud-metadata targets regardless of ALLOWED_HOSTS,
// since an open relay that forwards arbitrary headers+bodies into its own private network is a real risk.
function isBlockedHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0") return true;
  if (h === "169.254.169.254" || h === "metadata.google.internal") return true; // cloud metadata endpoints
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(h)) return true;
  return false;
}

// Hop-by-hop / proxy-control headers stripped before forwarding — everything else (Authorization,
// Content-Type, Client-Agent, anthropic-dangerous-direct-browser-access, ...) passes through untouched so
// this stays generic across providers instead of hardcoding a per-provider header allowlist.
const STRIP_REQUEST_HEADERS = new Set([
  "host", "connection", "content-length", "origin", "referer", "cookie",
  "x-target-url", "x-target-base", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
]);
const STRIP_RESPONSE_HEADERS = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection",
  "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers",
]);

function setCors(res, req) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  const reqHeaders = req.headers["access-control-request-headers"];
  res.setHeader("Access-Control-Allow-Headers", reqHeaders || "Content-Type, Authorization, X-Target-Url, Client-Agent, anthropic-dangerous-direct-browser-access");
  res.setHeader("Access-Control-Expose-Headers", "*");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCors(res, req);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("dola-cors-proxy: ok. POST with header X-Target-Url: <full url to forward to>.\n");
    return;
  }

  const targetUrl = req.headers["x-target-url"];
  if (!targetUrl) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Missing required header X-Target-Url — this proxy forwards to whatever full URL you name there, e.g. https://integrate.api.nvidia.com/v1/chat/completions" }));
    return;
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `X-Target-Url is not a valid absolute URL: ${targetUrl}` }));
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `X-Target-Url must be http(s), got ${parsed.protocol}` }));
    return;
  }
  if (isBlockedHost(parsed.hostname)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Refusing to forward to internal/loopback/cloud-metadata host: ${parsed.hostname}` }));
    return;
  }
  if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.includes(parsed.hostname.toLowerCase())) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Host ${parsed.hostname} is not in ALLOWED_TARGET_HOSTS` }));
    return;
  }

  const forwardHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!STRIP_REQUEST_HEADERS.has(k.toLowerCase()) && v !== undefined) forwardHeaders[k] = v;
  }

  try {
    const body = (req.method === "GET" || req.method === "HEAD") ? undefined : await readBody(req);
    const upstream = await fetch(parsed.toString(), {
      method: req.method,
      headers: forwardHeaders,
      body,
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const headersOut = {};
    upstream.headers.forEach((v, k) => { if (!STRIP_RESPONSE_HEADERS.has(k.toLowerCase())) headersOut[k] = v; });
    res.writeHead(upstream.status, headersOut);
    res.end(buf);
  } catch (e) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Upstream fetch failed: ${(e && e.message) || e}` }));
  }
});

server.listen(PORT, () => {
  console.log(`dola-cors-proxy listening on :${PORT}`);
});
