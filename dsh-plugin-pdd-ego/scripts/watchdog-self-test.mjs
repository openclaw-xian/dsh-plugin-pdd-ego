import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = path.dirname(fileURLToPath(import.meta.url));
const WATCHDOG = path.join(SELF, "space-watchdog.mjs");
const PREFIX = "pdd-ego-listing-";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runCase(withDoneFile) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pdd-watchdog-selftest-"));
  const space = { id: 987654, name: PREFIX + "selftest-0-x", profile: "selftest", jobId: 0, createdAt: Date.now() };
  await fs.writeFile(path.join(dir, "job-0.space.json"), JSON.stringify(space, null, 1), "utf8");
  const requestPath = path.join(dir, "cleanup-request.json");
  const fakeCleanup = path.join(dir, "fake-cleanup.mjs");
  await fs.writeFile(fakeCleanup, [
    'import fs from "node:fs";',
    'const req = globalThis.__PDD_CLEANUP_REQ || {};',
    'fs.writeFileSync(' + JSON.stringify(requestPath) + ', JSON.stringify(req), "utf8");',
    'console.log("SPACE_CLEANUP=" + JSON.stringify({ action: "cleanup", matched: req.spaces || [], cleaned: req.spaces || [], skipped: [], errors: [] }));',
  ].join("\n"), "utf8");
  if (withDoneFile) await fs.writeFile(path.join(dir, "run.done"), "completed\n", "utf8");

  const fakeEgo = process.execPath;

  const parent = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore", windowsHide: true });
  const wd = spawn(process.execPath, [WATCHDOG, dir, String(parent.pid), fakeEgo, fakeCleanup], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "", err = "";
  wd.stdout.on("data", (d) => { out += d; });
  wd.stderr.on("data", (d) => { err += d; });

  if (withDoneFile) await sleep(2500);
  else { await sleep(800); try { parent.kill(); } catch {} }

  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { wd.kill(); } catch {} resolve(); }, 15000);
    wd.on("exit", () => { clearTimeout(timer); resolve(); });
  });
  try { parent.kill(); } catch {}

  let request = null; try { request = JSON.parse(await fs.readFile(requestPath, "utf8")); } catch {}
  let log = ""; try { log = await fs.readFile(path.join(dir, "watchdog.log"), "utf8"); } catch {}
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});

  if (withDoneFile) {
    return { case: "run_done", ok: !request && /run done, exit/.test(log), request, log: log.trim(), stdout: out.trim(), stderr: err.trim() };
  }
  const got = request && Array.isArray(request.spaces) && request.spaces.some((x) => String(x.id) === String(space.id) && String(x.name) === space.name);
  return { case: "parent_killed", ok: !!got && /parent gone, cleanup/.test(log) && /attempts=1/.test(log), request, log: log.trim(), stdout: out.trim(), stderr: err.trim() };
}

const cases = [await runCase(false), await runCase(true)];
const ok = cases.every((x) => x.ok);
console.log(JSON.stringify({ ok, cases }, null, 1));
process.exit(ok ? 0 : 1);
