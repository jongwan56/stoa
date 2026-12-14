# Protocol schemas and TypeScript generation

The Serde types in `crates/protocol` are the single source of the wire format. The Web does not
define these types again; it uses generated TypeScript types and standalone validators. The generator
goes into neither the Server and Daemon production binaries nor the Web bundle.

## Generation

```text
crates/protocol (Serde + Schemars, `schema` feature)
    │ cargo run -p stoa-protocol --features schema --bin export-schema
    ▼
schemas/protocol/v3-*.schema.json          JSON Schema 2020-12
    ├─ json-schema-to-typescript ──► apps/web/src/generated/v3-*.schema.ts, protocol.ts
    └─ Ajv 2020 standalone ────────► apps/web/src/generated/v3-*.validator.js
                                     apps/web/src/generated/protocol-validators.js, .d.ts
```

- `tooling/protocol-codegen/index.ts` exports the schemas into a temporary directory, generates the
  TypeScript and validators there, and then replaces both canonical directories as a whole.
- `export-schema.rs` sets each root's `$id` to `https://stoa.invalid/schema/<file>` and its `$schema`
  to 2020-12. Control protocol major 4 still uses the structure of the `v3` schema files. The
  supported control major is written to `protocol-major.json`.
- `json-schema-to-typescript` generates the TypeScript with `unknownAny`. `protocol.ts` re-exports the
  root types and exports the `PROTOCOL_MAJOR` value Rust wrote.
- The validators are built with `Ajv2020` in `strict` and `allErrors` mode as ESM standalone code,
  with `ajv-formats`; numeric formats such as `uint64` pass without a check. Each root except the
  TypeScript-only `HttpApiBody` gets its own `v3-<name>.validator.js`, which has no outside imports
  and exports `validate<Root>`; each is wrapped in a pure function so the bundler drops unused ones
  and splits validators of lazily loaded screens out of the first bundle.
  `protocol-validators.js` re-exports them all. The browser never compiles a schema.

## Schema roots

Only the roots that touch a real wire boundary are registered, not every internal type. Referenced
types follow as `$defs`.

| Schema file | Root | Boundary |
| --- | --- | --- |
| `v3-client-message` | `ClientMessage` | Web → Server control |
| `v3-server-message` | `ServerMessage` | Server → Web control |
| `v3-bootstrap` | `BootstrapSnapshot` | `GET /api/bootstrap` |
| `v3-mutation` | `MutationRequest` | The Web's mutation before sealing, and the Web outbox |
| `v3-stored-mutation` | `StoredMutationRequest` | `POST /api/mutations`: names and Pane contents sealed |
| `v3-daemon-message` | `DaemonMessage` | Daemon → Server control |
| `v3-daemon-server-message` | `DaemonServerMessage` | Server → Daemon control |
| `v3-agent-client-message` | `AgentClientMessage` | Web → Daemon Agent |
| `v3-agent-daemon-message` | `AgentDaemonMessage` | Daemon → Web Agent |
| `v3-agent-relay-message` | `AgentRelayMessage` | The Agent relay envelope |
| `v3-agent-direct-route` | `AgentDirectRoute` | The `POST /api/agent-routes/{daemonId}` response |
| `v3-agent-direct-auth` | `AgentDirectAuth` | The Agent direct authentication frame |
| `v3-git-result` | `GitResult` | Git query results |
| `v3-http-api` | `HttpApiBody` | HTTP API request and response bodies not covered by the roots above (TypeScript only) |

- `HttpApiBody` is an untagged union of the remaining HTTP bodies the Web sends or reads, including
  the stored bootstrap, the key, pairing and delivery bodies, and the sealed Host request
  (`HostRpcRequest`) with the fields the Web seals inside it (`GitQueryRequest`,
  `HostAgentsRequest`, `HostJobsRequest`, `ConversationRequest`). The Web imports its member types
  from `v3-http-api.schema.ts` and handles responses as those types without a validator (only the
  polling response in `versions.ts` is checked by hand). The Server does not define these bodies
  again in its own crate; it uses the `stoa-protocol` types. The Daemon opens a sealed request and
  reads the request kind from its `type`. The event data of the Agent completion SSE
  (`/api/agent-completions`) is not a schema root; the Web parses it directly in
  `native-notifications.ts` and `native-push.ts`.
- Domain aggregates go into these roots as they are, so changing a domain type changes the schemas.
- Schema objects accept unknown fields (`additionalProperties` stays open), which is the protocol rule
  that keeps an additive field from breaking older receivers ([control protocol](control-protocol.md)).
  The exceptions are the types declared with `deny_unknown_fields`, mostly bodies the Server or the
  Daemon receives, such as `IdentityRename`, `HostRpcRequest`, `HostAgentsRequest`,
  `AgentSearchRequest`, `ClosedItemSearchRequest`, `DaemonMaintenanceRequest` and the Daemon's
  stored Pane requests.
- Tagged enums use fixed discriminators (`type`, `status`, `operation`).
- The schemas bound `Revision` and `GlobalSequence` to `0..=9007199254740991`. Ajv does not check the
  `format` of other integer fields, so values JavaScript cannot represent exactly must never go on
  the wire. IDs are string newtypes.
- Terminal and tunnel binary frames are not JSON Schema subjects. `crates/protocol/src/terminal.rs`
  and `tunnel.rs`, and the Web's `terminal-protocol.ts`, each have their own codec and tests.

## Dependencies

- `schemars` is the optional `schema` feature of `stoa-domain` and `stoa-protocol`. Only the
  `export-schema` binary (`required-features = ["schema"]`) and the `--all-features` checks enable
  it. The Server, the Daemon and the Desktop depend on them without it.
- `json-schema-to-typescript`, `ajv` and `ajv-formats` are devDependencies of the root
  `package.json`.
- There is no separate codegen crate or build system.

## Use and checks

- `mise run protocol:generate` updates the generated files and `mise run protocol:check` checks them.
  `protocol:check` is part of `mise run check` and `bun run check`.
- `protocol:check` generates everything again in a temporary directory, compares the file lists and
  contents byte for byte, and fails with a request to run `protocol:generate` when they differ.
- Commit the schemas, TypeScript and validators, and never edit them by hand. Biome skips both
  directories. An ordinary Web build does not change the source tree.
- `apps/web/src/protocol.test.ts` checks that representative messages are accepted (with additive
  fields) and rejected (an unsafe sequence, a malformed command), and that the validator sources have
  no CommonJS `require`. On the Rust side, the tests in `crates/protocol/src/messages/` check additive
  fields and discriminators.
- `crates/protocol/tests/wire.rs` encodes every variant of the control messages (`ClientMessage`,
  `ServerMessage`, `DaemonMessage`, `DaemonServerMessage`) and samples of the HTTP request and
  response bodies this crate defines into the golden JSON in `crates/protocol/tests/wire/`, and checks
  that the JSON decodes back to the same value. It also fails when a control message variant has no
  sample, and decodes the shapes that leave out optional fields within the same major. After an
  intended wire change, rewrite the goldens with
  `STOA_UPDATE_WIRE_FIXTURES=1 cargo test -p stoa-protocol --test wire` and review the diff against
  the peers that still use the previous shape. The goldens stay exactly as serde prints them, so
  Biome does not check them.
- `crates/protocol/tests/clear_control_strings.rs` walks the generated schemas of what the Daemon
  sends the Server and fails on a string field that is neither on the reviewed list nor sealed
  ([end-to-end encryption](e2e.md)).

The Web parses JSON from these boundaries as `unknown` and uses only values that passed the
validator: control `ServerMessage`, stored outbox mutations, the Agent relay envelope, the Agent
direct route and authentication responses, and Git results. A control message that fails validation
is not applied, and the Web reconnects. The bootstrap arrives in its stored form (`StoredBootstrap`,
TypeScript only), which the Web opens without a schema validator (`openBootstrap` in
`apps/web/src/e2e/stored-state.ts`). The event payload inside an Agent
envelope is handled by the Agent Pane connection ([Agent transport and recovery](agent-transport.md)).
