import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = mkdtempSync(join(tmpdir(), "remoteops-oidc-browser-contract-"));
const certificatePath = join(root, "localhost-certificate.pem");
const privateKeyPath = join(root, "localhost-private-key.pem");

try {
  const certificate = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      privateKeyPath,
      "-out",
      certificatePath,
    ],
    { encoding: "utf8", stdio: "pipe" },
  );
  if (certificate.status !== 0 || certificate.signal !== null) {
    throw new Error("operator OIDC browser contract certificate generation failed");
  }

  const runs = [
    {
      expectedOutput: "operator OIDC browser-session contract passed\n",
      fault: undefined,
    },
    {
      expectedOutput:
        "operator OIDC browser-session wrong-status partial-login cleanup contract passed\n",
      fault: "wrong-status",
    },
    {
      expectedOutput:
        "operator OIDC browser-session missing-cookie partial-login cleanup contract passed\n",
      fault: "missing-cookie",
    },
    {
      expectedOutput:
        "operator OIDC browser-session malformed-cookie partial-login cleanup contract passed\n",
      fault: "malformed-cookie",
    },
  ];

  for (const run of runs) {
    const worker = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./privileged-worker.mjs", import.meta.url)),
        certificatePath,
        privateKeyPath,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: certificatePath,
          REMOTEOPS_OIDC_CONTRACT_PARTIAL_LOGIN_FAULT: run.fault,
        },
        stdio: "pipe",
      },
    );
    if (
      worker.status !== 0 ||
      worker.signal !== null ||
      worker.stderr !== "" ||
      worker.stdout !== run.expectedOutput
    ) {
      throw new Error(
        `operator OIDC browser-session ${run.fault ?? "happy-path"} contract failed: ${worker.stderr.trim()}`,
      );
    }

    process.stdout.write(worker.stdout);
  }
} finally {
  rmSync(root, { force: true, recursive: true });
}
