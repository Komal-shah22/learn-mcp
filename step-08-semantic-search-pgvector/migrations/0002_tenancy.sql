-- Migration 0002: control-plane tenant registry.
--
-- This table lives in D1 with Better Auth on purpose. The router must know which
-- database to open *before* it can query a tenant database, and an enterprise
-- tenant's own Neon database cannot store the row that says which database it is.
-- The registry holds routing metadata only; business rows and settings stay in
-- Neon behind row-level security.

create table if not exists "tenant" (
  "orgId" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "databaseBinding" text not null default 'HYPERDRIVE' check ("databaseBinding" in ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "createdAt" date not null,
  "updatedAt" date not null
);

create index if not exists "tenant_tier_idx" on "tenant" ("tier");

-- Every company that already exists starts on the shared tier. A dedicated
-- enterprise company is moved to the enterprise binding by an explicit admin
-- action (see NOTES.md), never by a tool call.
insert or ignore into "tenant" ("orgId", "tier", "databaseBinding", "createdAt", "updatedAt")
select "id", 'shared', 'HYPERDRIVE', datetime('now'), datetime('now')
from "organization";
