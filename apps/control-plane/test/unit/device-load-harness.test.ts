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

import {
  evaluateDeviceLoadAcceptance,
  formatDeviceLoadAcceptance,
  formatDeviceLoadHeader,
  formatDeviceLoadSummary,
  formatHeartbeatTotals,
  summarizeDeviceLoad,
  type DeviceLoadOutcome,
} from "../device-load/measurements.js";
import { formatServerSummaries, type ServerSummaryEvent } from "../device-load/server-summaries.js";

import { shellFunction } from "./support.js";

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const dispatcher = readFileSync(resolve(repositoryRoot, "scripts/control-plane"), "utf8");
const constants = dispatcher
  .split("\n")
  .filter((line) => line.startsWith("readonly DEVICE_LOAD_"))
  .join("\n");

function runBash(script: string, ...args: string[]) {
  return spawnSync("bash", ["-c", `set -u\n${constants}\n${script}`, "device-load", ...args], {
    encoding: "utf8",
  });
}

const uuid = "0123abcd-0000-4000-8000-00000000beef";
const outcome = (
  route: DeviceLoadOutcome["route"],
  result: string,
  latencyMilliseconds: number,
): DeviceLoadOutcome => ({ latencyMilliseconds, result, route });

function report(): string[] {
  const steady = [
    outcome("heartbeat", "204", 8.2),
    outcome("heartbeat", "timeout", 10_000),
    outcome("poll", "200", 9.6),
    outcome("poll", "ECONNRESET", 3),
  ];
  const burst = [outcome("heartbeat", "204", 900), outcome("heartbeat", "503", 1_200)];
  return [
    formatDeviceLoadHeader(1_000, "1048576/1048576"),
    formatDeviceLoadSummary(
      "steady",
      "heartbeat",
      summarizeDeviceLoad(steady, "heartbeat"),
      300_412,
    ),
    formatDeviceLoadSummary("steady", "poll", summarizeDeviceLoad(steady, "poll"), 300_412),
    formatDeviceLoadSummary("burst", "heartbeat", summarizeDeviceLoad(burst, "heartbeat"), 1_234),
    formatHeartbeatTotals([...steady, ...burst]),
    formatDeviceLoadAcceptance(evaluateDeviceLoadAcceptance(steady, burst)),
  ];
}

describe("device load command (ADR-009)", () => {
  it("is dispatched and documented", () => {
    expect(dispatcher).toContain("\n  device-load) cmd_device_load ;;\n");
    expect(dispatcher).toContain("|heartbeat-contract|device-load|oidc-contract|");
    expect(constants).toContain("readonly DEVICE_LOAD_DEVICE_COUNT=1000");
    // A UUID, a dot, the base64url encoding of 32 bytes and a newline.
    expect(constants).toContain(
      `readonly DEVICE_LOAD_CREDENTIAL_RECORD_BYTES=${String(36 + 1 + 43 + 1)}`,
    );
  });

  it("always cleans up and reports the primary failure first", () => {
    const command = shellFunction(
      dispatcher,
      "cmd_device_load",
      "# Development control plane (ADR-011).",
    );
    const scenario = (primary: number, cleanup: number) =>
      runBash(
        `
calls=''
die() { return 1; }
validate_privileged_secrets() { calls+='validate;'; }
heartbeat_contract_validate_bootstrap_secret() { :; }
validate_heartbeat_certificates() { :; }
require_repository_files() { :; }
HEARTBEAT_COMPOSE_FILE=''
HEARTBEAT_CONTRACT_SETUP_COMPOSE_FILE=''
check_compose() { :; }
heartbeat_contract_exit() { :; }
heartbeat_contract_signal() { :; }
device_load_run_primary() { calls+='primary;'; return ${String(primary)}; }
heartbeat_contract_cleanup() { calls+="cleanup:$1;"; return ${String(cleanup)}; }
${command}
if cmd_device_load; then status=0; else status=$?; fi
printf '%s|%s\\n' "$calls" "$status"`,
      );

    const passed = scenario(0, 0);
    expect(passed.stdout).toBe("device load completed\nvalidate;primary;cleanup:0;|0\n");
    expect(passed.stderr).toBe("");

    const failed = scenario(23, 0);
    expect(failed.stdout).toBe("validate;primary;cleanup:23;|23\n");
    expect(failed.stderr).toBe("error: device load failed (status=23)\n");

    const cleanupFailed = scenario(0, 5);
    expect(cleanupFailed.stdout).toBe("validate;primary;cleanup:0;|5\n");
    expect(cleanupFailed.stderr).toBe(
      "error: device load completed but cleanup failed (status=5)\n",
    );

    const bothFailed = scenario(23, 5);
    expect(bothFailed.stdout).toBe("validate;primary;cleanup:23;|23\n");
    expect(bothFailed.stderr).toBe(
      "error: device load failed (status=23)\nerror: device load cleanup also failed (status=5)\n",
    );
  });

  it("runs the steps in order and stops at the first failure", () => {
    const primary = shellFunction(
      dispatcher,
      "device_load_run_primary",
      "require_repository_files() {",
    );
    const steps = [
      "heartbeat_contract_prepare_fixture",
      "heartbeat_contract_publish_fixture_pepper",
      "heartbeat_contract_create_database",
      "heartbeat_contract_build",
      "device_load_fixture_setup",
      "device_load_validate_credentials",
      "heartbeat_contract_start_control_plane",
      "device_load_run",
      "device_load_stop_control_plane",
      "heartbeat_contract_assert_log_non_disclosure",
      "device_load_server_summaries",
      "device_load_verify_receipts",
      "device_load_assert_acceptance",
    ];
    const scenario = (failing: string) =>
      runBash(
        `
calls=''
${steps.map((step) => `${step}() { calls+='${step};'; [[ '${step}' != '${failing}' ]] || return 7; }`).join("\n")}
${primary}
if device_load_run_primary; then status=0; else status=$?; fi
printf '%s|%s' "$calls" "$status"`,
      );

    expect(scenario("none").stdout).toBe(`${steps.map((step) => `${step};`).join("")}|0`);
    expect(scenario("device_load_validate_credentials").stdout).toBe(
      `${steps
        .slice(0, 6)
        .map((step) => `${step};`)
        .join("")}|7`,
    );
  });

  it("runs the fixture setup with the device count and keeps only the organization", () => {
    const setup = shellFunction(
      dispatcher,
      "device_load_fixture_setup",
      "# The setup wrote exactly the expected credential records and nothing else.",
    );
    const scenario = (output: string, error = "") =>
      runBash(
        `
HEARTBEAT_CONTRACT_COMPOSE_STARTED=false
DEVICE_LOAD_ORGANIZATION_ID=''
heartbeat_contract_create_temporary_file() { local path; path="$(mktemp)"; printf -v "$1" '%s' "$path"; }
heartbeat_contract_setup_compose() { printf '%s\\n' "$*" >"$ARGUMENTS"; printf '%s' "$TEST_OUTPUT"; printf '%s' "$TEST_ERROR" >&2; }
${setup}
ARGUMENTS="$(mktemp)"
TEST_OUTPUT="$1"
TEST_ERROR="$2"
if device_load_fixture_setup; then status=0; else status=$?; fi
printf '%s|%s|%s' "$(<"$ARGUMENTS")" "$DEVICE_LOAD_ORGANIZATION_ID" "$status"
rm -f -- "$ARGUMENTS"`,
        output,
        error,
      );

    expect(scenario(`device load fixture devices=1000 organization_id=${uuid}\n`).stdout).toBe(
      `run --rm --no-deps -T fixture-setup node apps/control-plane/dist-contract/test/device-load/load.js setup 1000|${uuid}|0`,
    );
    for (const output of [
      `device load fixture devices=999 organization_id=${uuid}\n`,
      `device load fixture devices=1000 organization_id=${uuid.toUpperCase()}\n`,
      `device load fixture devices=1000 organization_id=${uuid} credential=x\n`,
      "",
    ]) {
      expect(scenario(output).stdout).toMatch(/\|\|1$/);
    }
    const noisy = scenario(`device load fixture devices=1000 organization_id=${uuid}\n`, "oops");
    expect(noisy.stdout).toMatch(/\|\|1$/);
    expect(noisy.stderr).toBe(
      "error: device load fixture setup wrote to stderr (content withheld)\n",
    );
  });

  it("compares the stored receipts and the server's accepted heartbeats with the client's", () => {
    const verify = shellFunction(
      dispatcher,
      "device_load_verify_receipts",
      "device_load_run_primary() {",
    );
    const run = (receipts: string, organizationId = uuid, server = "5990") =>
      runBash(
        `
heartbeat_contract_admin_scalar() { [[ "$2" == *"organization_id = '$DEVICE_LOAD_ORGANIZATION_ID'"* ]] || return 9; printf '%s\\n' "$TEST_RECEIPTS"; }
${verify}
HEARTBEAT_CONTRACT_DATABASE=remoteops_heartbeat_contract_1_2_3
DEVICE_LOAD_ORGANIZATION_ID="$1"
DEVICE_LOAD_HEARTBEATS_ATTEMPTED=6000
DEVICE_LOAD_HEARTBEATS_ACCEPTED=5990
DEVICE_LOAD_SERVER_HEARTBEATS="$3"
TEST_RECEIPTS="$2"
device_load_verify_receipts`,
        organizationId,
        receipts,
        server,
      );
    const scenario = (...args: Parameters<typeof run>) => run(...args).status;

    expect(scenario("5990")).toBe(0);
    expect(scenario("6000")).toBe(0);
    expect(scenario("5989")).toBe(1);
    expect(scenario("6001")).toBe(1);
    expect(scenario("")).toBe(1);
    expect(scenario("5995", "not-a-uuid")).toBe(1);
    // The server answered at least the accepted heartbeats, and only stored ones.
    expect(scenario("5995", uuid, "5995")).toBe(0);
    expect(scenario("5995", uuid, "5989")).toBe(1);
    expect(scenario("5995", uuid, "5996")).toBe(1);
    expect(scenario("5995", uuid, "")).toBe(1);
    expect(scenario("5995", uuid, "05990")).toBe(1);
    expect(run("5995", uuid, "5996").stderr).toBe(
      "error: stored heartbeats do not match the counts (receipts=5995 server-2xx=5996)\n",
    );
  });
});

describe("device load report guard", () => {
  const guard = shellFunction(dispatcher, "device_load_report_is_expected", "device_load_run() {");
  const check = (lines: readonly string[]) =>
    runBash(
      `
DEVICE_LOAD_HEARTBEATS_ATTEMPTED=''
DEVICE_LOAD_HEARTBEATS_ACCEPTED=''
DEVICE_LOAD_ACCEPTANCE=''
${guard}
if device_load_report_is_expected "$1"; then
  printf '%s/%s/%s' "$DEVICE_LOAD_HEARTBEATS_ATTEMPTED" "$DEVICE_LOAD_HEARTBEATS_ACCEPTED" "$DEVICE_LOAD_ACCEPTANCE"
else
  exit 3
fi`,
      lines.join("\n"),
    );

  it("accepts the report the load generator prints, with its verdict", () => {
    const lines = report();
    expect(lines.at(-1)).toBe("device load acceptance: failed reasons=steady-results");
    const failed = check(lines);
    expect(failed.status).toBe(0);
    expect(failed.stdout).toBe("4/2/failed");

    expect(check([...lines.slice(0, 5), formatDeviceLoadAcceptance([])]).stdout).toBe("4/2/passed");
    expect(
      check([
        ...lines.slice(0, 5),
        formatDeviceLoadAcceptance(["steady-results", "steady-p95", "burst-results"]),
      ]).stdout,
    ).toBe("4/2/failed");
  });

  it("rejects identifiers, credentials, missing, extra or reordered lines", () => {
    const lines = report();
    const line = (index: number) => lines[index] ?? "";
    const replace = (index: number, changed: string) =>
      lines.map((current, position) => (position === index ? changed : current));

    for (const changed of [
      replace(1, `${line(1)} ${uuid}`),
      replace(2, `${uuid}.${"A".repeat(43)}`),
      replace(0, line(0).replace("devices=1000", "devices=999")),
      replace(3, line(3).replace("burst heartbeat", "burst poll")),
      [line(0), line(2), line(1), line(3), line(4), line(5)],
      [line(0), line(1), line(2), line(3), line(5), line(4)],
      lines.slice(0, 5),
      [...lines, line(5)],
      replace(4, `${line(4)} organization=${uuid}`),
      replace(5, "device load acceptance: passed reasons=steady-p95"),
      replace(5, "device load acceptance: failed"),
      replace(5, "device load acceptance: failed reasons="),
      replace(5, "device load acceptance: failed reasons=steady-p95,"),
      replace(5, `device load acceptance: failed reasons=${uuid}`),
    ]) {
      expect(check(changed).status).toBe(3);
    }
  });
});

describe("device load server figures (ADR-009)", () => {
  const stop = shellFunction(
    dispatcher,
    "device_load_stop_control_plane",
    "# The validator prints one line per summary window",
  );
  const guard = shellFunction(
    dispatcher,
    "device_load_server_summaries_are_expected",
    "# ADR-009: only the summary events",
  );
  const step = shellFunction(
    dispatcher,
    "device_load_server_summaries",
    "# The client report's verdict, checked last",
  );
  const assertAcceptance = shellFunction(
    dispatcher,
    "device_load_assert_acceptance",
    "# Every accepted heartbeat is stored",
  );
  // The real helper: it accepts only the variable names its callers may use.
  const createTemporaryFile = shellFunction(
    dispatcher,
    "heartbeat_contract_create_temporary_file",
    "heartbeat_contract_cleanup_temporary_files() {",
  );
  const routeSummary = (route: string, accepted: number) => ({
    route,
    requests: accepted + 2,
    statusClasses: { "2xx": accepted, "3xx": 0, "4xx": 1, "5xx": 1 },
    authenticationFailures: 1,
    rateLimited: 0,
    unavailable: 1,
    latencyMilliseconds: { max: 2_000, p50: 1.24, p95: 3.4, p99: 5.6 },
  });
  const event = (heartbeats: number): ServerSummaryEvent => ({
    level: 30,
    time: 1,
    pid: 7,
    hostname: "control-plane",
    event: "device-ingress-summary",
    windowSeconds: 60.04,
    routes: [
      routeSummary("/v1/device/heartbeat", heartbeats),
      routeSummary("/v1/device/jobs/:id/start", 3),
      routeSummary("unmatched", 0),
    ],
    pool: { total: 10, idle: 2, waiting: 0 },
    admission: { active: 0, waiting: 0, peakWaiting: 12 },
    msg: "device ingress summary",
  });
  const summaries = () => [...formatServerSummaries([event(5_000), event(1_000)])];

  it("stops the control plane and requires that it exits by itself", () => {
    const scenario = (state: string, stopStatus = 0) =>
      runBash(
        `
HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE=/secure/device-credential
CALLS="$(mktemp)"
heartbeat_contract_compose() {
  printf '%s;' "$*" >>"$CALLS"
  [[ "$1" == "$HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE" ]] || return 9
  case "$2" in
    stop) return "$TEST_STOP_STATUS" ;;
    ps) printf '%s\\n' "$TEST_STATE" ;;
    *) return 9 ;;
  esac
}
${stop}
TEST_STATE="$1"
TEST_STOP_STATUS="$2"
if device_load_stop_control_plane; then status=0; else status=$?; fi
printf '%s|%s' "$(<"$CALLS")" "$status"
rm -f -- "$CALLS"`,
        state,
        String(stopStatus),
      );

    const clean = scenario("exited 0");
    expect(clean.stdout).toBe(
      "/secure/device-credential stop control-plane;/secure/device-credential ps --all --format {{.State}} {{.ExitCode}} control-plane;|0",
    );
    expect(clean.stderr).toBe("");
    for (const [state, printed] of [
      ["exited 137", "exited 137"],
      ["exited 1", "exited 1"],
      ["running 0", "running 0"],
      ["", "unknown"],
      ["exited 0\nexited 0", "unknown"],
      [`exited 0 ${uuid}`, "unknown"],
    ] as const) {
      const unclean = scenario(state);
      expect(unclean.stdout).toMatch(/\|1$/u);
      expect(unclean.stderr).toBe(
        `error: the control plane did not exit cleanly when stopped (state: ${printed})\n`,
      );
    }
    const unstopped = scenario("exited 0", 1);
    expect(unstopped.stdout).toBe("/secure/device-credential stop control-plane;|1");
    expect(unstopped.stderr).toBe("error: device load could not stop the control plane\n");
  });

  it("accepts the validator's lines and keeps the server's accepted heartbeats", () => {
    const check = (lines: readonly string[]) =>
      runBash(
        `
DEVICE_LOAD_SERVER_HEARTBEATS=''
${guard}
if device_load_server_summaries_are_expected "$1"; then
  printf '%s' "$DEVICE_LOAD_SERVER_HEARTBEATS"
else
  exit 3
fi`,
        lines.join("\n"),
      );
    const lines = summaries();
    const line = (index: number) => lines[index] ?? "";
    const replace = (index: number, changed: string) =>
      lines.map((current, position) => (position === index ? changed : current));

    expect(line(0)).toBe(
      "server window 1: seconds=60.0 pool total=10 idle=2 waiting=0 admission active=0 waiting=0 peak-waiting=12",
    );
    expect(line(2)).toBe(
      "server window 1 /v1/device/jobs/:id/start: requests=5 2xx=3 3xx=0 4xx=1 5xx=1 401=1 429=0 503=1 latency-ms p50=1.2 p95=3.4 p99=5.6 max=2000.0",
    );
    expect(lines).toHaveLength(9);
    expect(check(lines)).toMatchObject({ status: 0, stdout: "6000" });
    expect(check(formatServerSummaries([{ ...event(0), routes: [] }]))).toMatchObject({
      status: 0,
      stdout: "0",
    });

    for (const changed of [
      [],
      [""],
      replace(2, line(2).replace("/v1/device/jobs/:id/start", `/v1/device/jobs/${uuid}/start`)),
      replace(1, `${line(1)} organization=${uuid}`),
      replace(1, `${uuid}.${"A".repeat(43)}`),
      replace(0, `${line(0)} address=10.0.0.1`),
      replace(0, line(0).replace("server window 1:", "server window 2:")),
      replace(5, line(5).replace("server window 2 ", "server window 1 ")),
      replace(1, line(1).replace("p95=3.4", "p95=3")),
      lines.slice(1),
      [...lines.slice(4, 8), ...lines.slice(0, 4), line(8)],
      lines.slice(0, 8),
      [...lines, line(8)],
      replace(8, "server totals: windows=3 heartbeat-2xx=6000"),
      replace(8, "server totals: windows=2 heartbeat-2xx=06000"),
    ]) {
      expect(check(changed).status).toBe(3);
    }
  });

  it("passes only the summary events of the control plane's log to the validator, without credentials", () => {
    const marked = '{"level":30,"event":"device-ingress-summary"}';
    const scenario = (printed: string, error = "", events = marked) =>
      runBash(
        `
HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE=/secure/device-credential
DEVICE_LOAD_SERVER_HEARTBEATS=''
calls=''
HEARTBEAT_CONTRACT_TEMPORARY_FILES=()
${createTemporaryFile}
heartbeat_contract_compose() {
  calls+="$*;"
  case "$2" in
    logs) [[ "$1" == "$HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE" ]] || return 9
          printf '%s\\n' '{"msg":"Server listening","url":"/v1/device/jobs/${uuid}/start"}' "$TEST_EVENTS" '{"msg":"request completed"}' ;;
    run) [[ "$1" == /dev/null ]] || return 9
         cat >"$STDIN_COPY"
         printf '%s' "$TEST_PRINTED"
         printf '%s' "$TEST_ERROR" >&2 ;;
    *) return 9 ;;
  esac
}
${guard}
${step}
STDIN_COPY="$(mktemp)"
TEST_PRINTED="$1"
TEST_ERROR="$2"
TEST_EVENTS="$3"
if device_load_server_summaries; then status=0; else status=$?; fi
printf '|%s|%s|%s|%s' "$calls" "$(<"$STDIN_COPY")" "$DEVICE_LOAD_SERVER_HEARTBEATS" "$status"
rm -f -- "$STDIN_COPY"`,
        printed,
        error,
        events,
      );
    const printed = `${summaries().join("\n")}\n`;
    const calls =
      "/secure/device-credential logs --no-color --no-log-prefix control-plane;/dev/null run --rm --no-deps -T device-simulator node apps/control-plane/dist-contract/test/device-load/load.js summaries;";

    const passed = scenario(printed);
    expect(passed.stdout).toBe(`${printed}|${calls}|${marked}|6000|0`);
    expect(passed.stderr).toBe("");
    // Nothing is printed when the validator complains or prints anything unexpected.
    for (const [validatorPrinted, validatorError, message] of [
      [printed, "device load failed", "the device ingress summaries failed validation"],
      [printed, `warning ${uuid}`, "the device ingress summary validator did not run cleanly"],
      [`${printed}${uuid}\n`, "", "the device ingress summary validator printed unexpected lines"],
    ] as const) {
      const failed = scenario(validatorPrinted, validatorError);
      expect(failed.stdout).toBe(`|${calls}|${marked}||1`);
      expect(failed.stderr).toBe(`error: ${message} (content withheld)\n`);
    }
    // A log without a summary event never reaches the validator.
    const missing = scenario(printed, "", '{"msg":"no summary"}');
    expect(missing.stdout).toBe(
      "|/secure/device-credential logs --no-color --no-log-prefix control-plane;|||1",
    );
    expect(missing.stderr).toBe("error: the control-plane log holds no device ingress summary\n");
  });

  it("fails the run last unless the client's verdict passed", () => {
    const scenario = (verdict: string) =>
      runBash(
        `${assertAcceptance}\nDEVICE_LOAD_ACCEPTANCE="$1"\ndevice_load_assert_acceptance`,
        verdict,
      );

    expect(scenario("passed")).toMatchObject({ status: 0, stderr: "" });
    for (const verdict of ["failed", ""]) {
      expect(scenario(verdict)).toMatchObject({
        status: 1,
        stderr: "error: device load acceptance failed; the report above gives the reasons\n",
      });
    }
  });
});

describe("device load credential file", () => {
  const functions = [
    shellFunction(
      dispatcher,
      "heartbeat_contract_private_directory_is_safe",
      "heartbeat_contract_create_private_directory() {",
    ),
    shellFunction(
      dispatcher,
      "device_load_validate_credentials",
      "# The report has exactly six lines of counts, timings and the acceptance",
    ),
  ].join("\n");
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { force: true, recursive: true });
    }
  });

  function validate(prepare: (directory: string, credential: string) => void = () => undefined) {
    const root = mkdtempSync(join(tmpdir(), "remoteops-device-load-"));
    roots.push(root);
    const directory = join(root, "secrets");
    mkdirSync(directory, { mode: 0o700 });
    chmodSync(directory, 0o700);
    const credential = join(directory, "device-credential");
    writeFileSync(credential, "c".repeat(81_000), { mode: 0o600 });
    prepare(directory, credential);
    const identity = statSync(directory);
    return runBash(
      `
${functions}
ACCOUNT_UID="$(id -u)"
ACCOUNT_GID="$(id -g)"
HEARTBEAT_CONTRACT_FIXTURE_SIMULATOR_SECRET_DIR="$1"
HEARTBEAT_CONTRACT_FIXTURE_SIMULATOR_SECRET_DIR_ID="$2"
HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE="$3"
device_load_validate_credentials`,
      directory,
      `${String(identity.dev)}:${String(identity.ino)}`,
      credential,
    ).status;
  }

  it("accepts exactly one private file of the expected records", () => {
    expect(validate()).toBe(0);
  });

  it("rejects another size, mode, entry or a link", () => {
    expect(validate((_, credential) => writeFileSync(credential, "c".repeat(80_999)))).toBe(1);
    expect(validate((_, credential) => chmodSync(credential, 0o640))).toBe(1);
    expect(validate((directory) => writeFileSync(join(directory, "extra"), "x"))).toBe(1);
    expect(
      validate((directory, credential) => {
        const target = join(directory, "..", "target");
        writeFileSync(target, "c".repeat(81_000), { mode: 0o600 });
        rmSync(credential);
        symlinkSync(target, credential);
      }),
    ).toBe(1);
  });
});
