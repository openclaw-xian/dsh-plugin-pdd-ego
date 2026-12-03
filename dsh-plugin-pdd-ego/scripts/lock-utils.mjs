import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lockOwnerDead(owner) {
  if (!owner || owner.host !== os.hostname() || !Number.isInteger(owner.pid) || owner.pid <= 0) return null;
  try { process.kill(owner.pid, 0); return false; } catch (e) { return !(e && e.code === "EPERM"); }
}

export function createLock(prefix, timeoutCode = "goods_lock_timeout", keyFn = (v) => String(v).replace(/[^\w.-]/g, "_")) {
  return async function withLock(key, fn) {
    if (!key) return fn();
    const lock = path.join(os.tmpdir(), prefix + "-" + keyFn(key));
    const ownerFile = path.join(lock, "owner.json");
    const deadline = Date.now() + 180000;
    for (;;) {
      try {
        await fs.mkdir(lock);
        await fs.writeFile(ownerFile, JSON.stringify({ pid: process.pid, host: os.hostname(), time: new Date().toISOString() }), "utf8");
        break;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        let owner = null; try { owner = JSON.parse(await fs.readFile(ownerFile, "utf8")); } catch {}
        let st = null; try { st = await fs.stat(lock); } catch {}
        const ownerPid = !!(owner && owner.host === os.hostname() && Number.isInteger(owner.pid) && owner.pid > 0);
        const expired = st && !ownerPid && Date.now() - st.mtimeMs > (owner ? 30 * 60 * 1000 : 60 * 1000);
        if (lockOwnerDead(owner) === true || expired) { await fs.rm(lock, { recursive: true, force: true }).catch(() => {}); continue; }
        if (Date.now() > deadline) throw new Error(timeoutCode + ":" + key);
        await sleep(500);
      }
    }
    try { return await fn(); } finally { await fs.rm(lock, { recursive: true, force: true }).catch(() => {}); }
  };
}

export async function selfTestLock(prefix, timeoutCode = "goods_lock_timeout") {
  const key = "__selftest__-" + process.pid;
  const lock = path.join(os.tmpdir(), prefix + "-" + key);
  await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
  await fs.mkdir(lock, { recursive: true });
  await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 999999, host: os.hostname(), time: new Date().toISOString() }), "utf8");
  const t0 = Date.now();
  let acquired = false;
  const withLock = createLock(prefix, timeoutCode);
  await withLock(key, async () => { acquired = true; });
  const ms = Date.now() - t0;
  let released = false; try { await fs.stat(lock); } catch { released = true; }
  await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
  return { ok: acquired && released && ms < 5000, acquired, released, ms };
}
