# Getting started

Stoa has three parts. A **Host** is a computer where your agents and terminals run; the **Daemon**
(the `stoa` program) runs there as your user. The **Server** keeps your Workspaces' layout and
relays between Hosts and devices. A **device** is a browser, the Desktop app or the Android app
registered with that Server. Work content travels end to end encrypted between devices and Hosts
([Security model](security.md)).

The steps go from nothing installed to several devices on your own Server. Stop at any step.

## 1. Look around in a browser

The static demo is the real Web app with sample Workspaces, agents, terminals and a Git graph,
answered by fixtures in the page. It needs no Server, Daemon or account; the repository publishes
it to its GitHub Pages site ([Static demo](operations/static-demo.md)). Messages to its agents and
commands in its terminals do not run.

## 2. Try it on your computer

`stoa try` runs a Server and a Daemon together on this computer, with your real agents and
shells, and removes their state when it stops.

1. Install and sign in to the agents you want to use (Claude Code, Codex, Copilot, Antigravity or
   an ACP agent), as you would to use them in a terminal. Stoa runs them as they are.
2. Download `stoa-daemon-<version>-<platform>.tar.gz` for your platform (`macos-arm64`,
   `macos-x64`, `linux-arm64`, `linux-x64` or `windows-x64`) from the latest `daemon-v*` release
   on [Releases](https://github.com/jongwan56/stoa/releases), and unpack it. It holds one binary, `stoa` (`stoa.exe` on
   Windows).
3. Run it:

   ```sh
   ./stoa try
   ```

It starts a Server on a free port of `127.0.0.1`, registers a Daemon with it, and opens your
browser on an invitation that registers the browser. It downloads the Web build released with
this version once, verifies its signature and caches it. `--port <port>` picks the port,
`--no-open` prints the link instead of opening it, and `--web-root <dir>` serves a Web build of
your own (a source build needs it). Its state lives in a temporary directory that only you can
enter, and Ctrl-C stops the Daemon, revokes its registration and deletes that directory; the cached
Web build stays for the next run. Nothing is installed as a service or registered with any other
Server. Details are in
[Daemon and Host](architecture/daemon.md).

## 3. Run a Server

To keep using Stoa across devices, run a Server where all of them can reach it over HTTPS. Stoa
has no public sign-up; each Server decides who may register a Host. Follow
[Self-hosted Server](operations/self-hosted-server.md): it covers the container image, the reverse
proxy, `STOA_PUBLIC_URL`, `STOA_HOST_REGISTRATION`, release downloads (`STOA_RELEASES_URL`) and
Push.

## 4. Install the Daemon on a Host

On each Host, as the user whose agents and files Stoa should use, download the Daemon and install
it as a per-user service registered with your Server. The Server's Web shows these commands for
every platform under **Add Host**; they download the Daemon from the Server, which offers it once
`STOA_RELEASES_URL` is set (otherwise use the release from step 2).

macOS and Linux, with the line for the Host's system and processor (`uname -sm` prints them):

```sh
# macOS on Apple silicon (Darwin arm64)
curl -fL https://stoa.example.com/downloads/daemon/macos-arm64 | tar -xz && ./stoa daemon install --server https://stoa.example.com
# macOS on Intel (Darwin x86_64)
curl -fL https://stoa.example.com/downloads/daemon/macos-x64 | tar -xz && ./stoa daemon install --server https://stoa.example.com
# Linux on ARM64 (Linux aarch64)
curl -fL https://stoa.example.com/downloads/daemon/linux-arm64 | tar -xz && ./stoa daemon install --server https://stoa.example.com
# Linux on x64 (Linux x86_64)
curl -fL https://stoa.example.com/downloads/daemon/linux-x64 | tar -xz && ./stoa daemon install --server https://stoa.example.com
```

Linux needs glibc 2.36 or newer.

Windows x64 (PowerShell):

```powershell
curl.exe -fL https://stoa.example.com/downloads/daemon/windows-x64 -o stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { tar -xzf stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { .\stoa.exe daemon install --server https://stoa.example.com } }
```

With the default `STOA_HOST_REGISTRATION=approval`, the first Host of a new Server needs the
one-time setup code the Server writes to its log (`docker compose logs server`): add
`--setup-code <code>` to the install command, or type the code when the install asks for it. This
keeps whoever reaches a new Server first from taking it over. Every later Host waits until you
approve it: the install prints a link and a QR code, which you open on a computer or phone where you
already use Stoa, checking that it shows the same code. Approving there adds the Host to that device
and passes it on to your other devices. The Daemon starts with the login, keeps your
terminals and agent sessions through its own restarts and updates, and `stoa daemon status`
reports whether it is connected. On macOS, grant the permissions it asks for so agents can reach
your files; they last through updates.

## 5. Register your first device

On the Host, run:

```sh
./stoa daemon pair     # .\stoa.exe daemon pair on Windows
```

It prints an invitation link, and a QR code of it in a terminal. The link works once, for ten
minutes, and its secret part after `#` never reaches the Server, so open the whole link on the
device you are registering:

- **Browser:** open the link, give your name and the device's name, and keep **Remember this
  browser** on for a device you will use again. Without it you get temporary access, which ends
  when the browser closes or after two hours unused and cannot invite others.
- **Desktop app** (macOS, Windows): install it from a `desktop-v*` release or your Server's
  download. On its start page, paste the invitation link into **Add Host**; the app adds the Server
  to its **Server list** and opens the registration. The macOS app has a development signature but
  is not notarized, and the Windows installer is unsigned, so Gatekeeper or SmartScreen asks you to
  confirm the first launch. You can also stay in the browser or
  [build Desktop yourself](operations/building-apps.md#personal-desktop-build).
- **Android app:** install the APK from an `android-v*` release or your Server's download. Paste the
  link into **Add Host** in the app, or open it in the phone's browser and choose **Open in the
  Stoa app** on the registration page.

The device now sees the Host. Create a Workspace on it; each Tab holds Panes for terminals, agents,
Git and files. Typing `claude`, `codex` or `agy` in a Stoa terminal turns that Pane into an Agent
Pane, and `stoa git` turns it into a Git Pane.

## 6. Add devices and people

- **Your other devices:** on a registered device, open **Settings › You and this device › Add a device** and
  open the invitation on the new device. It joins you: it sees the same Hosts, and it gets their keys
  from your device, not from the Server. The two devices also remember each other, so a Host you add
  on one later reaches the other.
- **Someone else:** in the Host's settings, under **People and devices**, choose **Invite someone**.
  They get that Host and all of its Workspaces, under their own name. Invite only people you
  trust to run commands as the Daemon user. Remembered devices can invite others and unregister
  devices sharing the Host. Names are self-reported. Send a separate single-use link privately
  to each person. **Add a device** would give them access to all your Hosts as you.
- **More Hosts:** install the Daemon on another computer (step 4) and open the approval link it
  prints on one of your registered devices. The Host is added there and passed on to your other
  devices; no new device is registered.

A device unused for 14 days is removed, as is temporary access unused for two hours. When no device
is left, `stoa daemon pair` on the Host invites a new one. Registered devices are listed and can be
unregistered under the Host's **People and devices** and in **Settings › You and this device**.

### Lost devices and ending access

From another remembered device, open **People and devices** on the Host and unregister the lost
device. This ends its registration across Hosts. To remove a person, unregister **every** device
they use, including other browsers. Check the list again and review outstanding invitations and
shared Pane links separately. If the person is leaving voluntarily, **Remove from my devices**
drops that Host for their group. A lost last device can also expire after 14 days of inactivity.

Revocation starts Host key rotation. The Daemon and remaining devices need to reconnect to
complete the change. [Rotation](architecture/authentication.md#host-key-rotation-and-reset)
cannot erase copies or revoke separate share links. End those shares, review running jobs and
rotate any credentials the person or device could have copied.

## Next

- [Product scope](product.md): what Stoa does and does not do.
- [Core user flows](core-user-flows.md): Workspaces, Tabs, Panes and sharing in use.
- [Security model](security.md): what the Server sees.
- [Daemon and Host](architecture/daemon.md): the service, `stoa daemon` commands, upgrades and
  removal (`stoa daemon uninstall [--purge]`).
