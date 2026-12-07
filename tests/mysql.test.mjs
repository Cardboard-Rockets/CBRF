import { describe, expect, it, vi } from "vitest";
import mysql from "mysql2";
import {
  connectionOptions,
  supportedMySQL,
  quoteIdentifier,
  MySQLAdapter,
} from "../packages/core/dist/index.js";
describe("safe MySQL connection policy", () => {
  it.each([
    "8.0.46",
    "8.0.46-log",
    "8.4.13",
    "8.4.13.1",
    "9.0.0",
    "9.0.1",
    "9.1.0",
    "9.2.0",
    "9.3.0",
    "9.4.0",
    "9.5.0",
    "9.6.0-commercial",
    "9.7.4.1",
  ])("accepts %s", (v) => expect(supportedMySQL(v)).toBe(true));
  it.each([
    "5.7.44",
    "8.1.1",
    "10.0.0",
    "26.7.0",
    "9.5",
    "9.5.0.bad",
    "9.5.0-MariaDB",
    "9.5.0-Percona",
    "10.11.0-MariaDB",
    "8.0.32-TiDB",
    "8.4evil",
  ])("rejects %s", (v) => expect(supportedMySQL(v)).toBe(false));
  it("defaults remote and local connections to verified TLS", () => {
    for (const host of ["example.invalid", "127.0.0.1"]) {
      const c = connectionOptions({ host, user: "test", database: "db" });
      expect(c.ssl.rejectUnauthorized).toBe(true);
      expect(c.multipleStatements).toBe(false);
      expect(c.database).toBeUndefined();
      expect(c.debug).toBe(false);
    }
  });
  it("plaintext requires explicit local opt-in", () => {
    expect(
      connectionOptions({
        host: "localhost",
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      }).ssl,
    ).toBeUndefined();
    expect(() =>
      connectionOptions({
        host: "example.invalid",
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      }),
    ).toThrow();
  });
  it("never silently drops TLS parameters for plaintext", () =>
    expect(() =>
      connectionOptions({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
        tls: { ca: "certificate" },
      }),
    ).toThrow());
  it("an empty socket path never allows remote plaintext", () => {
    expect(() =>
      connectionOptions({
        host: "example.invalid",
        socketPath: "",
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      }),
    ).toThrow();
  });
  it("cancels a pending metadata query and releases its socket", async () => {
    const stream = { destroy: vi.fn() };
    const connection = {
      stream,
      destroy: vi.fn(),
      connect: (callback) => Promise.resolve().then(() => callback()),
      promise: () => ({ execute }),
    };
    const execute = vi
      .fn()
      .mockResolvedValueOnce([
        [
          {
            version: "8.4.13",
            lowerCaseTableNames: 0,
            sqlMode: "",
            charset: "utf8mb4",
            collation: "utf8mb4_0900_ai_ci",
          },
        ],
      ])
      .mockResolvedValueOnce([[{ SCHEMA_NAME: "db" }]])
      .mockImplementation(() => new Promise(() => {}));
    const mock = vi
      .spyOn(mysql, "createConnection")
      .mockReturnValue(connection);
    try {
      const adapter = await MySQLAdapter.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      const controller = new AbortController();
      const pending = adapter.table("table", controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        diagnostic: { code: "CANCELLED" },
      });
      expect(stream.destroy).toHaveBeenCalledOnce();
      await expect(adapter.table("table")).rejects.toMatchObject({
        diagnostic: { code: "MYSQL_CONNECTION_ERROR" },
      });
      await adapter.close();
    } finally {
      mock.mockRestore();
    }
  });
  it("quotes identifiers independently of parameter values", () => {
    expect(quoteIdentifier("a`; DROP TABLE users; --")).toBe(
      "`a``; DROP TABLE users; --`",
    );
    expect(() => quoteIdentifier("a\0b")).toThrow();
    expect(() => quoteIdentifier("")).toThrow();
  });
  it("cancels before opening a connection", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      MySQLAdapter.connect(
        { host: "example.invalid", user: "test", database: "db" },
        controller.signal,
      ),
    ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
  });
});
