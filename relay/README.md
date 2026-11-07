# trellis-relay (Cloudflare)

Hosted twin of the Trellis realtime relay (`trellis/server` `createRealtimeRelay`,
run locally by `scripts/relay.mjs`). Same wire contract, so clients only change the
base URL. Room-agnostic: museum uses `world:<room>`, other Trellis apps use their own
room ids against the same Worker.

| Surface | Contract |
| --- | --- |
| `WS /rt/<room>` | Each JSON frame goes out to every *other* socket in the room. `v:1` Trellis frames are recorded, and a newcomer gets one `replay` frame on `hello`, or after 250 ms if it never says hello. An empty room drops its replay state. |
| `/blob…` | Content-addressed store on R2: `PUT /blob` → `{hash}`, `GET`/`HEAD /blob/<sha256>` (ETag, 304, Range), `GET /blob` lists, `GET`/`PUT /blob/<sha256>/meta`. |
| `GET /` | Health check. |

**Shape:** one Durable Object per room (`idFromName(room)`), using the WebSocket
Hibernation API, so an idle room costs nothing. Replay state is in memory and
disposable by contract; the Trellis presence heartbeat heals it if the object is
evicted. Realtime state never persists here. The relay forwards and never owns
state.

## Commands (from the repo root)

```bash
pnpm relay:dev                       # wrangler dev on :8787 (local DO + R2, no account needed)
pnpm test:relay                      # contract smoke against :8787
pnpm test:relay http://localhost:8231   # same smoke against the Node relay (parity check)
pnpm relay:types                     # generate worker-configuration.d.ts (gitignored): run before typechecking, and after editing wrangler.jsonc
cd relay && ../node_modules/.bin/tsc -p tsconfig.json   # typecheck the Worker
just deploy --stub                   # dry run: bundle + print the app env it would set
pnpm relay:deploy                    # deploy the Worker (needs CLOUDFLARE_API_TOKEN)
```

Cross-browser e2e (two isolated browser contexts; only the relay connects them):

```bash
PW_RELAY_URL=ws://localhost:8787/rt pnpm exec playwright test relay-cross-browser
# against a production build that has VITE_RELAY_URL baked in:
PW_BASE_URL=http://localhost:4173 PW_RELAY_URL=ws://localhost:8787/rt PW_RELAY_BAKED=1 pnpm exec playwright test relay-cross-browser
```

Playwright 1.52 hangs on Node 24. Run it under Node 22 (`.nvmrc`).

## Deploy

**Live:** `https://trellis-relay.tbrew1023.workers.dev` (deployed 2026-11-06, realtime only:
R2 is not enabled on the account yet, so `/blob` answers 503 `blob_store_disabled` and the
health check reports `"blob": null`).

1. Use a token with **Workers Scripts: Edit** (plus **Workers R2 Storage: Edit** once blobs are on), set as `CLOUDFLARE_API_TOKEN`.
2. `pnpm relay:deploy` → `https://trellis-relay.<subdomain>.workers.dev`
3. Build the app with `VITE_RELAY_URL=wss://<host>/rt` and `VITE_RELAY_HTTP=https://<host>`
   (`just deploy --app-only` with `RELAY_URL=https://<host>` does this for Vercel).
4. Before redeploying, test the live site with `?relay=wss://<host>/rt`. The production bundle already honors it.

**Turning on the blob store:**

1. Enable R2 in the Cloudflare dashboard, then `wrangler r2 bucket create trellis-blobs`
   (or `cf-admin r2 create trellis-blobs`).
2. Uncomment `r2_buckets` in `wrangler.jsonc`, run `pnpm relay:types`, then `pnpm relay:deploy`.
3. Optional: `wrangler secret put BLOB_WRITE_TOKEN` to gate blob writes behind
   `Authorization: Bearer <token>`. Without it, writes are open, which matches the local relay. Note that
   the in-browser asset import (`src/lib/assets/catalog.ts`) doesn't send a token.

`pnpm test:relay <url>` runs the full 26-check contract when a bucket is bound, and the
realtime checks plus the 503 check when it isn't.

Later: give it a custom domain once the zone is on Cloudflare, and move this Worker into
`trellis` (next to `createRealtimeRelay`) so it's the canonical self-host target. That's
part of the ecosystem sprites purge.
