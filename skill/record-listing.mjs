// 上架后落账：node record-listing.mjs --shop <店铺> --goods-id <新商品ID> --goods-name "<商品名>" [--status 审核中|在售|审核驳回|已下架|仓库中]
//   [--reason "<驳回原因>"] [--evidence <报告>] [--root <店铺运营日志>] [--run-id <runId>] [--dry-run]
//
// ★★ 落账缺口报告 2026-12-08（3-2）：
//   原状态枚举只有「审核中 / 在售」→ 平台驳回（如「商品分类错误」）无法用官方脚本落账。
//   现在：支持 5 个状态；**驳回写成独立事件**（action=review-reject / skill=pdd-platform / result=failed），
//   不并入上架成功的 event。
import { resolveLedgerRoot, readState, recordResult } from "./product-ledger.mjs";

// ★ 既支持 CLI（--shop ...），也支持**编程调用**：globalThis.__LEDGER_ARGS = {shop, "goods-id": ...}
//   （run-concurrent 自动落账用的就是这个入口）
const args = {};
if (globalThis.__LEDGER_ARGS && typeof globalThis.__LEDGER_ARGS === "object") {
  Object.assign(args, globalThis.__LEDGER_ARGS);
}
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) {
    const k = a.slice(2);
    const v = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : true;
    args[k] = v;
  }
}
const VALID_STATUS = ["审核中", "在售", "审核驳回", "已下架", "仓库中"];

if (args.help || !args.shop || !args["goods-id"]) {
  console.log(
    '用法: node record-listing.mjs --shop <店铺> --goods-id <新商品ID> --goods-name "<商品名>" ' +
      "[--status " + VALID_STATUS.join("|") + "] [--reason "<驳回原因>"] [--evidence <报告>] [--root <店铺运营日志>] [--run-id <runId>] [--dry-run]",
  );
  process.exit(args.help ? 0 : 2);
}

const root = String(args.root || process.env.PDD_LEDGER_ROOT || resolveLedgerRoot({})).replace(/\\/g, "/");
const shop = String(args.shop);
const goodsId = String(args["goods-id"]);
const goodsName = String(args["goods-name"] || "");
const status = String(args.status || "审核中");
const reason = String(args.reason || "");
if (!VALID_STATUS.includes(status)) {
  console.error("status 只能是 " + VALID_STATUS.join(" / ") + "，当前: " + status);
  process.exit(2);
}

const state = await readState(root, shop, goodsId);
const isReject = status === "审核驳回";
const isRelist = state.lifecycleStatus === "已下架" && !isReject;

// ★ 驳回 = 平台侧事件（单独 skill / action / result=failed）
const skill = isReject ? "pdd-platform" : "pdd-ego-listing";
const action = isReject ? "review-reject" : isRelist ? "relist" : "listing-new";
const target = isReject ? "平台审核驳回" : isRelist ? "重新上架" : "新链接上架";
const before = isReject
  ? state.lifecycleStatus && state.lifecycleStatus !== "未知"
    ? state.lifecycleStatus
    : "审核中"
  : isRelist
    ? "已下架"
    : "未上架";
const result = isReject ? "failed" : "success";
const runId = String(args["run-id"] || ("listing-" + new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)));

const preview = { ok: true, root, shop, goodsId, goodsName, skill, action, target, before, status, result, runId, reason: reason || null, dryRun: args["dry-run"] === true };
if (args["dry-run"] === true) {
  console.log(JSON.stringify(preview, null, 1));
  process.exit(0);
}

const rec = await recordResult({
  root,
  skill,
  shop,
  goodsId,
  goodsName,
  action,
  targetId: goodsId,
  target,
  before,
  after: { lifecycleStatus: status, verified: true },
  result,
  runId,
  evidence: String(args.evidence || (reason ? "驳回原因: " + reason : "")),
});
console.log(JSON.stringify({ ...preview, recordId: rec.event && rec.event.eventId, duplicate: !!rec.duplicate, state: rec.state }, null, 1));
