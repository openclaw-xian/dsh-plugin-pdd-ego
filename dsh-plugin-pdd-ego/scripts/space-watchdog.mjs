// space-watchdog.mjs — 父进程被强杀后清理登记过的临时 space
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const [runDir, parentPidRaw, ego, cleanup] = process.argv.slice(2);
const parentPid = Number(parentPidRaw);
const doneFile = path.join(runDir, "run.done");
const logFile = path.join(runDir, "watchdog.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => { try { fs.appendFileSync(logFile, new Date().toISOString() + " " + s + "\n"); } catch {} };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

log("watchdog start parent=" + parentPid);
for (let i = 0; i < 86400; i++) {
  if (fs.existsSync(doneFile)) { log("run done, exit"); process.exit(0); }
  if (!alive(parentPid)) break;
  await sleep(1000);
}
if (fs.existsSync(doneFile)) process.exit(0);
log("parent gone, cleanup");
await sleep(1000);

function registrations() {
  let files = [];
  try { files = fs.readdirSync(runDir).filter((x) => /^job-\d+\.space\.json$/.test(x)); } catch {}
  const spaces = [];
  for (const f of files) {
    try { const s = JSON.parse(fs.readFileSync(path.join(runDir, f), "utf8")); if (s && (s.id != null || s.name)) spaces.push(s); } catch {}
  }
  return spaces;
}
function cleanupOnce(spaces) {
  if (!spaces.length) return null;
  const req = { action: "cleanup", spaces };
  const expr = "globalThis.__PDD_CLEANUP_REQ=" + JSON.stringify(req) + ";await import('file:///" + cleanup.replace(/\\/g, "/") + "')";
  const isNode = path.resolve(ego).toLowerCase() === path.resolve(process.execPath).toLowerCase();
  const r = spawnSync(ego, isNode ? ["-e", expr] : ["nodejs", "-e", expr], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  const text = String(r.stdout || "") + "\n" + String(r.stderr || "");
  log("cleanup code=" + r.status + " out=" + String(r.stdout || "").trim() + " err=" + String(r.stderr || "").trim());
  const line = text.split(/\r?\n/).find((x) => x.startsWith("SPACE_CLEANUP="));
  try { return line ? JSON.parse(line.slice("SPACE_CLEANUP=".length)) : null; } catch { return null; }
}

let attempts = 0;
for (let i = 0; i < 4; i++) {
  const spaces = registrations();
  if (!spaces.length) break;
  const r = cleanupOnce(spaces);
  attempts++;
  const errors = !r || (Array.isArray(r.errors) && r.errors.length > 0);
  const notFound = !!(r && Array.isArray(r.skipped) && r.skipped.some((x) => x.reason === "not_found"));
  if (!errors && !notFound) break;
  if (i < 3) await sleep(1500);
}
log("watchdog exit attempts=" + attempts);
process.exit(0);
