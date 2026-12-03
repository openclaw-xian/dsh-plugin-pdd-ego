// space-cleanup.mjs — 在 ego 环境内清理临时 space
const req = globalThis.__PDD_CLEANUP_REQ || JSON.parse(process.env.PDD_SPACE_CLEANUP || "{}");
const rows = await listTaskSpaces();
const result = { action: req.action || "cleanup", matched: [], cleaned: [], skipped: [], errors: [] };

function isAgent(row) { return String(row && row.ownership) === "agent"; }

if (req.action === "list") {
  result.spaces = rows;
  console.log("SPACE_CLEANUP=" + JSON.stringify(result));
  process.exit(0);
}


if (req.action === "self-test") {
  const ps = await profiles();
  const p = req.profile ? ps.find((x) => String(x.name || "") === String(req.profile)) : ps[0];
  if (!p) {
    result.skipped.push({ reason: "no_profile" });
    result.ok = false;
    console.log("SPACE_CLEANUP=" + JSON.stringify(result));
    process.exit(3);
  }
  const name = String(req.prefix || "pdd-selftest").replace(/-$/, "") + "-selftest-" + Date.now().toString(36);
  let t = null;
  try {
    t = await taskSpace(name, { profileId: p.id });
    const found = (await listTaskSpaces()).some((r) => String(r.id) === String(t.id));
    await t.finish({ keep: [] });
    const gone = !(await listTaskSpaces()).some((r) => String(r.id) === String(t.id));
    result.space = { id: t.id, name, profile: p.name, found, gone };
    result.ok = found && gone;
  } catch (e) {
    result.errors.push({ error: String(e && e.message || e) });
    result.ok = false;
  }
  console.log("SPACE_CLEANUP=" + JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

let targets = [];
if (req.action === "sweep") {
  const prefix = String(req.prefix || "pdd-marketing-");
  const exclude = new Set((req.exclude || []).map(String));
  const minAgeMs = Math.max(0, Number(req.minAgeMs || 0));
  const now = Date.now();
  const re = new RegExp("^" + prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[a-z0-9]+-\\d+-([a-z0-9]+)$");
  targets = rows.filter((row) => {
    const m = re.exec(String(row.name || ""));
    if (!m || !isAgent(row) || exclude.has(String(row.name))) return false;
    const ts = parseInt(m[1], 36);
    return Number.isFinite(ts) && now - ts >= minAgeMs;
  });
} else {
  const wanted = Array.isArray(req.spaces) ? req.spaces : [];
  for (const item of wanted) {
    const id = item.id != null ? String(item.id) : "";
    const name = String(item.name || "");
    const row = rows.find((r) => (id && String(r.id) === id) || (name && String(r.name) === name));
    if (row) targets.push(row); else result.skipped.push({ id, name, reason: "not_found" });
  }
}

const seen = new Set();
for (const row of targets) {
  const id = String(row.id);
  if (seen.has(id)) continue;
  seen.add(id);
  if (!isAgent(row)) { result.skipped.push({ id: row.id, name: row.name, reason: "not_agent:" + row.ownership }); continue; }
  result.matched.push({ id: row.id, name: row.name, profileName: row.profileName });
  try { const t = await taskSpace(row.id); await t.finish({ keep: [] }); result.cleaned.push({ id: row.id, name: row.name }); }
  catch (e) { result.errors.push({ id: row.id, name: row.name, error: String(e && e.message || e) }); }
}

console.log("SPACE_CLEANUP=" + JSON.stringify(result));
process.exit(result.errors.length ? 1 : 0);
