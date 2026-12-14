import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { parseMiseTools, readRepoVersionInputs, versionAgreementProblems } from "./tool-versions";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("the repository's declared tool versions agree with mise.toml", () => {
  expect(versionAgreementProblems(readRepoVersionInputs(root))).toEqual([]);
});

test("version drift in a Dockerfile or manifest is reported with mise.toml as source", () => {
  const inputs = readRepoVersionInputs(root);
  const tools = parseMiseTools(inputs.miseToml);
  const drifted = {
    ...inputs,
    dockerfile: inputs.dockerfile
      .replace(`oven/bun:${tools.bun}-`, "oven/bun:1.0.0-")
      .replace(`from=node:${tools.node}-`, "from=node:20.0.0-"),
    daemonLinuxDockerfile: inputs.daemonLinuxDockerfile.replace(
      `rust:${tools.rust}-`,
      "rust:1.90.0-",
    ),
  };
  const problems = versionAgreementProblems(drifted);
  expect(problems).toEqual([
    `Dockerfile: oven/bun image version is 1.0.0, expected ${tools.bun} (from mise.toml)`,
    `Dockerfile: node image version is 20.0.0, expected ${tools.node} (from mise.toml)`,
    `ops/daemon-linux.Dockerfile: rust image version is 1.90.0, expected ${tools.rust} (from mise.toml)`,
  ]);
});
