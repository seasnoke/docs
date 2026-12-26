// Installs a published Seasnoke release the way the docs say, on the machine it
// runs on, then starts the host and opens the desktop app.
//
//   node scripts/check-release.mjs [version]      (default: the latest release)
//
// Needs `playwright-core`. Uses public downloads only. Installs into the user's
// own folders, so run it on a throwaway machine such as a CI runner.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron } from "playwright-core";

const PUBLIC = "https://updates.seasnoke.com";
const SITE = process.env.SITE || PUBLIC;
const { platform, arch } = process;
const pictures = resolve(process.env.PICTURES || "release-check");
const work = mkdtempSync(join(tmpdir(), "seasnoke-check-"));
mkdirSync(pictures, { recursive: true });

const get = async (path) => {
  const answer = await fetch(`${SITE}/${path}`, { cache: "no-store" });
  if (!answer.ok) throw new Error(`${path}: HTTP ${answer.status}`);
  return Buffer.from(await answer.arrayBuffer());
};
const run = (command, args, options = {}) => {
  console.log(`$ ${command} ${args.join(" ")}`);
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });
};
const equal = (what, got, wanted) => {
  if (got !== wanted) throw new Error(`${what}: expected ${wanted}, got ${got}`);
  console.log(`ok: ${what} is ${got}`);
};
const until = async (what, attempt, seconds = 60) => {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
    try {
      return await attempt();
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`${what}: ${last?.message}`);
};

const version = process.argv[2]?.replace(/^v/, "") || JSON.parse(await get("releases/latest/desktop.json")).version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a version: ${version}`);
if (SITE !== PUBLIC) {
  // People on cloud servers get the same answer as this machine.
  const { status } = await fetch(`${PUBLIC}/install.sh`);
  if (status !== 200) console.log(`::warning::${PUBLIC}/install.sh answers HTTP ${status} on this machine`);
}
const release = `releases/v${version}`;
console.log(`Seasnoke ${version} on ${platform} ${arch}`);
const sums = new Map(
  String(await get(`${release}/SHA256SUMS`)).trim().split("\n").map((line) => line.split(/\s+\*?/)).map(([sum, name]) => [name, sum]),
);

/** Runs an install script from the site, as `curl … | sh` does. */
async function installer(name, args, env = {}) {
  const file = join(work, name);
  writeFileSync(file, await get(name));
  console.log(
    run("sh", [file, "--version", version, ...args], {
      env: { ...process.env, SEASNOKE_DOWNLOAD_BASE: `${SITE}/releases`, ...env },
    }),
  );
}
/** Downloads a zip, checks it against SHA256SUMS and unpacks it (Windows). */
async function unzip(name) {
  const bytes = await get(`${release}/${name}`);
  equal(`${name} checksum`, createHash("sha256").update(bytes).digest("hex"), sums.get(name));
  const file = join(work, name);
  const folder = join(work, name.replace(".zip", ""));
  writeFileSync(file, bytes);
  mkdirSync(folder);
  run(join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", file, "-C", folder]);
  return folder;
}

// --- the host on its own, as on a remote machine
let host;
if (platform === "win32") host = join(await unzip("seasnoke-host-windows-x86_64.zip"), "seasnoke-host.exe");
else {
  await installer("install.sh", [], { SEASNOKE_INSTALL_DIR: join(work, "bin") });
  host = join(work, "bin", "seasnoke-host");
}
equal("host version", run(host, ["--version"]).trim(), `seasnoke-host ${version}`);
const port = 41777;
const hostData = join(work, "host");
const server = spawn(host, ["serve", "--listen", `127.0.0.1:${port}`, "--data-dir", hostData], { stdio: "ignore" });
try {
  // Any answer will do: without a login the host refuses, and that is right.
  const status = await until("the host answers", async () => (await fetch(`http://127.0.0.1:${port}/api/threads`)).status);
  if (status >= 500) throw new Error(`the host answers with HTTP ${status}`);
  if (server.exitCode !== null) throw new Error("the host stopped by itself");
  console.log(`ok: the host runs and answers (HTTP ${status})`);
} finally {
  server.kill();
}

// --- the desktop app (there is none for Linux on arm64)
if (platform === "linux" && arch !== "x64") process.exit(0);
let app;
if (platform === "win32") app = join(await unzip("Seasnoke-windows-x64.zip"), "Seasnoke", "Seasnoke.exe");
else {
  await installer("install-app.sh", ["--no-open"]);
  app =
    platform === "darwin"
      ? ["/Applications", join(homedir(), "Applications")].map((dir) => join(dir, "Seasnoke.app/Contents/MacOS/Seasnoke")).find(existsSync)
      : join(homedir(), ".local/opt/seasnoke/Seasnoke");
  if (platform === "darwin") run("codesign", ["--verify", "--deep", "--strict", app.replace("/Contents/MacOS/Seasnoke", "")]);
}
const electron = await _electron.launch({
  executablePath: app,
  args: platform === "linux" ? ["--no-sandbox"] : [],
  timeout: 90_000,
  env: {
    ...process.env,
    SEASNOKE_DISABLE_UPDATER: "1",
    SEASNOKE_DESKTOP_USER_DATA: join(work, "app"),
    SEASNOKE_HOST_DATA_DIR: join(work, "app-host"),
    SEASNOKE_PASSWORD_STORE: "basic",
    SEASNOKE_HOST_SECRET_STORE: "file",
  },
});
try {
  equal("app version", await electron.evaluate(({ app }) => app.getVersion()), version);
  const page = await electron.firstWindow({ timeout: 90_000 });
  const broken = [];
  page.on("pageerror", (error) => broken.push(error.message));
  await page.getByTestId("app-shell").waitFor({ timeout: 90_000 });
  const info = await page.evaluate(() => window.seasnokeElectron.host.info());
  equal("the app's own host", info.source, "spawned");
  await page.waitForTimeout(4000);
  await page.screenshot({ path: join(pictures, `seasnoke-${version}-${platform}-${arch}.png`) });
  if (broken.length) throw new Error(`errors in the window:\n${broken.join("\n")}`);
  console.log("ok: the window opened without errors");
} finally {
  await Promise.race([electron.close(), new Promise((r) => setTimeout(r, 15_000))]);
}
console.log(`Seasnoke ${version} works on ${platform} ${arch}.`);
process.exit(0);
