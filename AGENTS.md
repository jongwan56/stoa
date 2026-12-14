# Stoa

Stoa shows a Host's coding-agent CLI sessions and terminals in one GUI across devices.
`README.md` indexes the documents and `mise tasks` lists the commands.

The Agent principle in `docs/product.md` comes first: inside a session, using an agent through
Stoa must be no different from using its CLI directly. Check any change to an agent's launch,
features, conversation, settings or what it can see against that principle, by its intent rather
than its wording. Where code breaks it, fix that code where the cause is; never make up for it
somewhere else.

## Working in the repository

- Let unexpected states fail loudly. Do not add fallbacks, defaults or compatibility paths for cases
  the code does not have, and remove what a change replaces in the same change, except for
  documented wire compatibility windows between Server, Daemon and native clients. Do not leave a
  comment in place of the work: fix it, or report it as unfinished.
- When you fix a defect, stop its kind at the highest layer that can: structure or types, then
  lint, then a test. Do it in the same change, fix every existing occurrence, and delete the prose
  it replaces.
- Documents describe the current system and how to operate it. Update them in the change that
  alters the behavior they describe; history belongs in commit messages.

## Checking a change

- While editing, run the test that exercises the change or use `mise run verify --fast`.
  Before submitting, run `mise run verify` locally on the whole change. Docker is required only
  when container build boundaries (`Dockerfile`, workspace manifests, lockfile) change. Run a
  suggested slow check when its scope fits.
- Add a test only when breaking the changed behavior would leave every existing check passing, and
  extend an existing test before writing a new one.
- For user-visible Web changes, inspect the affected state and interaction in a headless browser.
  A focused browser test or a Web fixture can provide that evidence. Start Playground when the
  behavior needs live services beyond the relevant unit or integration tests. See `docs/operations/local-browser-qa.md`.
- Web UI follows `DESIGN.md`.

## Installed software

Ask first before raising `agent_host::COMPATIBLE_GENERATION`, upgrading or restarting an installed
Daemon, or installing on a device.
