#!/usr/bin/env node
// agdrive requires Node 22.13+. Keep the original state path for existing queues.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants, mkdirSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";

const state = resolve(process.env.DROP_STATE || join(homedir(), ".local", "state", "drive-upload"));
const endpoint = "https://tsuga-drop.vercel.app/agent";
const chunkSize = 8 * 1024 ** 2;
const program = "agdrive";
const help = `Usage:
  ${program} pair NAME
  ${program} PATH [--folder "Project/Batch"]
  ${program} check
  ${program} status
  ${program} --version
  ${program} resume

Uploads a file or directory to the paired Tsuga Drop inbox. Hidden entries are skipped during
recursion. Symlinks are refused. Progress goes to stderr, JSON lines to stdout.`;

class UserError extends Error {}
class ServiceError extends UserError {}
class Retry extends Error {}
const hash = data => createHash("sha256").update(data).digest("hex");
const emit = data => console.log(JSON.stringify(data));

function secret(command, args, input) {
  try {
    return execFileSync(command, args, {
      input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 90_000,
    }).trim();
  } catch {
    throw new UserError("The signing key store is unavailable. Check its permissions.");
  }
}

function identity(db, pairing) {
  const saved = db.prepare("SELECT * FROM identity").get();
  const helper = process.env.DROP_KEY_HELPER;
  const vault = process.env.DROP_OP_VAULT;
  let encoded = process.env.DROP_SIGNING_KEY;
  let reference = saved?.reference || "";

  if (!saved && !pairing) throw new UserError("Run pair NAME first.");
  if (!encoded && !saved) {
    if (!helper && !vault) throw new UserError("Set DROP_KEY_HELPER or DROP_OP_VAULT for secure key storage.");
    const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    if (helper) {
      secret(helper, ["create"], key);
      encoded = secret(helper, ["read"]);
    } else {
      const template = {
        title: "agdrive " + pairing,
        category: "LOGIN",
        fields: [{ id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: key }],
      };
      const item = JSON.parse(secret("op", ["item", "create", "--vault", vault, "--format=json", "-"], JSON.stringify(template)));
      reference = `op://${item.vault.id}/${item.id}/password`;
      encoded = secret("op", ["read", reference]);
    }
    if (encoded !== key) throw new UserError("Key storage verification failed.");
  }

  if (!encoded && reference) encoded = secret("op", ["read", reference]);
  if (!encoded && helper) encoded = secret(helper, ["read"]);
  if (!encoded) throw new UserError("Unlock the original signing key.");

  const privateKey = createPrivateKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "pkcs8" });
  if (privateKey.asymmetricKeyType !== "ed25519") throw new UserError("Expected an Ed25519 signing key.");
  const bytes = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const code = hash(bytes).slice(0, 24);
  if (saved && saved.code !== code) throw new UserError("Signing key changed. Use the original key or a new DROP_STATE.");
  if (!saved) db.prepare("INSERT INTO identity VALUES(?,?)").run(code, reference);

  return { code, key: bytes.toString("base64url"), privateKey };
}

async function control(identity, input) {
  const payload = JSON.stringify(input);
  for (let attempt = 0; attempt < 4; attempt++) {
    const nonce = randomBytes(16).toString("hex");
    const timestamp = Date.now();
    const message = Buffer.from(["drive-upload-v1", timestamp, nonce, hash(payload)].join("\n"));
    const signature = sign(null, message, identity.privateKey).toString("base64url");
    try {
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: identity.key, timestamp, nonce, signature, payload }),
      });
      if (response.status === 403) throw new ServiceError("Authorization denied. Check pairing, revocation and device time.");
      if (response.status === 429 || response.status >= 500) throw new Retry();
      if (!response.ok) throw new UserError(`Upload service returned HTTP ${response.status}.`);

      return await response.json();
    } catch (error) {
      if (error instanceof UserError) throw error;
      if (attempt === 3) throw new ServiceError("Upload service unavailable. Run resume later.");
      await wait(1000 * 2 ** attempt);
    }
  }
}

function valid(part) {
  return part.trim() && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255 &&
    !/[\x00-\x1f\x7f/\\]/.test(part);
}

function version(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
}

async function inventory(source, folder) {
  const items = [];
  const folders = folder ? folder.split("/") : [];
  if (!folders.every(valid)) throw new UserError("Invalid destination path.");

  async function visit(path, parents, top) {
    const stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink()) throw new UserError("Remove symlinks from the batch first.");
    const name = basename(path);
    if (!valid(name)) throw new UserError("Invalid file or folder name.");
    if (stat.isDirectory()) {
      const entries = await readdir(path);
      for (const entry of entries.sort()) {
        if (entry.startsWith(".")) continue;
        await visit(join(path, entry), top ? parents : [...parents, name], false);
      }
      return;
    }

    if (!stat.isFile() || stat.size < 1n || stat.size > 150_000_000_000n) {
      throw new UserError("Each input must be a regular file from 1 byte to 150 GB.");
    }
    const target = [...parents, name].join("/");
    const stamp = version(stat);
    items.push({ id: hash(JSON.stringify([path, target, stamp])), path, target, stamp, size: Number(stat.size) });
  }

  const base = resolve(source);
  const canonical = await realpath(base);
  const store = await realpath(state);
  if (canonical === store || canonical.startsWith(store + sep) || store.startsWith(canonical + sep)) {
    throw new UserError("Keep upload state outside the source tree.");
  }
  await visit(base, folders, true);
  if (!items.length) throw new UserError("No files to upload.");

  return items;
}

function enqueue(db, items) {
  const insert = db.prepare("INSERT OR IGNORE INTO jobs(id,path,target,stamp,size) VALUES(?,?,?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of items) insert.run(item.id, item.path, item.target, item.stamp, item.size);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function mime(name) {
  const types = {
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", jpg: "image/jpeg",
    jpeg: "image/jpeg", png: "image/png", json: "application/json", txt: "text/plain", csv: "text/csv",
    mp3: "audio/mpeg", wav: "audio/wav", pdf: "application/pdf",
  };

  return Object.hasOwn(types, name.split(".").at(-1).toLowerCase())
    ? types[name.split(".").at(-1).toLowerCase()] : "application/octet-stream";
}

async function start(request, folders, job) {
  const parts = job.target.split("/");
  const name = parts.pop();
  if (!folders.has("")) folders.set("", (await request({ action: "root" })).folder);
  let prefix = "";
  for (const part of parts) {
    const parent = folders.get(prefix);
    prefix += "/" + part;
    if (!folders.has(prefix)) folders.set(prefix, (await request({ action: "folder", name: part, parent })).folder);
  }

  return request({ action: "start", name, type: mime(name), size: job.size, parent: folders.get(prefix) });
}

function validate(session, job) {
  if (typeof session.fileId !== "string" || !/^[\w-]+$/.test(session.fileId) ||
      (job.fileId && session.fileId !== job.fileId) || session.size !== job.size ||
      !Number.isSafeInteger(session.offset) || session.offset < 0 || session.offset > job.size ||
      session.done !== (session.offset === job.size)) throw new UserError("Unexpected Drive checkpoint.");
  if (session.done) return;

  const url = new URL(session.uploadUrl);
  if (url.origin !== "https://www.googleapis.com" || url.pathname !== "/upload/drive/v3/files" ||
      url.hash || url.username || url.password || !url.searchParams.get("upload_id")) {
    throw new UserError("Untrusted transfer URL.");
  }
}

async function put(session, job, bytes) {
  const end = session.offset + bytes.length;
  const response = await fetch(session.uploadUrl, {
    method: "PUT", redirect: "manual", signal: AbortSignal.timeout(180_000),
    headers: {
      "content-type": mime(job.target),
      "content-range": `bytes ${session.offset}-${end - 1}/${job.size}`,
    },
    body: bytes,
  });
  if (response.status === 200 || response.status === 201) {
    const item = await response.json();
    if (item.id === job.fileId && String(item.size) === String(job.size)) return job.size;
  } else if (response.status === 308) {
    const range = /^bytes=0-(\d+)$/.exec(response.headers.get("range") || "");
    if (range && Number(range[1]) + 1 === end && end < job.size) return end;
  } else if (response.status < 500 && ![404, 408, 409, 410, 429].includes(response.status)) {
    throw new UserError(`Drive returned HTTP ${response.status}.`);
  }

  throw new Retry();
}

async function transfer(db, request, folders, job) {
  const checkpoint = db.prepare("UPDATE jobs SET fileId=?, token=?, offset=? WHERE id=?");
  const resume = () => request({ action: "resume", token: job.token });
  let session = job.token ? await resume() : null;
  let stalled = 0;

  function persist() {
    validate(session, job);
    job.fileId = session.fileId;
    job.token = session.done ? null : session.token || job.token;
    if (!session.done && !job.token) throw new UserError("Missing recovery token.");
    checkpoint.run(job.fileId, job.token, session.offset, job.id);
    job.offset = session.offset;
  }

  if (session) {
    persist();
    if (session.done) return;
  }

  const handle = await open(job.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const unchanged = async () => {
      if (version(await handle.stat({ bigint: true })) !== job.stamp) {
        throw new UserError("Source changed. Restore the original or submit the new version separately.");
      }
    };
    await unchanged();
    if (!session) {
      session = await start(request, folders, job);
      persist(); // Commit the sealed recovery token before sending the first byte.
    }

    while (!session.done) {
      await unchanged();
      const bytes = Buffer.alloc(Math.min(chunkSize, job.size - session.offset));
      const result = await handle.read(bytes, 0, bytes.length, session.offset);
      if (result.bytesRead !== bytes.length) throw new UserError("Source became shorter.");
      await unchanged();

      const previous = session.offset;
      try {
        const offset = await put(session, job, bytes);
        session = { ...session, offset, done: offset === job.size };
      } catch (error) {
        if (error instanceof UserError) throw error;
        if (++stalled > 4) throw new UserError("Transfer stalled. Run resume later.");
        await wait(500 * 2 ** stalled);
        session = await resume();
      }
      persist();
      if (session.offset > previous) stalled = 0;
      console.error(`${JSON.stringify(job.target)} ${job.offset}/${job.size} bytes`);
    }
  } finally {
    await handle.close();
  }
}

function receipt(job) {
  const done = job.offset === job.size && Boolean(job.fileId);
  return {
    status: done ? "delivered" : "pending", target: job.target, bytes: job.size,
    transferred: job.offset, drive_id: done ? job.fileId : null,
  };
}

async function run() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    version: { type: "boolean" }, folder: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const [command, name] = positionals;
  if (values.version) return console.log("0.1.0");
  if (values.help || !command) return console.log(help);
  if (command === "pair" ? positionals.length !== 2 || !/^[\w-]{1,32}$/.test(name) || !/^[a-z0-9]/i.test(name)
    : positionals.length !== 1) throw new UserError(help);
  if (["pair", "check", "status", "resume"].includes(command) && values.folder !== undefined) throw new UserError(help);

  process.umask(0o077);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(state, "lock.sqlite"));
  const db = new DatabaseSync(join(state, "queue.sqlite"));
  try {
    if (command !== "status") {
      try { lock.exec("BEGIN IMMEDIATE"); }
      catch { throw new UserError("Another transfer is running for this account."); }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS identity(code TEXT PRIMARY KEY, reference TEXT);
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, path TEXT, target TEXT, stamp TEXT, size INTEGER,
        fileId TEXT, token TEXT, offset INTEGER DEFAULT 0
      );`);
    if (command === "status") {
      for (const job of db.prepare("SELECT * FROM jobs ORDER BY rowid").iterate()) emit(receipt(job));
      return;
    }

    const agent = identity(db, command === "pair" ? name : undefined);
    if (command === "pair") {
      console.log(`Ask the owner to send this in their private Telegram bot chat:\n/drivepair ${agent.code} ${name}`);
      return;
    }

    const folders = new Map();
    const request = input => control(agent, input);
    if (command === "check") {
      const grant = await request({ action: "check" });
      if (grant.code !== agent.code || !grant.folder) throw new UserError("Unexpected pairing response.");

      return emit({ status: "approved", folder: grant.folder });
    }
    let jobs;
    if (command === "resume") {
      jobs = db.prepare("SELECT * FROM jobs WHERE offset < size ORDER BY rowid").all();
    } else {
      const items = await inventory(command, values.folder);
      enqueue(db, items);
      const select = db.prepare("SELECT * FROM jobs WHERE id=?");
      jobs = items.map(item => select.get(item.id));
    }

    let failures = 0;
    let blocked;
    for (const job of jobs) {
      try {
        if (job.offset !== job.size) {
          if (blocked) throw blocked;
          await transfer(db, request, folders, job);
        }
        emit(receipt(job));
      } catch (error) {
        if (error instanceof ServiceError) blocked = error;
        const message = error instanceof UserError ? error.message : "File or service unavailable.";
        emit({ ...receipt(job), error: message });
        failures++;
      }
    }

    console.error(`${jobs.length - failures} delivered, ${failures} pending`);
    if (failures) process.exitCode = 1;
  } finally {
    db.close();
    lock.close();
  }
}

run().catch(error => {
  console.error(error instanceof UserError ? error.message : "Cannot complete operation. Check arguments, key store and state directory.");
  process.exitCode = 1;
});
