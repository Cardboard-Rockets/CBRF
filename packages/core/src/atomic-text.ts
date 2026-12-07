import { randomUUID } from "node:crypto";
import { link, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** Atomic one-file text publication. Does not remove a file it did not create. */
export async function publishTextFile(
  path: string,
  content: string,
  overwrite = false,
): Promise<void> {
  const target = resolve(path);
  const parent = dirname(target);
  const temp = join(parent, `.cbrf-private-${randomUUID()}.tmp`);
  let file: FileHandle | undefined;
  let owned = false;
  try {
    file = await open(temp, "wx", 0o600);
    owned = true;
    await file.writeFile(content, "utf8");
    await file.sync();
    await file.close();
    file = undefined;
    if (overwrite) await rename(temp, target);
    else await link(temp, target);
    const directory = await open(parent, "r").catch(() => undefined);
    if (directory) {
      await directory.sync().catch(() => {});
      await directory.close().catch(() => {});
    }
  } finally {
    await file?.close().catch(() => {});
    if (owned) await rm(temp, { force: true }).catch(() => {});
  }
}
