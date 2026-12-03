import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { selfTestLock } from "./lock-utils.mjs";

const SELF = path.dirname(fileURLToPath(import.meta.url));
const PREFIX = "pdd-ego-listing-product-lock";
const profile = process.argv[2] || "";
const lock = await selfTestLock(PREFIX);
const spaceRun = spawnSync(process.execPath, [path.join(SELF, "space.mjs"), "self-test", profile], { encoding: "utf8", windowsHide: true });
let space = null;
try { space = JSON.parse(String(spaceRun.stdout || "").trim()); } catch {}
const ok = !!(lock.ok && spaceRun.status === 0 && space && space.ok);
console.log(JSON.stringify({
  ok,
  lock,
  space: space || { code: spaceRun.status, stdout: String(spaceRun.stdout || "").trim(), stderr: String(spaceRun.stderr || "").trim() }
}, null, 1));
process.exit(ok ? 0 : 1);
