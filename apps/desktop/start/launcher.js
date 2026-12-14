(() => {
  const PROBE_TIMEOUT_MS = 8_000;
  // WebKit keeps this page when the navigation itself fails, so it reappears as offline.
  const NAVIGATION_TIMEOUT_MS = 15_000;
  const root = document.documentElement;
  // English, or Korean when this device chose it (`stoa.language`, like the app) or the browser
  // prefers it first.
  const language = (() => {
    const supported = (value) => {
      const primary = value?.trim().toLowerCase().split(/[-_]/)[0];
      return primary === "en" || primary === "ko" ? primary : null;
    };
    let chosen = null;
    try {
      chosen = supported(localStorage.getItem("stoa.language"));
    } catch {
      // Storage can be unavailable in hardened or embedded browsing contexts.
    }
    return chosen ?? navigator.languages.map(supported).find(Boolean) ?? "en";
  })();
  const words = {
    en: {
      requestFailed: "Couldn't process the request.",
      serversHint: "Choose a Server to open, or add a Host from another Server.",
      serversEmpty:
        "Paste the invitation link you received. To create one, run stoa daemon pair on the Host or use a device that's already registered.",
      remove: (name) => `Remove ${name} from the list`,
      confirmRemove: (name) =>
        `Remove ${name} from the list? To unregister this device from that Server, unregister it in that Server's settings first.`,
      invalidInvitation: "The invitation link isn't valid.",
      registeredServers: "Registered Servers",
      invitationLabel: "Invitation link or Server address",
      addHost: "Add Host",
      connecting: "Connecting to Stoa",
      offlineTitle: "Can't connect to the Stoa Server",
      offlineHint: "Check your internet connection. Stoa tries again by itself once you're online.",
      retry: "Try again",
      serverList: "Server list",
      connect: "Connect",
      cancel: "Cancel",
      offerServer: (server) => `Server: ${server}`,
      joinPerson: (person) => `Add this device to ${person}'s devices`,
      joinInviter: "Add this device to the inviter's devices",
      joinDescription:
        "It gets the same Hosts, conversations and notifications as their other devices.",
      hostShared: (person) => `Use a Host ${person} shares`,
      hostInvitation: "Use a Host on this device",
      hostDescription:
        "This device joins the Server as a new person, with the Host this link shares.",
      separatePerson:
        "Already use Stoa on another device? Use Add a device there instead. With this link, this device joins as a separate person and won't get your other Hosts.",
      approveTitle: "Approve a new Host",
      invitationTitle: "Invitation",
      approveDescription:
        "This app isn't connected to this Server yet. Open the link on a computer or phone where you already use Stoa.",
    },
    ko: {
      requestFailed: "요청을 처리하지 못했습니다.",
      serversHint: "열 Server를 고르거나, 다른 Server의 Host를 추가하세요.",
      serversEmpty:
        "받은 초대 링크를 붙여 넣으세요. Host에서 stoa daemon pair를 실행하거나 이미 등록된 기기에서 초대를 만들 수 있습니다.",
      remove: (name) => `${name} 목록에서 지우기`,
      confirmRemove: (name) =>
        `${name}을 목록에서 지울까요? 그 Server에서 이 기기를 등록 해제하려면 먼저 Server의 설정에서 등록 해제하세요.`,
      invalidInvitation: "초대 링크가 올바르지 않습니다.",
      registeredServers: "등록한 Server",
      invitationLabel: "초대 링크나 Server 주소",
      addHost: "Host 추가",
      connecting: "Stoa에 연결하는 중",
      offlineTitle: "Stoa 서버에 연결할 수 없습니다",
      offlineHint: "인터넷 연결을 확인해 주세요. 연결되면 자동으로 다시 시도합니다.",
      retry: "다시 시도",
      serverList: "Server 목록",
      connect: "연결",
      cancel: "취소",
      offerServer: (server) => `Server: ${server}`,
      joinPerson: (person) => `이 기기를 ${person}의 기기로 추가`,
      joinInviter: "이 기기를 초대한 사람의 기기로 추가",
      joinDescription: "그 사람의 다른 기기와 같은 Host, 대화, 알림을 받습니다.",
      hostShared: (person) => `${person} 님이 함께 쓰는 Host 사용`,
      hostInvitation: "이 기기에서 Host 사용",
      hostDescription: "이 링크가 공유하는 Host와 함께, 이 기기가 새 사람으로 Server에 등록됩니다.",
      separatePerson:
        "다른 기기에서 이미 Stoa를 쓰고 있나요? 그 기기에서 '내 기기 추가'를 여세요. 이 링크로 등록하면 이 기기는 별도의 사람으로 등록되어 내 다른 Host를 받지 못합니다.",
      approveTitle: "새 Host 승인",
      invitationTitle: "초대",
      approveDescription:
        "이 앱은 아직 이 Server에 연결되어 있지 않습니다. 이미 Stoa를 쓰는 컴퓨터나 휴대폰에서 링크를 여세요.",
    },
  }[language];
  document.documentElement.lang = language;
  for (const element of document.querySelectorAll("[data-text]")) {
    element.textContent = words[element.dataset.text];
  }
  for (const element of document.querySelectorAll("[data-label]")) {
    element.setAttribute("aria-label", words[element.dataset.label]);
  }
  const retry = document.getElementById("retry");
  const windows = navigator.userAgent.includes("Windows");
  root.dataset.platform = windows ? "windows" : "macos";
  // macOS drags the window through Tauri's drag script, which the start-page capability
  // allows; Windows uses the caption strip's non-client region instead.
  if (!windows) document.querySelector("main").dataset.tauriDragRegion = "deep";

  const params = new URLSearchParams(location.search);
  const origin = (() => {
    const value = params.get("origin");
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && url.origin === value ? value : null;
    } catch {
      return null;
    }
  })();
  // An invitation opens registration; the app can also carry a Pane deep link or a Daemon choice.
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const daemon = params.get("daemonId") ?? "";
  const pane = params.get("paneId") ?? "";
  const path = /^\/(?:pair|install\/approve)\/[A-Za-z0-9-]{1,32}$/.test(params.get("path") ?? "")
    ? params.get("path") + location.hash
    : uuid.test(pane)
      ? `/open?paneId=${pane}`
      : uuid.test(daemon)
        ? `/#daemon=${daemon}`
        : "/";
  let failures = 0;
  let attempt;
  let timer;

  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  const message = (error) =>
    typeof error === "string" ? error : (error?.message ?? words.requestFailed);

  const servers = async () => {
    root.dataset.phase = "servers";
    const list = document.getElementById("server-list");
    const hint = document.getElementById("servers-hint");
    let entries = [];
    try {
      entries = (await invoke("servers_list")).servers;
    } catch (error) {
      hint.textContent = message(error);
      return;
    }
    hint.textContent = entries.length ? words.serversHint : words.serversEmpty;
    list.replaceChildren(
      ...entries.map(({ origin: server }) => {
        const name = new URL(server).host;
        const item = document.createElement("li");
        const open = document.createElement("button");
        open.type = "button";
        open.className = "server";
        open.textContent = name;
        open.addEventListener("click", () =>
          invoke("server_open", { origin: server }).catch((error) => {
            hint.textContent = message(error);
          }),
        );
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "remove";
        remove.setAttribute("aria-label", words.remove(name));
        remove.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
        remove.addEventListener("click", async () => {
          // The device stays registered on that Server until it lapses after 14 days.
          if (!confirm(words.confirmRemove(name))) return;
          try {
            await invoke("server_remove", { origin: server });
          } catch (error) {
            hint.textContent = message(error);
          }
          servers();
        });
        item.append(open, remove);
        return item;
      }),
    );
  };

  const input = document.getElementById("invitation");
  const addServer = async () => {
    const error = document.getElementById("add-error");
    const add = document.getElementById("add");
    if (add.getAttribute("aria-disabled") === "true") return;
    add.setAttribute("aria-disabled", "true");
    error.textContent = "";
    try {
      const url = new URL(input.value.trim());
      if (/^\/(?:pair|install\/approve)\/[A-Za-z0-9-]{1,32}\/?$/.test(url.pathname)) {
        // An invitation is asked like one a browser handed over: whose devices, which Server.
        add.setAttribute("aria-disabled", "false");
        offer(url.href);
        return;
      }
      if (url.hash) throw new Error(words.invalidInvitation);
      const added = await invoke("server_add", { input: url.href });
      await invoke("server_open", { origin: added.origin, path: null });
    } catch (reason) {
      error.textContent = message(reason);
      add.setAttribute("aria-disabled", "false");
    }
  };
  document.getElementById("add").addEventListener("click", addServer);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) void addServer();
  });
  const cancelAttempt = () => {
    clearTimeout(timer);
    const previous = attempt;
    attempt = undefined;
    root.removeAttribute("data-connecting");
    previous?.controller.abort();
    if (previous?.navigating) window.stop();
  };

  const reachable = async (controller) => {
    const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      // Only the Server's health check allows this page's origin. A proxy answering for it
      // during a deploy or outage (a Caddy 502) sends no CORS header, so it fails here instead
      // of opening its error page as the app. No cache mode: some engines add request headers
      // for one, which would need a preflight; the Server already answers no-store.
      const response = await fetch(`${origin}/api/healthz`, {
        credentials: "omit",
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  };

  const fail = (current) => {
    if (attempt !== current) return;
    cancelAttempt();
    root.dataset.phase = "offline";
    // 2 s doubling to 30 s, like the app's own connection screen.
    timer = setTimeout(connect, Math.min(30_000, 2_000 * 2 ** failures));
    failures += 1;
  };

  const connect = async () => {
    cancelAttempt();
    const current = { controller: new AbortController(), navigating: false };
    attempt = current;
    root.setAttribute("data-connecting", "");
    const ok = await reachable(current.controller);
    if (attempt !== current) return;
    if (!ok) {
      fail(current);
      return;
    }
    current.navigating = true;
    location.replace(`${origin}${path}`);
    timer = setTimeout(() => fail(current), NAVIGATION_TIMEOUT_MS);
  };

  // What an invitation does and from whom, as its Server says; the proof from the link's secret
  // keeps the code alone from revealing it.
  const preview = async (link) => {
    const secret = Uint8Array.from(
      atob(link.hash.slice(1).replace(/-/g, "+").replace(/_/g, "/")),
      (character) => character.charCodeAt(0),
    );
    const label = new TextEncoder().encode("stoa/e2e/v2/pair/redeem");
    const info = new Uint8Array(4 + label.length);
    new DataView(info.buffer).setUint32(0, label.length);
    info.set(label, 4);
    const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
    const proof = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info },
        key,
        256,
      ),
    );
    // The verifier, never the proof itself: a captured preview cannot redeem the invitation.
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));
    const verifier = btoa(String.fromCharCode(...digest))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    // Plain text needs no preflight; the Server reads the body whatever its type.
    const response = await fetch(`${link.origin}/api/access/invites/preview`, {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ code: link.pathname.replace(/\/+$/, "").split("/").pop(), verifier }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.message ?? words.requestFailed);
    return body;
  };

  // An invitation a browser handed over for a Server the app does not keep: asked once, here.
  // Which offer is on screen: a preview or click for an earlier one is ignored.
  let shown = 0;
  const offer = (offered) => {
    const current = ++shown;
    root.dataset.phase = "offer";
    const title = document.getElementById("offer-title");
    const description = document.getElementById("offer-description");
    const note = document.getElementById("offer-note");
    const error = document.getElementById("offer-error");
    const connectButton = document.getElementById("offer-connect");
    connectButton.style.display = "";
    description.textContent = "";
    note.textContent = "";
    error.textContent = "";
    document.getElementById("offer-cancel").onclick = () => {
      shown += 1;
      servers();
    };
    let link;
    try {
      link = new URL(offered);
    } catch {
      error.textContent = words.invalidInvitation;
      connectButton.style.display = "none";
      return;
    }
    document.getElementById("offer-server").textContent = words.offerServer(link.host);
    if (link.pathname.startsWith("/install/approve/")) {
      // Only a device already using Stoa on that Server approves a Host: on a Server this app
      // keeps, its approval page asks; on another, this app cannot.
      title.textContent = words.approveTitle;
      connectButton.style.display = "none";
      invoke("servers_list")
        .then(async ({ servers: kept }) => {
          if (current !== shown) return;
          if (kept.some((server) => server.origin === link.origin))
            await invoke("server_open", {
              origin: link.origin,
              path: link.pathname.replace(/\/+$/, "") + link.hash,
            });
          else description.textContent = words.approveDescription;
        })
        .catch((reason) => {
          if (current === shown) error.textContent = message(reason);
        });
      return;
    }
    // Nothing is confirmed until the Server has said what the invitation does.
    connectButton.setAttribute("aria-disabled", "true");
    connectButton.onclick = async () => {
      if (current !== shown || connectButton.getAttribute("aria-disabled") === "true") return;
      connectButton.setAttribute("aria-disabled", "true");
      error.textContent = "";
      try {
        const fragment = link.hash;
        const address = new URL(link.href);
        address.hash = "";
        const added = await invoke("server_add", { input: address.href });
        await invoke("server_open", { origin: added.origin, path: added.path + fragment });
      } catch (reason) {
        error.textContent = message(reason);
        connectButton.setAttribute("aria-disabled", "false");
      }
    };
    preview(link)
      .then(({ kind, personName }) => {
        if (current !== shown) return;
        if (kind === "device") {
          title.textContent = personName ? words.joinPerson(personName) : words.joinInviter;
          description.textContent = words.joinDescription;
        } else {
          title.textContent = personName ? words.hostShared(personName) : words.hostInvitation;
          description.textContent = words.hostDescription;
          note.textContent = words.separatePerson;
        }
        connectButton.setAttribute("aria-disabled", "false");
      })
      .catch((reason) => {
        if (current !== shown) return;
        title.textContent = words.invitationTitle;
        error.textContent = message(reason);
        connectButton.style.display = "none";
      });
  };

  if (!origin) {
    const offered = params.get("invitation");
    if (offered) offer(offered);
    else servers();
    return;
  }

  document.getElementById("show-servers").addEventListener("click", () => {
    cancelAttempt();
    servers();
  });
  retry.addEventListener("click", connect);
  const reconnect = () => {
    if (root.dataset.phase === "offline" && !attempt) connect();
  };
  window.addEventListener("online", reconnect);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) reconnect();
  });
  connect();
})();
