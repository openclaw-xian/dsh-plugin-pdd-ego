# 并发异常恢复

## 并发单位

```text
profile = 店铺登录身份
space   = 并发单位
page    = space 内的操作页
```

一个 job 独占一个 `space + page`；同 profile 可并发，但每个 job 用独立 space；同 goodsId/素材包加锁。

## 临时 space 登记

每个 job 启动前写：

```text
_runs/<batch>/job-N.space.json
```

内容：

```json
{
  "id": 123,
  "name": "pdd-ego-listing-<profileHash>-<jobIndex>-<timestamp36>",
  "profile": "<profile>",
  "jobId": 0,
  "createdAt": 1790000000000
}
```

`id` 可能先为 `null`，worker 创建 space 后回写真实 id。清理时 id 或 name 任一可用。

## watchdog

`space-watchdog.mjs` 由 runner 以 detached 方式启动：

```text
监控父进程 PID
→ 父进程正常完成：看到 run.done，直接退出
→ 父进程被强杀：读取 job-N.space.json
→ 调用 space-cleanup.mjs 清理登记过的 space
→ 首次成功即退出；space 尚未创建或清理报错时最多重试 4 次
```

`run.done` 在正常完成或 SIGINT/SIGTERM 清理后写入。

## 启动扫僵尸

runner 启动时调用：

```text
space-cleanup.mjs action=sweep
```

只匹配：

```text
pdd-ego-listing-<profileHash>-<jobIndex>-<timestamp36>
ownership=agent
超过 15 分钟（staleSpaceMinAgeMs 可调）
```

不会清理用户固定 space 或 `agentDelegatedToUser`。

## 锁恢复

### 商品主档锁

```text
<ledgerRoot>/商品/<店铺>/<商品ID>/.lock
```

锁内记录 `pid/host/time`：

- 持有进程已死 → 下一次加锁立即回收
- 持有进程还活着 → 继续阻塞
- 无 owner 的旧锁 → 60 秒后视为残留
- 有 owner 但超过 30 分钟 → 视为残留

### runner 商品/素材锁

```text
<tmp>/pdd-ego-listing-goods-lock-<goodsId>/owner.json
<tmp>/pdd-ego-listing-product-lock-<hash>/owner.json
```

规则同上；强杀后下一次同商品任务不再等 180 秒。

## 管理命令

```bash
node space.mjs list
node space.mjs clean <spaceId|spaceName>
node space.mjs sweep [minAgeMin]
```

只清理 `ownership=agent` 的 space。

## 验证口径

强杀测试至少检查：

```text
1. job-N.space.json 有登记
2. watchdog.log 出现 parent gone, cleanup
3. 清理结果 matched/cleaned 包含该 space
4. space list 不再出现该临时 space
5. 同商品立即重跑不出现 goods_lock_timeout
```

## 自测

```bash
node scripts/cleanup-self-test.mjs [profile]
```

不打开商品页，只验证：

```text
1. 死 PID 锁立即回收
2. 临时 space 创建成功
3. 临时 space 删除成功
4. 输出 ok:true
```

## 超时

```text
CFG.jobTimeoutSec 生效
超时 → taskkill /T 杀进程树 → 清理登记 space → 结果 failed
```

同机且持有 PID 活着的锁不会按 TTL 或年龄过期。

## watchdog 自测

```bash
node scripts/watchdog-self-test.mjs
```

验证两种场景：

```text
parent_killed → 读取登记表 → 发出 cleanup 请求 → attempts=1
run_done      → 直接退出 → 不发 cleanup 请求
```
