import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import console from "node:console";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const images = {
  "8.0":
    "mysql:8.0.46@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b",
  8.4: "mysql:8.4.13.1@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5",
  "9.0.0":
    "mysql:9.0.0@sha256:72a37ddc9f839cfd84f1f6815fb31ba26f37f4c200b90e49607797480e3be446",
  "9.0":
    "mysql:9.0.1@sha256:92dc869678019f65d761155dacac660a904f6245bfe1b7997da0a73b2bfc68c9",
  9.1: "mysql:9.1.0@sha256:0255b469f0135a0236d672d60e3154ae2f4538b146744966d96440318cc822c6",
  9.2: "mysql:9.2.0@sha256:0596fa224cdf3b3355ce3ddbfd7ce77be27ec9e51841dfc5d2e1c8b81eea69d2",
  9.3: "mysql:9.3.0@sha256:b9d8b7ec6e6aced08b1cfe50776f8e323c0a625adf4e10e69f90fc686ea10807",
  9.4: "mysql:9.4.0@sha256:135bc87cce147c3d28cecb9ad270b814cb52805af7ddeea83bfcaf157d05a6b2",
  9.5: "mysql:9.5.0@sha256:57c892ddeb17e6c7dddf219914db017b2cf3e2797806a75424444b83622cc8ef",
  9.6: "mysql:9.6.0@sha256:c5df04bee1a42b74a5841c6409e669cf62126cd0416f00c1cea8ab933b9361b9",
  9.7: "mysql:9.7.4.1@sha256:c9a3824e69ce61f18b2573ec26639904bd83e772e922439523729983d0d12330",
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

async function startMySQL(container, image) {
  await docker([
    "create",
    "--name",
    container,
    "--publish",
    "127.0.0.1::3306",
    "--tmpfs",
    "/var/lib/mysql",
    "--env",
    "MYSQL_ALLOW_EMPTY_PASSWORD=yes",
    "--env",
    "MYSQL_ROOT_HOST=%",
    "--env",
    `MYSQL_DATABASE=${database}`,
    image,
  ]);
  stop.signal.throwIfAborted();
  await docker(["start", container]);
}

async function verifiedInstance(container, image) {
  const version = await waitForMySQL(container);
  const expected = image.split("@")[0].split(":")[1];
  // Emergency four-part image releases can report the three-part server version.
  const build = version.split("-")[0];
  if (build !== expected && build !== expected.split(".").slice(0, 3).join("."))
    throw new Error(`Expected MySQL ${expected}, got ${version}.`);
  const bindings = JSON.parse(
    await docker([
      "inspect",
      "--format",
      "{{json .NetworkSettings.Ports}}",
      container,
    ]),
  );
  const [binding] = bindings["3306/tcp"] ?? [];
  if (binding?.HostIp !== "127.0.0.1" || !/^\d+$/.test(binding.HostPort ?? ""))
    throw new Error("Isolated MySQL port was not published on loopback.");
  return { version, port: binding.HostPort };
}

async function checkMySQL(branch, image) {
  stop.signal.throwIfAborted();
  const destinationBranch = process.env.CBRF_TEST_DESTINATION_BRANCH ?? branch;
  if (!Object.hasOwn(images, destinationBranch))
    throw new Error(
      "Unknown destination branch for the isolated MySQL round-trip.",
    );
  const destinationImage = images[destinationBranch];
  await docker(["pull", image], 300_000);
  if (destinationImage !== image)
    await docker(["pull", destinationImage], 300_000);
  stop.signal.throwIfAborted();
  const container = `cbrf-stage1-${randomUUID()}`;
  const target = `cbrf-v2-target-${randomUUID()}`;
  let version;
  let destinationVersion;
  let failure;
  let credentialDirectory;
  try {
    // Separate named containers and tmpfs volumes, same schema name on each.
    await Promise.allSettled([
      startMySQL(container, image),
      startMySQL(target, destinationImage),
    ]).then((results) => {
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
    });
    const [source, destination] = await Promise.all([
      verifiedInstance(container, image),
      verifiedInstance(target, destinationImage),
    ]);
    ({ version } = source);
    destinationVersion = destination.version;
    if (source.port === destination.port)
      throw new Error("Round-trip source and target share the same port.");
    const { port } = source;
    const caOutput = await docker([
      "exec",
      container,
      "cat",
      "/var/lib/mysql/ca.pem",
    ]);
    const ca =
      /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/.exec(
        caOutput,
      )?.[0];
    if (!ca) throw new Error("Isolated MySQL CA was not readable.");
    const subject = await docker([
      "exec",
      container,
      "openssl",
      "x509",
      "-in",
      "/var/lib/mysql/server-cert.pem",
      "-noout",
      "-subject",
      "-nameopt",
      "RFC2253",
    ]);
    const serverName = /(?:^|,)CN=([A-Za-z0-9_.-]+)/.exec(
      subject.replace(/^subject=/, ""),
    )?.[1];
    if (!serverName)
      throw new Error("Isolated MySQL certificate name was not found.");
    // These ephemeral isolated-server credentials never enter subprocess arguments,
    // inherited environment values, CI logs or the repository.
    const clientCert =
      /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/.exec(
        await docker([
          "exec",
          container,
          "cat",
          "/var/lib/mysql/client-cert.pem",
        ]),
      )?.[0];
    const clientKey =
      /-----BEGIN ((?:RSA )?PRIVATE KEY)-----[A-Za-z0-9+/=\r\n]+-----END \1-----/.exec(
        await docker([
          "exec",
          container,
          "cat",
          "/var/lib/mysql/client-key.pem",
        ]),
      )?.[0];
    if (!clientCert || !clientKey)
      throw new Error("Isolated MySQL client TLS fixture was not readable.");
    credentialDirectory = await mkdtemp(join(tmpdir(), "cbrf-isolated-tls-"));
    const clientCertFile = join(credentialDirectory, "cert.pem");
    const clientKeyFile = join(credentialDirectory, "key.pem");
    await writeFile(clientCertFile, clientCert, { mode: 0o600 });
    await writeFile(clientKeyFile, clientKey, { mode: 0o600 });
    const integration = await exec(
      process.execPath,
      ["--test", "tests/mysql.integration.mjs"],
      {
        timeout: 180_000,
        windowsHide: true,
        signal: stop.signal,
        env: {
          ...process.env,
          CBRF_TEST_ISOLATED: "yes",
          CBRF_TEST_PORT: port,
          CBRF_TEST_TARGET_PORT: destination.port,
          CBRF_TEST_BRANCH: branch,
          CBRF_TEST_CA: ca,
          CBRF_TEST_SERVER_NAME: serverName,
          CBRF_TEST_CLIENT_CERT_FILE: clientCertFile,
          CBRF_TEST_CLIENT_KEY_FILE: clientKeyFile,
        },
      },
    ).catch((error) => {
      throw new Error(
        ["Isolated integration test failed.", error.stdout]
          .filter(Boolean)
          .join("\n"),
        { cause: error },
      );
    });
    console.log(integration.stdout);
    if (process.env.CBRF_WORKBENCH_REAL_TEST === "yes") {
      const bridge = await exec(process.execPath, ["apps/workbench/test.mjs"], {
        timeout: 90000,
        windowsHide: true,
        signal: stop.signal,
        env: {
          ...process.env,
          CBRF_TEST_ISOLATED: "yes",
          CBRF_TEST_PORT: port,
        },
      }).catch((error) => {
        throw new Error(
          [
            "Packaged Workbench bridge integration failed.",
            error.stdout,
            error.stderr,
          ]
            .filter(Boolean)
            .join("\n"),
          { cause: error },
        );
      });
      console.log(bridge.stdout + bridge.stderr);
    }
  } catch (error) {
    const reason = error.name === "AbortError" ? (error.cause ?? error) : error;
    const logs = await Promise.all(
      [container, target].map((name) =>
        docker(["logs", "--tail", "15", name]).catch(() => ""),
      ),
    );
    failure = new Error(
      [`MySQL ${branch} → ${destinationBranch}: ${reason.message}`, ...logs]
        .filter(Boolean)
        .join("\n"),
      { cause: error },
    );
  } finally {
    const cleanup = await Promise.allSettled([
      ...(credentialDirectory
        ? [rm(credentialDirectory, { recursive: true, force: true })]
        : []),
      ...[container, target].map((name) =>
        docker(["rm", "--force", "--volumes", name]).catch((error) => {
          if (!error.stderr?.includes(`No such container: ${name}`))
            throw error;
        }),
      ),
    ]);
    for (const result of cleanup) {
      if (result.status === "rejected")
        failure = new Error(
          [failure?.message, result.reason.message].filter(Boolean).join("\n"),
          { cause: result.reason },
        );
    }
  }
  if (failure) throw failure;
  stop.signal.throwIfAborted();
  console.log(
    `MySQL ${version} → ${destinationVersion} | isolated adapter and round-trip integration passed`,
  );
}

const requested = process.argv.slice(2);
try {
  if (
    requested.length > 1 ||
    (requested.length === 1 && !Object.hasOwn(images, requested[0]))
  ) {
    throw new Error(
      `Usage: npm run check:mysql -- [${Object.keys(images).join("|")}]`,
    );
  }
  for (const [branch, image] of Object.entries(images)) {
    if (requested.length === 0 || requested[0] === branch)
      await checkMySQL(branch, image);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
