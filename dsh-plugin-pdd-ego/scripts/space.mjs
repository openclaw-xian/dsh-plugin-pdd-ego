import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = path.dirname(fileURLToPath(import.meta.url));
const CLEANUP = path.join(SELF, "space-cleanup.mjs").replace(/\\/g, "/");
const EGO = String(process.env.PDD_EGO_BROWSER || path.join(os.homedir(), ".local", "share", "ego", "active_version_dir", "ego-browser.exe")).replace(/\\/g, "/");
const PREFIX = "pdd-ego-listing-";
const cmd = String(process.argv[2] || "list").toLowerCase();
let req;
if (cmd === "list") req = { action: "list" };
else if (cmd === "clean") {
  const targets = process.argv.slice(3).filter(Boolean);
  if (!targets.length) { console.error("用法: node space.mjs clean <spaceId|spaceName> [...]"); process.exit(2); }
  req = { action: "cleanup", spaces: targets.map((x) => /^\d+$/.test(x) ? { id: Number(x) } : { name: x }) };
} else if (cmd === "self-test") {
  req = { action: "self-test", prefix: PREFIX, profile: process.argv[3] || "" };
} else if (cmd === "sweep") {
  const minAgeMin = Number(process.argv[3] || 15);
  req = { action: "sweep", prefix: PREFIX, minAgeMs: Math.max(0, minAgeMin) * 60000 };
} else {
  console.error("用法: node space.mjs list | clean <spaceId|spaceName> [...] | sweep [minAgeMin] | self-test [profile]");
  process.exit(2);
}

const expr = "globalThis.__PDD_CLEANUP_REQ=" + JSON.stringify(req) + ";await import('file:///" + CLEANUP + "')";
const child = spawn(EGO, ["nodejs", "-e", expr], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let out = "", err = "";
child.stdout.on("data", (d) => { out += d; });
child.stderr.on("data", (d) => { err += d; });
child.on("exit", (code) => {
  const line = (out + "\n" + err).split(/\r?\n/).find((x) => x.startsWith("SPACE_CLEANUP="));
  let parsed = null; try { parsed = line ? JSON.parse(line.slice("SPACE_CLEANUP=".length)) : null; } catch {}
  if (parsed) console.log(JSON.stringify(cmd === "list" ? parsed.spaces : parsed, null, 1));
  else console.log(String(out || err).trim());
  process.exit(code || (parsed ? 0 : 1));
});
