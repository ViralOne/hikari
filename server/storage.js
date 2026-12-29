import { accessSync, constants, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Where Hikari's own small state files are written, and what to say when they cannot be. The usual
// reason is ownership: the container runs as an unprivileged user, and a folder Docker created for a
// bind mount belongs to root. "EACCES: permission denied, open '...tmp'" is no help to anyone, so
// the error carries the command that fixes it for the user and folder actually involved.

const uid = () => process.getuid?.() ?? null;
const gid = () => process.getgid?.() ?? null;
const inContainer = () => existsSync("/.dockerenv") || existsSync("/run/.containerenv");

// Quoted for a shell, since the path comes from the environment and may hold a space.
const quote = path => (/^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

function ownerOf(dir) {
  try {
    const stat = statSync(dir);
    return `${stat.uid}:${stat.gid}`;
  } catch {
    return null;
  }
}

/** Turns a filesystem error into { message, command }, or null when it is not one a user can fix. */
export function explain(err, file, { container = inContainer(), user = uid(), group = gid() } = {}) {
  const dir = dirname(resolve(file));
  if (err?.code === "ENOSPC" || err?.code === "EDQUOT") {
    return { message: `There is no space left to write to ${dir}. Free some and try again.`, command: null };
  }
  if (err?.code === "EROFS") {
    return {
      message: `${dir} is read-only, so nothing can be saved. Remove ":ro" from that volume in your compose file, or mount a folder there that can be written to.`,
      command: null
    };
  }
  if (err?.code !== "EACCES" && err?.code !== "EPERM") return null;

  const who = user === null ? "Hikari" : `Hikari runs as user ${user}:${group} and`;
  const owner = ownerOf(dir);
  const message = `${who} is not allowed to use ${dir}${owner ? `, which belongs to ${owner}` : ""}.`;
  if (user === null) return { message, command: null };
  return container
    ? {
        message: `${message} Run this on the server, then restart Hikari. Use your container's name if it is not "hikari".`,
        command: `docker exec -u 0 hikari chown -R ${user}:${group} ${quote(dir)}`
      }
    : {
        message: `${message} Give it that folder, or set SETTINGS_FILE, AUTH_FILE and HIDDEN_FILE to a place it can write, then restart Hikari.`,
        command: `sudo mkdir -p ${quote(dir)} && sudo chown -R ${user}:${group} ${quote(dir)}`
      };
}

export class StorageError extends Error {
  constructor(help, cause) {
    super(help.command ? `${help.message} ${help.command}` : help.message, { cause });
    this.name = "StorageError";
    this.code = cause?.code;
    this.httpStatus = 500;
  }
}

/**
 * Writes JSON through a temp file at mode 0600, so a crash mid-write cannot truncate what was there
 * and nobody else on the machine can read it.
 */
export function writeState(file, data) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(temp, file);
  } catch (err) {
    const help = explain(err, file);
    throw help ? new StorageError(help, err) : err;
  }
}

/** Whether a save would work, asked before anyone has typed anything. Null when it would. */
export function problem(file) {
  let dir = dirname(resolve(file));
  // A folder that does not exist yet is made on the first save, so its nearest parent decides.
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return null;
  } catch (err) {
    return explain(err, file) ?? { message: `${dirname(file)} cannot be written to: ${err.message}`, command: null };
  }
}
