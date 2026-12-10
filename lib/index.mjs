/**
 * dsh-plugin-pdd-ego（可分发版）
 *
 * 与旧版差异：执行层（cli-ego / pdd_flow / run_listing / tools）现在随包放在 `scripts/`，
 * ego-browser、Python、日志路径全部改为「配置 > 环境变量 > 自动探测」，不再写死用户目录或某个盘符。
 *
 * 能力：
 *   - 运行时技能注入：pdd-ego-listing（ctx.inject(['skills'])）
 *   - best-effort 工具注册：pdd_ego_*（宿主提供 @deepseek-ai/dsh-tools 时）
 *
 * 配置项（均可省略）：egoBrowser / workDir / pythonPath / logFile / timeoutMs / allowSubmit / verbose
 * 环境变量：PDD_EGO_BROWSER / PDD_WORK_DIR / PDD_PYTHON / PDD_EGO_LOG / PDD_EGO_DEBUG
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { detectEgoBrowser, listPythonCandidates, resolveLogFile, resolveWorkDir } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, '..')
const SCRIPTS_DIR = join(PKG_ROOT, 'scripts')
const SKILL_DIR = join(PKG_ROOT, 'skill')

export const name = 'pdd-ego-listing'

export function apply(ctx, config) {
  const raw = (config && typeof config === 'object') ? config : {}

  // ── 路径解析：配置 > 环境变量 > 自动探测 ──────────────────────────────────
  const configuredEgo = typeof raw.egoBrowser === 'string' && raw.egoBrowser.length > 0 ? raw.egoBrowser : undefined
  const cfg = {
    egoBrowser: detectEgoBrowser({ configured: raw.egoBrowser }),
    workDir: resolveWorkDir({ configured: raw.workDir, fallback: SCRIPTS_DIR }),
    pythonPath: typeof raw.pythonPath === 'string' && raw.pythonPath.length > 0 ? raw.pythonPath : null,
    logFile: resolveLogFile({ configured: raw.logFile }),
    timeoutMs: Number(raw.timeoutMs || 900000),
    // 提交是危险操作：只有插件配置里显式写 allowSubmit: true 才允许，模型无法自行授权
    allowSubmit: raw.allowSubmit === true,
    verbose: raw.verbose === true,
  }

  const DEBUG = () => {
    try {
      return process.env.PDD_EGO_DEBUG === '1'
    } catch (e) {
      return false
    }
  }

  const log = (message) => {
    if (!DEBUG()) return
    try {
      appendFileSync(cfg.logFile, new Date().toISOString() + ' ' + message + '\n')
    } catch (e) {}
  }

  const vlog = (message) => {
    if (cfg.verbose) log('[debug] ' + message)
  }

  vlog('config = ' + JSON.stringify(cfg))
  if (configuredEgo && !existsSync(configuredEgo)) {
    log('配置的 egoBrowser 不存在，已回退自动探测：' + configuredEgo + ' → ' + (cfg.egoBrowser || '(未找到)'))
  }

  // ── 子进程与命令 ──────────────────────────────────────────────────────────
  let execFileFn = null
  const safeRequire = () => {
    try {
      return createRequire(import.meta.url)
    } catch (e) {
      return null
    }
  }

  const getExecFile = () => {
    if (execFileFn) return execFileFn
    // 顶层不 import child_process，避免宿主沙箱在 import 阶段做替换
    const rp = safeRequire()
    if (!rp) return null
    try {
      execFileFn = rp('node:child_process').execFile
      return execFileFn
    } catch (e) {
      try {
        execFileFn = rp('child_process').execFile
        return execFileFn
      } catch (e2) {
        log('child_process unavailable: ' + e2.message)
        return null
      }
    }
  }

  const runCmd = (command, args, options) =>
    new Promise((done) => {
      const execFile = getExecFile()
      if (!execFile) return done({ ok: false, stdout: '', stderr: '', error: 'execFile unavailable' })
      execFile(
        command,
        args,
        {
          timeout: (options && options.timeoutMs) || cfg.timeoutMs,
          maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, ...((options && options.env) || {}) },
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          done({
            ok: !err,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            error: err ? String(err.message || err).slice(0, 300) : null,
          })
        },
      )
    })

  const cleanLog = (text) =>
    String(text || '')
      .split(/\r?\n/)
      .filter((line) => !/CategoryInfo|FullyQualifiedErrorId|所在位置|^ *\+ /.test(line))
      .join('\n')
      .trim()

  /**
   * 从命令输出里取结构化结果。
   *
   * 上架编排会先刷一大段日志、最后才打印结果 JSON，所以优先从末尾的 `{` 往前试，
   * 再退回「第一个 `{` 到最后一个 `}`」的旧取法。
   */
  const parseJson = (text) => {
    const end = text.lastIndexOf('}')
    if (end < 0) return null
    const starts = []
    for (let index = text.indexOf('{'); index >= 0 && index < end; index = text.indexOf('{', index + 1)) {
      starts.push(index)
    }
    for (const start of starts.slice(-8).reverse()) {
      try {
        return JSON.parse(text.slice(start, end + 1))
      } catch (e) {}
    }
    if (starts.length > 0) {
      try {
        return JSON.parse(text.slice(starts[0], end + 1))
      } catch (e) {}
    }
    return null
  }

  // ── ego-browser 调用 ──────────────────────────────────────────────────────
  const runEgo = async (init) => {
    if (!cfg.egoBrowser) {
      return {
        ok: false,
        json: null,
        text: 'ego-browser 未找到：请设置插件配置 egoBrowser、环境变量 PDD_EGO_BROWSER，或把 ego-browser 放进 PATH',
      }
    }
    const inline = {
      cmd: (init && init.cmd) || 'spaces',
      space: Number((init && init.space) || 0) || null,
      target: String((init && init.target) || ''),
      ...((init && init.extra) || {}),
    }
    // ego-browser 不继承 execFile 的自定义环境变量 → 配置内联进 -e 脚本
    const scriptUrl = cfg.workDir.replace(/\\/g, '/')
    const script = `globalThis.__PDD_CFG = ${JSON.stringify(inline)}; await import('file:///${scriptUrl}/cli-ego.mjs')`
    const env = { PDD_CMD: inline.cmd, PDD_SPACE: String((init && init.space) || ''), PDD_TARGET: inline.target }
    // ★ P1-6：run_listing 要 2~5 分钟，必须能单独改超时
    const result = await runCmd(cfg.egoBrowser, ['nodejs', '-e', script], {
      env,
      timeoutMs: (init && init.timeoutMs) || undefined,
    })
    const text = cleanLog(result.stdout) || cleanLog(result.stderr) || String(result.error || '')
    return { ok: result.ok, json: parseJson(text), text: text.slice(-4000) }
  }

  // ── Python 调用（延迟解析，避免每次调用都探测）─────────────────────────────
  let pythonResolved = false
  let pythonPath = cfg.pythonPath

  const pythonCan = async (candidate, expression) =>
    (await runCmd(candidate, ['-c', expression], { timeoutMs: 20000 })).ok

  const resolvePython = async () => {
    if (pythonResolved) return pythonPath
    pythonResolved = true
    if (pythonPath) {
      if (existsSync(pythonPath)) return pythonPath
      log('配置的 pythonPath 不存在，已回退自动探测：' + pythonPath)
      pythonPath = null
    }
    const candidates = listPythonCandidates({})
    for (const candidate of candidates) {
      if (await pythonCan(candidate, 'import openpyxl')) {
        pythonPath = candidate
        vlog('python (openpyxl) = ' + candidate)
        return pythonPath
      }
    }
    for (const candidate of candidates) {
      if (await pythonCan(candidate, 'pass')) {
        pythonPath = candidate
        log('python 可用但没有 openpyxl，read_excel 会失败：' + candidate)
        return pythonPath
      }
    }
    pythonPath = null
    log('未找到可用 Python 解释器')
    return null
  }

  /**
   * ★★ B-2（出包问题报告 2026-12-09）：**工具的 ok 必须反映脚本真实结果**
   *   原来这类工具写的是 `run: async (a) => ({ ok: true, result: await runPy(...) })`，
   *   ok 是**硬编码**的 → 脚本崩了也返回 ok:true，agent 会继续往下走，排查成本翻倍。
   *   现在统一走这个封装：ok = 脚本退出码为 0；并把 stderr/异常单独放 result.error。
   */
  const runPyTool = async (scriptName, args) => {
    const r = await runPy(scriptName, args)
    const ok = !!(r && r.ok)
    return {
      ok,
      result: r,
      // ★ 失败时把错误单独拿出来（不要让 traceback 混在 text 里当正文）
      error: ok ? null : String((r && r.text) || '脚本执行失败').slice(0, 2000),
      script: scriptName,
    }
  }

  const runPy = async (scriptName, args) => {
    const file = join(cfg.workDir, 'tools', scriptName)
    if (!existsSync(file)) return { ok: false, json: null, text: 'missing script: ' + file }
    const interpreter = await resolvePython()
    if (!interpreter) {
      return {
        ok: false,
        json: null,
        text: '未找到可用的 Python 解释器：正常应自动使用 DSH 自带 Python（~/.dsh/dsh-runtimes/*/dependencies/python）；也可设置插件配置 pythonPath、环境变量 PDD_PYTHON，或把 python 放进 PATH',
      }
    }
    const result = await runCmd(interpreter, ['-X', 'utf8', file, ...args], { timeoutMs: 300000 })
    const text = cleanLog(result.stdout || result.stderr) || String(result.error || '')
    return { ok: result.ok, json: parseJson(text), text }
  }

  // ── 工具定义 ──────────────────────────────────────────────────────────────
  /** ego 调用结果：拿不到 JSON 时把错误文本交还给模型，而不是静默返回 null。 */
  const egoJson = async (init) => {
    const result = await runEgo(init)
    return result.json ?? { ok: false, error: result.text || 'ego 调用失败且没有输出' }
  }

  // ★ P1-6：主入口实现——cmd:'run' 输出的是日志不是 JSON，需要从文本里解析结果
  /**
   * ★★ 报告 2026-12-10：**pdd_ego_run_listing 的参数被静默丢弃**
   *   schema 声明了 13 个参数，但 run() 里只手工复制了 7 个 →
   *   shot / detailMode / fullDiscount / timeoutSec / shop / ledger **全都没进 extra**，
   *   而下面又从 extra.xxx 读 → 永远 undefined。调用方传了也不报错，只是「没按你说的做」。
   *
   *   修法：**不再手工枚举**，用白名单自动透传。以后新增参数只要加进这张表就不会再漏。
   *   值 为 null 表示「同名透传」；不同名的写目标字段名。
   */
  const RUN_LISTING_ARGS = {
    configPath: 'configPath',
    space: 'spaceId',              // ★ 名字不同
    product: 'product',
    freightTemplate: 'freightTemplate',
    saveDraft: 'saveDraft',
    submitAfterPass: 'submitAfterPass',
    builtinDecisions: 'builtinDecisions',
    shot: 'shot',
    detailMode: 'detailMode',
    fullDiscount: 'fullDiscount',
    timeoutSec: 'timeoutSec',
    shop: 'shop',
    ledger: 'ledger',
    skuBatchSize: 'skuBatchSize',
    cdpFillTimeoutMs: 'cdpFillTimeoutMs',
    cdpFill: 'cdpFill',
    forceFreshTab: 'forceFreshTab',
  }

  const runListingTool = async (a) => {
    // ★★ 失败自动重跑（用户 2026-12-08：「只要失败了都重跑」）
    //   重跑传 forceFreshTab:true → run_listing 会新建 tab，避开上一轮的脏页面状态
    //   不重试「明确需要人工介入」的错误
    // ① 脚本级硬错误（重跑也是同样错）
    const NO_RETRY_RE = /freight_template_failed|category_mismatch|spec_table_failed|product_required|submit_blocked|assets?_.*missing/;
    // ② **业务门槛**（需要真实资质/批文，重跑永远过不了，白浪费一轮）
    //   实测：面膜类目缺「化妆品批准文号 / 是否为特殊用途化妆品」→ 重跑多少次都不会变
    const BIZ_GATE_RE = /批准文号|生产许可|经营许可|特殊用途|备案凭证|承诺函|资质审核|3C认证|检验报告/;
    const rawRetry = a.retryOnFail;
    const maxRetry = Math.max(0, Number(rawRetry === undefined || rawRetry === null ? 1 : rawRetry));
    const maxAttempts = 1 + maxRetry;
    const tries = [];
    let last = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const r = await runListingOnce(a, attempt);
      tries.push({
        attempt,
        ok: r.ok,
        allPass: r.allPass,
        failed: r.failed,
        firstFailItem: r.firstFailItem,
        draftId: r.draftId,
      });
      last = r;
      if (r.ok) break;
      const errTxt = String(r.failed || r.firstFailItem || '');
      if (NO_RETRY_RE.test(errTxt)) {
        log('run_listing 不重跑（需人工介入）: ' + errTxt.slice(0, 140));
        break;
      }
      // ★ 业务门槛：真实资质缺失，重跑不可能变好
      const _gateTxt = [errTxt, String(r.firstFailItem || ''), String(r.logTail || '')].join(' ');
      if (BIZ_GATE_RE.test(_gateTxt)) {
        log('run_listing 不重跑（业务门槛，需填真实资质）: ' + errTxt.slice(0, 140));
        break;
      }
      if (attempt < maxAttempts) {
        log('run_listing 第 ' + attempt + ' 次失败 → 重跑（新 tab 清状态）: ' + errTxt.slice(0, 140));
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
    return { ...last, attempts: tries.length, tries };
  };

  // 单次执行（attempt > 1 时带 forceFreshTab）
  const runListingOnce = async (a, attempt) => {
    const extra = { spaceId: Number(a.space), product: String(a.product) }
    if (a.freightTemplate) extra.freightTemplate = String(a.freightTemplate)
    if (a.saveDraft === true) extra.saveDraft = true
    if (a.submitAfterPass === true) extra.submitAfterPass = true
    if (a.allowSubmit === true) extra.allowSubmit = true
    if (a.shot === true) extra.shot = true
    if (a.detailMode) extra.detailMode = String(a.detailMode)
    if (a.fullDiscount !== undefined && a.fullDiscount !== null) extra.fullDiscount = Number(a.fullDiscount)
    if (attempt > 1) {
      extra.forceFreshTab = true;
    }

    // ★★ 单条跑自动落账：传了 shop 才启用（否则 run_listing 里会提示跳过）
    {
      let _lc = null
      if (a.ledger && typeof a.ledger === 'object') _lc = { ...a.ledger }
      else if (typeof a.ledger === 'string' && a.ledger.trim()) {
        try {
          _lc = JSON.parse(a.ledger)
        } catch (e) {
          log('ledger 不是合法 JSON，已忽略')
        }
      }
      if (_lc === null && a.shop) _lc = {}
      if (_lc) {
        if (a.shop) _lc.shop = String(a.shop)
        extra.ledger = _lc
      }
    }
    const timeoutMs = Math.max(60000, Number(a.timeoutSec || 2400) * 1000)

    const r = await runEgo({ cmd: 'run', extra, timeoutMs })
    const text = String(r.text || '')
    const grab = (rx) => {
      const m = text.match(rx)
      return m ? String(m[1] || '').trim() : ''
    }
    const allPass = /validateForm allPass = true/.test(text)
    const anyFail = /anyFail = true/.test(text)
    const failed = grab(/FAIL: ([^\n]+)/)
    const draftId = grab(/\u8349\u7a3f goods_id = (\d+)/)
    // ★ 只从「提交结果」里取 goodsId；不能用通用 goods_id= （会误拿草稿ID）
    const _submittedGoodsId = grab(/\u63d0\u4ea4\u7ed3\u679c = .*?"goodsId":\s*"?\s*(\d{8,})/) || grab(/\u63d0\u4ea4\u7ed3\u679c = .*?(\d{10,})/)
    const submitted = /\u63d0\u4ea4\u7ed3\u679c = .*success["\s:]*true/.test(text) || /\u63d0\u4ea4\u6210\u529f/.test(text)
    const rowFail = grab(/\[FAIL\] ([^\n]+)/)
    return {
      // ★★ 正确的「成功」定义：**没有抛错 且 校验全过**（或真提交成功）
      //   原来写 `!failed && (allPass || !!draftId)` → **存了草稿就算 ok**，
      //   导致「校验 allPass=false 但存了草稿」不会重跑 —— 与「失败都重跑」矛盾
      ok: !failed && (allPass || submitted),
      allPass,
      anyFail,
      submitted,
      draftId: draftId || null,
      // ★ 未提交时 goodsId = null（只有 draftId），避免把草稿ID 当成上架ID
      goodsId: (submitted ? _submittedGoodsId : null) || null,
      failed: failed || null,
      firstFailItem: rowFail || null,
      product: String(a.product),
      space: Number(a.space),
      attempt: attempt,
      logTail: text.slice(-2500),
    }
  }

  const TOOLS = [
    {
      key: 'pdd_ego_spaces',
      description: '列出 ego 浏览器的店铺工作区（space），确认哪个 spaceId 对应哪个店。',
      props: {},
      run: async () => egoJson({ cmd: 'spaces' }),
    },
    {
      key: 'pdd_ego_freight_templates',
      description: '列出某店铺发品页真实可选的运费模板（每店不同）。',
      props: {
        space: { type: 'integer', description: 'spaceId（必填）' },
        current: { type: 'boolean', description: '只回读当前值' },
      },
      required: ['space'],
      run: async (a) => egoJson({ cmd: (a && a.current) ? 'current' : 'freight', space: (a && a.space) }),
    },
    {
      key: 'pdd_ego_set_freight_template',
      description: '在发品页选中指定运费模板并回读校验（与属性下拉同一套逻辑，不新建模板）。',
      props: {
        space: { type: 'integer', description: 'spaceId（必填）' },
        target: { type: 'string', description: '模板名（必须与下拉文本完全一致）' },
      },
      required: ['space', 'target'],
      run: async (a) => egoJson({ cmd: 'freight', space: (a && a.space), target: (a && a.target) || '' }),
    },
    {
      key: 'pdd_ego_probe_shop',
      description: '只读探测某店铺当前页面状态（URL / 是否在发品页 / 有无运费模板区）。',
      props: { space: { type: 'integer', description: 'spaceId（必填）' } },
      required: ['space'],
      run: async (a) => egoJson({ cmd: 'probe', space: (a && a.space) }),
    },
    {
      key: 'pdd_ego_run_listing',
      description:
        '跑上架编排（填空 + 37 项校验）。传 shop 会在提交成功后**自动落账**。默认不存草稿、不提交；'
        + '提交需要两个开关同时为真：插件配置 allowSubmit: true 与本次参数 submitAfterPass: true。'
        + '上架前必须先问用户：店铺 / 素材包 / 运费模板 / 是否存草稿 / 是否允许提交。',
      props: {
        configPath: { type: 'string', description: '可选：run-config.json 的绝对路径，默认用插件包 scripts/run-config.json' },
        space: { type: 'integer', description: '可选：覆盖 spaceId' },
        product: { type: 'string', description: '可选：覆盖素材包 product.json 路径' },
        freightTemplate: { type: 'string', description: '可选：运费模板名；"__ASK__" 表示先列模板再停下' },
        saveDraft: { type: 'boolean', description: '可选：是否保存草稿（默认 false）' },
        submitAfterPass: { type: 'boolean', description: '可选：本次是否授权提交（仍需插件配置 allowSubmit: true）' },
        builtinDecisions: {
          // ★★ P1-6 真正根因：`type: 'object'` 被 buildParameters 直接塞给 defineTool，
          //   schema 只认 string/number/boolean/integer/array → 注册失败（仅 log）→ 调用报 unknown tool
          //   改成 string（JSON 字符串），run 里 parse
          type: 'string',
          description:
            '可选：类目自带区无法自动匹配时的决策映射，如 {"颜色分类":"颜色","厚度":"ignore"}。' +
            '不传时若遇到无法匹配的自带区，流程会停下并提示（builtin_needs_user_decision）。',
        },
        shot: { type: 'boolean', description: '可选：逐步截图（默认 false）' },
        detailMode: { type: 'string', description: '可选：详情图模式' },
        fullDiscount: {
          type: 'number',
          description: '可选：满件折扣（如 9.9）。**不传 = 关闭**（P2-14：默认开会隐式改价）',
        },
        timeoutSec: { type: 'integer', description: '可选：单条超时秒数（默认 2400 = 40 分钟；144 行 SKU 这类大表要用很久）' },
        shop: {
          type: 'string',
          description:
            '可选：中文店铺名（如「碧竹家居」）。**不传也行**——流程会从 space 的 profileName + 日志目录自动推断。' +
            '只在推断不准（新店铺、要手动对齐时）才需要传它覆盖。',
        },
        ledger: {
          type: 'string',
          description:
            '可选 JSON：覆盖落账选项，如 {"root":"D:/店铺运营日志","onDraft":true,"status":"在售"} ' +
            '（onDraft=true 才会给「仅存草稿」也记账）',
        },
      },
      // ★ 工具层超时：给足 20 分钟（run_listing 实测 78~176s，嚒长预留）
      timeoutMs: 45 * 60 * 1000,
      run: async (a) => {
        const args = a || {}
        const extra = { allowSubmit: cfg.allowSubmit === true }

        // ★★ 报告 2026-12-10：**按白名单自动透传**（不再手工枚举）
        //   原来只复制 7 个，shot/detailMode/fullDiscount/timeoutSec/shop/ledger 全被吞
        for (const [k, target] of Object.entries(RUN_LISTING_ARGS)) {
          if (args[k] === undefined || args[k] === null) continue
          extra[target] = args[k]
        }

        // ① 类型归一（避免 "字符串 true" 这种输入被当真值）
        for (const bk of ['saveDraft', 'submitAfterPass', 'shot', 'cdpFill', 'forceFreshTab']) {
          if (bk in extra) extra[bk] = extra[bk] === true || extra[bk] === 'true'
        }
        if ('fullDiscount' in extra) extra.fullDiscount = Number(extra.fullDiscount)
        if ('timeoutSec' in extra) extra.timeoutSec = Number(extra.timeoutSec)
        if ('skuBatchSize' in extra) extra.skuBatchSize = Number(extra.skuBatchSize)
        if ('cdpFillTimeoutMs' in extra) extra.cdpFillTimeoutMs = Number(extra.cdpFillTimeoutMs)

        // ② builtinDecisions 可以是 object 或 JSON 字符串
        if (extra.builtinDecisions && typeof extra.builtinDecisions === 'string') {
          try {
            extra.builtinDecisions = JSON.parse(String(extra.builtinDecisions))
          } catch (e) {
            log('builtinDecisions 不是合法 JSON，已忽略')
            delete extra.builtinDecisions
          }
        }

        // ③ ledger 同样支持 object 或 JSON 字符串（报告 2026-12-10：原来根本没进 extra）
        if (extra.ledger && typeof extra.ledger === 'string') {
          try {
            extra.ledger = JSON.parse(String(extra.ledger))
          } catch (e) {
            log('ledger 不是合法 JSON，已忽略')
            delete extra.ledger
          }
        }

        // ④ 未识别参数要告诉调用方（报告 4.3：拼错参数名不能静默）
        {
          const _known = new Set(Object.keys(RUN_LISTING_ARGS))
          const _unknown = Object.keys(args).filter((k) => !_known.has(k))
          if (_unknown.length) log('run_listing 收到未识别参数（已忽略）: ' + _unknown.join(', '))
        }
        // ★★ P1-6（问题报告 2026-12-08）：原写法两个问题
        //   1) runEgo 不传 timeoutMs → 用默认超时（run_listing 要 2~5 分钟，容易被截断）
        //   2) 只回 json + 4000 字符 text → 调用方无法知道 allPass / 草稿ID / 是否提交成功
        const _r = await runListingTool({
          space: (extra.spaceId != null ? extra.spaceId : 0),
          product: extra.product,
          freightTemplate: extra.freightTemplate,
          saveDraft: extra.saveDraft,
          submitAfterPass: extra.submitAfterPass,
          allowSubmit: cfg.allowSubmit === true,
          builtinDecisions: extra.builtinDecisions,
          shot: extra.shot,
          detailMode: extra.detailMode,
          fullDiscount: extra.fullDiscount,
          timeoutSec: extra.timeoutSec,
          // ★★ 报告 2026-12-10：下面这些原来**没传** → 落账店铺/选项、分批参数全被忽略
          shop: extra.shop,
          ledger: extra.ledger,
          skuBatchSize: extra.skuBatchSize,
          cdpFillTimeoutMs: extra.cdpFillTimeoutMs,
          cdpFill: extra.cdpFill,
          forceFreshTab: extra.forceFreshTab,
        })
        return {
          ..._r,
          configPath: extra.configPath || join(cfg.workDir, 'run-config.json'),
          submitAllowed: cfg.allowSubmit === true,
          // ★ 报告 4.4：回执带「实际生效的参数」，调用方一眼能看出进没进去
          applied: {
            space: (extra.spaceId != null ? extra.spaceId : 0),
            product: extra.product || null,
            freightTemplate: extra.freightTemplate || null,
            saveDraft: extra.saveDraft === true,
            submitAfterPass: extra.submitAfterPass === true,
            shot: extra.shot === true,
            detailMode: extra.detailMode || null,
            fullDiscount: extra.fullDiscount === undefined ? null : extra.fullDiscount,
            timeoutSec: extra.timeoutSec === undefined ? null : extra.timeoutSec,
            shop: extra.shop || null,
            ledger: extra.ledger === undefined ? null : extra.ledger,
            skuBatchSize: extra.skuBatchSize === undefined ? null : extra.skuBatchSize,
          },
        }
      },
    },
    {
      key: 'pdd_ego_build_product',
      description: 'listing.json + 素材目录 → product.json（等价 build_product.py，独立运行）。',
      props: {
        listing: { type: 'string' },
        assets: { type: 'string' },
        out: { type: 'string' },
      },
      required: ['listing', 'assets', 'out'],
      run: async (a) =>
        runPyTool('build_product.py', ['--listing', String(a.listing), '--assets', String(a.assets), '--out', String(a.out)]),
    },
    {
      key: 'pdd_ego_xlsx_to_product',
      description:
        '素材包一键生成 product.json：读 <素材包>/商品信息.xlsx，产出 <out>/listing.json 与 <out>/product.json。'
        + '属性默认直接取自 Excel 的产品属性列（不需要参考包）；attrsFrom 仅用于按同名键覆盖个别字段。',
      props: {
        assets: { type: 'string', description: '素材包根目录（含 商品信息.xlsx）' },
        out: { type: 'string', description: '可选：输出目录，默认 <assets>/work' },
        attrsFrom: { type: 'string', description: '可选：参考 product.json 路径，按同名键覆盖 Excel 取到的 attributes' },
        title: { type: 'string', description: '可选：覆盖标题' },
        brand: { type: 'string', description: '可选：覆盖品牌' },
        ref: { type: 'number', description: '可选：覆盖参考价' },
      },
      required: ['assets'],
      run: async (a) => {
        const assets = String(a.assets)
        const out = a.out ? String(a.out) : join(assets, 'work')
        const args = ['--assets', assets, '--out', out]
        if (a.attrsFrom) args.push('--attrs-from', String(a.attrsFrom))
        if (a.title) args.push('--title', String(a.title))
        if (a.brand) args.push('--brand', String(a.brand))
        if (a.ref !== undefined && a.ref !== null) args.push('--ref', String(a.ref))
        const result = await runPy('xlsx_to_product.py', args)
        const product = join(out, 'product.json')
        return {
          ok: result.ok && existsSync(product),
          product,
          exists: existsSync(product),
          text: result.text,
        }
      },
    },
    {
      key: 'pdd_ego_read_excel',
      description: '解析店透视/素材包 Excel → 结构化 SKU JSON（等价 read_excel.py）。',
      props: { path: { type: 'string' } },
      required: ['path'],
      run: async (a) => runPyTool('read_excel.py', [String(a.path)]),
    },
    {
      key: 'pdd_ego_env',
      description:
        '自检运行前提：ego 浏览器、Python（含 openpyxl）、当前可连的店铺 space。'
        + '缺少任何一项都会直接列出来并说明要装什么 —— 上架前先跑它，把结果告诉用户。',
      props: {},
      run: async () => {
        const interpreter = await resolvePython().catch(() => null)
        const pythonHasOpenpyxl = interpreter ? await pythonCan(interpreter, 'import openpyxl') : false
        const spaceResult = cfg.egoBrowser ? await runEgo({ cmd: 'spaces' }) : null
        const missing = []
        if (!cfg.egoBrowser) missing.push('ego-browser')
        if (!interpreter) missing.push('python')
        else if (!pythonHasOpenpyxl) missing.push('openpyxl')
        return {
          ok: missing.length === 0,
          egoBrowser: cfg.egoBrowser || null,
          pythonPath: interpreter,
          pythonHasOpenpyxl,
          workDir: cfg.workDir,
          spaces: spaceResult && spaceResult.json && Array.isArray(spaceResult.json.spaces)
            ? spaceResult.json.spaces.map((space) => ({ id: space.id, name: space.name, profileName: space.profileName }))
            : null,
          missing,
          requirement: [
            'ego-browser：需在本机安装（默认探测 ~/.local/share/ego/active_version_dir 与 PATH），也可在插件配置里填 egoBrowser 或设 PDD_EGO_BROWSER。',
            'Python 3 + openpyxl：**默认直接用 DSH 自带那份**（~/.dsh/dsh-runtimes/*/dependencies/python，已带 openpyxl），用户不需要另装；也可在插件配置里填 pythonPath 或设 PDD_PYTHON 覆盖。',
            '拼多多商家后台：需用户自行在 ego 浏览器里登录目标店铺（本插件不代登录、不碰账号密码）。',
          ],
          hint: missing.length === 0
            ? '前提齐全，可以按技能里的流程跑上架（默认不存草稿、不提交）。'
            : '先告诉用户缺哪一项、要装什么、装完后重启应用再试；不要猜路径，也不要硬跑上架。',
        }
      },
    },
    {
      key: 'pdd_ego_category_profile',
      description:
        '类目侦察（只读）：进到指定类目的发布页，抓该类目全部上架资料 —— 属性名/控件/是否必填/下拉可选值、'
        + '规格类型可选值、图片与视频要求原文、catId 和类目路径，输出 category-profile.json。'
        + '不会填任何商品，也不提交。用于「还没素材包、先看这个类目要填什么」。',
      props: {
        space: { type: 'number', description: 'spaceId（必填，先用 pdd_ego_spaces 查）' },
        cat: { type: 'string', description: '类目完整路径，如「居家布艺 > 地毯 > 酒店地毯/商用地毯/户外地毯/办公地毯」' },
        keyword: { type: 'string', description: '类目搜索关键词（默认取叶子名）' },
        withOptions: { type: 'boolean', description: '是否逐个点开下拉抓可选值（约 1~2 分钟，默认 true）' },
        out: { type: 'string', description: '输出目录（默认 <用户目录>/ego-pdd/category-profiles）' },
        // ★★ B-3（出包问题报告 2026-12-09）：两个图参数原来没暴露，
        //   而 scrape_profile 强制要求一张临时主图 → 按工具调用必失败。
        //   现在两个参数都可选；**都不传时用内置占位图**（scripts/assets/probe-placeholder.png）。
        img: { type: 'string', description: '可选：临时主图的绝对路径（只用于让页面能过主图校验）；不传则用内置占位图' },
        imgDir: { type: 'string', description: '可选：临时主图所在目录（取第一张）；与 img 二选一' },
      },
      required: ['space', 'cat'],
      run: async (a) => {
        if (!cfg.egoBrowser) return { ok: false, error: 'ego-browser 未找到' }
        const inline = JSON.stringify({
          spaceId: Number(a.space),
          cat: String(a.cat),
          keyword: String(a.keyword || ''),
          withOptions: a.withOptions !== false,
          out: String(a.out || ''),
          ...(a.img ? { img: String(a.img) } : {}),
          ...(a.imgDir ? { imgDir: String(a.imgDir) } : {}),
        })
        const scriptUrl = cfg.workDir.replace(/\\/g, '/')
        const script = `globalThis.__PROFILE=${inline}; await import('file:///${scriptUrl}/scrape_profile.mjs')`
        const r = await runCmd(cfg.egoBrowser, ['nodejs', '-e', script], { timeoutMs: 1500000 })
        const text = cleanLog(r.stdout) || cleanLog(r.stderr) || String(r.error || '')
        const m = text.match(/\[侦察\] 结果 = (.+)/)
        // ★★ D（回归报告 2026-12-04，修正）：路径必须从 **text 的正则结果**取，
        //   不能读 `r.profilePath` —— runCmd 只返回 {ok, stdout, stderr}，没有 profilePath/log 字段！
        //   （旧版本之所以能拿到，是因为宿主进程内存里跑的是更早的实现）
        const profilePath = m ? m[1].trim() : null
        let _profOk = true
        let _profReason = null
        try {
          if (profilePath && existsSync(profilePath)) {
            const _p = JSON.parse(readFileSync(profilePath, 'utf8'))
            // ★ 4.4（跨类目报告 2026-12-04）：不只 `ok===false`，**只要不是 true 就算失败**
            //   （失败时写的 profile 可能没有 ok 字段 → 之前会被当成成功，导致 ok:true + profileNotOk 不一致）
            if (_p && _p.ok !== true) {
              _profOk = false
              _profReason = _p.reason || _p.reconError || 'profile_not_ok'
            }
          }
        } catch (e) {}
        return {
          ok: (r && r.ok) !== false && _profOk,
          profilePath,
          // DSH 工具结果必须是「无损 JSON」：undefined 会让整个返回被判 invalid output → 用 null
          profileNotOk: _profOk ? null : _profReason,
          log: text.slice(-2000),
          result: r,
        };
      },
    },
    {
      key: 'pdd_ego_build_pack',
      description:
        '用类目侦察结果生成素材包骨架：4 个 sheet 的商品信息.xlsx（填写说明 / 素材包设置 / 拼多多 / 选项_pdd）'
        + ' + 五个图片目录（商品轮播图 / 商品详情 / 预览图 / 白底图 / 商品视频）。'
        + '交用户填标题·价格·属性·丢图后，走 xlsx_to_product + run_listing 上架。',
      props: {
        profile: { type: 'string', description: 'category-profile.json 的绝对路径' },
        outDir: { type: 'string', description: '素材包输出目录（不存在会自动建）' },
        shop: { type: 'string', description: '店铺名（写进表格表头）' },
        spu: { type: 'string', description: '商品号（写进表格表头）' },
      },
      required: ['profile', 'outDir'],
      run: async (a) =>
        runPyTool('make_pack.py', [String(a.profile), String(a.outDir), String(a.shop || ''), String(a.spu || '')]),
    },
  ]

  // ── 技能注册 ──────────────────────────────────────────────────────────────
  /** 技能正文前部的自检清单：缺什么就直接写在模型能看到的地方。 */
  const prerequisiteBlock = () => {
    const lines = ['## 运行前提（插件加载时自检）', '']
    lines.push(cfg.egoBrowser
      ? `- ego 浏览器：✅ \`${cfg.egoBrowser}\``
      : '- ego 浏览器：❌ **未找到** —— 请在本机安装 ego-browser（默认探测 `~/.local/share/ego/active_version_dir` 与 PATH），或在插件配置填 `egoBrowser` / 设环境变量 `PDD_EGO_BROWSER`。')
    lines.push(cfg.pythonPath
      ? `- Python（需 openpyxl）：✅ \`${cfg.pythonPath}\``
      : '- Python（需 openpyxl）：⚠️ 未配置，插件会自动探测本机解释器并在首次调用时验证 `openpyxl` —— 若都没有，请安装 Python 3 后执行 `pip install openpyxl`，或配置 `pythonPath` / 设 `PDD_PYTHON`。')
    lines.push('- 拼多多商家后台：需用户自行在 ego 浏览器里登录目标店铺；本插件不代登录、不碰账号密码。')
    lines.push('')
    lines.push('**以上任一项缺失时：先明确告诉用户缺什么、要装什么，然后停下；不要猜路径，也不要硬跑上架。** 需要一次性核对全部前提就调用 `pdd_ego_env`。')
    lines.push('')
    return lines.join('\n')
  }

  const skillEntry = () => {
    const file = join(SKILL_DIR, 'SKILL.md')
    const body = existsSync(file) ? readFileSync(file, 'utf8') : '# pdd-ego-listing\n'
    // 前提清单放在 frontmatter 之后，避免把 YAML 头挤到正文中间。
    let merged = prerequisiteBlock() + body
    if (body.startsWith('---')) {
      const closing = body.indexOf('\n---', 3)
      if (closing >= 0) {
        const afterFrontmatter = body.indexOf('\n', closing + 1)
        const head = body.slice(0, afterFrontmatter + 1)
        const rest = body.slice(afterFrontmatter + 1)
        merged = head + '\n' + prerequisiteBlock() + rest
      }
    }
    return {
      name: 'pdd-ego-listing',
      description:
        '拼多多多店铺上架（ego 版）。读素材包 product.json，经 ego-browser 打开商家后台发品页，依次填主图/标题/类目/详情图/品牌/属性/规格/SKU/预览图/参考价/运费模板，最后跑 37 项 validateForm；只填空与校验，绝不提交。运行前提：ego 浏览器、带 openpyxl 的 Python 3、已登录的拼多多商家后台。',
      content: merged,
      source: 'bundled',
      resourceBase: { kind: 'directory', path: SKILL_DIR },
    }
  }

  const buildParameters = (props, required) => {
    const out = {}
    for (const [key, value] of Object.entries(props || {})) {
      const item = { type: (value && value.type) || 'string' }
      if (value && value.description) item.description = value.description
      if (Array.isArray(required) && required.includes(key)) item.required = true
      out[key] = item
    }
    return out
  }

  const disposers = []

  const doSkill = (scope) => {
    try {
      const skills = scope && typeof scope.get === 'function' ? scope.get('skills') : scope && scope.skills
      if (!skills || typeof skills.register !== 'function') {
        log('skills service unavailable')
        return
      }
      disposers.push(skills.register(skillEntry()))
      log('skill registered: pdd-ego-listing')
    } catch (e) {
      log('skill register failed: ' + (e && e.message))
    }
  }

  const doTools = (scope) => {
    try {
      const tools = scope && typeof scope.get === 'function' ? scope.get('tools') : scope && scope.tools
      if (!tools || typeof tools.register !== 'function') {
        log('tools service unavailable')
        return
      }
      const rp = safeRequire()
      let defineTool = null
      if (rp) {
        try {
          const module = rp('@deepseek-ai/dsh-tools')
          defineTool = module && (module.defineTool || (module.default && module.default.defineTool))
        } catch (e) {
          vlog('dsh-tools not resolvable: ' + e.message)
        }
      }
      if (typeof defineTool !== 'function') {
        log('defineTool unavailable -> tools skipped')
        return
      }
      for (const definition of TOOLS) {
        try {
          disposers.push(tools.register(defineTool({
            name: definition.key,
            description: definition.description,
            parameters: buildParameters(definition.props, definition.required),
            output: {
              schema: { type: 'object', additionalProperties: true, properties: {} },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1).slice(0, 6000) }],
            },
            // ★ P1-6：run_listing 要 2~5 分钟，不能用插件默认超时
            timeoutMs: definition.timeoutMs || cfg.timeoutMs,
            execute: async (args) => definition.run(args || {}),
          })))
          log('tool registered: ' + definition.key)
        } catch (e) {
          log('tool register failed: ' + definition.key + ' — ' + (e && e.message))
        }
      }
    } catch (e) {
      log('tools register failed: ' + (e && e.message))
    }
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], (scope) => doSkill(scope))
      ctx.inject(['tools'], (scope) => doTools(scope))
      log('ctx.inject queued for skills+tools')
    } catch (e) {
      log('inject failed: ' + (e && e.message))
    }
  } else {
    doSkill(ctx)
    doTools(ctx)
    log('no ctx.inject -> registered directly')
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      if (typeof dispose === 'function') {
        try {
          dispose()
        } catch (e) {}
      }
    }
  }
}

export default { name, apply }
