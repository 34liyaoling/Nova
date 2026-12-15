#!/usr/bin/env node
/**
 * 工具契约一致性检查。
 *
 * <p>工具清单的唯一事实源是 src/shared/toolContract.json。本脚本把「契约」与四处
 * 真实实现位置对齐，任何漂移都打印出来：</p>
 *
 * <ul>
 *   <li>前端能执行什么：utils/constants.ts 的 CLIENT_TOOLS + services/tools.ts 的 switch 分支；</li>
 *   <li>前端怎么展示：ToolCallCard 的标签表、NovaIcons 的图标表、DANGEROUS_TOOLS、LOCAL_TOOLS；</li>
 *   <li>后端允许什么：db/migration 里的 agent_system.tool_definitions 与能力分级常量。</li>
 * </ul>
 *
 * <p>用法：node scripts/check-tool-contract.mjs [--strict]。
 * 默认只报告不改退出码（便于存量问题逐步清理）；--strict 时有阻塞项即退出 1，供 CI 使用。</p>
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ts = require('typescript')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(ROOT, '..')
const STRICT = process.argv.includes('--strict')

const CONTRACT_FILE = path.join(ROOT, 'src/shared/toolContract.json')
const CONSTANTS_FILE = path.join(ROOT, 'src/renderer/src/utils/constants.ts')
const TOOLS_FILE = path.join(ROOT, 'src/renderer/src/services/tools.ts')
const ADMISSION_FILE = path.join(ROOT, 'src/renderer/src/services/toolAdmission.ts')
const CARD_FILE = path.join(ROOT, 'src/renderer/src/components/tools/ToolCallCard.tsx')
const APPROVAL_FILE = path.join(ROOT, 'src/renderer/src/components/tools/ApprovalCard.tsx')
const ICONS_FILE = path.join(ROOT, 'src/renderer/src/components/icons/NovaIcons.tsx')
const BACKEND_MIGRATIONS = path.join(REPO_ROOT, 'llm_Server/src/main/resources/db/migration')
const BACKEND_REGISTRY = path.join(
  REPO_ROOT,
  'llm_Server/src/main/java/com/example/llm_server/service/SubAgentToolRegistry.java'
)
const BACKEND_APPROVAL = path.join(
  REPO_ROOT,
  'llm_Server/src/main/java/com/example/llm_server/service/ApprovalPolicyService.java'
)
const BACKEND_CONCURRENCY = path.join(
  REPO_ROOT,
  'llm_Server/src/main/java/com/example/llm_server/service/ToolConcurrencyPolicy.java'
)
const BACKEND_DISPATCHER = path.join(
  REPO_ROOT,
  'llm_Server/src/main/java/com/example/llm_server/service/ServerToolDispatcher.java'
)

const blockers = []
const notices = []
const derived = []

function fail(title, detail) {
  blockers.push({ title, detail })
}
function note(title, detail) {
  notices.push({ title, detail })
}

function readSource(file) {
  if (!fs.existsSync(file)) {
    fail('缺文件', file)
    return null
  }
  return fs.readFileSync(file, 'utf8')
}

function parseTs(file) {
  const src = readSource(file)
  if (src === null) return null
  return ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
}

/** 找到指定名字的变量声明。 */
function findVar(sf, name) {
  let hit = null
  const visit = (node) => {
    if (hit) return
    if (ts.isVariableDeclaration(node) && node.name.getText() === name) hit = node
    else ts.forEachChild(node, visit)
  }
  visit(sf)
  return hit
}

/** 字符串数组字面量 → 值列表。 */
function stringArray(node) {
  if (!node || !ts.isArrayLiteralExpression(node)) return []
  return node.elements.filter(ts.isStringLiteral).map((e) => e.text)
}

/** 对象字面量的键名列表（含字符串键与标识符键）。 */
function objectKeys(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return []
  return node.properties
    .map((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null))
    .filter(Boolean)
}

/** 对象字面量的键值对（仅取字符串值）。 */
function objectStringPairs(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return []
  return node.properties
    .filter(
      (p) =>
        p.name &&
        ts.isPropertyAssignment(p) &&
        ts.isStringLiteral(p.initializer)
    )
    .map((p) => [p.name.text, p.initializer.text])
}

/** switch (expr) 里所有 case 的字符串字面量。 */
function switchCases(sf, exprText) {
  const out = []
  const visit = (node) => {
    if (ts.isSwitchStatement(node) && node.expression.getText() === exprText) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
          out.push(clause.expression.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/** 去掉 SQL 注释，避免把注释里的示例工具名当真实定义。 */
function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*--.*$/gm, '')
}

/**
 * 后端「认这个名字」的两个来源，必须分开处理：
 * - 历史白名单配置：迁移里的工具 JSON 定义（含 JSON_OBJECT('name','x') 写法）。
 *   注意白名单自 2026-12-02 起不再参与工具下发，这里只为「契约有没有漏登记某个
 *   后端仍在引用的名字」兜底；
 * - 能力分级：SubAgentToolRegistry 的写/执行/联网三个常量，以及审批的免疫工具常量。
 *
 * 注意不能扫 ApprovalPolicyService 里所有的 Set.of —— 那里还有一张**危险命令黑名单**
 * （rm / shutdown / format…），它们是命令不是工具，混进来会制造大量假阳性。
 */
const JAVA_TOOL_SETS = [
  [BACKEND_REGISTRY, ['SUB_AGENT_WRITE_TOOLS', 'SUB_AGENT_EXEC_TOOLS', 'SUB_AGENT_NETWORK_TOOLS']],
  [BACKEND_APPROVAL, ['RULE_IMMUNE_TOOLS']]
]

function collectJavaToolSet(src, varName) {
  const re = new RegExp(
    `Set<String>\\s+${varName}\\s*=\\s*Set\\.of\\(([\\s\\S]*?)\\);`
  )
  const m = src.match(re)
  if (!m) return []
  return [...m[1].matchAll(/"([A-Za-z0-9_]+)"/g)].map((x) => x[1])
}

function collectBackendNames() {
  const names = new Set()
  if (fs.existsSync(BACKEND_MIGRATIONS)) {
    for (const f of fs.readdirSync(BACKEND_MIGRATIONS)) {
      if (!f.endsWith('.sql')) continue
      const sql = stripSqlComments(fs.readFileSync(path.join(BACKEND_MIGRATIONS, f), 'utf8'))
      for (const m of sql.matchAll(/"name"\s*:\s*"([A-Za-z0-9_]+)"/g)) names.add(m[1])
      for (const m of sql.matchAll(/JSON_OBJECT\(\s*'name'\s*,\s*'([A-Za-z0-9_]+)'\s*\)/g)) {
        names.add(m[1])
      }
    }
  }
  for (const [file, vars] of JAVA_TOOL_SETS) {
    const src = readSource(file)
    if (!src) continue
    for (const v of vars) for (const n of collectJavaToolSet(src, v)) names.add(n)
  }
  // 服务端内置工具以常量形式声明（public static final String READ_TOOL_RESULT_TOOL = "read_tool_result"）。
  const dispatcher = readSource(BACKEND_DISPATCHER)
  if (dispatcher) {
    for (const m of dispatcher.matchAll(
      /static\s+final\s+String\s+[A-Z0-9_]+\s*=\s*"([A-Za-z0-9_]+)"/g
    )) {
      names.add(m[1])
    }
  }
  return [...names].filter((n) => !n.startsWith('mcp_'))
}

function diff(expected, actual) {
  const a = new Set(actual)
  const b = new Set(expected)
  return {
    missing: expected.filter((x) => !a.has(x)),
    extra: actual.filter((x) => !b.has(x))
  }
}

// ── 读取契约 ─────────────────────────────────────────────────────────────
const contract = JSON.parse(fs.readFileSync(CONTRACT_FILE, 'utf8'))
const allTools = contract.tools
const aliases = contract.aliases?.names ?? []
const clientExecutable = allTools.filter((t) => t.owner === 'client' && t.executable).map((t) => t.name)
const clientDeclared = allTools.filter((t) => t.owner === 'client').map((t) => t.name)
const contractNames = new Set([...allTools.map((t) => t.name), ...aliases])
const labelsByName = Object.fromEntries(allTools.map((t) => [t.name, t.label]))

// 并发声明：每个工具必须显式声明 parallel / exclusive（默认并行是调度口径，但契约不允许留空）
const missingConcurrency = allTools
  .filter((t) => t.concurrency !== 'parallel' && t.concurrency !== 'exclusive')
  .map((t) => t.name)
if (missingConcurrency.length) {
  fail(
    '工具契约缺合法并发声明（toolContract.json concurrency）',
    `以下工具未声明 parallel / exclusive: ${missingConcurrency.join(', ')}`
  )
}
const contractExclusive = allTools.filter((t) => t.concurrency === 'exclusive').map((t) => t.name)

// ── 前端实现 ────────────────────────────────────────────────────────────
const constantsSf = parseTs(CONSTANTS_FILE)
const toolsSf = parseTs(TOOLS_FILE)
const admissionSf = parseTs(ADMISSION_FILE)
const cardSf = parseTs(CARD_FILE)
const approvalSf = parseTs(APPROVAL_FILE)
const iconsSf = parseTs(ICONS_FILE)

let declared = []
if (constantsSf) {
  const decl = findVar(constantsSf, 'CLIENT_TOOLS')
  if (!decl) fail('解析失败', 'constants.ts 未找到 CLIENT_TOOLS')
  else {
    for (const el of decl.initializer.elements ?? []) {
      if (!ts.isObjectLiteralExpression(el)) continue
      const fn = el.properties.find((p) => p.name?.getText() === 'function')
      if (!fn || !ts.isObjectLiteralExpression(fn.initializer)) continue
      const nameProp = fn.initializer.properties.find((p) => p.name?.getText() === 'name')
      if (nameProp && ts.isStringLiteral(nameProp.initializer)) declared.push(nameProp.initializer.text)
    }
  }
}

const executed = toolsSf ? switchCases(toolsSf, 'toolName') : []

/**
 * 读取一个「字符串数组或 Set」常量。
 * 返回 undefined = 变量不存在；null = 存在但不是字面量（已改为从契约派生）。
 * 派生之后这里无需再比对，跳过即可，避免把「已收敛」误报成「缺失」。
 */
function optionalNameSet(sf, varName) {
  const decl = sf ? findVar(sf, varName) : null
  if (!decl) return undefined
  const init = decl.initializer
  if (ts.isArrayLiteralExpression(init)) return stringArray(init)
  if (ts.isNewExpression(init)) {
    const arg = init.arguments?.[0]
    return arg && ts.isArrayLiteralExpression(arg) ? stringArray(arg) : null
  }
  return null
}

/** 对象字面量的键；变量不存在或已改为派生表达式时返回 null（表示跳过比对）。 */
function optionalObjectKeys(sf, varName) {
  const decl = sf ? findVar(sf, varName) : null
  if (!decl) return null
  return ts.isObjectLiteralExpression(decl.initializer) ? objectKeys(decl.initializer) : null
}

const localPool = optionalNameSet(admissionSf, 'LOCAL_TOOLS')
const dangerous = optionalNameSet(constantsSf, 'DANGEROUS_TOOLS')
const cardLabels = optionalObjectKeys(cardSf, 'TOOL_LABEL_MAP')
const approvalLabels = optionalObjectKeys(approvalSf, 'TOOL_ACTION_MAP')
const iconKeys = optionalObjectKeys(iconsSf, 'TOOL_ACTION_ICON')

// ── 比对 ────────────────────────────────────────────────────────────────
const d1 = diff(clientExecutable, declared)
if (d1.missing.length || d1.extra.length) {
  fail(
    `CLIENT_TOOLS 与契约不一致（${path.relative(ROOT, CONSTANTS_FILE)}）`,
    [
      d1.missing.length ? `契约声明可执行但未声明 schema: ${d1.missing.join(', ')}` : '',
      d1.extra.length ? `已声明 schema 但契约未登记: ${d1.extra.join(', ')}` : ''
    ]
      .filter(Boolean)
      .join('\n  ')
  )
}

const d2 = diff(clientExecutable, executed)
if (d2.missing.length || d2.extra.length) {
  fail(
    `executeTool 分支与契约不一致（${path.relative(ROOT, TOOLS_FILE)}）`,
    [
      d2.missing.length ? `有 schema 但没有执行分支: ${d2.missing.join(', ')}` : '',
      d2.extra.length ? `有执行分支但契约未登记: ${d2.extra.join(', ')}` : ''
    ]
      .filter(Boolean)
      .join('\n  ')
  )
}

// 资源池：契约 pool=local 的工具必须出现在 LOCAL_TOOLS，否则会误占 process 名额。
if (localPool === null || localPool === undefined) {
  derived.push('资源池（toolAdmission.ts）')
} else {
  const d3 = diff(
    allTools.filter((t) => t.owner === 'client' && t.executable && t.pool === 'local').map((t) => t.name),
    localPool
  )
  if (d3.missing.length || d3.extra.length) {
    note(
      '资源池分类与契约不一致（toolAdmission.ts）',
      [
        d3.missing.length ? `契约要求 local 但落在 process 池: ${d3.missing.join(', ')}` : '',
        d3.extra.length ? `LOCAL_TOOLS 多出未登记项: ${d3.extra.join(', ')}` : ''
      ]
        .filter(Boolean)
        .join('\n  ')
    )
  }
}

// 危险标记：契约 risk=high 的工具应出现在 DANGEROUS_TOOLS（仅影响视觉）。
if (dangerous === null || dangerous === undefined) {
  derived.push('危险标记（constants.ts）')
} else {
  const d4 = diff(
    allTools.filter((t) => t.owner === 'client' && t.executable && t.risk === 'high').map((t) => t.name),
    dangerous
  )
  if (d4.missing.length || d4.extra.length) {
    note(
      '危险标记与契约不一致（constants.ts DANGEROUS_TOOLS）',
      [
        d4.missing.length ? `契约标高风险但未列入: ${d4.missing.join(', ')}` : '',
        d4.extra.length ? `列入但契约未标高风险: ${d4.extra.join(', ')}` : ''
      ]
        .filter(Boolean)
        .join('\n  ')
    )
  }
}

// UI 映射：执行链路上会真实出现的工具才要求有中文名与图标。
// 未实现（executable=false）的名字不会出现在模型调用里，缺映射走通用兜底即可。
const uiExpected = allTools
  .filter((t) => (t.owner === 'client' && t.executable) || t.name === 'web_search')
  .map((t) => t.name)
for (const [file, keys] of [
  ['ToolCallCard TOOL_LABEL_MAP', cardLabels],
  ['ApprovalCard TOOL_ACTION_MAP', approvalLabels],
  ['NovaIcons TOOL_ACTION_ICON', iconKeys]
]) {
  if (!keys) {
    derived.push(file)
    continue
  }
  const d = diff(uiExpected, keys)
  if (d.missing.length || d.extra.length) {
    note(
      `UI 映射缺失/多余（${file}）`,
      [
        d.missing.length ? `缺: ${d.missing.join(', ')}` : '',
        d.extra.length ? `多出（可能是已下线工具）: ${d.extra.join(', ')}` : ''
      ]
        .filter(Boolean)
        .join('\n  ')
    )
  }
}

// 文案一致性：同一工具在两处显示不同中文名，用户会以为是两个功能。
const labelDrift = []
for (const [file, node] of [
  ['ToolCallCard', cardSf ? findVar(cardSf, 'TOOL_LABEL_MAP')?.initializer : null],
  ['ApprovalCard', approvalSf ? findVar(approvalSf, 'TOOL_ACTION_MAP')?.initializer : null]
]) {
  for (const [name, label] of objectStringPairs(node)) {
    const expected = labelsByName[name]
    if (expected && label !== expected) {
      labelDrift.push(`${name}：契约「${expected}」，${file}「${label}」`)
    }
  }
}
if (labelDrift.length) note('中文名不一致', labelDrift.join('\n  '))

// 后端：迁移与能力分级里出现过的工具名，必须在契约登记过。
const backendNames = collectBackendNames()
const d5 = diff([...contractNames], backendNames)
if (d5.extra.length) {
  fail(
    '后端引用了契约未登记的工具名',
    `未登记: ${d5.extra.join(', ')}\n  修法：确属未实现就在契约标 executable=false 并说明，或从后端常量中删除。`
  )
}
// 反方向只对「服务端工具」要求后端必须提到它。
// 客户端工具由前端实现、后端只透传定义（白名单自 2026-12-02 起停用），
// 它们出现在后端常量里反而是异常（已被上面的 extra 抓到），不出现才是正常状态。
const serverOwnedNames = allTools.filter((t) => t.owner === 'server').map((t) => t.name)
const missingServer = d5.missing.filter((n) => serverOwnedNames.includes(n))
if (missingServer.length) {
  note('服务端工具未在后端出现', missingServer.join(', '))
}

// 并发声明：后端独占清单必须与契约的 concurrency=exclusive 完全一致（两边漂移会悄悄改变执行语义）
const concurrencyPolicySrc = readSource(BACKEND_CONCURRENCY)
if (concurrencyPolicySrc) {
  const backendExclusive = collectJavaToolSet(concurrencyPolicySrc, 'EXCLUSIVE_TOOLS')
  const dc = diff(contractExclusive, backendExclusive)
  if (dc.missing.length || dc.extra.length) {
    fail(
      '工具并发独占清单与契约不一致（ToolConcurrencyPolicy.java）',
      [
        dc.missing.length ? `契约标 exclusive 但后端未列入: ${dc.missing.join(', ')}` : '',
        dc.extra.length ? `后端列入独占但契约标 parallel: ${dc.extra.join(', ')}` : ''
      ]
        .filter(Boolean)
        .join('\n  ')
    )
  }
}

// ── 输出 ────────────────────────────────────────────────────────────────
const line = '─'.repeat(64)
console.log(`\n${line}\n工具契约检查\n${line}`)
console.log(
  `契约 ${allTools.length} 项：client 可执行 ${clientExecutable.length}，` +
    `client 未实现 ${clientDeclared.length - clientExecutable.length}，` +
    `server ${allTools.length - clientDeclared.length}`
)
console.log(`前端声明 ${declared.length}，执行分支 ${executed.length}，后端出现 ${backendNames.length}`)
if (derived.length) console.log(`已从契约派生、跳过比对：${derived.join('、')}`)

if (!blockers.length && !notices.length) {
  console.log('\n全部一致。')
} else {
  if (blockers.length) {
    console.log(`\n阻塞项 ${blockers.length}：`)
    blockers.forEach((b, i) => console.log(`  ${i + 1}. ${b.title}\n    ${b.detail}`))
  }
  if (notices.length) {
    console.log(`\n提示项 ${notices.length}：`)
    notices.forEach((n, i) => console.log(`  ${i + 1}. ${n.title}\n    ${n.detail}`))
  }
}
console.log(`${line}\n`)

if (STRICT && blockers.length) {
  console.error(`严格模式：${blockers.length} 个阻塞项，退出 1。`)
  process.exit(1)
}
