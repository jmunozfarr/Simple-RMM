import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// ADR-011: the shared secret-volume helper. The in-container publication script
// runs here against a temporary directory; Docker is replaced by a bash function
// that records its arguments, so no container or volume is touched.

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const helperPath = resolve(repositoryRoot, "scripts/lib/secret-volume.sh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "remoteops-secret-volume-"));
  roots.push(root);
  return root;
}

function bash(script: string, options: { env?: Record<string, string>; input?: string } = {}) {
  const result = spawnSync("bash", ["-c", `set -u\nsource "$HELPER"\n${script}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      BASH_ENV: "/dev/null",
      ENV: "/dev/null",
      HELPER: helperPath,
      ...options.env,
    },
    input: options.input ?? "",
  });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout };
}

const uid = String(process.getuid?.() ?? -1);
const gid = String(process.getgid?.() ?? -1);

/** Runs the publication script as the container would, with SECRET_DIR on disk. */
function publish(
  directory: string,
  source: "generate" | "import",
  options: { generator?: string; input?: string; max?: number; min?: number } = {},
) {
  return bash('script="$(secret_volume_publish_script "$GENERATOR")"; bash -ceu "$script"', {
    env: {
      GENERATOR: options.generator ?? "printf '%032d' 0",
      SECRET_DIR: directory,
      SECRET_FILE: "pepper-v1",
      SECRET_GID: gid,
      SECRET_MAX_BYTES: String(options.max ?? 32),
      SECRET_MIN_BYTES: String(options.min ?? 32),
      SECRET_MODE: "400",
      SECRET_SOURCE: source,
      SECRET_UID: uid,
    },
    input: options.input ?? "",
  });
}

describe("secret volume publication script", () => {
  it("generates a file once with its mode and owner, and never replaces it", () => {
    const directory = temporaryRoot();

    expect(publish(directory, "generate")).toMatchObject({ status: 0, stdout: "generated\n" });
    const file = join(directory, "pepper-v1");
    const stats = statSync(file);
    expect([stats.mode & 0o777, String(stats.uid), String(stats.gid), stats.size]).toEqual([
      0o400,
      uid,
      gid,
      32,
    ]);

    expect(publish(directory, "generate", { generator: "printf '%032d' 1" })).toMatchObject({
      status: 0,
      stdout: "present\n",
    });
    expect(readFileSync(file, "utf8")).toBe("0".repeat(32));
    expect(readdirSync(directory)).toEqual(["pepper-v1"]);
  });

  it("generates a 48-character role password with the database dispatcher's generator", () => {
    const dispatcher = readFileSync(resolve(repositoryRoot, "scripts/database"), "utf8");
    const generator = /^readonly ROLE_PASSWORD_GENERATOR='(.+)'$/mu.exec(dispatcher)?.[1];
    expect(generator).toBeDefined();
    const directory = temporaryRoot();

    expect(
      publish(directory, "generate", { generator: generator ?? "false", max: 48, min: 48 }),
    ).toMatchObject({ status: 0, stdout: "generated\n" });
    expect(readFileSync(join(directory, "pepper-v1"), "utf8")).toMatch(/^[A-Za-z0-9]{48}$/u);
  });

  it("imports exactly the bytes it receives on standard input", () => {
    const directory = temporaryRoot();
    const value = "abcdefghijklmnopqrstuvwxyz012345";

    expect(publish(directory, "import", { input: value })).toMatchObject({
      status: 0,
      stdout: "imported\n",
    });
    expect(readFileSync(join(directory, "pepper-v1"), "utf8")).toBe(value);
  });

  it("refuses content of the wrong size and leaves nothing behind", () => {
    for (const input of ["", "too short", "x".repeat(33)]) {
      const directory = temporaryRoot();
      expect(publish(directory, "import", { input }).status, JSON.stringify(input)).not.toBe(0);
      expect(readdirSync(directory)).toEqual([]);
    }
  });

  it("treats anything already at the final name as present", () => {
    const directory = temporaryRoot();
    symlinkSync(join(directory, "elsewhere"), join(directory, "pepper-v1"));

    expect(publish(directory, "import", { input: "x".repeat(32) })).toMatchObject({
      status: 0,
      stdout: "present\n",
    });
    expect(readdirSync(directory)).toEqual(["pepper-v1"]);
  });
});

/** A docker stand-in: records every call and keeps volume names in TEST_STATE. */
const dockerStub = `
docker() {
  printf '%s\\n' "$*" >>"$TEST_LOG"
  case "$1 $2" in
    "volume ls") cat -- "$TEST_STATE" ;;
    "volume inspect") printf '%s\\n' "$TEST_LABELS" ;;
    "volume create") printf '%s\\n' "\${@: -1}" >>"$TEST_STATE" ;;
    "run --rm") printf '%s\\n' "$TEST_RUN_OUTPUT" ;;
    *) return 64 ;;
  esac
}
`;

function withDocker(
  script: string,
  options: { labels?: string; runOutput?: string; volumes?: string } = {},
) {
  const root = temporaryRoot();
  const log = join(root, "docker.log");
  const state = join(root, "volumes");
  writeFileSync(log, "");
  writeFileSync(state, options.volumes === undefined ? "" : `${options.volumes}\n`);
  const result = bash(`${dockerStub}\n${script}`, {
    env: {
      SECRET_VOLUME_IMAGE: "remoteops-toolchain:local",
      TEST_LABELS: options.labels ?? "secrets|device-verifier-pepper",
      TEST_LOG: log,
      TEST_RUN_OUTPUT: options.runOutput ?? "generated",
      TEST_STATE: state,
    },
  });
  return { ...result, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

describe("secret volume Docker invocations", () => {
  const volume = "remoteops-secret-device-verifier-pepper";
  const state = `secret_volume_state ${volume} device-verifier-pepper; echo "state=$?"`;

  it("tells an absent, owned and foreign volume apart by name and labels", () => {
    expect(withDocker(`${state}`).stdout).toBe("state=1\n");
    expect(withDocker(`${state}`, { volumes: `${volume}-old` }).stdout).toBe("state=1\n");
    expect(withDocker(`${state}`, { volumes: volume }).stdout).toBe("state=0\n");
    expect(withDocker(`${state}`, { labels: "secrets|other", volumes: volume }).stdout).toBe(
      "state=2\n",
    );
    expect(withDocker(`${state}`, { labels: "|", volumes: volume }).stdout).toBe("state=2\n");
    expect(withDocker("secret_volume_state ../etc x; echo $?").stdout).toBe("2\n");
  });

  it("creates a labelled volume only when it is absent and refuses a foreign one", () => {
    const created = withDocker(`secret_volume_ensure ${volume} device-verifier-pepper`);
    expect(created.status).toBe(0);
    expect(created.calls).toContain(
      `volume create --label io.remoteops.owner=secrets --label io.remoteops.resource=device-verifier-pepper ${volume}`,
    );

    const existing = withDocker(`secret_volume_ensure ${volume} device-verifier-pepper`, {
      volumes: volume,
    });
    expect(existing.status).toBe(0);
    expect(existing.calls.some((call) => call.startsWith("volume create"))).toBe(false);

    const foreign = withDocker(`secret_volume_ensure ${volume} device-verifier-pepper`, {
      labels: "someone|else",
      volumes: volume,
    });
    expect(foreign.status).toBe(1);
    expect(foreign.calls.some((call) => call.startsWith("volume create"))).toBe(false);
  });

  it("runs every container without network, privileges or other mounts", () => {
    const generated = withDocker(
      `secret_volume_publish ${volume} pepper-v1 generate 1000 1000 400 32 32 "node -e x"`,
    );
    expect(generated).toMatchObject({ status: 0, stdout: "generated\n" });
    const [run] = generated.calls;
    for (const fragment of [
      "run --rm --pull never --network none --read-only",
      "--security-opt no-new-privileges:true --cap-drop ALL --cap-add CHOWN",
      "--user 0:0 --pids-limit 32",
      `--mount type=volume,src=${volume},dst=/secret --env SECRET_DIR=/secret`,
      "--env SECRET_FILE=pepper-v1 --env SECRET_SOURCE=generate",
      "--env SECRET_UID=1000 --env SECRET_GID=1000 --env SECRET_MODE=400",
      "remoteops-toolchain:local bash -ceu",
    ]) {
      expect(run, fragment).toContain(fragment);
    }
    expect(run).not.toContain("--interactive");

    const imported = withDocker(
      `secret_volume_publish ${volume} pepper-v1 import 1000 1000 400 32 32 "node -e x"`,
      { runOutput: "imported" },
    );
    expect(imported.calls[0]).toContain("--interactive");

    const metadata = withDocker(`secret_volume_file_metadata ${volume} pepper-v1`, {
      runOutput: "absent",
    });
    expect(metadata.stdout).toBe("absent\n");
    expect(metadata.calls[0]).toContain(`--mount type=volume,src=${volume},dst=/secret,readonly`);
  });

  it("compares a secret with its input as the owner, without capabilities", () => {
    const matched = withDocker(`secret_volume_file_matches ${volume} pepper-v1 1000:1000`);
    expect(matched.status).toBe(0);
    expect(matched.calls[0]).toContain("--cap-drop ALL --user 1000:1000 --pids-limit 32");
    expect(matched.calls[0]).not.toContain("--cap-add");
    expect(matched.calls[0]).toContain("--interactive");
    expect(matched.calls[0]).toContain(`--mount type=volume,src=${volume},dst=/secret,readonly`);
    expect(withDocker(`secret_volume_file_matches ${volume} pepper-v1 0:0`).status).not.toBe(0);
  });

  it("refuses unsafe arguments and unexpected container answers before trusting them", () => {
    for (const call of [
      `secret_volume_publish ${volume} ../pepper generate 1000 1000 400 32 32 "node -e x"`,
      `secret_volume_publish ${volume} pepper-v1 copy 1000 1000 400 32 32 "node -e x"`,
      `secret_volume_publish ${volume} pepper-v1 generate 1000 1000 0400x 32 32 "node -e x"`,
      `secret_volume_publish remoteops-x/../y pepper-v1 generate 1000 1000 400 32 32 "node -e x"`,
    ]) {
      expect(withDocker(call).status, call).not.toBe(0);
    }
    expect(
      withDocker(
        `secret_volume_publish ${volume} pepper-v1 generate 1000 1000 400 32 32 "node -e x"`,
        { runOutput: "replaced" },
      ).status,
    ).not.toBe(0);
  });
});
