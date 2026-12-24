# Isolated Data Plane Usage ingress Worker

## Purpose

The Lease-pinned Ed25519 Usage HTTP handler is exposed through a dedicated
Worker entrypoint in `src/internal/data-plane-usage-ingress-worker.ts`.
It is deliberately separate from the public Control Plane entrypoint in
`src/index.ts`.

The dedicated entrypoint delegates to the existing bounded HTTP handler.
That handler verifies the exact raw request body against the immutable
Ed25519 key pinned to the Lease, then submits the report to the authoritative
D1 ingestion transaction.

## Network boundary

The dedicated Worker is intended to be invoked only through a Cloudflare
Service Binding from an explicitly trusted internal caller.

When infrastructure is eventually provisioned:

- Do not configure a public Workers Route for this Worker.
- Do not enable a `workers.dev` hostname for this Worker.
- Do not expose it through a public custom domain.
- Configure only the explicitly reviewed Service Binding caller.
- Bind only the intended D1 database to this Worker.
- Keep the existing public Control Plane route at 404 for
  `/internal/data-plane/usage`.

A Service Binding is the intended network boundary; the Ed25519 signature
remains the report-authentication boundary. Neither replaces the other.

## Current implementation limits

This change adds source code and tests only. It does not:

- add a Service Binding to the Control Plane Worker;
- add a Wrangler deployment configuration or public hostname;
- create a Worker, D1 database, route, secret, or binding in Cloudflare;
- run a live migration or deploy either Worker;
- activate Usage ingestion on the public Control Plane route.

The new entrypoint is not imported by `src/index.ts`. The public Control
Plane continues to return 404 for `/internal/data-plane/usage`. A later
infrastructure change must separately define and review the Service Binding,
target Worker deployment, D1 binding, and access policy before traffic can
flow through this boundary.
