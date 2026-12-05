import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import console from "node:console";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const images = {
  "8.0":
    "mysql:8.0.46@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b",
  8.4: "mysql:8.4.13.1@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5",
};
const database = "cbrf_stage1";
const stop = new AbortController();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stop.abort(new Error(`Received ${signal}.`)));
}

async function docker(args, timeout = 30_000) {
  const { stdout } = await exec("docker", args, { timeout, windowsHide: true });
  return stdout.trim();
}

async function waitForMySQL(container) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    stop.signal.throwIfAborted();
    const state = await docker([
      "inspect",
      "--format",
      "{{.State.Status}}",
      container,
    ]);
    if (state !== "running") {
      throw new Error(`MySQL container state: ${state}.`);
    }

    const output = await docker([
      "exec",
      container,
      "mysql",
      "--protocol=socket",
      "--user=root",
      "--batch",
      "--skip-column-names",
      database,
      "--execute",
      "SELECT VERSION(), DATABASE(), @@port",
    ]).catch((error) => {
      if (error.killed || !Number.isInteger(error.code)) throw error;
      return "";
    });
    const [version, schema, port] = output.split("\t");
    // The image initially starts a temporary server with networking disabled.
    if (version && schema === database && port === "3306") return version;
    await delay(1_000, undefined, { signal: stop.signal });
  }
  throw new Error("MySQL did not become ready within 180 seconds.");
}

async function checkMySQL(branch, image) {
  stop.signal.throwIfAborted();
  await docker(["pull", image], 300_000);
  stop.signal.throwIfAborted();
  const container = `cbrf-stage1-${randomUUID()}`;
  let version;
  let failure;
  try {
    await docker([
      "create",
      "--name",
      container,
      "--network",
      "none",
      "--tmpfs",
      "/var/lib/mysql",
      "--env",
      "MYSQL_ALLOW_EMPTY_PASSWORD=yes",
      "--env",
      `MYSQL_DATABASE=${database}`,
      image,
    ]);
    stop.signal.throwIfAborted();
    await docker(["start", container]);
    version = await waitForMySQL(container);
    stop.signal.throwIfAborted();
    if (!version.startsWith(`${branch}.`)) {
      throw new Error(`Expected MySQL ${branch}.x, got ${version}.`);
    }
  } catch (error) {
    const reason = error.name === "AbortError" ? (error.cause ?? error) : error;
    const logs = await docker(["logs", "--tail", "20", container]).catch(
      () => "",
    );
    failure = new Error(
      [`MySQL ${branch}: ${reason.message}`, logs].filter(Boolean).join("\n"),
      { cause: error },
    );
  } finally {
    await docker(["rm", "--force", "--volumes", container]).catch((error) => {
      if (!error.stderr?.includes(`No such container: ${container}`)) {
        throw new Error(
          [failure?.message, error.message].filter(Boolean).join("\n"),
          { cause: error },
        );
      }
    });
  }
  if (failure) throw failure;
  stop.signal.throwIfAborted();
  console.log(`MySQL ${version} | ${database} | Unix socket`);
}

const requested = process.argv.slice(2);
try {
  if (
    requested.length > 1 ||
    (requested.length === 1 && !Object.hasOwn(images, requested[0]))
  ) {
    throw new Error("Usage: npm run check:mysql -- [8.0|8.4]");
  }
  for (const [branch, image] of Object.entries(images)) {
    if (requested.length === 0 || requested[0] === branch)
      await checkMySQL(branch, image);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
