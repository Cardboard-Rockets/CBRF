import { exportScope, importPolicy } from "../src/v2-flow.mjs";
import { describe, expect, it, vi } from "vitest";

const tr = (message) => message;
const select =
  (...values) =>
  async (title, items) => {
    const id = values.shift();
    return items.find((item) => item.id === id);
  };
const inventory = () => ({
  listTables: vi.fn(async () => ["one"]),
  listSqlObjects: vi.fn(async () => [
    { kind: "view", name: "same" },
    { kind: "procedure", name: "same" },
    { kind: "function", name: "delimiter: in name" },
  ]),
  close: vi.fn(async () => {}),
});

describe("VS Code CBRF controls", () => {
  it.each([
    ["1.0", "both"],
    ["2.0", "data"],
  ])("does not list SQL objects for %s / %s", async (version, mode) => {
    const view = inventory();
    expect(
      await exportScope({
        version,
        mode,
        choose: select("selected"),
        pickMany: async () => ["one"],
        inventory: async () => view,
        tr,
      }),
    ).toEqual({ tables: ["one"] });
    expect(view.listSqlObjects).not.toHaveBeenCalled();
    expect(view.close).toHaveBeenCalledOnce();
  });

  it("uses explicit structured selections, even with no base tables selected", async () => {
    const view = inventory();
    const pickMany = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([1, 2]);
    expect(
      await exportScope({
        version: "2.0",
        mode: "structure",
        choose: select("selected"),
        pickMany,
        inventory: async () => view,
        tr,
      }),
    ).toEqual({
      tables: [],
      objects: [
        { kind: "procedure", name: "same" },
        { kind: "function", name: "delimiter: in name" },
      ],
    });
    expect(pickMany).toHaveBeenLastCalledWith(
      "Choose SQL objects",
      ["view: same", "procedure: same", "function: delimiter: in name"],
      true,
    );
    expect(view.close).toHaveBeenCalledOnce();
  });

  it("lets the server handle whole-database selection without a duplicate inventory", async () => {
    const open = vi.fn();
    expect(
      await exportScope({
        version: "2.0",
        mode: "both",
        choose: select("all"),
        pickMany: vi.fn(),
        inventory: open,
        tr,
      }),
    ).toEqual({});
    expect(open).not.toHaveBeenCalled();
  });

  it("closes the inventory if table selection is cancelled", async () => {
    const view = inventory();
    expect(
      await exportScope({
        version: "2.0",
        mode: "both",
        choose: select("selected"),
        pickMany: async () => undefined,
        inventory: async () => view,
        tr,
      }),
    ).toBeUndefined();
    expect(view.listSqlObjects).not.toHaveBeenCalled();
    expect(view.close).toHaveBeenCalledOnce();
  });

  it("leaves safe defaults intact unless both advanced choices are explicit", async () => {
    expect(await importPolicy({ choose: select("strict"), tr })).toEqual({});
    expect(
      await importPolicy({ choose: select("advanced", "current-user"), tr }),
    ).toBeUndefined();
    expect(
      await importPolicy({
        choose: select("advanced", "preserve", "block"),
        tr,
      }),
    ).toEqual({ definer: "preserve", allowExistingTriggers: false });
    expect(
      await importPolicy({
        choose: select("advanced", "current-user", "allow"),
        tr,
      }),
    ).toEqual({ definer: "current-user", allowExistingTriggers: true });
  });
});
