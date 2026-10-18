---
created: 2026-08-02
updated: 2026-09-02
title: Architecture Decision Records — world-engine
description: Decisions for the world-engine (museum-oss) — data-first multiplayer engine.
status: draft
---
# Architecture Decision Records — world-engine

Architecture decisions for **world-engine** (museum-oss). Numbered sequentially;
one decision per ADR. Follows the `trellis-node/docs/adr` convention.

| ADR | Title | Decision |
| --- | --- | --- |
| [0001](./0001-embedded-authoring-copilot.md) | Embedded authoring copilot | Copilot returns `DurablePatch[]`; client applies via the existing live-apply + undo + persist loop; shared tool library behind both `/api/copilot/*` routes and the world-author MCP server (**proposed**) |
| [0002](./0002-asset-storage-registry.md) | Asset storage — registry + relay | `trellis-blob:<sha256>` stays the only ref in world docs; GitHub registry maps hash → URL (metadata in git, bytes in Releases); relay is ingest + cache; sync resolver chain local → registry → relay (**proposed**) |
| [0003](./0003-cloud-durable-source-and-conformance.md) | Durable tier — cloud graph blob + conformance | A world's durable graph may live as one JSON blob in a PocketHost-style collection behind `WorldSource`; adopt the conformance model (pinned revision, declared overlays, findings); not the CMS collection compile, never realtime state (**proposed**) |

## Relationship to this repo's other docs

- `docs/plans/` — proposals (roadmap-scale).
- `docs/artifacts/` — per-feature spec / design / mockup. A feature with an ADR
  still gets its implementation spec here; the ADR records *why* the shape was
  chosen.
- `docs/adr/` — decision records (this directory). Additive to the above.

## Statuses

`proposed` → `accepted` → (later) `superseded`. Update the row above and the
ADR's own Status block when a decision changes.
