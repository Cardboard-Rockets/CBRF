import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";
import {
  connectionFromProfile,
  ProfileStore,
} from "../packages/core/dist/profiles.js";

const draft = {
  name: "Профиль",
  host: "db.example.invalid",
  user: "fixture-user",
};
const credentials = {
  database: "fixture_db",
  password: "fixture-ephemeral-password",
};

it("verifies before creating or replacing a profile, and never saves credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-profile-store-"));
  const file = join(dir, "profiles.json");
  const calls = [];
  let reject = false;
  const store = new ProfileStore(file, async (profile, auth) => {
    calls.push(profile.name);
    expect(auth.password).toBe(credentials.password);
    if (reject) throw new Error("fixture rejection");
  });
  try {
    expect(await store.list()).toEqual([]);
    const profile = await store.create(draft, credentials);
    expect(profile.port).toBe(3306);
    expect(profile.transport).toEqual({ mode: "tls" });
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(credentials.password);
    expect(text).not.toContain(credentials.database);
    reject = true;
    await expect(
      store.update(
        profile.id,
        { ...draft, name: "Не записывать" },
        credentials,
      ),
    ).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(text);
    reject = false;
    await store.update(
      profile.id,
      { ...draft, name: "Новое имя", port: 3307 },
      credentials,
    );
    expect((await store.list())[0]).toMatchObject({
      name: "Новое имя",
      port: 3307,
    });
    expect(calls).toEqual(["Профиль", "Не записывать", "Новое имя"]);
    await expect(
      store.create({ ...draft, password: "must-not-serialize" }, credentials),
    ).rejects.toMatchObject({
      diagnostic: { code: "PROFILE_INVALID" },
    });
    expect(await store.remove(profile.id)).toBe(true);
    expect(await store.list()).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("defaults to verified TLS, forbids remote plaintext and rejects an expired certificate", async () => {
  const profile = {
    id: randomUUID(),
    ...draft,
    port: 3306,
    transport: { mode: "tls" },
  };
  const remote = await connectionFromProfile(profile, credentials);
  expect(remote.tls).toEqual({});
  expect(remote.allowLocalPlaintext).toBeUndefined();
  await expect(
    connectionFromProfile(
      { ...profile, transport: { mode: "local-plaintext" } },
      credentials,
    ),
  ).rejects.toMatchObject({ diagnostic: { code: "PROFILE_TLS_REQUIRED" } });
  const explicitLocal = await connectionFromProfile(
    { ...profile, host: "127.0.0.1", transport: { mode: "local-plaintext" } },
    credentials,
  );
  expect(explicitLocal.allowLocalPlaintext).toBe(true);
  await expect(
    connectionFromProfile(
      {
        ...profile,
        transport: {
          mode: "tls",
          caFile: fileURLToPath(
            new URL(
              "./fixtures/expired-profile-cert.public.txt",
              import.meta.url,
            ),
          ),
        },
      },
      credentials,
    ),
  ).rejects.toMatchObject({
    diagnostic: { code: "PROFILE_TLS_CERTIFICATE_EXPIRED" },
  });
});
