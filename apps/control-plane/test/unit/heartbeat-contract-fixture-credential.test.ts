import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { shellFunction } from "./support.js";

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const dispatcher = readFileSync(resolve(repositoryRoot, "scripts/control-plane"), "utf8");

// ADR-011: the persistent simulator credential and its helper are gone; the
// heartbeat contract checks its own disposable fixture credential.
const functions = [
  shellFunction(
    dispatcher,
    "heartbeat_contract_private_directory_is_safe",
    "heartbeat_contract_create_private_directory() {",
  ),
  shellFunction(
    dispatcher,
    "heartbeat_contract_validate_fixture_credential",
    "heartbeat_contract_generate_fixture_pepper() {",
  ),
].join("\n");

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture(prepare: (directory: string, credential: string) => void = () => undefined) {
  const root = mkdtempSync(join(tmpdir(), "remoteops-fixture-credential-"));
  roots.push(root);
  const directory = join(root, "secrets");
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  const credential = join(directory, "device-credential");
  writeFileSync(credential, "c".repeat(100), { mode: 0o600 });
  prepare(directory, credential);
  const identity = statSync(directory);
  return { credential, directory, identity: `${String(identity.dev)}:${String(identity.ino)}` };
}

function validate(
  paths: { credential: string; directory: string; identity: string },
  identity = paths.identity,
): number | null {
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -u
${functions}
ACCOUNT_UID="$(id -u)"
ACCOUNT_GID="$(id -g)"
HEARTBEAT_CONTRACT_FIXTURE_SIMULATOR_SECRET_DIR="$1"
HEARTBEAT_CONTRACT_FIXTURE_SIMULATOR_SECRET_DIR_ID="$2"
HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE="$3"
heartbeat_contract_validate_fixture_credential`,
      "validate",
      paths.directory,
      identity,
      paths.credential,
    ],
    { encoding: "utf8", env: { ...process.env, BASH_ENV: "/dev/null", ENV: "/dev/null" } },
  );
  return result.status;
}

describe("heartbeat contract fixture credential check", () => {
  it("accepts exactly one private credential record in the contract's directory", () => {
    expect(validate(fixture())).toBe(0);
  });

  it("refuses an unsafe or unexpected fixture credential", () => {
    expect(validate(fixture((_directory, credential) => chmodSync(credential, 0o644)))).toBe(1);
    expect(validate(fixture((directory) => writeFileSync(join(directory, "extra"), "x")))).toBe(1);
    expect(
      validate(fixture((_directory, credential) => writeFileSync(credential, "c".repeat(79)))),
    ).toBe(1);
    expect(
      validate(fixture((_directory, credential) => writeFileSync(credential, "c".repeat(209)))),
    ).toBe(1);
    expect(
      validate(
        fixture((directory, credential) => {
          rmSync(credential);
          const target = join(directory, "..", "target");
          writeFileSync(target, "c".repeat(100), { mode: 0o600 });
          symlinkSync(target, credential);
        }),
      ),
    ).toBe(1);
    // A directory the contract did not create is refused.
    expect(validate(fixture(), "1:1")).toBe(1);
  });
});
