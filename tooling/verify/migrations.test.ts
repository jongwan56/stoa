import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { checkMigrationDirectory, checkRepoMigrations, gitBlobSha1 } from "./migrations";

const root = fileURLToPath(new URL("../../", import.meta.url));
const baseMap = (files: readonly { name: string; sql: string }[]) =>
  new Map(files.map((file) => [file.name, gitBlobSha1(file.sql)]));

test("the repository's current migrations pass", () => {
  expect(checkRepoMigrations(root, "origin/main")).toEqual([]);
});

test("rejects duplicate migration numbers and numbers not after base", () => {
  const baseFiles = [
    { name: "0001_initial.sql", sql: "CREATE TABLE a (id INT);" },
    { name: "0002_second.sql", sql: "ALTER TABLE a ADD COLUMN b INT;" },
  ];
  const current = [
    ...baseFiles,
    { name: "0002_collision.sql", sql: "ALTER TABLE a ADD COLUMN c INT;" },
  ];
  const problems = checkMigrationDirectory("apps/server/migrations", current, baseMap(baseFiles));
  expect(problems.length).toBe(2);
  expect(problems[0]).toContain("duplicate migration number 2");
  expect(problems[1]).toContain("must be greater than the latest base migration (2)");
});

test("rejects modifying or deleting an existing base migration", () => {
  const baseFiles = [
    { name: "0001_initial.sql", sql: "CREATE TABLE a (id INT);" },
    { name: "0002_second.sql", sql: "ALTER TABLE a ADD COLUMN b INT;" },
  ];
  const current = [{ name: "0001_initial.sql", sql: "CREATE TABLE a (id INT NOT NULL);" }];
  const problems = checkMigrationDirectory("apps/server/migrations", current, baseMap(baseFiles));
  expect(problems).toHaveLength(2);
  expect(problems[0]).toContain("0002_second.sql");
  expect(problems[0]).toContain("deleted or renamed");
  expect(problems[1]).toContain("0001_initial.sql");
  expect(problems[1]).toContain("VersionMismatch");
});

test("rejects destructive SQL in a new migration unless explicitly annotated", () => {
  const baseFiles = [{ name: "0001_initial.sql", sql: "DROP TABLE legacy;" }];
  const current = [
    ...baseFiles,
    { name: "0002_drop_column.sql", sql: "ALTER TABLE users DROP COLUMN old_name;" },
    {
      name: "0003_cleanup.sql",
      sql: "-- allow-destructive: no running binary reads old_table since v0.2.600\nDROP TABLE old_table;",
    },
    {
      name: "0004_comment_only.sql",
      sql: "-- DROP TABLE is only mentioned in a comment\nALTER TABLE users ADD COLUMN nick TEXT;",
    },
  ];
  const problems = checkMigrationDirectory("apps/server/migrations", current, baseMap(baseFiles));
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("0002_drop_column.sql");
  expect(problems[0]).toContain("DROP COLUMN");
  expect(problems[0]).toContain("-- allow-destructive:");
});

test("accepts replacing every base migration with one marked 0001 baseline", () => {
  const baseFiles = [
    { name: "0001_initial.sql", sql: "CREATE TABLE a (id INT);" },
    { name: "0002_second.sql", sql: "ALTER TABLE a ADD COLUMN b INT;" },
  ];
  const baseline = {
    name: "0001_baseline.sql",
    sql: "-- baseline: squash after the cutover\nCREATE TABLE a (id INT, b INT);",
  };
  expect(checkMigrationDirectory("apps/server/migrations", [baseline], baseMap(baseFiles))).toEqual(
    [],
  );
});

test("rejects a squash that is not one marked 0001 baseline replacing all base migrations", () => {
  const second = { name: "0002_second.sql", sql: "ALTER TABLE a ADD COLUMN b INT;" };
  const baseFiles = [{ name: "0001_initial.sql", sql: "CREATE TABLE a (id INT);" }, second];
  const marked = "-- baseline: squash after the cutover\nCREATE TABLE a (id INT, b INT);";
  const cases = [
    // No marker on the first line.
    [{ name: "0001_baseline.sql", sql: "CREATE TABLE a (id INT, b INT);\n-- baseline: late" }],
    // Not numbered 0001.
    [{ name: "0003_baseline.sql", sql: marked }],
    // A base migration kept beside the baseline.
    [{ name: "0001_baseline.sql", sql: marked }, second],
    // The baseline reuses a base name, which edits that applied migration.
    [{ name: "0001_initial.sql", sql: marked }],
    // Two new files.
    [
      { name: "0001_baseline.sql", sql: marked },
      { name: "0002_more.sql", sql: "ALTER TABLE a ADD COLUMN c INT;" },
    ],
  ];
  for (const current of cases) {
    const problems = checkMigrationDirectory("apps/server/migrations", current, baseMap(baseFiles));
    expect(
      problems.some(
        (problem) => problem.includes("deleted or renamed") || problem.includes("modified"),
      ),
    ).toBe(true);
  }
});

test("a baseline in a directory without base migrations follows the usual rules", () => {
  const baseline = {
    name: "0001_baseline.sql",
    sql: "-- baseline: first schema\nDROP TABLE legacy;",
  };
  const problems = checkMigrationDirectory("apps/daemon/migrations", [baseline], new Map());
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("DROP TABLE");
});
