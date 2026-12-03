import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createLock } from "./lock-utils.mjs";

const CFG_PATH = process.argv[2];
if (!CFG_PATH) { console.error("用法: node run-concurrent.mjs <config.json>"); process.exit(2); }
const CFG = JSON.parse(await fs.readFile(CFG_PATH, "utf8"));
const SELF = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(SELF, "cli-ego.mjs").replace(/\\/g, "/");
const EGO = String(CFG.ego || process.env.PDD_EGO_BROWSER || path.join(os.homedir(), ".local", "share", "ego", "active_version_dir", "ego-browser.exe")).replace(/\\/g, "/");
const CLEANUP = path.join(SELF, "space-cleanup.mjs");
const WATCHDOG = path.join(SELF, "space-watchdog.mjs");
const ROOT = String(CFG.root || process.env.PDD_EGO_LISTING_ROOT || path.join(process.cwd(), "ego-listing-output")).replace(/\\/g, "/").replace(/\/$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const key = (s) => { let h = 0; for (const c of String(s || "")) h = (h * 31 + c.codePointAt(0)) >>> 0; return h.toString(36); };
const jobs = (CFG.jobs || []).map((j, i) => ({ ...j, idx: i })).filter((j) => j.shop && j.profile && j.product);
const limit = Math.max(1, Number(CFG.concurrency || jobs.length || 1));
if (!jobs.length) { console.error("jobs_missing: 需要 shop/profile/product"); process.exit(3); }
const dir = path.join(ROOT, "_runs", "concurrent-" + stamp + "-" + process.pid); await fs.mkdir(dir, { recursive: true });
const watchdog = spawn(process.execPath, [WATCHDOG, dir, String(process.pid), EGO, CLEANUP], { detached: true, stdio: "ignore", windowsHide: true });
watchdog.unref();
const profileSeq = new Map();

const children = new Set();
function runSpaceCleanup(req) {
  return new Promise((resolve) => {
    const expr = "globalThis.__PDD_CLEANUP_REQ=" + JSON.stringify(req) + ";await import('file:///" + CLEANUP.replace(/\\/g, "/") + "')";
    const child = spawn(EGO, ["nodejs", "-e", expr], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("exit", (code) => {
      const line = (out + "\n" + err).split(/\r?\n/).find((x) => x.startsWith("SPACE_CLEANUP="));
      let parsed = null; try { parsed = line ? JSON.parse(line.slice("SPACE_CLEANUP=".length)) : null; } catch {}
      resolve({ ok: code === 0, code, result: parsed, stdout: out, stderr: err });
    });
    child.on("error", (e) => resolve({ ok: false, error: String(e && e.message || e) }));
  });
}
async function registeredSpaces() {
  let files = [];
  try { files = (await fs.readdir(dir)).filter((x) => /^job-\d+\.space\.json$/.test(x)); } catch {}
  const spaces = [];
  for (const f of files) {
    try { const s = JSON.parse(await fs.readFile(path.join(dir, f), "utf8")); if (s && (s.id != null || s.name)) spaces.push(s); } catch {}
  }
  return spaces;
}
function killTree(child) {
  if (!child || child.exitCode != null) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else child.kill("SIGKILL");
  } catch {}
}
let stopping = false;
async function cleanupAndExit(code) {
  if (stopping) return;
  stopping = true;
  console.log("CONCURRENT_STOPPING=" + code);
  for (const child of children) killTree(child);
  await sleep(800);
  const spaces = await registeredSpaces();
  if (spaces.length) {
    const r = await runSpaceCleanup({ action: "cleanup", spaces });
    console.log("CONCURRENT_CLEANUP=" + JSON.stringify(r.result || { error: r.error || r.stderr }));
  }
  await fs.writeFile(path.join(dir, "run.done"), "stopped\n", "utf8").catch(() => {});
  process.exit(code);
}
process.on("SIGINT", () => { cleanupAndExit(130); });
process.on("SIGTERM", () => { cleanupAndExit(143); });
const sweep = await runSpaceCleanup({ action: "sweep", prefix: "pdd-ego-listing-", minAgeMs: Number(CFG.staleSpaceMinAgeMs || Math.max(15 * 60 * 1000, Number(CFG.jobTimeoutSec || 0) * 2000)), exclude: [] });
if (sweep.result) console.log("CONCURRENT_SWEEP=" + JSON.stringify({ cleaned: sweep.result.cleaned, errors: sweep.result.errors }));


async function lockDir(name, fn) {
  const lock = path.join(os.tmpdir(), name);
  const deadline = Date.now() + 180000;
  for (;;) { try { await fs.mkdir(lock); break; } catch (e) { if (e.code !== "EEXIST") throw e; if (Date.now() > deadline) throw new Error("lock_timeout:" + name); await sleep(400); } }
  try { return await fn(); } finally { await fs.rm(lock, { recursive: true, force: true }).catch(() => {}); }
}

function runEgo(inline, timeoutMs = 900000) {
  return new Promise((resolve) => {
    const script = `globalThis.__PDD_CFG = ${JSON.stringify(inline)}; await import('file:///${CLI}')`;
    const child = spawn(EGO, ["nodejs", "-e", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "", timedOut = false;
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => { timedOut = true; try { if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); else child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });
}

function parseJson(text) {
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  const starts = [];
  for (let i = text.indexOf("{"); i >= 0 && i < end; i = text.indexOf("{", i + 1)) starts.push(i);
  for (const start of starts.slice(-8).reverse()) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch {}
  }
  return null;
}

async function createSpace(job) {
  if (job.spaceId) return { spaceId: Number(job.spaceId), created: false, name: null };
  const name = "pdd-ego-listing-" + key(job.profile) + "-" + job.idx + "-" + Date.now().toString(36);
  return await lockDir("pdd-ego-listing-space-lock-" + key(job.profile), async () => {
    const r = await runEgo({ cmd: "space-create", profile: job.profile, name }, 120000);
    const j = parseJson(r.stdout) || parseJson(r.stderr);
    if (!j || !j.ok || !j.spaceId) throw new Error("space_create_failed:" + String(r.stdout || r.stderr).slice(-300));
    return { spaceId: Number(j.spaceId), created: true, name };
  });
}

async function cleanSpace(spaceId) {
  if (!spaceId) return;
  const r = await runEgo({ cmd: "space-clean", space: Number(spaceId) }, 120000);
  const j = parseJson(r.stdout) || parseJson(r.stderr);
  return !!(j && j.ok);
}

function parseListingResult(text) {
  const out = parseJson(text);
  const allPass = /validateForm allPass = true/.test(text);
  const failed = /\[上架\] FAIL:/.test(text) || !!(out && (out.ok === false || out.error));
  const submitted = /提交结果 =/.test(text) && !/提交结果 = .*success.*false/.test(text);
  return { validateAllPass: allPass, failed, submitted, cliError: out && out.error ? String(out.error) : null };
}

const withProductLock = createLock("pdd-ego-listing-product-lock", "product_lock_timeout", key);

async function runJob(job) {
  const n = profileSeq.get(job.profile) || 0; profileSeq.set(job.profile, n + 1);
  const delay = n * Number(CFG.staggerMs || 2000); if (delay) await sleep(delay);
  return await withProductLock(job.product, () => runJobUnlocked(job));
}

async function runJobUnlocked(job) {
  const t0 = Date.now();
  let spaceId = job.spaceId ? Number(job.spaceId) : null;
  let created = false;
  const logPath = path.join(dir, "job-" + job.idx + ".log");
  try {
    if (!spaceId) { const s = await createSpace(job); spaceId = s.spaceId; created = s.created; if (created) await fs.writeFile(path.join(dir, "job-" + job.idx + ".space.json"), JSON.stringify({ id: spaceId, name: s.name, profile: job.profile, jobId: job.idx, createdAt: Date.now() }, null, 1), "utf8"); }
    const inline = {
      cmd: "run",
      spaceId,
      product: String(job.product),
      freightTemplate: job.freightTemplate || "",
      saveDraft: job.saveDraft === true,
      submitAfterPass: false,
      allowSubmit: false,
      shot: job.shot === true,
    };
    const r = await runEgo(inline, Number(CFG.jobTimeoutSec || 900) * 1000);
    const text = String(r.stdout || "") + String(r.stderr || "");
    await fs.writeFile(logPath, text, "utf8").catch(() => {});
    const parsed = parseListingResult(text);
    const status = r.timedOut || parsed.failed ? "failed" : (parsed.validateAllPass ? "done" : "unknown");
    return {
      jobId: job.idx, shop: job.shop, profile: job.profile, product: job.product, spaceId,
      status, created: false, deleted: false, adId: null,
      validateAllPass: parsed.validateAllPass, submitted: false,
      error: r.timedOut ? "job_timeout" : (parsed.failed ? (parsed.cliError || "listing_failed") : (status === "unknown" ? "validate_result_not_found" : null)),
      logPath, wallSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
    };
  } catch (e) {
    return { jobId: job.idx, shop: job.shop, profile: job.profile, product: job.product, spaceId, status: "failed", created: false, deleted: false, adId: null, validateAllPass: false, submitted: false, error: String(e.message || e), logPath, wallSec: Number(((Date.now() - t0) / 1000).toFixed(1)) };
  } finally {
    if (created && job.keepSpace !== true) await cleanSpace(spaceId).catch(() => {});
  }
}

const results = new Array(jobs.length); let next = 0;
async function worker() { while (true) { const i = next++; if (i >= jobs.length) return; results[i] = await runJob(jobs[i]); console.log("CONCURRENT_ITEM=" + JSON.stringify(results[i])); } }
await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, () => worker()));
const ok = results.every((r) => r.status === "done");
const final = { batchId: "concurrent-" + stamp + "-" + process.pid, concurrency: limit, ok, results, succeeded: results.filter((r) => r.status === "done"), failed: results.filter((r) => r.status !== "done") };
await fs.writeFile(path.join(dir, "concurrent-report.json"), JSON.stringify(final, null, 1), "utf8");
console.log("CONCURRENT_REPORT=" + path.join(dir, "concurrent-report.json"));
console.log("CONCURRENT_RESULT_JSON=" + JSON.stringify(final));
await fs.writeFile(path.join(dir, "run.done"), "completed\n", "utf8").catch(() => {});
process.exit(ok ? 0 : (results.some((r) => ["needs", "needs_user_input", "needs_user_action", "needs_user_decision"].includes(r.status)) ? 4 : 5));
