import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { publishTextFile } from "./atomic-text.js";
import { CbrfError, pointSpan } from "./model.js";
import { MySQLAdapter, type MySQLOptions } from "./mysql.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const fail = (code: string) => new CbrfError(code, origin, "semantic");
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const pemSize = 1024 * 1024;
const storeSize = 1024 * 1024;

export type ProfileTransport =
  | { mode: "local-plaintext" }
  | {
      mode: "tls";
      serverName?: string;
      caFile?: string;
      certFile?: string;
      keyFile?: string;
    };
export interface ProfileDraft {
  name: string;
  host: string;
  port?: number;
  user: string;
  transport?: ProfileTransport;
}
export interface ConnectionProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  transport: ProfileTransport;
}
export interface ProfileCredentials {
  database: string;
  password?: string;
  signal?: AbortSignal;
}

const object = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input);
const only = (input: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(input).every((key) => fields.includes(key));
const nonEmpty = (input: unknown, limit: number): input is string =>
  typeof input === "string" &&
  input === input.trim() &&
  input.length > 0 &&
  input.length <= limit &&
  input.isWellFormed() &&
  !Array.from(input).some((part) => {
    const code = part.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159);
  });
const local = (host: string) =>
  ["localhost", "127.0.0.1", "::1"].includes(host.toLowerCase());

function transportFor(input: unknown, host: string): ProfileTransport {
  if (input === undefined) return { mode: "tls" };
  if (!object(input)) throw fail("PROFILE_INVALID");
  if (input.mode === "local-plaintext") {
    if (!local(host) || !only(input, ["mode"]))
      throw fail("PROFILE_TLS_REQUIRED");
    return { mode: "local-plaintext" };
  }
  if (
    input.mode !== "tls" ||
    !only(input, ["mode", "serverName", "caFile", "certFile", "keyFile"])
  )
    throw fail("PROFILE_INVALID");
  const result: Extract<ProfileTransport, { mode: "tls" }> = { mode: "tls" };
  if (input.serverName !== undefined) {
    if (
      !nonEmpty(input.serverName, 253) ||
      !/^[A-Za-z0-9_.:-]+$/.test(input.serverName)
    )
      throw fail("PROFILE_INVALID");
    result.serverName = input.serverName;
  }
  for (const field of ["caFile", "certFile", "keyFile"] as const) {
    const value = input[field];
    if (value !== undefined) {
      if (!nonEmpty(value, 4096) || !isAbsolute(value))
        throw fail("PROFILE_INVALID");
      result[field] = value;
    }
  }
  if (Boolean(result.certFile) !== Boolean(result.keyFile))
    throw fail("PROFILE_TLS_PAIR_REQUIRED");
  return result;
}

function readProfile(input: unknown, id: string): ConnectionProfile {
  if (
    !idPattern.test(id) ||
    !object(input) ||
    !only(input, ["id", "name", "host", "port", "user", "transport"]) ||
    (input.id !== undefined && input.id !== id) ||
    !nonEmpty(input.name, 120) ||
    !nonEmpty(input.host, 253) ||
    !/^[A-Za-z0-9_.:-]+$/.test(input.host) ||
    !nonEmpty(input.user, 128)
  )
    throw fail("PROFILE_INVALID");
  const port = input.port ?? 3306;
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw fail("PROFILE_INVALID");
  return {
    id,
    name: input.name,
    host: input.host,
    port,
    user: input.user,
    transport: transportFor(input.transport, input.host),
  };
}

async function smallFile(path: string, byteLimit: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > byteLimit)
      throw new Error("Unsupported file");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const result = await file.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset > info.size) throw new Error("File changed during read");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, offset),
    );
  } finally {
    await file.close();
  }
}

function certificates(pem: string): X509Certificate[] {
  const blocks = pem.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
  );
  if (!blocks?.length) throw fail("PROFILE_TLS_MATERIAL_INVALID");
  try {
    return blocks.map((block) => {
      const cert = new X509Certificate(block);
      const now = Date.now();
      if (
        cert.validFromDate.getTime() > now ||
        cert.validToDate.getTime() < now
      )
        throw fail("PROFILE_TLS_CERTIFICATE_EXPIRED");
      return cert;
    });
  } catch (error) {
    if (error instanceof CbrfError) throw error;
    throw fail("PROFILE_TLS_MATERIAL_INVALID");
  }
}

/** Material is loaded only for this connection; it is never part of a saved profile. */
export async function connectionFromProfile(
  profile: ConnectionProfile,
  credentials: ProfileCredentials,
): Promise<MySQLOptions> {
  if (credentials.signal?.aborted) throw fail("CANCELLED");
  const safe = readProfile(profile, profile.id);
  if (!nonEmpty(credentials.database, 64)) throw fail("PROFILE_INVALID");
  const result: MySQLOptions = {
    host: safe.host,
    port: safe.port,
    user: safe.user,
    database: credentials.database,
    ...(credentials.password === undefined
      ? {}
      : { password: credentials.password }),
  };
  if (safe.transport.mode === "local-plaintext")
    return { ...result, allowLocalPlaintext: true };
  const certs = safe.transport;
  const tls: NonNullable<MySQLOptions["tls"]> = {};
  if (certs.serverName !== undefined) tls.serverName = certs.serverName;
  try {
    if (certs.caFile) {
      tls.ca = await smallFile(certs.caFile, pemSize);
      certificates(tls.ca);
    }
    if (certs.certFile && certs.keyFile) {
      tls.cert = await smallFile(certs.certFile, pemSize);
      tls.key = await smallFile(certs.keyFile, pemSize);
      const [leaf] = certificates(tls.cert);
      if (!leaf?.checkPrivateKey(createPrivateKey(tls.key)))
        throw fail("PROFILE_TLS_PAIR_MISMATCH");
    }
  } catch (error) {
    if (credentials.signal?.aborted) throw fail("CANCELLED");
    if (error instanceof CbrfError) throw error;
    throw fail("PROFILE_TLS_MATERIAL_INVALID");
  }
  if (credentials.signal?.aborted) throw fail("CANCELLED");
  return { ...result, tls };
}

export async function testProfileConnection(
  profile: ConnectionProfile,
  credentials: ProfileCredentials,
): Promise<void> {
  const options = await connectionFromProfile(profile, credentials);
  const adapter = await MySQLAdapter.connect(options, credentials.signal);
  await adapter.close();
}

type Tester = (
  profile: ConnectionProfile,
  credentials: ProfileCredentials,
) => Promise<void>;

/** Atomically stores only the versioned profile metadata in app-private storage. */
export class ProfileStore {
  #tail: Promise<unknown> = Promise.resolve();
  private readonly path: string;

  constructor(
    path: string,
    private readonly test: Tester = testProfileConnection,
  ) {
    this.path = resolve(path);
  }

  async list(): Promise<ConnectionProfile[]> {
    try {
      const data: unknown = JSON.parse(await smallFile(this.path, storeSize));
      if (
        !object(data) ||
        !only(data, ["version", "profiles"]) ||
        data.version !== 1 ||
        !Array.isArray(data.profiles)
      )
        throw fail("PROFILE_INVALID");
      const profiles = data.profiles.map((profile: unknown) => {
        if (!object(profile) || typeof profile.id !== "string")
          throw fail("PROFILE_INVALID");
        return readProfile(profile, profile.id);
      });
      if (
        new Set(profiles.map((profile) => profile.id)).size !== profiles.length
      )
        throw fail("PROFILE_INVALID");
      return profiles;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return [];
      throw fail("PROFILE_STORE_READ_FAILED");
    }
  }

  #mutate<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work);
    this.#tail = result.catch(() => {});
    return result;
  }

  async #write(profiles: ConnectionProfile[]): Promise<void> {
    try {
      const safe = profiles.map((profile) => readProfile(profile, profile.id));
      const content =
        JSON.stringify({ version: 1, profiles: safe }, null, 2) + "\n";
      if (Buffer.byteLength(content) > storeSize)
        throw fail("PROFILE_STORE_WRITE_FAILED");
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await publishTextFile(this.path, content, true);
    } catch {
      throw fail("PROFILE_STORE_WRITE_FAILED");
    }
  }

  create(
    draft: ProfileDraft,
    credentials: ProfileCredentials,
  ): Promise<ConnectionProfile> {
    return this.#mutate(async () => {
      const profile = readProfile(draft, randomUUID());
      const current = await this.list();
      if (credentials.signal?.aborted) throw fail("CANCELLED");
      await this.test(profile, credentials);
      if (credentials.signal?.aborted) throw fail("CANCELLED");
      await this.#write([...current, profile]);
      return profile;
    });
  }

  update(
    id: string,
    draft: ProfileDraft,
    credentials: ProfileCredentials,
  ): Promise<ConnectionProfile> {
    return this.#mutate(async () => {
      const current = await this.list();
      const position = current.findIndex((profile) => profile.id === id);
      if (position === -1) throw fail("PROFILE_NOT_FOUND");
      const profile = readProfile(draft, id);
      if (credentials.signal?.aborted) throw fail("CANCELLED");
      await this.test(profile, credentials);
      if (credentials.signal?.aborted) throw fail("CANCELLED");
      current[position] = profile;
      await this.#write(current);
      return profile;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.#mutate(async () => {
      const current = await this.list();
      const after = current.filter((profile) => profile.id !== id);
      if (after.length === current.length) return false;
      await this.#write(after);
      return true;
    });
  }
}
