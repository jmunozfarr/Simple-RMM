// ADR-011: the production build output must contain no development sign-in
// code. `pnpm build` runs this after compiling, so every production build checks it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const productionOutput = fileURLToPath(new URL("../../dist/", import.meta.url));
const developmentMarkers = [
  "/dev/login",
  "/dev/logout",
  "REMOTEOPS_DEVELOPMENT_ENVIRONMENT",
  "remoteops-development-session",
];

function outputFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? outputFiles(path) : [path];
  });
}

const files = outputFiles(productionOutput);
const findings = files.flatMap((file) => {
  const content = readFileSync(file, "utf8");
  return developmentMarkers
    .filter((marker) => content.includes(marker))
    .map((marker) => `${file}: ${marker}`);
});

if (files.length === 0 || findings.length > 0) {
  process.stderr.write(
    files.length === 0
      ? "production build output is missing\n"
      : `production build output contains development sign-in code:\n${findings.join("\n")}\n`,
  );
  process.exit(1);
}
