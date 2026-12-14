/**
 * Every catalog the Web reads, by language. Imported one by one rather than globbed so Bun
 * (Playground tooling, which uses the e2e modules) reads them as Vite does;
 * `text.test.ts` checks that every file in the resource folders is here, except the static demo's
 * (`demo.json`), which only the demo reads (`src/demo/demo-text.ts`).
 */
import type { Catalog } from "@stoa/agent-core/i18n/text";
import agentEn from "@stoa/agent-core/i18n/resources/en.json";
import agentKo from "@stoa/agent-core/i18n/resources/ko.json";
import hostDaemonEn from "../../../../crates/text/resources/en/daemon.json";
import hostDaemonAgentsEn from "../../../../crates/text/resources/en/daemonAgents.json";
import hostServerEn from "../../../../crates/text/resources/en/server.json";
import webAccessEn from "./resources/en/access.json";
import webConnectionEn from "./resources/en/connection.json";
import webConversationEn from "./resources/en/conversation.json";
import webDownloadsEn from "./resources/en/downloads.json";
import webGeneralEn from "./resources/en/general.json";
import webGitEn from "./resources/en/git.json";
import webHostsEn from "./resources/en/hosts.json";
import webJobsEn from "./resources/en/jobs.json";
import webKeysEn from "./resources/en/keys.json";
import webNativeEn from "./resources/en/native.json";
import webPanesEn from "./resources/en/panes.json";
import webPreviewsEn from "./resources/en/previews.json";
import webRequestsEn from "./resources/en/requests.json";
import webSettingsPageEn from "./resources/en/settingsPage.json";
import webSharesEn from "./resources/en/shares.json";
import webShellEn from "./resources/en/shell.json";
import webShortcutsEn from "./resources/en/shortcuts.json";
import webTerminalEn from "./resources/en/terminal.json";
import webVersionsEn from "./resources/en/versions.json";
import webWorkspacesEn from "./resources/en/workspaces.json";
import hostDaemonKo from "../../../../crates/text/resources/ko/daemon.json";
import hostDaemonAgentsKo from "../../../../crates/text/resources/ko/daemonAgents.json";
import hostServerKo from "../../../../crates/text/resources/ko/server.json";
import webAccessKo from "./resources/ko/access.json";
import webConnectionKo from "./resources/ko/connection.json";
import webConversationKo from "./resources/ko/conversation.json";
import webDownloadsKo from "./resources/ko/downloads.json";
import webGeneralKo from "./resources/ko/general.json";
import webGitKo from "./resources/ko/git.json";
import webHostsKo from "./resources/ko/hosts.json";
import webJobsKo from "./resources/ko/jobs.json";
import webKeysKo from "./resources/ko/keys.json";
import webNativeKo from "./resources/ko/native.json";
import webPanesKo from "./resources/ko/panes.json";
import webPreviewsKo from "./resources/ko/previews.json";
import webRequestsKo from "./resources/ko/requests.json";
import webSettingsPageKo from "./resources/ko/settingsPage.json";
import webSharesKo from "./resources/ko/shares.json";
import webShellKo from "./resources/ko/shell.json";
import webShortcutsKo from "./resources/ko/shortcuts.json";
import webTerminalKo from "./resources/ko/terminal.json";
import webVersionsKo from "./resources/ko/versions.json";
import webWorkspacesKo from "./resources/ko/workspaces.json";

const en: Catalog = {
  ...agentEn,
  daemon: hostDaemonEn,
  daemonAgents: hostDaemonAgentsEn,
  server: hostServerEn,
  access: webAccessEn,
  connection: webConnectionEn,
  conversation: webConversationEn,
  downloads: webDownloadsEn,
  general: webGeneralEn,
  git: webGitEn,
  hosts: webHostsEn,
  jobs: webJobsEn,
  keys: webKeysEn,
  native: webNativeEn,
  panes: webPanesEn,
  previews: webPreviewsEn,
  requests: webRequestsEn,
  settingsPage: webSettingsPageEn,
  shares: webSharesEn,
  shell: webShellEn,
  shortcuts: webShortcutsEn,
  terminal: webTerminalEn,
  versions: webVersionsEn,
  workspaces: webWorkspacesEn,
};

const ko: Catalog = {
  ...agentKo,
  daemon: hostDaemonKo,
  daemonAgents: hostDaemonAgentsKo,
  server: hostServerKo,
  access: webAccessKo,
  connection: webConnectionKo,
  conversation: webConversationKo,
  downloads: webDownloadsKo,
  general: webGeneralKo,
  git: webGitKo,
  hosts: webHostsKo,
  jobs: webJobsKo,
  keys: webKeysKo,
  native: webNativeKo,
  panes: webPanesKo,
  previews: webPreviewsKo,
  requests: webRequestsKo,
  settingsPage: webSettingsPageKo,
  shares: webSharesKo,
  shell: webShellKo,
  shortcuts: webShortcutsKo,
  terminal: webTerminalKo,
  versions: webVersionsKo,
  workspaces: webWorkspacesKo,
};

export const catalogs = { en, ko } as const;
