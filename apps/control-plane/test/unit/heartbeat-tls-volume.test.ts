import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { shellFunction } from "./support.js";

// ADR-011: the heartbeat TLS bundle lives in two Docker volumes. The script
// that the dispatcher runs inside the provisioning container is run here on
// two temporary directories, with the real certificate generator.

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const dispatcher = readFileSync(resolve(repositoryRoot, "scripts/control-plane"), "utf8");
const generatorPath = resolve(repositoryRoot, "tools/heartbeat-certificates/generate.sh");
const roots: string[] = [];

const publishScript = shellFunction(
  dispatcher,
  "heartbeat_tls_publish_script",
  "heartbeat_tls_generate() {",
);

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function volumes() {
  const root = mkdtempSync(join(tmpdir(), "remoteops-tls-volume-"));
  roots.push(root);
  const server = join(root, "server");
  const ca = join(root, "ca");
  mkdirSync(server);
  mkdirSync(ca);
  return { ca, root, server };
}

function run(paths: { ca: string; server: string }, mode: string) {
  const result = spawnSync(
    "bash",
    ["-c", `set -u\n${publishScript}\nbash -ceu "$(heartbeat_tls_publish_script)"`],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        BASH_ENV: "/dev/null",
        ENV: "/dev/null",
        SECRET_CA_DIR: paths.ca,
        SECRET_DIR: paths.server,
        TLS_GID: String(process.getgid?.() ?? -1),
        TLS_MODE: mode,
        TLS_UID: String(process.getuid?.() ?? -1),
      },
      input: readFileSync(generatorPath),
      timeout: 30_000,
    },
  );
  return { status: result.status, stderr: result.stderr, stdout: result.stdout };
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function verifies(paths: { ca: string; server: string }): boolean {
  const result = spawnSync(
    "openssl",
    ["verify", "-CAfile", join(paths.ca, "certificate"), join(paths.server, "certificate")],
    { encoding: "utf8" },
  );
  return result.status === 0;
}

describe("heartbeat TLS volume publication", () => {
  it("generates a verifiable bundle into both volumes once, with public certificates and a private key", () => {
    const paths = volumes();

    expect(run(paths, "provision")).toMatchObject({ status: 0, stdout: "generated\n" });
    expect(readdirSync(paths.server).sort()).toEqual(["certificate", "private-key"]);
    expect(readdirSync(paths.ca)).toEqual(["certificate"]);
    expect([
      mode(join(paths.server, "certificate")),
      mode(join(paths.server, "private-key")),
      mode(join(paths.ca, "certificate")),
    ]).toEqual([0o644, 0o600, 0o644]);
    expect(verifies(paths)).toBe(true);

    // A year, so that a browser imports the CA once a year; the CA outlives
    // the certificate that it signed.
    const day = 24 * 60 * 60 * 1000;
    const server = new X509Certificate(readFileSync(join(paths.server, "certificate")));
    const ca = new X509Certificate(readFileSync(join(paths.ca, "certificate")));
    expect(server.validToDate.getTime() - server.validFromDate.getTime()).toBe(365 * day);
    expect(ca.validToDate.getTime() - ca.validFromDate.getTime()).toBe(366 * day);
    expect(ca.validToDate.getTime()).toBeGreaterThan(server.validToDate.getTime());

    const before = readFileSync(join(paths.ca, "certificate"));
    expect(run(paths, "provision")).toMatchObject({ status: 0, stdout: "present\n" });
    expect(readFileSync(join(paths.ca, "certificate")).equals(before)).toBe(true);
  });

  it("never fills in a partial bundle when provisioning", () => {
    const paths = volumes();
    expect(run(paths, "provision").status).toBe(0);
    rmSync(join(paths.server, "private-key"));

    expect(run(paths, "provision")).toMatchObject({ status: 0, stdout: "present\n" });
    expect(readdirSync(paths.server)).toEqual(["certificate"]);
  });

  it("rotates the whole bundle to a new CA and leaves no staged files", () => {
    const paths = volumes();
    expect(run(paths, "provision").status).toBe(0);
    const oldCa = readFileSync(join(paths.ca, "certificate"));

    expect(run(paths, "rotate")).toMatchObject({ status: 0, stdout: "rotated\n" });
    expect(readFileSync(join(paths.ca, "certificate")).equals(oldCa)).toBe(false);
    expect(verifies(paths)).toBe(true);
    expect(readdirSync(paths.server).sort()).toEqual(["certificate", "private-key"]);
    expect(readdirSync(paths.ca)).toEqual(["certificate"]);
    expect(mode(join(paths.server, "private-key"))).toBe(0o600);
  });

  it("refuses an unknown mode", () => {
    const paths = volumes();
    expect(run(paths, "replace").status).not.toBe(0);
    expect(readdirSync(paths.server)).toEqual([]);
  });
});

describe("heartbeat TLS dispatcher wiring", () => {
  it("generates in one container with both volumes, the generator on standard input", () => {
    const generate = shellFunction(
      dispatcher,
      "heartbeat_tls_generate",
      "heartbeat_tls_expiry() {",
    );

    expect(generate).toContain(
      'secret_volume_run "${TLS_SERVER_VOLUME}:/secret ${TLS_CA_VOLUME}:/secret-ca" rw root "$(heartbeat_tls_publish_script)"',
    );
    expect(generate).toContain(
      '--interactive --env SECRET_CA_DIR=/secret-ca --env "TLS_MODE=${mode}"',
    );
    expect(generate).toContain('<"$TLS_GENERATOR"');
  });

  it("prints only the public CA certificate and offers rotation", () => {
    const caCertificate = shellFunction(
      dispatcher,
      "cmd_ca_certificate",
      "cmd_operator_authentication_config() {",
    );

    expect(caCertificate).toContain("validate_heartbeat_certificates");
    expect(caCertificate).toContain(
      `secret_volume_run "\${TLS_CA_VOLUME}:/secret" ro root 'openssl x509 -in "$SECRET_DIR/certificate"'`,
    );
    expect(caCertificate).not.toContain("TLS_SERVER_VOLUME");
    expect(dispatcher).toContain(
      "  rotate-heartbeat-certificates) cmd_rotate_heartbeat_certificates ;;",
    );
    expect(dispatcher).toContain("  ca-certificate) cmd_ca_certificate ;;");
  });
});
