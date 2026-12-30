import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const areas = mkdtempSync(join(tmpdir(), "orca-areas-"));
afterAll(() => rmSync(areas, { recursive: true }));
writeFileSync(join(areas, "web.repos"), "https://github.com/acme/*\nhttps://github.com/other/one.git\n");
writeFileSync(join(areas, "money.repos"), "https://github.com/acme/taxes.git\n");
writeFileSync(join(areas, "none.repos"), "");

const script = await Bun.file(join(import.meta.dir, "orca-project")).text();
const allowed = script.match(/^repo_allowed\(\) \{[\s\S]*?^\}/m)![0];
const ask = (area: string, url: string) =>
  Bun.spawnSync(["bash", "-c", `set -euo pipefail; ${allowed}; repo_allowed "$1" "$2"`, "-", area, url], { env: { ...process.env, AREAS: areas } }).exitCode === 0;

test("an area opens its repositories, and new ones of an owner it has as a whole", () => {
  expect(ask("web", "https://github.com/other/one")).toBe(true);
  expect(ask("web", "https://github.com/acme/brand-new.git")).toBe(true);
  expect(ask("web", "https://github.com/ACME/Brand-New")).toBe(true);
  expect(ask("open", "https://github.com/anyone/any")).toBe(true);
});

test("a repository of another area or another owner stays closed", () => {
  expect(ask("web", "https://github.com/acme/taxes")).toBe(false);
  expect(ask("web", "https://github.com/Acme/Taxes.git")).toBe(false);
  expect(ask("web", "https://github.com/other/two")).toBe(false);
  expect(ask("web", "https://gitlab.com/acme/brand-new")).toBe(false);
  expect(ask("web", "https://github.com/acme-evil/x")).toBe(false);
  expect(ask("money", "https://github.com/acme/brand-new")).toBe(false);
  expect(ask("none", "https://github.com/acme/brand-new")).toBe(false);
});
