(() => {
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
      openInvitation: "Open the invitation link to register this device.",
      checkInvitation: "Check the invitation link or Server address.",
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
      openInvitation: "초대 링크를 열어 이 기기를 등록하세요.",
      checkInvitation: "초대 링크나 Server 주소를 확인해 주세요.",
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
  const native = typeof window.Capacitor?.nativePromise === "function";
  const call = (method, options = {}) =>
    window.Capacitor.nativePromise("StoaNative", method, options);
  const message = (error) =>
    typeof error === "string" ? error : (error?.message ?? words.requestFailed);
  const hint = document.getElementById("hint");
  const list = document.getElementById("servers");

  const render = async () => {
    if (!native) {
      hint.textContent = words.openInvitation;
      return;
    }
    let entries = [];
    try {
      entries = (await call("servers")).servers;
    } catch (error) {
      hint.textContent = message(error);
      return;
    }
    hint.textContent = entries.length ? words.serversHint : words.serversEmpty;
    list.replaceChildren(
      ...entries.map(({ origin }) => {
        const name = new URL(origin).host;
        const item = document.createElement("li");
        const open = document.createElement("button");
        open.type = "button";
        open.className = "server";
        open.textContent = name;
        open.addEventListener("click", () =>
          call("serverOpen", { origin }).catch((error) => {
            hint.textContent = message(error);
          }),
        );
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "remove";
        remove.setAttribute("aria-label", words.remove(name));
        remove.innerHTML =
          '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
        remove.addEventListener("click", async () => {
          // The device stays registered on that Server until it lapses after 14 days.
          if (!confirm(words.confirmRemove(name))) return;
          try {
            await call("serverRemove", { origin });
          } catch (error) {
            hint.textContent = message(error);
          }
          render();
        });
        item.append(open, remove);
        return item;
      }),
    );
  };

  const input = document.getElementById("invitation");
  const addServer = async () => {
    const add = document.getElementById("add");
    const error = document.getElementById("add-error");
    if (add.getAttribute("aria-disabled") === "true") return;
    add.setAttribute("aria-disabled", "true");
    error.textContent = "";
    try {
      const url = new URL(input.value.trim());
      const target = /^\/(?:pair|install\/approve)\/[A-Za-z0-9-]{1,32}\/?$/.test(url.pathname);
      if (url.hash && !target) throw new Error(words.invalidInvitation);
      const fragment = url.hash;
      url.hash = "";
      if (native && target) {
        // An invitation is asked like one a browser handed over: whose devices, which Server.
        url.hash = fragment;
        add.setAttribute("aria-disabled", "false");
        offer(url.href);
      } else if (native) {
        const added = await call("serverAdd", { input: url.href });
        await call("serverOpen", { origin: added.origin });
      } else {
        if (
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          (!target && url.pathname !== "/")
        ) {
          throw new Error(words.checkInvitation);
        }
        url.hash = fragment;
        location.assign(url.href);
      }
    } catch (reason) {
      error.textContent = message(reason);
      add.setAttribute("aria-disabled", "false");
    }
  };
  document.getElementById("add").addEventListener("click", addServer);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) void addServer();
  });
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

  // An invitation a browser handed to the app (an App Link on Android, the app's URL scheme on the
  // Desktop) for a Server it does not keep:
  // asked once, naming the Server and what the invitation does. Connect adds the Server and
  // completes the invitation; a link never adds a Server by itself.
  // Which offer is on screen: a preview or click for an earlier one is ignored.
  let shown = 0;
  const offer = (offered) => {
    const current = ++shown;
    document.documentElement.dataset.phase = "offer";
    const title = document.getElementById("title");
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
      delete document.documentElement.dataset.phase;
      title.textContent = "Stoa";
      description.textContent = "";
      note.textContent = "";
      error.textContent = "";
      render();
    };
    let link;
    try {
      link = new URL(offered);
    } catch {
      error.textContent = words.invalidInvitation;
      connectButton.style.display = "none";
      return;
    }
    hint.textContent = words.offerServer(link.host);
    if (link.pathname.startsWith("/install/approve/")) {
      // Only a device already using Stoa on that Server approves a Host: on a Server this app
      // keeps, its approval page asks; on another, this app cannot.
      title.textContent = words.approveTitle;
      connectButton.style.display = "none";
      call("servers")
        .then(async ({ servers: kept }) => {
          if (current !== shown) return;
          if (kept.some((server) => server.origin === link.origin))
            await call("serverOpen", {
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
        const added = await call("serverAdd", { input: address.href });
        await call("serverOpen", { origin: added.origin, path: added.path + fragment });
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

  const offered = new URLSearchParams(location.search).get("invitation");
  if (offered && native) offer(offered);
  else render();
})();
