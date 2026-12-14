import { describe, expect, test } from "vitest";
import {
  appRelease,
  compareVersions,
  daemonInstallCommand,
  hostReleasePlatforms,
  hostReleaseUrl,
  installsItself,
  parseReleases,
  type ReleaseDownload,
  reportedHostPlatform,
} from "./releases";

function download(overrides: Partial<ReleaseDownload> = {}): ReleaseDownload {
  return {
    product: "desktop",
    platform: "macos-arm64",
    version: "0.2.60",
    name: "Stoa_0.2.60_aarch64.dmg",
    size: 15_308_390,
    sha256: "0f".repeat(32),
    url: "https://stoa.example/releases/Stoa_0.2.60_aarch64.dmg",
    ...overrides,
  };
}

describe("release downloads", () => {
  test("accepts the release list and orders the apps before the Daemon", () => {
    const daemon = download({
      product: "daemon",
      version: "0.2.141",
      name: "stoa-daemon.tar.gz",
      url: "https://central.example/releases/stoa-daemon.tar.gz",
    });
    const android = download({ product: "android", platform: "android", name: "s.apk" });
    const windows = download({ platform: "windows-x64", name: "s.exe" });
    const mac = download();
    expect(parseReleases({ checkedAt: 10, downloads: [daemon, android, windows, mac] })).toEqual({
      checkedAt: 10,
      downloads: [mac, windows, android, daemon],
    });
    expect(parseReleases({ downloads: [] })).toEqual({ checkedAt: null, downloads: [] });
  });

  test("keeps a Desktop update package and drops one it cannot read", () => {
    const update = {
      url: "https://stoa.example/downloads/desktop/macos-arm64/update",
      signature: "c2ln",
    };
    expect(parseReleases({ downloads: [download({ update })] })?.downloads[0]?.update).toEqual(
      update,
    );
    const unreadable = parseReleases({
      downloads: [download({ update: { url: "file:///x", signature: "c2ln" } })],
    });
    expect(unreadable?.downloads).toEqual([download()]);
  });

  test("knows which installed apps install a release themselves", () => {
    const apk = download({
      product: "android",
      platform: "android",
      version: "0.2.25",
      name: "s.apk",
    });
    const update = { url: "https://stoa.example/update", signature: "c2ln" };
    const android = { platform: "android" as const, shellVersion: "0.2.24", canUpdate: true };
    const mac = { platform: "macos" as const, shellVersion: "0.2.57", canUpdate: true };
    // An Android app installs the APK itself; a Desktop app needs the update package.
    expect(installsItself(android, apk)).toBe(true);
    expect(installsItself(mac, download({ update }))).toBe(true);
    expect(installsItself(mac, download())).toBe(false);
    expect(installsItself({ ...android, canUpdate: false }, apk)).toBe(false);
    expect(installsItself(android, null)).toBe(false);
  });

  test("rejects malformed bodies instead of showing part of them", () => {
    for (const body of [
      null,
      "releases",
      {},
      { checkedAt: "10", downloads: [] },
      { checkedAt: -1, downloads: [] },
      { checkedAt: 10, downloads: {} },
      { downloads: [download({ version: "" })] },
      { downloads: [download({ size: -1 })] },
      { downloads: [download({ size: 1.5 })] },
      { downloads: [download({ sha256: "0F".repeat(32) })] },
      { downloads: [download({ sha256: "0f" })] },
      { downloads: [download({ url: "/releases/Stoa.dmg" })] },
      { downloads: [download({ url: "javascript:alert(1)" })] },
      { downloads: [download({ name: "" })] },
      { downloads: [download(), download({ version: "0.2.61" })] },
      { downloads: [{ ...download(), product: 1 }] },
    ])
      expect(parseReleases(body)).toBeNull();
  });

  test("leaves out products and platforms a newer Server adds", () => {
    const unknown = { ...download(), platform: "freebsd-x64" };
    expect(parseReleases({ checkedAt: 10, downloads: [unknown, download()] })?.downloads).toEqual([
      download(),
    ]);
  });

  test("orders versions by SemVer precedence", () => {
    expect(compareVersions("0.2.57", "0.2.60")).toBeLessThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0+build.5", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
    expect(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.11")).toBeLessThan(0);
    expect(compareVersions("1.0.0-beta.11", "1.0.0-rc.1")).toBeLessThan(0);
    for (const version of ["", "v1.0.0", "1.0", "01.0.0", "1.0.0-", "dev", "unknown"])
      expect(compareVersions(version, "1.0.0")).toBeNull();
  });

  test("compares the installed app with its own platform's release", () => {
    const releases = parseReleases({
      checkedAt: 10,
      downloads: [
        download(),
        download({ platform: "windows-x64", version: "0.2.58", name: "s.exe" }),
        download({ product: "daemon", version: "0.3.0", name: "d.tar.gz" }),
      ],
    });
    const state = (platform: "macos" | "windows" | "android", shellVersion: string) =>
      appRelease({ platform, shellVersion }, releases).state;
    expect(state("macos", "0.2.57")).toBe("available");
    expect(state("macos", "0.2.60")).toBe("current");
    expect(state("macos", "0.2.61")).toBe("ahead");
    // Windows compares with the Windows installer, never the macOS app or the Daemon.
    expect(state("windows", "0.2.58")).toBe("current");
    expect(state("windows", "0.2.57")).toBe("available");
    expect(appRelease({ platform: "windows", shellVersion: "0.2.57" }, releases).latest?.name).toBe(
      "s.exe",
    );
    // No Android release, an unparsable version or no list: unknown, never current.
    expect(state("android", "0.2.24")).toBe("unknown");
    expect(state("macos", "dev")).toBe("unknown");
    expect(appRelease({ platform: "macos", shellVersion: "0.2.57" }, null)).toEqual({
      state: "unknown",
      latest: null,
    });
    expect(appRelease({ platform: "macos", shellVersion: "0.2.57" }, undefined).state).toBe(
      "unknown",
    );
  });

  test("defaults to a browser-reported Host release platform when one is shipped", () => {
    const macUserAgent = "Macintosh; Intel Mac OS X 10_15_7";
    const reported = [
      reportedHostPlatform(macUserAgent, "MacIntel", {
        architecture: "arm",
        bitness: "64",
      }),
      reportedHostPlatform(macUserAgent, "MacIntel", {
        architecture: "x86",
        bitness: "64",
      }),
      reportedHostPlatform("X11; Linux x86_64", "Linux x86_64"),
      reportedHostPlatform("X11; Linux aarch64", "Linux aarch64"),
      reportedHostPlatform("Windows NT 10.0; Win64; x64", "Win32"),
    ];
    expect(new Set(reported)).toEqual(new Set(hostReleasePlatforms.map(({ value }) => value)));
    expect(reportedHostPlatform(macUserAgent, "MacIntel")).toBeNull();
    expect(reportedHostPlatform(macUserAgent, "MacIntel", { bitness: "64" })).toBeNull();
    expect(
      reportedHostPlatform(macUserAgent, "MacIntel", { architecture: "arm", bitness: "64" }, 5),
    ).toBeNull();
    expect(reportedHostPlatform("Linux; Android 15", "Linux armv8l")).toBeNull();
    expect(reportedHostPlatform("Windows NT 10.0", "Win32", { architecture: "arm" })).toBeNull();
    for (const { value } of hostReleasePlatforms) {
      const origin = "https://team.example";
      const download = hostReleaseUrl(origin, value);
      expect(download).toBe(`${origin}/downloads/daemon/${value}`);
      expect(daemonInstallCommand(download, origin, value)).toContain(`--server ${origin}`);
    }
  });

  test("formats the Daemon install command", () => {
    expect(
      daemonInstallCommand(
        "https://central.example/releases/stoa-daemon-0.2.141-macos-arm64.tar.gz",
        "https://team.example",
        "macos-arm64",
      ),
    ).toBe(
      "curl -fL https://central.example/releases/stoa-daemon-0.2.141-macos-arm64.tar.gz | tar -xz && ./stoa daemon install --server https://team.example",
    );
    // URLs a shell would expand or split are quoted.
    expect(
      daemonInstallCommand(
        "https://c.example/d.tar.gz?a=1&b='2'",
        "http://127.0.0.1:5173",
        "linux-x64",
      ),
    ).toBe(
      "curl -fL 'https://c.example/d.tar.gz?a=1&b='\\''2'\\''' | tar -xz && ./stoa daemon install --server http://127.0.0.1:5173",
    );
    // Windows takes it in PowerShell, with the curl and tar Windows comes with.
    expect(
      daemonInstallCommand(
        "https://central.example/downloads/daemon/windows-x64",
        "https://team.example",
        "windows-x64",
      ),
    ).toBe(
      "curl.exe -fL https://central.example/downloads/daemon/windows-x64 -o stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { tar -xzf stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { .\\stoa.exe daemon install --server https://team.example } }",
    );
  });
});
