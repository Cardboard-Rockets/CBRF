import { spawnSync } from "node:child_process";
import { platform, exit, stderr } from "node:process";
import { fileURLToPath, URL } from "node:url";

const python = platform === "win32" ? "python" : "python3";
const source = fileURLToPath(new URL("./test_bridge.py", import.meta.url));
const result = spawnSync(python, [source], { stdio: "inherit", shell: false });
if (result.error) stderr.write(String(result.error) + "\n");
exit(result.status ?? 1);
