import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./lib/harness.mjs";

// What happens when Hikari cannot write or read its own files, which is the first thing to go wrong
// on a new install: Docker made the folder as root, or the container was given another user.
// Run: npm test

const dir = mkdtempSync(join(tmpdir(), "hikari-storage-"));
const FILE = join(dir, "settings.json");
process.env.SETTINGS_FILE = FILE;

let failures = 0;
const check = (name, pass, detail) => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures += 1;
};

const { explain, problem, writeState } = await import("../server/storage.js");
const settings = await import("../server/settings.js");

console.log("explaining a failed write");

const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
const inDocker = explain(denied, "/cache/hikari-settings.json", { container: true, user: 1000, group: 1000 });
check("in a container the command gives the folder to the user it runs as", inDocker.command === "docker exec -u 0 hikari chown -R 1000:1000 /cache", inDocker.command);
check("and the message names that user", inDocker.message.includes("1000:1000"));
const onHost = explain(denied, "/cache/hikari-settings.json", { container: false, user: 501, group: 20 });
check("outside one it does not mention docker", !onHost.command.includes("docker") && onHost.message.includes("SETTINGS_FILE"));
check("a path with a space is quoted", explain(denied, "/my cache/s.json", { container: true, user: 1, group: 1 }).command.endsWith("'/my cache'"));
check("a read-only volume is not blamed on ownership", explain({ code: "EROFS" }, FILE).command === null);
check("a full disk says so", /space/.test(explain({ code: "ENOSPC" }, FILE).message));
check("anything else is left alone", explain(new Error("x"), FILE) === null);

if (process.getuid?.() === 0) {
  console.log("  SKIP  the rest: root ignores file permissions");
} else {
  console.log("\na folder that cannot be written to");

  check("a writable folder is no problem", problem(FILE) === null);
  check("nor is one that still has to be created", problem(join(dir, "new", "deeper", "s.json")) === null);

  chmodSync(dir, 0o500);
  const attempt = () => {
    try {
      return settings.update({ animeRoot: "/somewhere" });
    } catch (err) {
      return err;
    }
  };
  const first = attempt();
  const second = attempt();
  const described = settings.describe();
  chmodSync(dir, 0o700);
  check("settings report it before anyone saves", described.writable === false && described.storage.message.includes(dir));
  check("the save fails with the explanation", first.name === "StorageError" && first.message.includes("chown"), first.message);
  check("trying again fails too, rather than reporting success", second.name === "StorageError", second.name ?? JSON.stringify(second));
  check("and once it is fixed the same save works", attempt().changed?.[0] === "animeRoot" && JSON.parse(readFileSync(FILE, "utf8")).animeRoot === "/somewhere");

  mkdirSync(join(dir, "made"), { recursive: true });
  writeState(join(dir, "made", "x", "y.json"), { a: 1 });
  check("missing folders are created", existsSync(join(dir, "made", "x", "y.json")));

  console.log("\na settings file that cannot be read");

  const boot = async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ["server/index.js"], {
      env: {
        PATH: process.env.PATH, PORT: String(port), HOST: "127.0.0.1", CACHE_WARM: "0", CACHE_FILE: "",
        SETTINGS_FILE: FILE, AUTH_FILE: join(dir, "auth.json"), HIDDEN_FILE: join(dir, "hidden.json")
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let log = "";
    child.stdout.on("data", chunk => (log += chunk));
    child.stderr.on("data", chunk => (log += chunk));
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${base}/api/health/live`).then(res => res.ok, () => false)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return { base, child, log: () => log };
  };

  writeFileSync(FILE, JSON.stringify({ auth: { enabled: true } }));
  for (const [name, spoil] of [["unreadable", () => chmodSync(FILE, 0o000)], ["not JSON", () => { chmodSync(FILE, 0o600); writeFileSync(FILE, "{oops"); }]]) {
    spoil();
    const server = await boot();
    try {
      const auth = await fetch(`${server.base}/api/auth`).then(res => res.json());
      const read = await fetch(`${server.base}/api/settings`);
      const save = await fetch(`${server.base}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"animeRoot":"/x"}' });
      check(`${name}: nothing is served, since the file may require a login`, read.status === 503 && save.status === 503, `${read.status} ${save.status}`);
      check(`${name}: the page is told it is locked`, auth.locked === true && auth.signedIn === false);
      check(`${name}: the log says why`, server.log().includes("stays locked"));
    } finally {
      server.child.kill("SIGKILL");
    }
  }
  check("and the file is left as it was", readFileSync(FILE, "utf8") === "{oops");
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
process.exit(failures > 0 ? 1 : 0);
