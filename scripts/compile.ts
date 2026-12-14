import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function cleanupBunBuildTemp(dir: string): void {
  try {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".") && name.endsWith(".bun-build")) {
        rmSync(join(dir, name), { force: true });
      }
    }
  } catch {}
}

const os = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const target = argument("--target") ?? `bun-${os}-${arch}`;
const ext = target.includes("windows") ? ".exe" : "";
const outfile = resolve(argument("--outfile") ?? `build/sessions${ext}`);
const buildNative = process.platform === "darwin" && !target.includes("windows") && existsSync("native/sessions.c");
const coreOutfile = buildNative ? resolve(dirname(outfile), `sessions-core${ext}`) : outfile;

mkdirSync(dirname(outfile), { recursive: true });

const bunParts = Bun.version.split(".").map(Number);
const supportsAot = (bunParts[0] ?? 0) > 1 || ((bunParts[0] ?? 0) === 1 && (bunParts[1] ?? 0) >= 5);
const useAot = supportsAot && !process.argv.includes("--no-aot");
const compileFlags = useAot
  ? ["--aot", "--trim", "--no-compile-function-source", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"]
  : ["--bytecode", "--format=esm", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"];

try {
  for (const command of [
    [process.execPath, "run", "build:ui"],
    [process.execPath, "scripts/embed.ts"],
    [process.execPath, "build", "--compile", ...compileFlags, `--target=${target}`, "build/standalone.ts", "src/indexWorker.ts", `--outfile=${coreOutfile}`],
  ]) {
    const result = Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit" });
    if (result.exitCode) process.exit(result.exitCode);
  }
} finally {
  // bun build --compile can leave orphaned .<hash>.bun-build files in cwd on macOS
  cleanupBunBuildTemp(process.cwd());
  cleanupBunBuildTemp(dirname(coreOutfile));
}

if (buildNative) {
  const clangArgs = [
    "clang", "-O2", "-Wall", "-Wextra",
    `-DSESSIONS_VERSION="${packageJson.version}"`,
    "native/sessions.c",
    "-I/opt/homebrew/include",
    "-L/opt/homebrew/opt/zstd/lib",
    "-Wl,-rpath,/opt/homebrew/opt/zstd/lib",
    "-lsqlite3", "-lzstd", "-lm",
    "-o", outfile,
  ];
  const res = Bun.spawnSync(clangArgs, { stdout: "inherit", stderr: "inherit" });
  if (res.exitCode) process.exit(res.exitCode);
  console.log(coreOutfile);
}
console.log(outfile);
