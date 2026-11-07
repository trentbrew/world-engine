#!/usr/bin/env node
/**
 * One-command deploy — Trellis relay (Cloudflare Worker) then the app (Vercel, for now).
 *
 *   node scripts/deploy.mjs                # full pipeline (relay → app)
 *   node scripts/deploy.mjs --stub         # dry run: bundle the relay, print the app env; touches nothing
 *   node scripts/deploy.mjs --relay-only   # only (re)deploy the relay Worker
 *   node scripts/deploy.mjs --app-only     # only set VITE_RELAY_* on the app + prod deploy (alias: --vercel-only)
 *
 * Relay: `relay/` — Worker `trellis-relay`, one Durable Object per room (`/rt/<room>`)
 * plus an R2 blob store (`/blob/<sha256>`). Same contract as `scripts/relay.mjs`.
 * Needs CLOUDFLARE_API_TOKEN (Workers Scripts + R2 edit) and the `trellis-blobs` bucket.
 *
 * RELAY_URL=https://relay.example.com skips URL discovery (custom domain, or a relay
 * deployed elsewhere). Otherwise the URL is read from `wrangler deploy` output
 * (`https://trellis-relay.<subdomain>.workers.dev`).
 *
 * App: the build bakes VITE_RELAY_URL / VITE_RELAY_HTTP in at build time; without
 * them production silently falls back to BroadcastChannel (same-browser tabs only).
 * The app is built locally (adapter-vercel → .vercel/output) with those vars set, then
 * uploaded with `vercel deploy --prebuilt`, so Vercel never runs its own install.
 * The vars are also stored on the project (production + preview) for remote builds.
 */

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const relayDir = join(root, 'relay');

const WRANGLER = ['--allow-build=esbuild', '--allow-build=workerd', 'dlx', 'wrangler@4.158.0'];
// The Vercel CLI isn't installed globally; pin it like wrangler.
const VERCEL = ['--allow-build=esbuild', 'dlx', 'vercel@65.12.1'];
// Renamed from "museum" in the Vercel dashboard; .vercel/project.json links it by id.
const VERCEL_PROJECT = 'play.brew.build';

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const stub = flags.has('--stub');
const relayOnly = flags.has('--relay-only');
const appOnly = flags.has('--app-only') || flags.has('--vercel-only');
const doRelay = !appOnly;
const doApp = !relayOnly;

function run(cmd, argv, opts = {}) {
	console.log(`\n$ ${cmd} ${argv.join(' ')}`);
	const res = spawnSync(cmd, argv, { cwd: root, encoding: 'utf8', ...opts });
	if (res.error) throw res.error;
	if (opts.capture) {
		process.stdout.write(res.stdout ?? '');
		process.stderr.write(res.stderr ?? '');
	}
	if (res.status !== 0) throw new Error(`${cmd} exited ${res.status}`);
	return res.stdout ?? '';
}

function relayUrls(baseUrl) {
	const http = baseUrl.replace(/\/$/, '');
	const ws = http.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
	return { http, ws: `${ws}/rt` };
}

// ---------------------------------------------------------------------------
// Step 1 — relay Worker
// ---------------------------------------------------------------------------

function deployRelay() {
	console.log('\n=== Step 1/2 — Deploy relay Worker (trellis-relay) ===');
	if (stub) {
		run('pnpm', [...WRANGLER, 'deploy', '--dry-run'], { cwd: relayDir, stdio: 'inherit' });
		return null;
	}
	const out = run('pnpm', [...WRANGLER, 'deploy'], { cwd: relayDir, capture: true });
	return out.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0] ?? null;
}

// ---------------------------------------------------------------------------
// Step 2 — app host (Vercel until the Cloudflare migration lands)
// ---------------------------------------------------------------------------

function configureApp(url) {
	const { http, ws } = relayUrls(url);
	console.log(`\n=== Step 2/2 — App env (Vercel project ${VERCEL_PROJECT}) ===`);
	console.log(`  VITE_RELAY_URL=${ws}`);
	console.log(`  VITE_RELAY_HTTP=${http}`);
	if (stub) return;

	run('pnpm', [...VERCEL, 'link', '--yes', '--project', VERCEL_PROJECT], { stdio: 'inherit' });
	for (const [name, value] of [
		['VITE_RELAY_URL', ws],
		['VITE_RELAY_HTTP', http]
	]) {
		run(
			'pnpm',
			[...VERCEL, 'env', 'add', name, '--environment', 'production,preview', '--value', value, '--no-sensitive', '--force', '--yes'],
			{ stdio: 'inherit' }
		);
	}
	console.log('\n=== Building app (relay URL baked in) ===');
	run('pnpm', ['build'], {
		stdio: 'inherit',
		env: { ...process.env, VITE_RELAY_URL: ws, VITE_RELAY_HTTP: http }
	});
	console.log('\n=== Deploying app (production, prebuilt) ===');
	run('pnpm', [...VERCEL, 'deploy', '--prebuilt', '--prod', '--yes'], { stdio: 'inherit' });
}

// ---------------------------------------------------------------------------

function main() {
	let url = process.env.RELAY_URL ?? null;
	if (doRelay) url = deployRelay() ?? url;

	if (doApp) {
		if (!url && stub) url = 'https://trellis-relay.<subdomain>.workers.dev';
		if (!url) throw new Error('no relay URL — deploy the relay first, or set RELAY_URL=https://…');
		configureApp(url);
	}

	console.log('\n✓ Deploy complete');
	if (stub) console.log('  (stub — relay bundled with --dry-run; nothing deployed, no env changed)');
}

main();
