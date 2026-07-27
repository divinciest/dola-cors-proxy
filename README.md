# dola-cors-proxy

A tiny, dependency-free CORS-forwarding proxy for [DOLA Studio](https://github.com/) Hover's Omni engine.

Some OpenAI-compatible LLM APIs (e.g. **NVIDIA NIM** — `integrate.api.nvidia.com`) send no
`Access-Control-Allow-Origin` header at all, so a browser refuses to even let JavaScript see the response —
there is no client-side fix. This server sits between the browser and the provider: the browser talks to
*this* server (which does allow CORS), and this server relays the request to the real provider and CORS-annotates
the response on the way back.

## Contract

Send any request (GET/POST/...) to this server's root, with a required header:

```
X-Target-Url: https://integrate.api.nvidia.com/v1/chat/completions
```

Every other header (`Authorization`, `Content-Type`, etc.) and the request body are forwarded verbatim to that
URL. The response status, body, and headers come back unchanged (CORS headers added). This makes the proxy
generic — it has no knowledge of NVIDIA or any specific provider, it just relays whatever URL you name.

## Deploy on Render

1. Push this repo to GitHub (public or private).
2. [Render dashboard → New → Web Service](https://dashboard.render.com/web/new?onboarding=active).
3. Connect the repo. Render auto-detects Node; leave build command empty (or `npm install`, there are no
   dependencies) and start command as `npm start` / `node server.js`.
4. Once deployed, copy the service's public URL (e.g. `https://dola-cors-proxy.onrender.com`) and paste it
   into DOLA Studio → Hover → Connect your AI → Omni → pick a provider that needs a proxy → **Proxy URL**.

## Security notes

- This is an **open relay** by default — it will forward to any `https://`/`http://` URL you tell it to,
  except loopback/private/link-local/cloud-metadata addresses (blocked unconditionally to protect Render's
  own network).
- To restrict it to specific providers, set the `ALLOWED_TARGET_HOSTS` environment variable to a
  comma-separated hostname list, e.g. `ALLOWED_TARGET_HOSTS=integrate.api.nvidia.com`.
- No request logging, no request storage — it streams through.
