# DBAI ChatBot

## Description

This is a simple chatbot that can answer questions about the database project using OpenAI (gpt-4o-mini model), including listings queries and metrics data.

### Technologies

- TypeScript
- PostgreSQL
- Redis
- OpenAI
- Docker

### Features

- [x] Dockerized PostgreSQL and Redis databases
- [x] AI model to create SQL queries based on the questions
- [x] Chatbot ai that answers questions about the database project
- [x] API to get dbai responses
- [x] Redis cache to store the chatbot responses
- [x] Retrieval cache with vector similarity search

### Usage

1. Clone the repository
2. Run `npm install` to install the dependencies
3. Clone the `.env.example` file and rename it to `.env`, adding the necessary environment variables like the OpenAI API key
4. Run `docker-compose up` to start the databases
5. Run `npm run dev` to start the chatbot
6. Go to `http://localhost:3000/chat/dbai` to interact with the chatbot (look in the `migrations/ddl.sql` file to base your questions)

### Schema management

The API attempts schema synchronization before accepting questions. Questions
read a single validated Redis snapshot; they never introspect PostgreSQL.
`SCHEMA_SYNC_INTERVAL_SECONDS=0` disables periodic synchronization (the default).
A positive integer enables serial checks; closing the API cancels scheduling.
Startup, periodic checks and `POST /schema/sync` use the same service.

Restrict all schema endpoints through deployment infrastructure; these routes
do not implement application authentication. Endpoints on the configured API
port (3333 by default):

| Endpoint | Response / behavior |
| --- | --- |
| `GET /schema` | Complete registry, including version and pending invalid settings |
| `GET /schema/metadata` | `{ metadata, invalidMetadata, version }` |
| `PUT /schema/metadata` | Full replacement with `{ expectedVersion, metadata }`; returns the registry |
| `POST /schema/sync` | No body; returns `{ changed, registry }` |
| `GET /pg/schema` | Registered physical `{ schema, relations }`, including PostgreSQL comments |

Example PUT body (replace entity names with registered names):

```json
{
  "expectedVersion": 1,
  "metadata": {
    "tables": [{
      "schemaName": "public",
      "name": "events",
      "enabled": true,
      "description": "Events",
      "time_column": "occurred_at",
      "columns": [{ "name": "occurred_at", "enabled": true, "description": "Event date" }]
    }]
  }
}
```

Every table/column entry in a PUT must include boolean `enabled`; older clients
that omit it receive 400. Existing stored entries without flags are read as
enabled, and administrative responses normalize those flags. Entities without
metadata are enabled by default. A column entry may configure visibility alone.
Disabled tables and columns are omitted from `effectiveSchema`, while the full
physical schema and original settings remain stored. Re-enabling a table respects
its individual column flags. An enabled table with no visible columns remains
available for operations such as `COUNT(*)`.

Omitted description/time overrides are removed; an empty description is explicit.
Without an override, PostgreSQL comments supply descriptions. `time_column`
accepts only date/timestamp/timestamptz and supplies a default when the question
does not name another column; it adds no timezone, interval or granularity rules.
Removed entities and incompatible temporal types move settings to
`invalidMetadata` (`schemaName`, `name`, optional `column`, `field`, `value`,
`reason`). Pending `enabled` values are booleans. Sync restores only retained
`enabled: false` when the same identity reappears; descriptions and temporal
settings remain invalid until explicitly configured. Renames are new identities.
A full PUT must represent every persisted disabled table and column, including
columns beneath disabled tables and pending removed entities. Omission, even
`tables: []`, returns 422 rather than re-enabling them. Physically present entities
require explicit `enabled: true` to re-enable. Known absent entities may retain
their pending false flags, but cannot receive new descriptions/time settings or
be re-enabled until present. An enabled table entry may wrap pending disabled
columns of a removed table. Invented identities are rejected. Other pending
settings may be cleared by omission. PUT does not introspect.

The projection removes whole composite FKs if any endpoint is unavailable,
including external destinations. It conservatively nulls selected descriptions
and defaults containing lexical references to disabled identifiers, without
fallback, and removes FK groups with such constraint names. Source texts stay
stored. This is best-effort context omission, not semantic text analysis or new
SQL authorization. Views remain independent; their dependencies are not traced.

Malformed requests return 400, invalid references/types 422, stale versions or
exhausted sync conflicts 409, and unavailable registry/storage/capture 503.
After 409, reread before replacing. After a write timeout/503, query the registry
before retrying: the write may have committed. No compensating rollback occurs.

If startup synchronization fails, the API remains available for recovery.
Questions use the last valid registry, or return `503 infrastructure_failed`
without model/cache execution when it cannot be read. Restore Redis/PostgreSQL
and call `POST /schema/sync` to recover. A corrupt document is rejected rather
than silently overwritten. Physical DDL becomes visible only after successful
sync. `lastSyncedAt` is the last published capture, not the last no-op check;
no-op checks preserve every timestamp and appear in structured logs. Metadata
edits preserve `lastSyncedAt`. In-flight questions retain their original snapshot.

The physical checksum covers represented tables, columns, types, null/default,
PK/UNIQUE flags and FK pairs. It excludes comments and administrative metadata;
it does not cover unrepresented indexes, triggers, grants, column positions or
complete PK/UNIQUE constraint grouping. Every real published change increments
version once, including hidden edits,
overridden comments and pending settings. Creation starts at 1; no-ops preserve
version and all timestamps. Atomic writes compare version and createdAt.
SQL cache keys/values include registry creation
identity and version, preserve the one-hour TTL and temporal rebinding, and
leave legacy entries to expire without migration or flush.

Only `effectiveSchema` is sent as schema context for generation and correction.
The original question and external `timeRange` are separate fields. A hidden
but physically valid `time_column` remains configured and returns when its column
is enabled again. Explicit temporal references take precedence over the default.
Without either, generation selects the usable visible date/timestamp/timestamptz
column that best fits the requested entity and operation, using names,
descriptions and question context. When several columns are plausible, the model
chooses the most appropriate one rather than rejecting the ambiguity. Missing
temporal references return insufficient information only when temporal filtering
is required and no usable column exists in the effective context. Joins never
serve solely to find a date; necessary joins can include tables without temporal
configuration.

With a complete external `timeRange`, filtering is required even when the question
does not mention a period. If no appropriate visible temporal reference is
available, generation returns `422 insufficient_information`. The backend also
rejects generated, cached and corrected plans declaring the interval unapplied
before executing them. The required internal/cache flag
`timeRangeApplied` means only that the external interval was applied. With true,
its from/to bounds are the final two parameters and are rebound on compatible
hits. With false, every parameter is preserved, including explicit dates. Old
cache entries without a valid flag are misses without TTL renewal. The public
Grafana response remains `grafana_result`, `generated_sql` and `sql_params`.

Each request keeps its captured effective schema and `{ createdAt, version }`
through generation, correction and execution. Concurrent changes affect the
next request and cause no additional attempt. Redis Lua checks that identity
atomically with cache publication/TTL renewal. Obsolete snapshots can finish and
consume compatible hits, but cannot publish or extend TTL; a recreated registry
with the same version is also incompatible. Every published content change
supersedes the previous identity. Failed cache renewal does not invalidate a
captured hit. Cache entries
expire naturally; no flush, scan or promotion to a new version occurs.

Deploy API writers and PUT clients together: older writers do not preserve the
new flags. Do not clear registry flags for rollback. Visibility is not revocation
of in-flight queries or an additional PostgreSQL access boundary; existing SQL
validation and read-only execution remain responsible for execution safeguards.

Compose mounts `redis_data` at `/data`, enables AOF with `appendfsync everysec`
and `maxmemory-policy noeviction`. Existing containers must be recreated with
this configuration when deploying. External Redis must provide the same policies;
the application uses `REDIS_URL` and never changes server configuration. The
registry has no TTL. Normal restarts/recreation with the same volume preserve it;
abrupt failures can lose approximately one second, and deleting the volume loses
administrative metadata. Memory or persistence write errors return failure.

Focused tests use `node_modules/.bin/tsx --test` with the selected test files.
`schema-registry.integration.test.ts` requires `SCHEMA_INTEGRATION_TEST=1`,
`DATABASE_URL` pointing to a disposable `schema_test` database at
`127.0.0.1:15432`, and `REDIS_URL=redis://127.0.0.1:16379`. It creates/drops only
its fixture table, changes/restores memory settings, and leaves the test registry.
Run it in isolation from other API instances. The existing introspection test
also needs a disposable database and rolls back its DDL fixtures.
`schema-persistence.integration.test.ts` requires `SCHEMA_DOCKER_TEST=1` and
Docker; it creates/removes its own container and volume, including a simulated
disk failure. Neither test should run against persistent development data.

### Single-version deployment

This is a coordinated breaking update: `revision` is removed and PUT accepts
only `{ expectedVersion, metadata }`. Send the version read by the editor;
the backend computes the next one. `expectedRevision` is rejected with 400.

Stop old API instances and administrative writes before manually removing only
`revision` from the JSON string stored at `dbai:schema:registry`. Preserve all
other fields and keep the key without TTL. Then update clients and restart the
new API. There is no conversion script or automatic legacy conversion.

Question cache keys (`grafana_question_cache:*`) are separate from the registry;
clearing them does not remove `revision`. Deleting the registry also discards
administrative metadata, including visibility settings. Only reset it if those
settings are disposable: startup synchronization recreates it from PostgreSQL
with default settings, version 1 and a new creation identity.

Question cache keys remain
`grafana_question_cache:<createdAt>:v<version>:<question-hash>` with a 3600-second
TTL. Entries store SQL plans/parameters, `schemaVersion`, `registryCreatedAt`
and temporal binding information; PostgreSQL rows are fetched on every hit.
Every real publication gives new requests a new cache identity, even when the
effective context is unchanged. Old entries expire naturally. In-flight requests
keep their snapshot but cannot publish/renew cache after their identity changes.

### Question Manager

- `GET /questions?limit=50&search=texto&cursor=...` returns
  `{ questions: [{ id, question, query, type, schemaVersion, ttl }], nextCursor }`.
  Search is a literal case-insensitive substring of the original question;
  `type` is `table` or `timeseries`, and `ttl` is remaining seconds observed in
  Redis. Listing never renews expiration, rewrites entries or executes SQL.
- Only valid entries with original text and the current registry identity
  (`createdAt` and `version`) appear. New publications store `question` separately
  from the existing normalized cache identity, including temporal questions.
  Legacy entries without text remain usable by the Query Engine under its
  existing rules, but are omitted from administration. No migration is required.
- `limit` is an integer from 1 to 100, default 50, and is a target rather than
  a hard cap: a complete Redis SCAN batch can exceed it. Follow opaque
  `nextCursor` values with the same search until `null`; there are no totals or
  global ordering. Empty/nonmatching Redis batches do not terminate the search.
  Concurrent mutations can cause duplicates or omissions; pages are not snapshots.
- A schema identity change during/between pages returns 409
  `{ error: 'schema_changed' }`; restart without a cursor. Invalid input returns
  400 `{ error: 'invalid_request' }`. Unavailable Redis or an unreadable registry
  returns 503 `{ error: 'infrastructure_failed' }`, not an empty listing.
- `DELETE /questions/:id` returns 204 without a body, even when the entry has
  already expired. Use the opaque `id` supplied by the listing.
- `DELETE /questions` returns 204 after scanning/deleting the complete
  `grafana_question_cache:*` namespace, including obsolete, malformed and legacy
  entries. Registry, metadata, visibility and all other Redis keys are preserved.
  Neither deletion requires a readable registry. An infrastructure error may
  leave a partially completed cleanup and returns 503; completed deletions are
  not rolled back.
- In-flight queries continue normally and may repopulate cache during/after
  deletion. Existing atomic schema-identity checks still suppress obsolete
  publication/renewal. No extra version, lock or publication barrier is added.

Local verification:

```powershell
node_modules/.bin/tsx --test src/services/question-management-service.test.ts src/services/get-dbai-answer-service.test.ts
$env:QUESTION_DOCKER_TEST = '1'
node_modules/.bin/tsx --test src/db/redis/question-cache-management.integration.test.ts
```

The opt-in integration test creates/removes its own Redis container without
volumes, using `redis/redis-stack-server:latest` and a random localhost port. It
does not use a persistent Redis instance or PostgreSQL.
