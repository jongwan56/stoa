# Personal Composer drafts

Open the same Agent Pane on another device to continue an unsent message. Opening the
Composer starts sync automatically, including existing local text and attachments. If
both copies changed, choose which to keep. Other people sharing the Host and guests
using a Pane link cannot access personal drafts.

Existing [verified siblings](e2e.md#verified-siblings) can pick up the key automatically
after a device holding it opens a Composer. A device that has neither a draft key nor a
trusted path to one needs a one-time **Add a device** link from a synced device. Their drafts remain local until then.

## Editing and sending

The Composer keeps its browser copy and saves changes after 500 ms without input or three
seconds of continued typing. The focused Pane checks for changes every three seconds and on
network and visibility changes. Normal saves run silently. The Composer shows a notice when
sync fails or a choice is needed. A failed
upload can resume in the open Composer. A reload can restart the upload. When offline,
keep editing on that device and reconnect before sending a synced draft. Sending ordinary files
takes priority over background sync. The browser pauses copying at
a part boundary and sends from local storage even if the encrypted copy exceeds the draft quota.
For other sync failures, choose **Use local files for next send**. The browser checks that all the
local originals are available and reserves the current revision before sending to the Host.
This still requires a connection to the Server. Choose **Resume sync** or edit the draft
to cancel this one-time choice.

The first prompt and subsequent prompts have distinct slots under the same Pane ID. A slot
includes text, images, ordinary files, workspace file selections and issue references. Screen
context such as a review stays on its device. Another device asks before proceeding without
it. Model choices, local commands, terminal input, approval replies and the local queue have
their own lifetimes.

The browser records the last synced revision and content digest. If both copies changed, the
Composer shows the remote text and attachment names for comparison. Copy any text to keep
before choosing which version to use. Remote updates wait until IME composition ends. Enter stays with the input method
during composition. Tapping Send includes the text currently displayed in the field, even
if the keyboard is still composing the last character.

A send or handoff to the browser queue first claims the revision. A stale write cannot clear a
new edit. The claim holds the last encrypted snapshot, which may still list pending files,
until the send succeeds or fails. Files are
uploaded to the Host during send or queue preparation. The Host may retain a completed upload
even if the subsequent send fails. Files attached by older versions can already be on the Host.
If the sender disappears with a claim outstanding, check the conversation and the original
device before restoring a copy. Restoring does not send the message.

## Storage and keys

The Web uses device-bound POST requests to `/api/access/draft-keys` and
`/api/panes/{pane_id}/personal-draft`. The Server derives the owner from the authenticated
device and checks the current Host grant. SQLite stores encrypted snapshots, encrypted file
parts, membership proofs and wrapped keys separately from shared layout changes. The Server
sees identities, revisions, part counts, sizes, timing, and claim status. Names and MIME
types are inside the encrypted snapshot. The browser creates previews locally.

The first device generates a 32-byte secret and wraps it to its own device key using HPKE.
The encrypted **Add a device** ring transfers it. Each enrolled device also seals
the secret for its locally verified siblings using their pairwise ring keys. The Server
holds offers only for remembered devices of the same person without draft membership.
The recipient checks the sender against its pinned siblings and enrolls with the active
commitment before adopting the key. Enrollment, removal, changing people and rotation
clear obsolete offers. The first enrollment pins its SHA-256
commitment. This is a private enrollment credential. A different candidate gets no
commitment or key information unless the device already has a rotation envelope. Each member authenticates its device ID and public key with a MAC derived from
the secret. Removing a registered member pauses writes until a remaining device verifies
the member MACs and wraps a new secret to the remaining public keys. A single transaction
checks the recipient set and switches the commitment. The new secret encrypts prior roots
for reading older data. A returning member checks its known root against this history before
adoption. Revocation cannot recall existing copies. Losing all keys makes drafts unreadable. After the last enrolled device leaves,
a remaining device can choose **Reset drafts** and explicitly confirm deletion of all
encrypted server copies to start again. Joining another person clears the previous
person’s local data. The page pins its local draft and file stores to a browser generation.
Changing people starts new stores and reloads other tabs. A suspended tab cannot sync the
previous person’s data into the new stores.

Each manifest and 512 KiB file part uses a fresh random salt with HKDF and AES-GCM. The key
derivation binds the Pane and slot. Authenticated data binds a manifest to its operation and
revision or a part to its random ID. The ordered part IDs are inside the manifest. A pending
manifest blocks sending incomplete data until the upload finishes or the user explicitly
chooses the remote copy without pending files. Edits reuse the parts in the open Composer.

The Server limits each person to 500 MiB of stored ciphertext including staged parts. A
ten-minute sweep collects unreferenced parts after 24 hours and drafts whose Pane has been
absent or converted for 30 days. Removing a Host grant deletes the corresponding copies.
SQLite backups may retain encrypted copies until those backups expire.
