# End-to-end encryption

The Server relays and stores people's work without being able to read it. Hosts and the devices
they pair with hold the keys; the Server sees structure, identifiers and ciphertext. The design is
the same on every Server and adds no secret to the Server's configuration. Control protocol major
4 uses the `stoa/e2e/v2/` label domain.

## Goal and threat model

- **Trusted.** Whoever publishes the code, and the code they publish. The Web is the hosted Web the
  Server serves, so an attacker who can change the running Server's code can also change the Web;
  that is outside this design.
- **Protected against.** Leaks of the Server's storage (SQLite, WAL, pre-migration copies, volume
  snapshots and backups), logs (Server and reverse-proxy logs, the telemetry collector) and
  infrastructure (host, container, memory dumps), and the operating environment reading content.
  Observing session cookies that pass through the Server is included.
- **Left in plaintext.** IDs, structure (which Pane is in which Tab, order, layout, split ratios,
  Pane kind), times, sizes, online state, access relations (who uses which Host) and error codes.
  Person names (`access_bundles.name`), device names (`access_devices.name`) and share-link guest
  names are plaintext for the access-management screens.
- **Exceptions.** Host web preview, file downloads saved to disk and job Webhooks are outside E2E,
  and the UI says so ([exceptions](#exceptions-and-how-they-are-shown)).

### Consequences of the threat model

- The structure and public keys the Server relays are trusted, but **no secret is handed out on
  the Server's word.** A device receives a Host key only through a secret a person carried out of
  band, or from one of the person's devices that confirmed it directly:
  - opening that Host's invitation link, or the approval link a new Host's install prints (the
    Daemon and the device confirm each other with the link's secret);
  - opening an **Add a device** link made by one of the person's devices that holds the key (that
    device wraps the keys with the link's secret);
  - a delivery from a [sibling](#verified-siblings): one of the person's devices that confirmed this
    device's public key with the secret of an Add a device link between the two.

  The Server's bundle (the person's devices) and grant lists are never grounds for handing out a
  key, so an attacker who steals a cookie, or a Server that adds a device to a person, still gets
  no key.
- A device uses a new Host key generation only when it is signed by the Daemon's fixed
  [identity key](#daemon-identity-key). Someone who gets a new Daemon credential through a relink
  approval still cannot choose the Host key devices use.
- Integrity of a sealed value binds only the Host and the field kind. An active Server swapping two
  sealed values of the same kind within one Host is out of scope; sealed values must be copyable
  between entities so that the Server alone can restore closed items. Relay streams check order with
  a counter, so a replay or a gap within an attachment ends the attachment.
- Size and timing are visible: when and how large Terminal input frames are, and conversation
  payload sizes. Nothing is padded.
- **Protected input is stopped before it is sent.** Rejecting it after the Server received it is
  not enough, so the Web build and native shells are ready first and a client of a previous
  protocol major stops before sending. The remaining gaps are listed under [limits](#limits).

### Limits

This design does not prevent the following and does not claim to. In the first two cases the
Server neither stores the request nor forwards it to another device or the collector, but its bytes
reach the TLS terminator and the Server process memory in transit; a capture or memory dump at that
moment exposes them.

- **Sent before learning of a rotation.** After a device is removed and the Host key rotation
  commits, a remaining device may still send requests and relay frames sealed with the old
  generation before it learns of the rotation. The Server rejects them with 409 or drops them
  because the attachment is already closed. That capture plus the old Host key the removed device
  holds would open them. Values sealed, stored or forwarded after the rotation commits use only the
  active generation. Values still in the database before they are resealed may be delivered for
  reading to currently granted devices, and the old key opens them until resealing finishes.
- **Previous major and process.** A request sent just before a deployment that raises the protocol
  major may reach the TLS terminator in the previous major's format. When the Server rejects a
  write or relay upgrade marked with another major, the Web asks for a reload before sending more
  protected input. Old OTLP without the
  marker is rejected before the Server reads its body.

Other limits:

- **Reset approval.** A [reset](#reset) rests on the approval of a remembered device that uses the
  Host. Someone holding that device's cookie can relink and approve a reset, erasing the Host's
  Server data (not reading it) — the same level of power as deleting its Workspaces with that
  cookie.
- **Forks of the same parent share link.** A fork link derives its key from the parent link's `S`
  ([share links](#share-links)). Another guest with the same parent link who also obtains a Server
  leak (a relay capture) can read someone else's fork. Only the Server's access control keeps
  guests out of each other's forks.

## Keys at a glance

| Key | Created by | Kept | Used for |
| --- | --- | --- | --- |
| Device key pair | Device, at registration | Private key as a non-extractable WebCrypto `CryptoKey` in IndexedDB; public key on the Server | Receiving Host keys (HPKE recipient) |
| Daemon identity key pair | Daemon, on first start | Private key in the Host's key file; public key on the Server and on devices paired with the Host | Signing Host key generation statements |
| Host key `K_H^g` | Daemon | The Host's key file; on devices a non-extractable `CryptoKey` (IndexedDB) and envelopes on the Server | Server-stored data about that Host, relays, Host requests and responses |
| Invitation secret `P` | Whoever creates the invitation (Daemon, device, or `stoa daemon install` for a new Host's approval link) | Only in the link's fragment | Proving an invitation or approval, Daemon–device confirmation, Add a device key transfer, sibling confirmation |
| Sibling confirmation key | Both ends of an Add a device link, from `P` | The link's creator, as a non-extractable `CryptoKey` (IndexedDB) until the other device confirms, at most 7 days | [Sibling](#verified-siblings) confirmation |
| Share secret `S` | The device creating the link | Share link fragment, the guest tab's `sessionStorage`, Daemon SQLite (derived key) | Guest relay |
| Preview session key `K_D` | Daemon | Daemon and client memory | Download records drawn on screen |
| Android notification key | Android app (Keystore RSA 2048) | Keystore | Push content sealed by the Daemon |
| Push token key `STOA_PUSH_TOKEN_KEY` | Server operator | Server environment | FCM tokens the Server must send to; not a content key |

## Cryptography

Every primitive is one WebCrypto provides directly, so no WebView loads its own JavaScript crypto
library and non-extractable keys can be used as they are. The Daemon uses RustCrypto (`aes-gcm`,
`hkdf`, `hmac`, `sha2`, `p256` `ecdh`/`ecdsa`, `hpke`). The Server checks only the format,
generation and size of sealed values and holds no keys.

| Purpose | Scheme |
| --- | --- |
| Symmetric sealing | AES-256-GCM, 96-bit nonce, 128-bit tag; nonces follow [key usage limits](#key-usage-limits) |
| Key derivation | HKDF-SHA256 |
| Deterministic tags, invitation confirmation | HMAC-SHA256 |
| Wrapping keys for a device | HPKE base mode (RFC 9180): DHKEM(P-256, HKDF-SHA256) (`0x0010`) · HKDF-SHA256 (`0x0001`) · AES-256-GCM (`0x0002`) |
| Daemon signatures | ECDSA P-256, SHA-256 |

P-256 is the curve WebCrypto offers even in older WKWebView (macOS Desktop) and Android WebView,
which lack X25519 and Ed25519.

### Encoding

Every crypto input has a fixed format so the Web and Rust produce the same bytes.

- **Concatenation.** `ctx(a, b, …)` is each item as `u32be(len(x)) ‖ x`, in order. HKDF `info`,
  AAD, MAC and signature inputs are all `ctx`, and the first item is always a label string.
- **Item bytes.** UUIDs (daemonId, deviceId, paneId, attachmentId, inviteId, shareId, keyShareId,
  sessionId) are their 16 RFC 9562 bytes; generation `g` is `u32be`; revisions, counters, sizes
  and indices are `u64be`; strings (labels, purposes, providers, session IDs, codes) are UTF-8;
  public keys use the format below; salts, nonces and digests are raw bytes.
- **Public keys.** In APIs and JSON a P-256 public key (device key, Daemon identity key) is
  SubjectPublicKeyInfo DER in unpadded base64url (`encryptionKey`, `identityKey`). Inside `ctx`,
  and as HPKE `pkR` and `enc`, it is the SEC1 uncompressed point (65 bytes, `0x04 ‖ X ‖ Y`).
  WebCrypto gives them with `exportKey("spki")` and `exportKey("raw")`.
- **Signatures.** ECDSA signatures are IEEE P1363 `r ‖ s` (64 bytes), WebCrypto's format and
  `p256::ecdsa::Signature::to_bytes()`.
- **Binary in JSON** is unpadded base64url.

### Key derivation

Every label starts with `stoa/e2e/v2/`. Every HKDF output is 32 bytes.

| Derived key | HKDF(`ikm`, `salt`, `info`) | Used for |
| --- | --- | --- |
| Value key | `K_H^g`, `valueSalt` (16 random bytes, fresh per value), `ctx("stoa/e2e/v2/value", daemonId, g, purpose)` | One [sealed value](#sealed-values) |
| Tag key | `K_H^g`, daemonId, `ctx("stoa/e2e/v2/tag", g)` | HMAC key of [deterministic tags](#deterministic-tags) |
| Commitment | `K_H^g`, daemonId, `ctx("stoa/e2e/v2/commit", g)` | A 32-byte commitment to the key: impossible without the key, used to check two keys are the same |
| Stream key | `K_H^g` or `K_S`, `clientSalt ‖ hostSalt` (32 bytes), `ctx("stoa/e2e/v2/stream", kind, direction, paneId, attachmentId, keyRef)` | One direction of one relay attachment. `kind` is `terminal` or `agent`, `direction` is `up` (client→Daemon) or `down`, `keyRef` is `ctx("host", daemonId, g)` for a Host key or `ctx("share", keyShareId)` for a share key |
| `K_S` | `S`, keyShareId, `ctx("stoa/e2e/v2/share")` | [Share links](#share-links) |
| Record key | `K_D`, `recordSalt` (16 random bytes, fresh per sealing), `ctx("stoa/e2e/v2/record", sessionId, index, plainSize)` | One preview record |
| `redeemProof` | `P`, empty salt, `ctx("stoa/e2e/v2/pair/redeem")` | Proof of using an invitation code |
| `confirmKey` | `P`, empty salt, `ctx("stoa/e2e/v2/pair/confirm")` | HMAC key of invitation confirmation |
| Web-issued `P` | A non-extractable issuing HKDF key, empty salt, `ctx("stoa/e2e/v2/pair/invite-secret")` | Recovering the same fragment when issuing was interrupted |
| `ringKey` | `P`, empty salt, `ctx("stoa/e2e/v2/pair/ring")` | AES-256-GCM key of the Add a device ring |
| `siblingKey` | `P`, empty salt, `ctx("stoa/e2e/v2/pair/sibling")` | HMAC key of [sibling](#verified-siblings) confirmation |
| Sibling ring key | ECDH(own device private key, sibling's device public key) (32 bytes), `salt` (16 random bytes, fresh per delivery), `ctx("stoa/e2e/v2/sibling/ring", from deviceId, to deviceId)` | AES-256-GCM key of one [sibling delivery](#verified-siblings) |

In WebCrypto, `K_H^g` and `K_S` are HKDF base `CryptoKey`s and the keys above come from
`deriveBits` and `deriveKey`.

### Key usage limits

AES-GCM breaks if one key and nonce seal two different plaintexts, and random nonces are good for
2^32 uses per key. Instead of counting uses, the structure fixes who seals with each key so
nothing needs counting: if every device and the Daemon shared one data key, nobody could know how
often it was used, and a device's counter is lost on every reload.

- **Values.** Sealed values and Host requests and responses derive a fresh value key from a new
  16-byte salt and use it once, with a nonce of 12 zero bytes. Keys collide only if 128-bit salts
  do. Each value costs one more HKDF.
- **Ring.** `ringKey` seals only that invitation's ring (`P` is new per invitation), and a sibling
  ring key only one delivery (its salt is new), each with a nonce of 12 zero bytes.
- **Stream.** The Daemon picks a new `hostSalt` every time it handles an attach (including when the
  Server resends a held attach and after the Daemon restarts) and puts it in its first reply, so the
  key is new even if the same `clientSalt` returns. Each direction has a single sender (`down` the
  Daemon, `up` that client), which keeps its state for the key's lifetime. The nonce is 4 zero bytes
  and `u64be(counter)`, counting from 0. A client sends no sealed frame before it has `hostSalt`. A
  sender whose counter reaches 2^48 closes the attachment so it reattaches.
- **Preview records.** Every record gets a key from a fresh salt, even when the same range is read
  again, so a file that changed in between is never sealed with the same key and nonce.
- HPKE uses a new ephemeral key per envelope. HMAC and signatures have no limit.

### Sealed values

A sealed value that is stored or held by the Server is one string.

```text
e1.<g>.<purpose>.<base64url(valueSalt(16) ‖ ciphertext ‖ tag(16))>
key   = value key(K_H^g, valueSalt, daemonId, g, purpose)
nonce = 12 bytes of 0
AAD   = ctx("stoa/e2e/v2/value-aad", daemonId, g, purpose)
```

- `<g>` is decimal and `purpose` is `[a-z][a-zA-Z0-9.]*` (`workspace.name`, `pane.content`, …). The
  purpose is already evident from where the value sits; carrying it in the value lets the Server
  find sealed values without a registry and hand them to the Daemon for [resealing](#rotation).
- Entity IDs are not in the AAD, because restoring a closed item copies sealed values unchanged into
  an entity with a new ID.
- The plaintext is UTF-8 JSON, not canonicalized (the AEAD binds the bytes). The sealing side checks
  sizes (names 512 bytes, AI titles 80 characters, work Pane targets 16 MiB, …); the Server checks
  only the encoded length, at most `MAX_SEALED_LEN` (22 MiB + 64 KiB, `crates/protocol/src/sealed.rs`).

### Deterministic tags

Where the Server must know whether two values are equal, it compares tags instead.

```text
t1.<g>.<base64url(HMAC-SHA256(tag key, ctx(purpose, value…))[0..16])>
```

| Tag | `purpose` | `value…` |
| --- | --- | --- |
| `session_tag` | `tag.session` | provider, providerSessionId |
| `subagent_tag` | `tag.subagent` | the parent Pane's original ID, provider, providerSubagentId |

Equal values in one generation give equal tags, and rotation recomputes them. A restored parent
Pane's tag uses its `recovery_origin`; the current Pane ID, which changes on restore, is used for
layout and runtime references.

### Test vectors

`apps/daemon/src/e2e/vectors.json` holds fixed vectors for `ctx`, every HKDF derivation, sealed
values, tags, commitments, HPKE envelopes, generation statement signatures, `macD` and `macH`, the
ring, Terminal and Agent frames and preview records. The Daemon's `e2e` module tests and the Web's
`src/e2e` tests read the same file. Random inputs (salts, nonces, HPKE ephemeral keys, ECDSA `k`)
are fixed in the vectors, and ECDSA has verification vectors only.

## Key lifecycle

### Device keys

- At registration (`/pair/{code}`) the Web creates an ECDH P-256 key pair with
  `extractable: false` and sends the public key as `encryptionKey` in `POST /api/access/redeem`.
  The private key exists only as a `CryptoKey` in IndexedDB (`stoa.e2e`). It opens envelopes (HPKE)
  and derives [sibling](#verified-siblings) ring keys (ECDH with a sibling's public key). The Desktop
  and Android shells run the hosted Web, so they take the same path; each Server origin has its own
  keys.
- The public key is fixed for the life of the deviceId. If IndexedDB is cleared and the private key
  is lost, the Web drops the session and shows **This device lost its keys and needs to connect
  again**; an invitation gives a new deviceId. The old device expires or is revoked, which rotates
  the keys.
- If the public key registered on the Server differs from the local private key's, the session is
  dropped as if the key were lost.
- Temporary devices use the same keys. At start, the Web deletes the IndexedDB keys when
  `GET /api/auth/status` says the device is not registered. After a successful Server logout it
  deletes that device's keys and registration records regardless of revision; a failed deletion is
  recorded and retried at the next start.
- Received Host keys are kept in IndexedDB as non-extractable HKDF base `CryptoKey`s with their
  generation number, commitment and the Host's pinned identity key. Raw bytes are in memory only
  while an HPKE envelope is opened.
- **Host without a key.** A Host the device is granted but holds no key for shows **This device
  doesn't have this Host's key** and **On one of your devices that has the key, create a link to add
  a device and open it here.** Its content can be neither opened nor changed.

### Daemon identity key

- On its first start the Daemon creates an ECDSA P-256 key pair and keeps it with the Host keys in
  `<config>/host-keys.json`. It uploads the public key (`identityKey`) once with
  `POST /api/daemons/{id}/identity`, and the Server accepts it only while `daemons.identity_key` is
  empty. Only a [reset](#reset) changes it afterwards.
- Devices **pin** the identity key: on invitation confirmation (`macH` covers it), from an Add a
  device ring (which carries each Host's identity key), and from an existing registration's
  envelopes (trusting the Server's `identity_key`). If the Server's `identity_key` later differs
  from the pinned one, the Host shows **This Host's identity changed** and no new generation is
  accepted.
- **Relink.** A Daemon whose key file survives `--relink` keeps its identity key and Host keys. A
  party that only obtained a credential through a relink approval has no identity key and cannot
  make a generation devices accept.

### Host keys

- The Daemon creates `K_H^1` on its first start. `<config>/host-keys.json` (Unix `0600`, Windows
  current-user ACL, handled like the Daemon credential) holds the identity private key and every
  live generation; `stoa daemon uninstall --purge` deletes it. Temporary files get their permissions
  before any secret is written, and the Daemon refuses an existing key file other accounts can read.
- **Generation statement.** For every generation the Daemon signs, with its identity key:

  ```text
  statement = ctx("stoa/e2e/v2/generation", daemonId, g, removalRevision, previousActive, commitment(K_H^g))
  ```

  `removalRevision` is the `removal_revision` the generation was prepared at (`u64be`), and
  `previousActive` the generation active then (0 for the first). The Server keeps the statement's
  fields and signature in `host_key_generations`. JSON carries `removalRevision` as a decimal string
  to keep its precision; crypto inputs use 8-byte big-endian.
- **Generation states.** `host_key_generations` has a state per generation, and `daemons` has
  `removal_revision` and `rotation_pending`. Generation numbers are never reused, even across a
  reset.

  | State | Meaning | Seal | Open | Envelopes |
  | --- | --- | --- | --- | --- |
  | `prepared` | Prepared, not yet active | No | No | Present; devices don't use them |
  | `active` | The current generation, one at a time | Yes | Yes | For each registered, granted device |
  | `retiring` | A newer generation is active and remaining values are being resealed | No (the Server rejects it) | Yes | For each registered, granted device, including ones registered in this state |
  | `retired` | No values remain | No | No | Deleted; devices delete the key too |
  | `abandoned` | Never activated | No | No | Deleted |

### Device envelopes

For each `active` and `retiring` generation of a Host key a device holds, the Server has an
envelope wrapping it with that device's public key, so the device can reopen the key as raw bytes
without extracting a non-extractable key ([Add a device](#add-a-device)).

- **Format.** `envelope = enc(65) ‖ ciphertext ‖ tag(16)`. HPKE base mode `info` is
  `ctx("stoa/e2e/v2/host-key", daemonId, g, deviceId)`, `aad` is empty and the plaintext is `K_H^g`
  (32 bytes).
- The Daemon makes envelopes of the `active` and `retiring` generations for every
  [enrolled](#enrollment-rules) device the Server currently grants the Host, recording how the device
  first enrolled as `source = pair` or `introduce`.
- A device that gets a Host key without the Daemon (from an Add a device ring) uploads an envelope
  wrapped with its own public key right away (`source = self`). The Server accepts it only for that
  device itself, when it is granted the Host and the generation is `active` or `retiring`. So no key
  is left without an envelope while the Daemon is offline. An envelope the Daemon makes later
  replaces it.

**Adoption rule.** A device uses a key opened from an envelope only when all of these hold. Anyone
with only the cookie can upload a self envelope (wrapping any key with that device's public key),
so the content is verified rather than its source trusted.

1. The generation is `active` or `retiring` (`retiring` is only opened).
2. The generation statement's signature verifies against the identity key pinned for the Host.
3. The opened key's commitment equals the statement's commitment.

The envelopes inside `pairAccept` are used only for the invitation confirmation, and only when
`macH` verifies ([inviting a new person](#inviting-a-new-person)). Envelopes for ordinary Host key
lookups are sealed separately by the Daemon.

### Enrollment rules

The Daemon keeps the devices that receive its Host keys (`e2e_devices`: deviceId, public key, how
enrolled) in SQLite. A device is enrolled only by:

1. **Invitation confirmation.** It confirmed itself and the Daemon with the invitation secret `P`
   ([inviting a new person](#inviting-a-new-person)).
2. **Introduction.** A device that got the Host key from an Add a device ring sent
   `rpc.introduce {deviceId, encryptionKey}` sealed with that key. The Server attaches the sending
   device's deviceId to the plaintext envelope, and the Daemon accepts only when the sealed deviceId
   matches, so only a device can introduce itself.

The Daemon makes envelopes only for enrolled devices **the Server currently grants the Host**. It
compares the public key from a `pairHello` verified by `macD`, or from an introduction sealed with
the Host key, with the key in `KeyRecipients`. When an existing deviceId arrives with a different
key, it keeps the existing key and records `device_key_mismatch`; resending the same key gives the
same result. Envelopes already issued under the earlier enrollment keep opening with that device's
enrolled key.

**Losing the grant loses the enrollment.** Once a device loses its grant to a Host, the Daemon
deletes its `e2e_devices` entry. If it is granted again later (for example, the bundle left the Host
and another device of the bundle was invited again), it must enroll again by invitation
confirmation or an Add a device introduction before it gets envelopes. The Server keeps a removal
history so the Daemon cannot miss removals while offline.

- Every transaction that removes devices from a Host's grant also writes
  `host_removals(daemon_id, removal_revision, device_ids, created_at)`, with the `removal_revision`
  that transaction raised.
- `KeyRecipients` carries the currently granted devices and every `host_removals` row the Daemon has
  not yet acknowledged, in revision order.
- The Daemon deletes those device IDs from `e2e_devices`, commits, and sends
  `POST /api/daemons/{id}/removals/ack {removalRevision}`; the Server deletes history up to that
  revision. The Daemon does this before preparing a new generation.
- Independently of the history, the Daemon deletes entries for devices missing from the granted
  list on every connection.

### Rotation

Rotation separates the cutoff from resealing old values. The cutoff is immediate, however long
resealing takes.

- **Trigger.** Any transaction that removes a device from a Host's grant (revocation, the 2-hour
  temporary and 14-day device expiry sweep, `leave`, moving to another bundle) raises the Host's
  `removal_revision`, sets `rotation_pending`, records the removed devices in `host_removals`
  ([enrollment rules](#enrollment-rules)), and for those devices deletes envelopes, held deliveries,
  pending pairings, Host invitations they created, the Host's registration receipts and their
  per-device notification delivery state. The expiry sweeps compute the expired device IDs once.
  Deleting a Host applies the same cleanup and then deletes the Host row and its generations.
  Hello replies and envelope uploads in flight check the removal revision. The Daemon is told with
  `KeyRecipients {devices, removalRevision, removals}` on connect and after a removal. If the queue
  is full the immediate send fails, and a watchdog resends the current state until the rotation
  activates, including after the history is acknowledged. Adding a device keeps the revision.
- **Cutoff.** Right after the commit that sets `rotation_pending`, the Server closes every relay
  attachment (Terminal, Agent) opened with the Host's key and admits no attach until a new
  generation is active. On `KeyRecipients` the Daemon also closes attachments on direct routes
  (loopback, WebRTC, native IPC, Desktop carrier). Share-guest attachments use `K_S` and stay open.
  Under the same lock as the rotation commit, the Server changes the Host's delivery epoch and clears
  its runtime caches. Two-way relays, pending RPCs, control deliveries and runtime events check the
  active generation at final delivery. Values read from the database (bootstrap, closed items,
  stored notifications and maintenance details) are delivered to currently granted devices only in
  `active` or `retiring` generations; the Server uses `CheckedActiveSealed` for new values and
  `CheckedStoredSealed` for stored ones. Android uses its installation key, so the grant and
  notification queue are checked under the same lock before the final send. A relay closes an
  attachment whose epoch changed since attach.
- **Write check.** Every Server path that stores a newly sealed value or tag, or forwards a sealed
  message, checks inside the committing `BEGIN IMMEDIATE` transaction that `g` is the `active`
  generation and `rotation_pending` is clear. Otherwise it answers 409 `key_generation_stale` (a
  newer generation is active) or `key_rotating`. The Web reloads its envelopes, reseals with the new
  generation and resends; during rotation it shows **The Host is changing its keys** and keeps the
  input on the device. So even while the Daemon is offline, remaining devices cannot store new values
  under the old generation, and the Host is read-only until the Daemon returns and finishes the
  rotation. Copying stored sealed values within the Server (closed items, restore) is not new sealing
  and keeps the value's generation.
  When recording an Agent session or subagent, the Daemon sends the identity's active tag together
  with a comparison tag for each retiring generation. The Server records the correspondence per Host
  and, when resealing stored values, links the old and new tags in the same transaction. Reopening a
  Pane or restoring a closed item compares the currently stored tag through this mapping. The
  mapping is deleted when the last retiring generation retires or the Host key is reset.
- **New generation.** From `KeyRecipients` with `removalRevision = r`, the Daemon creates a new
  generation number `m` (greater than any the Host has used) and `K_H^m`, writes them to the key
  file first, signs the statement and uploads `{m, removalRevision: r, previousActive, commitment,
  signature, envelopes}` with `POST /api/daemons/{id}/key-generations` (`prepared`). The envelopes
  are only for devices granted and enrolled at `r`. It then calls
  `POST …/key-generations/{m}/activate`. In one transaction, only if the Host's `removal_revision` is
  still `r`, the Server makes `m` `active`, the previous `active` `retiring`, and clears
  `rotation_pending`. From then on writes and attaches take only the new generation.
- **Reseal request size.** A page holds up to 16 values of each location kind, but only one Pane
  content and one closed Pane content, whose values can reach the full sealed size bound. It stops adding values once their
  sealed size would pass 512 KiB, but always holds at least one. The Daemon
  returns a page's replacements in batches of at most 256 values and 1 MiB of sealed text; a value
  larger than that goes alone. The Server applies a batch in one transaction, all or none. Its limit is the sum of the old and new values'
  sealed size bounds plus JSON headroom, so a batch over 1 MiB holds one value.
- **Diverged generations.** The Daemon records the generation in its key file before sending the
  prepare. If the prepare is rejected or its outcome cannot be confirmed, it records `abandoned` for
  that number (telling the Server with `POST …/key-generations/abandon`) and deletes the envelopes
  and local key; a restart continues from the same record, and the next attempt uses a new number
  and key. If another device was removed between prepare and activate, `removal_revision` differs
  and activation fails with 409 `membership_changed`. The Server marks `m` `abandoned` and deletes
  its envelopes; the Daemon deletes `K_H^m` from the key file and builds a generation with a new
  number from the new `KeyRecipients`. Devices never use a generation that is not `active` or
  `retiring`, so nothing is sealed with a `K_H^m` a removed device might have received.
- **Reseal.** For each `retiring` generation whose local key it has verified, the Daemon pages
  through its sealed values and tags with `GET /api/daemons/{id}/sealed?generation=<g>`, reseals
  them under the new generation and returns them with `POST /api/daemons/{id}/sealed`, keeping
  control alive meanwhile ([Daemon](daemon.md#connection-state-and-pane-recovery)). The Server
  replaces a value only if it has not changed meanwhile (the old sealed string is the
  precondition). This covers every column holding sealed values, sealed values inside JSON columns,
  sealed control messages held for an offline Daemon, and maintenance details
  ([table](#data-the-server-holds)). Meanwhile devices open remaining values with the `retiring`
  key. If the local key is missing or its commitment differs, that generation's values stay as
  they are and the Daemon records `sealed_record_key_missing`; that generation does not retire,
  and other generations continue. The active key used for resealing is also checked against its
  statement's commitment, and the Daemon applies the same check to every local key use, envelopes
  and relays included. When the key is right but a value fails authentication, the Daemon removes
  only that row or clears the value (`POST …/sealed/discard`), without logging its content.
- **Retire.** When the Daemon calls `POST …/key-generations/{g}/retire`, the Server, in one
  `BEGIN IMMEDIATE` transaction, first deletes the change-log batches that mention the Host (replay
  copies; nothing is lost, and clients at those cursors get a snapshot). It then checks that no
  sealed value, tag or held message of generation `g` remains anywhere, deletes that generation's
  envelopes and marks it `retired`. The write check blocks new values in a `retiring` generation
  under the same lock, and copying moves only existing values, so none can appear between the check
  and retirement. If any remain, retirement fails and the Daemon keeps resealing. The Daemon deletes
  the generation from its key file only after retirement succeeds. Devices delete a `retired`
  generation's key from IndexedDB.
- A removed device has already lost Server access, so rotation stops it from combining its old key
  with future Server leaks to read values sealed, stored or forwarded after the rotation commits.
  Values already in the database remain exposed as described under [limits](#limits) until
  resealed.

### Share link keys

Each share link carries 32 random bytes `S` in its fragment ([share links](#share-links)). The
Daemon keeps `K_S` until every link of that `keyShareId` has ended, independently of Host key
rotation.

## Flows

### Invitation links

Every invitation link is `{public URL}/pair/{code}#{P}`. `code` is the 10-character code the Server
looks the invitation up by; `P` is 32 random bytes (43 base64url characters). The fragment never
appears in HTTP requests, Server logs or `Referer`.

- The creator puts `verifier = SHA-256(redeemProof)` (base64url) in the invitation request, stored
  as `access_invites.verifier`. The redeemer sends `redeemProof` (base64url) with
  `POST /api/access/redeem`, and the Server accepts the invitation only when both the code and the
  proof match. So someone who sees the code in Server logs or the database cannot use it. A wrong
  proof is a 409 like a wrong code and counts toward the attempt limit.
- The Web reads the fragment on `/pair/{code}` and removes it from the address with
  `history.replaceState` once redeem succeeds. Until then it stays in the address, so reloading or
  handing off from an in-app browser to another browser or app carries the whole link. An invitation
  is single-use and expires after 10 minutes, so a leftover `P` is useless. Without a fragment the
  Web shows **The full invitation link is needed** and does not proceed with the code alone.
- The installed shells keep the invitation fragment through to the hosted Web (`inviteFragmentV1`).
  An app whose bridge handshake fails is shown an app update notice.
- An invitation or share link pasted into a Terminal or an Agent conversation is sealed by that
  stream. The Daemon also seals the notifications and titles derived from conversations.

### Inviting a new person

`stoa daemon pair`, or **Invite someone** in the Web (a `daemon` invitation).

1. The creator makes `P`. With `stoa daemon pair` the Daemon makes it, keeps `confirmKey` locally and
   prints the link. In the Web the device makes it and sends `seal(K_H, rpc.inviteKey {inviteId,
   confirmKey})` to the Daemon as a Host delivery (`POST /api/daemons/{id}/deliveries`; the Server
   holds it sealed while the Daemon is offline). Before requesting the invitation, the Web records in
   IndexedDB an issue ID, a separate random issue token, the sealed delivery and a non-extractable
   HKDF key that reproduces `P`. The Server stores the token's digest with its own salt and answers
   the same issue request with the same code. The Web builds the link it shows on screen, never on
   the Server, and deletes the issuing record once the link is shown.
2. The new device redeems. The Server creates the device and bundle and grants the Host.
3. The device sends `pairHello {inviteId, deviceId, encryptionKey, nonceD, macD}`
   (`POST /api/daemons/{id}/pairings/{inviteId}`; `nonceD` is 16 random bytes).

   ```text
   macD = HMAC(confirmKey, ctx("stoa/e2e/v2/pair/device", inviteId, daemonId, deviceId, encryptionKey, nonceD))
   ```

4. The Daemon verifies `macD`, enrolls the device, makes an envelope, statement and signature for
   each `active` and `retiring` generation and answers `pairAccept {nonceH, identityKey,
   generations: [{g, envelope, statement, signature}], macH}` (`nonceH` is 16 random bytes,
   `generations` ascending by `g`). The device reads it with
   `GET /api/daemons/{id}/pairings/{inviteId}`.

   ```text
   macH = HMAC(confirmKey, ctx("stoa/e2e/v2/pair/host", inviteId, daemonId, deviceId, encryptionKey,
               nonceD, nonceH, identityKey, SHA-256(g_1 ‖ envelope_1 ‖ … ‖ g_k ‖ envelope_k)))
   ```

   Here `g_i` is `u32be`.
5. Only after verifying `macH` does the device pin the identity key and open the envelopes under the
   [adoption rule](#device-envelopes). The device thereby knows its public key reached the Daemon
   unchanged, and that the identity key and Host keys belong to the Daemon that knows `P`.

Before sending redeem, the Web writes a 32-byte random intent ID and the request to IndexedDB. For 7
days the Server answers the same intent and request with the original response regardless of the
current cookie, including the same `Set-Cookie` if the original response created a device. The
record is deleted when the device's session is revoked or the device is removed. The Server stores
digests of the intent ID and the cookie bearer. `pairHello` and the Web's `rpc.inviteKey` are also
written to IndexedDB with their intent IDs first and resent until the Server confirms them. If the
confirmed result carries no verified active key, the pending state is kept and the Web asks the
Server for the latest result.

The device key store API owns a single Web Lock across tabs. The lock covers only IndexedDB reads
and atomic state transitions. Device keys and registration records are partitioned by deviceId; a
redeem without a deviceId yet lives in the unregistered partition. The Web reads `auth/status`
outside the lock. Ordinary key store writes and deletes require the revision and device partition
read at the start of the operation to still be current; the check runs in the IndexedDB write
transaction, and a successful write returns a new revision. Retried network requests use the
stored intent, so a late response cannot overwrite a pin or intent another tab changed. Device-scoped
HTTP requests send the device ID the tab confirmed in `X-Stoa-Device`; if it differs from the
cookie's, the Server answers `409 device_changed` and that tab stops making device requests. A
retried redeem with the same intent gets the same result even if the cookie changed.

While the Daemon is offline the Server holds `pairHello` for up to 7 days and the Web shows
**Connecting finishes once the Host is online**. If the Daemon cannot read `KeyRecipients` for a
moment or has not yet received the invitation key, it retries the confirmation on the same
connection until the hello's original expiry. The Server resends held control messages without a
delivery confirmation even while the connection stays up, and the Web resends the same hello when
the Server confirmed delivery but the result is empty. Reopening the invitation screen continues
confirming the same stored invitation. An already registered device using a `daemon` invitation
(adding the Host to its bundle without a new device) goes through the same steps 3–5.

### Approving a new Host

Under `approval` registration ([authentication](authentication.md#daemon-registration)) a new Host
waits for a remembered device to approve it, and that approval is the Host's first pairing: the
device and the Daemon confirm each other with a secret only the link carries, exactly as with an
invitation, and the approving device gets the Host key right away.

1. **The install makes `P`.** Before asking the Server, `stoa daemon install` makes `P` and sends
   `verifier = SHA-256(redeemProof)` with `POST /api/install-sessions`; the Server keeps it on the
   pending session. The install prints `{public URL}/install/approve/{code}#{P}` and draws it as a
   QR code, and asks for it to be opened on a computer or phone that already uses Stoa, checking the
   code. It does not open a browser on the new Host, which is not a registered device.
2. **A device approves.** A remembered device that opens the link shows what it approves: the
   hostname, platform and architecture the install sent, the code, and that the person will use the
   Host from this device. **Add Host** sends `POST /api/install-sessions/{code}/approve
   {redeemProof, inviteId}`. The device records the approval with a random `inviteId` in IndexedDB
   before sending it and asks again with the same one until it has the answer. In one
   transaction the Server checks the proof against the verifier, registers the Host, grants it to
   the device's person and records a pending pairing of `inviteId` for that device and its key. A
   retry by the same device with the same `inviteId` returns the same result. A browser that is not
   registered says it is not connected and to open the link on a device that uses Stoa. The app's
   banner for a pending Host, which has no secret, says to open the link or QR code shown on that
   computer.
3. **The device sends `pairHello`** for `inviteId` as in step 3 of
   [inviting a new person](#inviting-a-new-person); the Server holds it until the Daemon connects.
4. **The Daemon confirms.** The install's first successful poll returns the credential with
   `inviteId` and the approving device's ID and name. Before starting the service, the install
   stores `confirmKey` for `inviteId` in the Daemon's database, as `stoa daemon pair` does. The
   Daemon starts, creates its identity key and `K_H^1`, and answers the held hello (steps 4 and 5
   of inviting). The install waits until the Daemon has enrolled the approving device, then prints
   **Host added; available on <device name>**. The approving device then passes the Host on to its
   [siblings](#verified-siblings).

Only someone holding the link can approve, so a cookie alone cannot, and the Server never learns `P`
or the Host key. A new Host that waits for approval must send a verifier, and an install whose
approval brings no pairing stops and says to update the Server.

#### Registration intents

The Web records each state below in IndexedDB before sending. After network or lookup failures and
Server 5xx responses it retries with the same request and ID. If the session ended during redeem or
the device changed, it deletes the intent and the person needs a new invitation. A lookup that
returns 403 or no target, or a failed proof or key verification, ends that unit permanently.
Finished intents are deleted. Permanent failures are explained on the registration screen or in an
app error notice.

| Intent | States and transitions | End state |
| --- | --- | --- |
| redeem | Request saved → original response or the same receipt looked up → current session and device checked | With a confirmed session, the device and follow-up work are saved together and the intent completes. Without a session, or with another device's response, it is deleted and a new invitation is suggested. Rejection or expiry also ends it |
| `pairHello` | Hello saved → delivery confirmed → result awaited; without a result the same hello is resent. If signature and commitment verify but the active generation is missing, a new intent requests an update | After `macH` and the active key verify, the Host key is saved and it completes. Rejection, expiry or failed verification deletes it and suggests a new invitation |
| Ring, per Host | Sealed ring saved → each Host's identity and generations verified → that Host's envelopes and introduction saved and sent in turn | The verified Host key and completion are recorded together. A failed or expired unit is deleted and explained; other Hosts and other rings continue |
| Self envelope | Wrapped key and ID saved → Server confirmation awaited | Confirmation deletes that upload. A lost grant or a vanished target generation ends that Host's unit |
| `rpc.introduce` | Request sealed with the active generation and its ID saved → Server delivery acceptance awaited | Acceptance completes the Host's unit. Without a verified active key, or on permanent rejection, a new Add a device link is suggested |
| `rpc.inviteKey` | Issue and delivery request saved → same issue response recovered → Server delivery accepted → link display awaited | Showing the link completes it. Rejected issue or delivery, or the 10-minute expiry, deletes it and suggests a new invitation |
| Approval of a new Host | Approval with its `inviteId` saved → same answer recovered → its `pairHello` saved in place of it | Continues as a `pairHello`. A refused proof, or a request gone or decided otherwise, deletes it |
| Sibling link, sibling confirmation | The creator saves `siblingKey` under the link ID with the invitation; the receiver saves the sibling and the confirmation together, then sends it | A verified confirmation records the sibling and deletes the link key; an unverified one is dropped. The link key expires after 7 days |
| Sibling delivery | A gained Host is marked in the same write that saves its key → one sealed ring per sibling saved → each sent | Acceptance deletes that delivery. A recipient that is no longer one of the person's remembered devices is forgotten as a sibling |

Redeem, invitation confirmation and received rings are retried for at most 7 days. The Server also
clears pending records when a confirmation or delivery expires.

### Add a device

**Add a device** (a `device` invitation) lets an existing device X that holds Host keys pass them to
another device Y. Y is a new device, or a registered one that lacks some Host's key.

1. X makes `P`. X reads its own [envelopes](#device-envelopes) from the Server, opens each with its
   private key and uses only keys that pass the adoption rule. From those raw bytes it builds the
   ring plaintext in memory:

   ```json
   {"v":1,"hosts":[{"daemonId":"<uuid>","identityKey":"<spki base64url>",
     "keys":[{"g":3,"key":"<32 bytes base64url>","statement":"<base64url>","signature":"<base64url>"}]}]}
   ```

   The ring can also carry an optional `drafts` field containing the base64url-encoded
   [personal draft key](personal-drafts.md). A Host invitation never carries it. Verified siblings can also deliver it directly
   in a sealed personal draft key offer.
   Each Host carries both its `active` and `retiring` generations. The Web also sends the Host IDs in
   the ring, and the Server keeps that relation in separate rows for the invitation and the redeem
   receipt. If the device loses its grant to one of those Hosts, the receipt's ring and cookie
   recovery data are deleted, and a retry of the same intent ends with `redemption_invalidated`.
   The ring is sealed with AES-256-GCM under `ringKey`, a nonce of 12 zero bytes and
   `AAD = ctx("stoa/e2e/v2/pair/ring")` (`ciphertext ‖ tag`) and sent with the invitation request;
   then the bytes are dropped. The Server keeps the ring on the invitation row and deletes it when
   the invitation is used or expires. A device that lost the redeem response gets the sealed ring
   and the original redeem result again with the same intent.
2. Y redeems. An unregistered Y becomes a new device in X's bundle. A Y already in X's bundle keeps
   its device and bundle. A remembered Y in another person's bundle moves to X's bundle. The response
   carries the ring.
3. Y opens the ring with `P`, pins each Host's identity key (skipping a Host for which it already
   pinned a different one), and keeps in IndexedDB only keys whose statement signature and commitment
   verify. It then uploads a self envelope per key and sends an [introduction](#enrollment-rules) per
   Host. It uses the ring's keys right away, even before the introduction reaches an offline Daemon.

Only a holder of `P` can open the ring, so X need not confirm Y separately or be online afterwards.
The ring's keys go only to the device that opens this link. When both are remembered devices, the
link also makes X and Y [siblings](#verified-siblings), so Hosts either gains later reach the other.

A registered device receives additional Host keys under its existing key. The sending device leaves
out Hosts it cannot verify and says so on screen. The receiving device records the verified keys and
per-Host work in IndexedDB. Self envelope uploads and `rpc.introduce` save the request and intent ID
before sending and drop them once the Server confirms; the Server confirms success of the same intent
idempotently. A verification failure or lost grant for one Host ends only that Host's work; other
Hosts and rings continue.

### Verified siblings

A person's devices that confirmed each other directly pass every Host one of them gains on to the
others, so a Host added on one device reaches the person's other devices without trusting the
Server's list of them. The Daemon takes no part beyond its usual [enrollment](#enrollment-rules).

- **Becoming siblings.** Only an [Add a device](#add-a-device) link between two remembered devices
  makes siblings. X, which creates it, adds `from: {deviceId, encryptionKey, link}` to the ring
  (a ring without it is refused)
  (`link` is 16 random bytes in base64url) and keeps `siblingKey` under `link` for 7 days. Y opens
  the ring, records X's device ID and public key from it, and sends X a confirmation through the
  Server: `{link, encryptionKey, mac}`, where

  ```text
  mac = HMAC(siblingKey, ctx("stoa/e2e/v2/pair/sibling", link, X deviceId, Y deviceId, X point, Y point))
  ```

  X records Y only if `mac` verifies against the `siblingKey` it kept for `link`, then forgets that
  key. Each side now holds the other's public key as `P` confirmed it, not as the Server lists it.
- **Delivering a Host.** When a device gains a Host — a confirmed pairing (an invitation or a new
  Host's approval), an Add a device ring or a sibling delivery — it sends each sibling except the one
  it came from a ring of that Host alone, in the [Add a device](#add-a-device) ring format, built
  from keys that pass the adoption rule:

  ```text
  delivery = salt(16) ‖ AES-256-GCM(sibling ring key, nonce = 12 bytes of 0, AAD = ctx("stoa/e2e/v2/pair/ring"), ring)
  ```

  Only the two siblings can derive the key, since it needs one of their private keys, and the
  sender and recipient are bound in it, so a delivery cannot be reflected or redirected.
- **Receiving.** A device reads its deliveries when a Host's announcement finds it without that
  Host's active key (it never had the Host, or kept only earlier generations' keys after leaving it).
  It opens a delivery only when its sender is a sibling it recorded, with the key
  from that sibling's recorded public key, and then handles it exactly like an Add a device ring: it
  pins the identity key, keeps only keys whose statement and commitment verify, uploads self
  envelopes and introduces itself. The Daemon enrolls it on that introduction, as always only while
  the Server grants it the Host, and gives it every later generation. A device passes a Host on only
  when a delivery brings keys for it that it did not hold when the delivery arrived, so a Host
  crosses each sibling link at most once
  and reaches every device linked to the first by a chain of siblings.
- **The Server** keeps a confirmation or delivery (`access_device_messages`) for its recipient for 7
  days, only between remembered devices of the same person, attaching the sender's device ID, and
  answers the recipient's read under the Host key delivery barrier like other key deliveries, so a
  removal is never overtaken; it
  announces `hostKeysChanged` for the Host a delivery carries, which makes the recipient look.
  Neither `siblingKey` nor a delivery key can be derived from what the Server holds.

What this protects:

- A device the Server adds to a person, or one registered with a stolen cookie, was confirmed by none
  of the person's devices and receives nothing. The Server cannot forge a confirmation (it lacks `P`)
  or a delivery (it lacks both private keys). An Add a device link that leaks later gives nothing:
  delivery keys do not derive from `P`.
- **Removal.** Removing a device deletes the confirmations and deliveries to and from it, and, as
  always, its grants and enrollments, and rotates the Host keys. A sibling sends only to a device the
  Server still lists as a remembered device of the same person; the Server refuses any other
  recipient, including a device that moved to another person, and the sender then forgets it as a
  sibling. A delivery of a Host the person no longer has is refused with 403 instead, and the
  sibling stays. Losing a Host's grant deletes the deliveries of that Host to the device.
- **Devices that never shared an Add a device link** (each registered by its own Host invitation)
  are not siblings. Opening an Add a device link from one of the person's devices on another makes
  the two siblings; a ring may carry Hosts the receiver already
  holds, which it keeps as they are. A shared Host key is no proof of being the same person, since
  other people granted that Host hold it too, so siblings are never inferred from it.

### Revocation, expiry and leaving

In the same transaction that revokes, expires or removes a device, the Server raises the affected
Hosts' `removal_revision`, sets `rotation_pending`, records `host_removals` and deletes the device's
envelopes ([rotation](#rotation)). The Daemon deletes the device's enrollment
([enrollment rules](#enrollment-rules)).

### Recovery

- **All devices lost.** The Host key is on the Host, so `stoa daemon pair` invites again. The 14-day
  rule still applies: a Host with no connected device and no active invitation that stays offline for
  14 days is deleted from the Server with its Workspaces and closed items. The keys then have no
  Server data to recover, and a newly invited device sees an empty Host. Agent sessions and the
  Terminal Host stay on the Host.
- **Identity key or Host keys lost** (a reinstall that erased state, a replaced disk). When the Server
  has an `identity_key` or sealed values but the Daemon has no key file, the Daemon reports
  `KeysMissing` on connect and seals nothing, and the Host shows **Can't find this Host's keys**.
  Only a [reset](#reset) starts over.

### Reset

A reset erases the Host's Server data and starts over with a new identity key and Host key. Because
it erases data, a Daemon credential alone cannot do it: it rests on the **explicit approval of a
remembered device** that uses the Host. Even when the old identity key really is gone, nothing can
prove that with the identity key, so the approval is the ground.

1. **Request.** Run `stoa daemon reset-keys` on the Host or, only for a Host whose Daemon reported
   `KeysMissing`, send a **Key reset request** from the Host's settings in the Web
   (`POST /api/daemons/{id}/request-key-reset`; the Server forwards `StartKeyReset`, and the Daemon
   complies only when it has no key file — a Host that has its keys starts a reset only from its
   CLI). Either way the Daemon creates the request.
2. **Written locally first.** The Daemon creates a `resetId` (UUIDv7), a new identity key pair and a
   new Host key, writes them to `<config>/key-reset.json` (Unix `0600`, Windows current-user ACL) and
   fsyncs before telling the Server. While this file exists the Daemon seals nothing and makes no
   envelopes.
3. **Uploaded.** `POST /api/daemons/{id}/key-resets {resetId, identityKey}` with the Daemon
   credential. The Server stores it in `daemon_key_resets` as `pending`, and it becomes `expired`
   after 10 minutes. Resending the same `resetId` returns the same row. A Host has at most one
   `pending` request; a new one makes the previous `superseded`.
4. **Device approval.** Remembered devices (not temporary ones) granted the Host see the request in
   the Host's settings and in the missing-keys notice (`GET /api/daemons/{id}/key-resets` gives the
   pending request and what would be erased). The dialog says what is erased: "This Host's N
   Workspaces with their Tabs and Panes, and M closed items, will be erased from the Server. Every
   device using this Host must reconnect with `stoa daemon pair` on the Host. The Host's agent
   sessions and files stay." (the Server counts N and M). **Approve** is
   `POST /api/key-resets/{resetId}/approve` (device session, Origin). **Reject** is `…/deny`, which
   marks the request `denied`.
5. **The Server executes.** On approval, in one `BEGIN IMMEDIATE` transaction, the Server checks the
   request is still `pending`, deletes the Host's sealed data (Workspaces, Tabs, Panes, closed items,
   notification content, held messages), generations, envelopes and `host_removals`, replaces
   `identity_key` with the request's, and marks the request `completed` (with the approving device ID
   and time). Approving a `completed` request again returns the same result. The Daemon gets the
   control message `KeyResetCompleted {resetId}`, repeated on connect and by the watchdog until a new
   active generation is uploaded. A start request from the Web is delivered the same way until the
   Daemon registers its reset or the request's 10 minutes run out.
6. **The Daemon finishes.** Only when it receives `KeyResetCompleted` or
   `GET /api/daemons/{id}/key-resets/{resetId}` says `completed` does the Daemon move the keys from
   `key-reset.json` into `host-keys.json` (write a new file, then rename), clear `e2e_devices` and
   delete `key-reset.json`. Only then does it sign the new generation's statement (numbering
   continues) and make envelopes. No device is enrolled yet, so the first envelope comes with the next
   pairing.
7. **Interrupted.** On start, if `key-reset.json` exists, the Daemon asks the Server about its
   `resetId`. `completed`: do step 6. `pending`: wait. `expired`, `denied` or `superseded`: delete
   `key-reset.json` and return to the previous state (without a key file, `KeysMissing` again). If
   the Server does not know the `resetId` (stopped before sending), resend it from step 3 with the
   same `resetId`.
8. **Devices.** A device sees an `identity_key` that differs from the one it pinned and shows **This
   Host's identity changed** for the Host. To use it again, it pins the new identity key through a
   `stoa daemon pair` link from the Host.

## Data the Server holds

"Sealed" means a Host key [sealed value](#sealed-values) and "tag" a
[deterministic tag](#deterministic-tags). Everything not marked sealed is plaintext.

### Central SQLite

| Location | Contents |
| --- | --- |
| `daemons` | Sealed `host.profile` (name), credential hash, revision, times, identity key, removal revision and rotation state |
| `workspaces`, `tabs` | Sealed names, generated titles and descriptions, and manual titles. Workspace–Tab relations, Tab layout, positions and revisions |
| `panes` | Plaintext Pane kind and structure (parent and source, session bound, preview mark), sealed `pane.content` and `pane.recoveryCwd`, session and subagent tags, sealed titles and descriptions, whether the native title is an explicit name, notification mode (`notification_mode`) |
| `closed_items` | Host ID, kind, counts and times, restore structure and copies of sealed values, sealed `closed.summary` |
| `change_log` and mutation receipts | Structural changes, order, revisions and IDs; stored values are copied sealed |
| Notification ledger and Push | IDs, recipients, times and state, sealed Host notices and Android envelopes; Push tokens encrypted with the Server's environment key |
| `access_bundles` | The person's display name, the new Agent Pane notification default and its revision |
| `access_devices` | Device names, access relations and the device's public key |
| Shares and invitations | IDs, mode, expiry, guest names, invitation and approval verifiers and sealed rings, share key IDs |
| `draft_key_offers` | Sender, recipient and encrypted [personal draft key offers](personal-drafts.md) |
| `access_device_messages` | Sender, recipient, the Host a delivery carries, sibling confirmations (link ID, public key, MAC) and sealed sibling deliveries |
| Daemon maintenance | Action, state, phase, version and error code; progress detail sealed as `maintenance.detail` |
| Keys and deliveries | Generation statements, signatures and states, key envelopes, removal history, pairing and reset state, sealed messages queued for an offline Host |

### Server memory and control

| Item | Form the Server handles |
| --- | --- |
| Daemon start information and job summary | Platform, version, Host versions, states and counts |
| Terminal commands and directories, Host agent list and title settings, Agent background tasks | Sealed runtime events |
| Creating and restoring Panes | Kind and relations, sealed content and recovery cwd, equality tags |
| Host RPC and the Assistant | Sealed requests and responses; the request ID and the bundle and device ID to deliver to sit on the envelope |
| Preview cookies and job Webhooks | Values the preview gateway and Webhook relay use |
| Terminal and Agent relays, notification SSE and Push | Stream ciphertext, sealed notices and Android envelopes |

### Daemon error text

Messages from the Daemon to the Server carry no human-readable text in plaintext. A failure is a
`code` (for example `pty_spawn_failed`, `force_move_failed`) and an optional sealed `detail`
(`rpc.error`). Stored `MaintenanceProgress` detail is sealed as `maintenance.detail`, and the Web
checks the operation ID inside and outside the seal. Maintenance progress reports go to the Host's
outbox first and are deleted only when the Server confirms their report ID; after a generation change
the same report is sealed again. The Server derives the HTTP status and its own text from the code,
and passes any Daemon text meant for a person to the Web sealed, for the Web to open. Agent relay
`error` events and `commandReceipt` text are inside the stream seal.

Types and a test enforce this. In Daemon-to-Server messages (`DaemonMessage`, the Agent relay's
plaintext Daemon header and the download header), every string field must be on a named allow list
(IDs, codes, versions, platforms and the like) or be `Sealed`; the protocol test
`crates/protocol/tests/clear_control_strings.rs` walks the generated JSON Schemas and fails on any
other `string` field.

### HTTP API

| API | Under E2E |
| --- | --- |
| Requests and sockets carrying protected input | Carry the [protocol marker](#protocol-marker); a missing or different one gets 409 `reload_required` before the Server reads the body or upgrades |
| `POST /api/mutations` | Names, content and identities are sealed values. The body limit is `MAX_SEALED_REPLACEMENT_BYTES` (two sealed values plus 64 KiB of JSON) |
| `GET /api/bootstrap`, `/ws/client` | Sealed values as stored; the Web opens them before building its projection |
| `GET/POST /api/identities`, `GET/POST /api/daemons/{id}/identities` | Sealed values with an `identity_revision` compare-and-swap |
| `GET /api/closed-items` | Plaintext structure and sealed summaries; the Web searches after opening them |
| `GET /api/daemons/{id}/layout`, `…/closed-items` | Sealed values, opened by the Daemon |
| `GET /api/shares/{id}` | Pane ID, mode, expiry, Host connection, guest name and `keyShareId` only — no title or provider |
| `GET /api/access/devices` and other access management | Unchanged (person and device names in plaintext) |
| Key APIs, Daemon credential | `POST /api/daemons/{id}/identity`, `GET …/key-state` (generations and recipients), `POST …/key-generations`, `POST …/key-generations/abandon`, `POST …/key-generations/{g}/activate` and `…/retire`, `POST …/key-generations/{g}/envelopes`, `POST …/removals/ack`, `GET` and `POST …/sealed`, `POST …/sealed/discard`, `POST …/key-resets`, `GET …/key-resets/{resetId}` |
| Key APIs, device session | `GET /api/daemons/{id}/key-generations` (generation states, statements, signatures and the device's own envelopes), `POST …/envelopes/self`, `POST` and `GET …/pairings/{inviteId}` (pairHello and its result), `POST …/deliveries` (sealed `rpc.introduce`, `rpc.inviteKey`, `rpc.shareKey` and `rpc.notificationKey`), `GET …/key-resets` (the pending request and what it would erase), `POST …/request-key-reset`, `POST /api/key-resets/{resetId}/approve` and `…/deny` (remembered device, Origin), `POST /api/install-sessions/{code}/approve` (`redeemProof`, `inviteId`), `POST` and `GET /api/access/device-messages` and `POST …/{id}/ack` (sibling confirmations and deliveries, remembered device) |
| GET queries and paths | Protected input travels in a sealed handoff or the request body; paths and queries carry IDs |

### Telemetry and logs

The Web, the Daemon and the Agent Host put no protected content in telemetry attributes. OTLP
exports carry `X-Stoa-Telemetry: 1`, and the Server rejects a request without it with 400 before
reading the body. Spans of share requests shorten the sub-path to `/shares/{id}/…`. Retention in the
store and collector follows the [telemetry runbook](../operations/telemetry.md).

## Values and structure

The Web shows default names from its opened projection and searches names and closed items. The
Daemon generates titles, opens stored identities to decide native titles, and seals notification
content and recovery paths. The Server checks whether the same provider session or subagent is
already open with equality tags and structure. The Server checks permissions, revisions,
generations, and the format and size of sealed values.

## Relay streams

Terminal frames and Agent messages through the Server relay are sealed with a per-attachment
stream key. Loopback, WebRTC, native IPC and the Desktop native carrier use the same sealing, so no
route has its own code path. The Desktop Agent carrier reads only the plaintext routing header and
passes the message through unchanged; the Daemon verifies the content. The Terminal carrier checks
length and header and passes the original frame. The Desktop advertises this as
`opaqueAgentCarrierV1`.

### Key agreement

- On every attach the client sends a 16-byte random `clientSalt` and the generation `g` it uses
  (share guests send none). The Daemon picks a new 16-byte `hostSalt` every time it handles an
  attach and sends it in its first reply, and both sides derive a [stream key](#key-derivation) per
  direction ([key usage limits](#key-usage-limits)). A second `attach`, `keyed` or `attached` on the
  same attachment closes the attachment instead of reusing counters; reattaching takes a new
  attachment ID or a new client salt. When the Daemon's Agent relay reconnects, the Server closes the
  existing attachments so the Web attaches anew.
- Every sealed frame carries `u64be(counter)`, and the receiver accepts only the next value per
  direction. Anything else closes the attachment, which reattaches.
- If `g` is not the `active` generation or the Host is rotating, the Server and Daemon close the
  attach with `key_generation_stale` or `key_rotating`. The client rereads its generations and
  attaches again: at once for a stale generation, and after the Host's `hostKeysChanged` (or a
  control reconnect) for a rotation. A Terminal whose Host key cannot be read waits for the same
  notice, or reads it again when the network returns or the person comes back to the window.
  When a rotation starts, open attachments follow the [rotation](#rotation) cutoff.
- Only a rejection before key agreement is sent as a plaintext `error`, carrying the Pane and
  attachment IDs and a closed enumeration code (`RelayAdmissionError`). Terminal puts the code in the
  `Error` header's `auxiliary` with an empty payload; Agent sends `{type:"error", paneId,
  attachmentId, code}`. Receivers accept these only before the handshake completes. Errors after
  agreement are sealed with the attachment key.

### Terminal

- The 92-byte header is plaintext and is the AAD as is. The Server checks attribution from the
  header alone.
- A frame with `flags` bit 0 (`sealed`) has payload `counter(8) ‖ ciphertext ‖ tag(16)`. The Daemon
  and the Web reject unsealed frames.
- The `attach` payload is `clientSalt` (16) and `u32be(g)`; the `attached` payload is `hostSalt`
  (16). These two, `routeAuth`, and rejections before key agreement are the only unsealed frames. The
  Web sends no input before `attached` (offline input is never queued).
- A frame is at most 64 KiB including its header, and sealing takes 24 bytes, so a frame carries at
  most 65,420 plaintext bytes (`TERMINAL_MAX_SEALED_PLAINTEXT`). Large input chunks and snapshot
  chunks follow the same bound.
- The Web opens received frames one at a time in order (WebCrypto is asynchronous, so a promise chain
  keeps the order).

### Agent

- A client message is plaintext `{type, paneId, attachmentId, operationId?, sequence?, sealed}`.
  `type` distinguishes only `attach`, `detach` and everything else (`command`). `attach` carries
  `clientSalt` and `g`, and commands are sent only after the Daemon's first reply
  `keyed {hostSalt}`. A command's kind and content are inside the seal.
- `sealed` is `base64url(counter(8) ‖ ciphertext ‖ tag(16))` with AAD
  `ctx("stoa/e2e/v2/agent-frame", paneId, attachmentId, type)`.
- A Daemon message is plaintext `{type, paneId, attachmentId?, sealed}`. Global events the Server
  uses for status and notifications add the plaintext fields below; the rest of every runtime
  payload, snapshot, history and upload chunk is sealed. A global event has no attachment, so it is a
  [sealed value](#sealed-values) (`runtime.<event name>`).

  | Event | Plaintext | Sealed |
  | --- | --- | --- |
  | `turnState` | State, epoch, sequence, turn ID, start or completion time | Everything else |
  | `statusSnapshot` | State, epoch, sequence, turn ID, start or completion time, `hostUpdate`, whether a question or approval is pending and the earliest request time | Background tasks, everything else |
  | `attention` | Kind, event key, epoch, sequence | [Notification content](#notifications) |
  | `attentionCleared`, `attentionResolved`, `commandReceipt` | IDs and result code | Error text |
  | `projectionCreated`, `forkCreated` | Pane ID | — |
  | `sessionNamed` | Pane ID | The result of writing a name typed in Stoa into the CLI session; the Daemon stores the sealed identity by compare-and-swap |

  The pending question or approval summary is in a global event's plaintext only when the Server sent
  `stoa-agent-pending-question: 1` on the Agent relay WebSocket upgrade response. Question text,
  choices and answers stay sealed. The Daemon includes `completedAt` on global turn states and
  status snapshots only when the same response carries `stoa-agent-completed-at: 1`, and
  `runningSince` only with `stoa-agent-running-since: 1`. All three fields stay sealed on
  attachment streams.

- The 1 MiB `stoaTransfer` split and the 4 MiB relay frame target (`AGENT_MAX_MESSAGE_BYTES`) apply to
  plaintext before sealing, and each piece is sealed. A frame that cannot be split is accepted up to
  128 MiB of plaintext (`AGENT_FRAME_PLAINTEXT_LIMIT`), the Web's receive limit. The Daemon and the
  Server compute the sealing overhead and base64url length from the same constants, and a frame out
  of range closes only the attachment it addresses. The wire stays JSON and base64url, and the Web
  decodes with the browser's bulk decoder.
- For a share-guest attachment the Server adds plaintext `share {shareId, keyShareId, mode}` before
  handing it to the Daemon, and that attachment's stream key derives from `K_S`
  ([share links](#share-links)).
- **Live events for guests.** Agent events without an attachment (`Provider`, `ItemUpsert`,
  `TurnState`, `StatusSnapshot`, `RuntimeMetadataUpdated`, `MessageImages`, `Attention`,
  `AttentionCleared`, `AttentionResolved`, `NativeTitle`, `SessionNamed`) go out once sealed with the
  Host key, for member attachments and the Server. Guests have no Host key, so for every guest
  attachment open on the Pane the Daemon sends a copy sealed with that attachment's stream key,
  addressed to the attachment, carrying the original event's epoch and sequence inside the seal. The
  Server never forwards Host-key-sealed events without an attachment to a guest attachment; a guest
  attachment receives only frames addressed to it.

### Downloads drawn on screen

Downloads saved to disk are an [exception](#exceptions-and-how-they-are-shown). What the Web reads
with `fetch` and draws (sent image thumbnails, the PDF viewer, image previews in file Panes) uses a
sealed session.

- When it creates a sealed session the Daemon picks a 32-byte random `K_D` and gives it, with the
  name, MIME type and size, to the client in a sealed Agent response. Sealed sessions are never used
  for disk downloads.
- **Outer metadata is opaque.** A sealed session's header (`FileDownloadHeader::ReadySealed`) carries
  no file name, MIME type or content-derived ETag. The Server answers with
  `Content-Type: application/octet-stream`, no `Content-Disposition`, `Content-Length` and
  `Content-Range` of the sealed length, and an ETag derived only from the session ID.
- **Records.** The plaintext is split into 64 KiB records (the last may be shorter), and record
  `index` (from 0) is sent as `recordSalt(16) ‖ ciphertext ‖ tag(16)`. The key is the record key
  (`K_D`, `recordSalt`, sessionId, index, total plaintext size), the nonce 12 zero bytes, and the AAD
  `ctx("stoa/e2e/v2/record-aad", sessionId, index, plainSize)`. Reading the same range again seals it
  again with a new salt, so no two ciphertexts share a key and nonce even if the file changed between
  requests.
- Ranges are aligned to sealed record boundaries (65,568 bytes), and the Web opens them and cuts the
  bytes it needs. PDF.js reads through its own range transport that does this.
- The Daemon checks that it still sends the same file (size and modification time, or the SHA-256 of
  a fetched image).

## Notifications

The Server decides when a notification goes out and to whom (requesters, devices receiving every
notification, Desktop first, read state and withdrawal) by IDs. The Daemon writes the content after
opening the stored sealed names.

- When the Daemon sends `attention`, it composes the title and body itself: a label (**Done**, **New
  response**, **Question**, **Error**, or **In progress**, which `quiet` uses), the item's name
  (manual → generated → default), a preview (at most 300 characters), and a Workspace · Tab · Host
  line. It gets names by opening the identities and layout it already reads, so a notification
  already made does not change when a name changes later.
- **Desktop and Web.** `notice = seal(K_H, {title, body, workspace, tab, quiet})`, addressed to the
  Host's recipients. The SSE feed carries `notice` as is, and the Web opens it and hands it to the
  native notification bridge.
- **Android.** For each Android installation of an enrolled device granted the Host, the Daemon makes
  a `sealedPushV1` envelope (AES-256-GCM wrapped with RSA-OAEP, `notificationId` as AAD). The Web
  sends each installation's notification public key per Host as
  `seal(K_H, rpc.notificationKey {deviceId, installationId, notificationKey})`, which the Daemon
  keeps. The Server attaches the sending device's deviceId to the plaintext envelope and the Daemon
  accepts it only when it matches the sealed deviceId, so a cookie passing through the Server cannot
  forge it. The Server picks that installation's envelope for each job. The sealed content is
  `{title, body, quiet}`, which the Android app opens and shows.
- An installation without an envelope (one that has not sent a notification key) gets a content-free
  "Stoa" / "You have a new notification". No plaintext content passes through the Push relay.
- When a newer response or a newer epoch changes the preview, the Daemon sends the content again and
  it replaces the earlier one.

## Share links

- A link is `{public URL}/s/{token}#{S}`. `token` authenticates with the Server (only its hash is
  stored) and `S` lives only in the fragment. A link can be copied only when it is created.
- **Key ID.** A link a member creates has its own shareId as `keyShareId`; a link a guest fork
  creates inherits its parent link's `keyShareId` (a fork of a fork inherits the first link's). The
  Server keeps it in `pane_shares.key_share_id` (a plaintext ID that survives the parent's deletion)
  and returns it from `GET /api/shares/{id}` and the fork open response. `K_S` derives from
  `keyShareId` ([key derivation](#key-derivation)), so a fork link's guest gets the same `K_S` from
  the same `S`; see [limits](#limits) for the consequence.
- The creating device gets the token and shareId from `POST /api/panes/{paneId}/shares`, then sends
  `seal(K_H, rpc.shareKey {keyShareId, K_S})` to the Daemon as a Host delivery. The Daemon stores
  `K_S` in SQLite by `keyShareId`. When the last link using that `keyShareId` ends (expiry sweep,
  revocation, Pane deletion), the Server sends `ShareKeyEnded {keyShareId}` and the Daemon deletes it.
  The plaintext the Server adds to guest attachments is `share {shareId, keyShareId, mode}`.
- The guest page reads the fragment, removes it, and keeps `S` in that tab's `sessionStorage` (it
  ends with the browser, like the cookie). Title and provider come from the Agent snapshot.
- The Daemon decides which commands a guest may send with `share_command` (in `stoa-protocol`).

### Guest tabs

Subagent conversations, file views, the file explorer and forks open in a new tab with `noopener`.
The new tab cannot see the original tab's `sessionStorage` and so has no `S`, and targets in the URL
would reach the Server on the first request. So targets and keys travel as messages inside the same
browser, not in the URL.

- The original tab opens the new tab at `/shares/{shareId}/open/{handoffId}`, where `handoffId` is 16
  meaningless random bytes. For a fork it opens an empty tab first and moves it there once the fork
  link is ready.
- The new tab asks for its `handoffId` on the same-origin `BroadcastChannel("stoa-share-handoff")`,
  and the original tab that created the ID answers within 60 seconds with `{S, keyShareId, target}`.
  A fork tab also receives the fork link's shareId, with the original link's `keyShareId`. The new
  tab keeps what it received in its own `sessionStorage` so a reload still works, and leaves the
  address unchanged. If the original tab has closed meanwhile it shows **Reopen it from the shared
  conversation**.
- `noopener` stays: other tabs cannot reach the original tab, and the channel keeps secrets and paths
  out of addresses, history and history sync.
- The only share page addresses are `/shares/{id}` and `/shares/{id}/open/{handoffId}`; target paths
  never appear in the address.

## Assistant and title generation

Both run inside the Daemon on the Host's agents, whose traffic to their vendors never passes through
the Stoa Server.

- Assistant: `Conversation` actions and `ConversationEvent`s are sealed as `rpc.conversation` and
  `runtime.conversation`. The Server uses plaintext `bundleId` and `deviceId` only to choose the
  receiving devices. Voice SDP offers and answers are sealed too. Conversation history is in the
  Daemon's SQLite. `ConversationPaneRequest` carries IDs only.
- Title generation: the Daemon opens identities to build its facts and writes the results sealed,
  checking the 80- and 240-character limits and control characters before writing. Title settings
  are sealed with the Host agent list.
- The closed items the Assistant's `find_panes` uses come sealed through the Daemon API, and the
  Daemon opens them.

## Search

- Workspace, Tab and Pane titles, descriptions and closed items are searched in the Web's opened
  projection.
- Conversation search (`searchAgents`, `searchClosedItems`) seals the query per Host and opens each
  Host's sealed results. The Server only relays the sealed requests to the Hosts.

## Exceptions and how they are shown

| Feature | What the Server sees | How it is shown |
| --- | --- | --- |
| Host web preview | Localhost requests and responses, the preview cookie | A muted open lock in the address bar (**Not encrypted**), with a Hint saying the Stoa Server can read preview requests and responses; the same note appears on screens opened in a new tab and in the confirmation before opening in an external browser |
| File downloads saved to disk | File bytes and name | The download action descriptions in file and explorer Panes and the downloads panel say the file passes through the Server without encryption |
| Job Webhooks | Request body and headers | The job detail's Webhook row and `stoa job hook` output say requests pass through the Server without encryption |

A browser Pane in the installed apps opening an ordinary website loads directly on the device and is
not an exception. Stored preview addresses and Pane URLs are sealed. Wording and placement follow
[DESIGN.md](../../DESIGN.md).

## Protocol marker

Each transport carries the control protocol major the Web was built with where it can, and only
transports carrying protected input from client to Server are checked. The sealing formats belong to
the major (major 4 uses the `stoa/e2e/v2/` label domain), so a change in what the Web seals or how is
a major change, and a Web of the previous major stops before it sends.

| Transport | Protected input from the client | Marker and check |
| --- | --- | --- |
| `fetch` `POST`, `PUT`, `DELETE` (`/api/mutations`, search, the Assistant, creating shares and invitations, identities, …) | Yes | Request header `X-Stoa-Protocol`, checked by middleware before the handler and body extractor |
| Browser WebSockets `/ws/agents`, `/ws/terminals`, `/ws/shares/{id}/agents` | Yes | URL query `?protocol=<major>`, since browsers cannot set WebSocket headers. Checked before accepting the upgrade; a mismatch refuses it with 409 |
| `/ws/client` (browser WebSocket and Desktop native control carrier) | No (`hello` and `ping` only) | Not checked; Hello negotiates the major. The Desktop carrier opens a fixed path from Rust and cannot add a query |
| `EventSource` `/api/agent-completions` | No | Not checked |
| Downloads (`/api/daemons/{id}/downloads/…`, guest downloads, sealed preview sessions) | No (session ID and Range only) | Not checked, so a download manager resuming after a deployment is not blocked |
| Page navigation (`/`, `/s/{token}`, `/shares/{id}`, `/shares/{id}/open/{handoffId}`, `/pair/{code}`) | No (no target in path or query) | Not checked |
| `GET` APIs (`/api/bootstrap`, `/api/identities`, …) | No | Not checked |
| OTLP relay | Telemetry | `X-Stoa-Telemetry` ([telemetry and logs](#telemetry-and-logs)) |
| Loopback, WebRTC, native IPC, Desktop Agent carrier | Do not pass through the Server | None |

The Server rejects a missing or different marker on every "Yes" path above; a new path of that kind
joins this table. The Server test `router_protocol_policy_covers_every_http_write_and_websocket`
(`apps/server/src/tests/protocol_guard.rs`) checks that every state-changing route and WebSocket route
of the router goes through this check.

## Verification

The Daemon and the Web verify values, tags, key envelopes and stream formats against the same test
vectors. The Server applies types that distinguish sealed values from tags, per-location purposes,
and permission and generation checks. Stored values enter bootstrap and closed-item responses
sealed. Protected input is sealed before it is sent to the Server, including on replay and at the
telemetry boundary.
