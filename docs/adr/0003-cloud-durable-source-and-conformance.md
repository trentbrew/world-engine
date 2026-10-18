---
created: 2026-10-18
updated: 2026-10-18
title: 'ADR 0003: Durable tier — cloud graph blob behind WorldSource + ontology conformance'
description: A world's durable graph may live as one JSON blob in a PocketHost-style collection behind the existing WorldSource seam; adopt the conformance model (pinned revision, declared overlays, findings) — not the CMS collection compile, and never realtime state.
status: proposed
---
# ADR 0003: Durable tier — cloud graph blob behind WorldSource + ontology conformance

> **Terminology:** **Blob source** = a hosted collection (PocketHost/PocketBase
> shape) holding one world's `@graph` as a raw JSON field, plus slug / name /
> revision / published metadata. **Fan-out compile** = projecting a graph
> document into relational collections (shablon's CMS job). **Conformance
> model** = pinned vocabulary revision + declared extensions + findings instead
> of silently validated subsets (shablon ADR 0007 / sanctuary ADR 0001).

**Status:** Proposed
**Date:** 2026-10-18
**Depends on:** `src/lib/engine/ontology/source.ts` (`WorldSource`, `mergePlugins`)
· `src/lib/engine/ontology/sources/trellis.ts` · ADR 0002 (asset storage — blob
limits only hold while meshes stay refs)
**Precedent (external):** shablon ADR 0007 + `docs/handoff/pockethost-cloud-scaffold.md`
· shablon ADR 0007 / TRL-457 + TRL-458 (conformance wedge) · sanctuary
`graph-ontology` ADR 0001 (frozen core + overlays, declare-and-refuse)
**Supersedes:** nothing

## Context

world-engine already is the architecture in question: a world is a JSON-LD graph,
and the client projects it (`loadOntology` → reactive entities → `<Thing/>`). The
durable tier is a seam, not a commitment: `WorldSource` yields a `JsonLdDoc`;
today `staticSource('/games/x.jsonld')`, with `trellisSource` a typed stub for the
op-logged future (AGENTS.md, "Durable tier").

Meanwhile shablon landed a working cloud durable tier for Trellis graphs:

- **PocketHost scaffold** — one `projects` collection: `slug` (unique, required
  index), `name`, `graph` json (10 MiB), `schema` json (2 MiB), `revision`,
  `published`, autodate fields; anon read of published records only, writes
  superuser-only. A client fetches one blob and projects it; the blog demo
  reprojects live off PocketBase SSE.
- **Conformance wedge** (shablon ADR 0007, TRL-457/458) — canonical core 1.1.0
  pinned by `sha256`, extension overlays declaring what they implement, findings
  (`extension-tolerated`, `property-key-undeterminable`, …) instead of silent
  subset validation, and a joint exit: `brand@1` → exactly 3 collections.

The open question this ADR records: does that architecture apply to world-engine?
Yes — for two of its three layers — and the split **is** the decision.

## Decision

### 1. Adopt the blob source shape as a `WorldSource` implementation

A `worlds` collection in the PocketHost/PocketBase shape (one record per world:
`slug` + `name` + `graph` json + `schema` json + `revision` + `published` +
autodate) with anon read of published records and superuser-only writes is the
right *cloud* durable tier, implemented as one more source:

```ts
// sketch — sources/pockethost.ts
export function pocketHostSource(url: string, worldId: string): WorldSource {
  return async () =>
    (await fetch(`${url}/api/collections/worlds/records/${worldId}`)).json().graph;
}
```

No loader changes, no renderer changes: the same `@graph` flows through
`loadOntology`. `staticSource` stays the offline/local fallback (ranking is an
open question); `trellisSource` stays the op-log target if/when the Trellis
browser client is wired. The seam already exists (`source.ts:42`) — this ADR is
an implementation go-ahead, not a loader amendment.

### 2. Adopt the conformance model at the document boundary

World documents are interchange, and they will cross trust boundaries
(curl-able URLs, third-party worlds, editors). Adopt the shablon model:

- **Pin the vocabulary revision.** The engine's core ontology gets a version and
  a canonical hash (the `$id` + sha256 pin pattern); a published world records
  which revision it conforms to.
- **Declared overlays.** Plugin packs (`static/plugins/manifest.json`,
  `mergePlugins` at `source.ts:78`) are already the overlay mechanism — additive
  graph fragments merged before registration. Note the divergence: plugins
  *merge* (unknown fields warn-and-skip), the document surface *refuses*
  (declare-and-refuse). That difference is correct while the engine is the only
  consumer; if worlds get compiled or validated by non-engine tools, declared
  extensions must gate. Do not change plugin semantics in this ADR.
- **Findings, not silent subsets.** Where a consumer compiles or validates a
  world, it reports findings (`extension-tolerated`, undeterminable keys, …)
  rather than dropping content silently — the sanctuary honesty contract.

### 3. Realtime never enters the blob

The PB-shaped store occupies the durable tier *only*. Transforms/ownership stay
on the relay (~20 Hz, per-entity owner); derived fields are never stored at all.
The two-tier split (AGENTS.md) maps exactly onto "blob is rules, relay is
play-state" — the strongest single reason the architecture fits.

### 4. Live reproject is an authoring mode, not gameplay sync

The blog demo's edit-blob → SSE → client reproject is a preview of collaborative
*world authoring* (an edited graph that clients re-`loadOntology`). Explicitly
separate from multiplayer state sync; out of scope here.

### 5. Not adopted: the relational fan-out compile

shablon's PB-collection projection exists so PocketBase's admin/API can edit
rows. A game world renders the graph directly; there is no row model to compile
to. The compile step is a CMS concern and stays in shablon.

## Constraints / caveats

- **Blob size.** PB json field default is 1 MiB and the body cap is 32 MiB (the
  scaffold raises `graph` to 10 MiB). Fine only while meshes stay refs/primitives
  (ADR 0002); a world embedding asset bytes will overflow — shard or refuse.
- **Cloud coupling.** The engine today runs offline / BroadcastChannel-only. A
  hosted blob source is a cloud dependency for *shared* worlds only; the static
  fallback must keep single-machine play working.
- **PB rough edges.** Raw-API create omits autodate fields, `onCreate` on
  existing system fields is locked, admin token TTL ~14 d — the scaffold's
  operational notes carry over verbatim.

## Consequences

- **Positive:** a shareable, URL-addressable durable tier for worlds with zero
  loader/renderer change; a portable conformance story for third-party worlds;
  the scaffold is a proven precedent, not a sketch.
- **Negative:** a second operational tier for the same feature (cloud blob +
  local static); schema drift between blob and engine registry needs the pin +
  findings discipline to stay honest.
- **Risk:** a stored blob may silently depend on engine behaviour the
  conformance model does not check. Findings cover *shape*, never semantics —
  any editor UI must say so.

## Alternatives considered

| Option | Why not (now) |
| --- | --- |
| Static-only (status quo) | No shared persistence; every world is a deploy |
| Trellis op-log first | Browser client unwired (TRL-40); the blob is shippable today |
| PB relational fan-out for worlds | Rows are a CMS need; `<Thing/>` wants the graph |
| Durable edits as an op/diff log | More correct long-term, more machinery; blob + revision is enough for v1 |

## Open questions

1. Collection shape: mirror `projects` exactly, or add `engineVersion` /
   `corePin` fields?
2. Write path: playlab CLI, in-app authoring, or PR-to-static promotion first?
3. Source ranking: static-first (offline wins) or blob-first (published wins) —
   and how is which-won surfaced to the author?
4. Sharding threshold: when does a world stop being one blob?
5. Do world docs gain an `extensions` declaration (the gate) now that plugins
   exist (the merge)?

## Follow-ups

- [ ] `sources/pockethost.ts` + unit test (fetch stub → `loadOntology`-shaped doc)
- [ ] Update AGENTS.md "Durable tier" when the source lands
- [ ] Sanctuary mirror: consumer-neutral scope recorded (sanctuary ADR 0012)
