import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'

/**
 * 影子 Git 仓库：把「项目工作区在某一刻的样子」变成可寻址的提交。
 *
 * <p><b>为什么不碰用户的 .git</b>：我们只读工作区，所有对象/索引/HEAD 都落在
 * `userData/git-snapshots/repos/<rootHash>.git`。用户自己的仓库、暂存区、分支状态
 * 完全不受影响；项目本身不是 git 仓库也能用。</p>
 *
 * <p><b>跟踪范围</b>：`add -A` 全量加入，但尊重项目根的 `.gitignore`（git 天然会读），
 * 另外用 `info/exclude` 兜底常见产物目录（node_modules/dist/target/…）。二进制文件
 * 按字节存储，不再有「按 UTF-8 读文本会写坏」的问题。</p>
 *
 * <p><b>还原语义</b>：<b>逐文件</b>还原 —— 只处理「工作区与目标提交有差异」的已跟踪文件，
 * 单个文件写回/删除。未跟踪文件（用户后来新建、还没被任何快照收录）一律不动 ——
 * 宁可少删，不误删。HEAD 也不动：回退只改工作区内容，下一次回合前的基线提交会自然收录。</p>
 *
 * <p><b>冲突判定</b>：逐文件比对内容哈希 —— 当前内容既不是目标版本、也不是「还原前应有的
 * 版本」时，说明被外部改过，跳过该文件并上报冲突。冲突只影响它自己，不会拖累同批其它文件。</p>
 */
export interface GitDirtyFile {
  path: string
  status: string
}

export interface GitRestoreResult {
  ok: boolean
  /** 该 sha 是否存在（空仓库/首次快照前为 false）。 */
  available: boolean
  restored: number
  removed: number
  conflicts: GitDirtyFile[]
  sha: string | null
}

export interface GitCommitResult {
  sha: string
  /** 本次是否真的产生了新提交（工作区没变时为 false，sha 仍是 HEAD）。 */
  changed: boolean
}

export interface GitFileChange {
  path: string
  kind: 'created' | 'modified' | 'deleted'
}

/** 一次 numstat 得到的单文件变更（路径相对工作区根，行数为 git 口径）。 */
export interface GitNumstatChange extends GitFileChange {
  additions: number
  deletions: number
}

/** 单条 git 命令的超时：首次 add -A 在大型工作区可能偏慢，但必须有上限。 */
const EXEC_TIMEOUT_MS = 30_000

/** 兜底排除：项目没有 .gitignore 时也不该把依赖/产物塞进快照。 */
const DEFAULT_EXCLUDES = [
  '# Nova 影子仓库兜底排除（项目 .gitignore 仍然生效）',
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '*.pyc',
  '.next/',
  '.nuxt/',
  'dist/',
  'build/',
  'out/',
  'target/',
  'release/',
  'coverage/',
  '.cache/',
  '.turbo/',
  '.idea/',
  '.vscode/',
  '*.log',
  '# 密钥/凭据：快照是本机副本，但没有理由把口令与私钥长期留在磁盘上。',
  '# 代价是这类文件不参与回退（本来也不该被回退改回去）。',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '.netrc'
].join('\n')

/** git 探测失败后的重试间隔：装/修好 git 不必重启整个应用。 */
const AVAILABLE_RETRY_MS = 60_000

/** 同一仓库的 git 操作串行化：不同会话可能同时提交同一项目，避免 index.lock 打架。 */
const repoLocks = new Map<string, Promise<unknown>>()

export class GitSnapshotStore {
  constructor(private readonly baseDir: string) {}

  /** git 二进制是否可用（结果缓存；不存在则整个能力降级为「无 git 快照」）。 */
  /** git 二进制是否可用。成功结果永久缓存；失败结果带重试间隔（别让一次探测失败废掉整个会话）。 */
  private availableCache: { value: boolean; at: number } | null = null

  async available(): Promise<boolean> {
    const cached = this.availableCache
    if (cached && (cached.value || Date.now() - cached.at < AVAILABLE_RETRY_MS)) return cached.value
    let value = false
    try {
      const { code } = await this.run(['--version'], process.cwd(), 5000)
      value = code === 0
    } catch {
      value = false
    }
    this.availableCache = { value, at: Date.now() }
    return value
  }

  /** 项目根 → 影子仓库目录（路径哈希，避免中文/长路径直接做目录名）。 */
  repoDir(root: string): string {
    const key = createHash('sha1').update(resolve(root).toLowerCase()).digest('hex').slice(0, 16)
    return join(this.baseDir, 'repos', `${key}.git`)
  }

  /** 确保影子仓库存在并配置好（身份、换行、长路径、排除规则）。 */
  async ensureRepo(root: string): Promise<string> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (existsSync(join(dir, 'config'))) {
      // 老仓库（本功能早期版本创建的）也要补上来源信息与最新排除规则，
      // 否则清理时不敢判断、新补的密钥规则也永远不生效
      this.ensureMeta(dir, workTree)
      this.writeExcludes(dir)
      return dir
    }

    mkdirSync(join(dir, '..'), { recursive: true })
    const init = await this.run(['init', '--bare', '--quiet', dir], workTree, 15_000)
    if (init.code !== 0) {
      throw new Error(`初始化影子仓库失败: ${init.stderr.trim() || init.code}`)
    }

    // 身份与行为固定：不读用户全局配置，避免不同机器行为漂移
    for (const [key, value] of [
      ['user.name', 'Nova Snapshot'],
      ['user.email', 'nova@localhost'],
      ['core.autocrlf', 'false'],
      ['core.safecrlf', 'false'],
      ['core.longpaths', 'true'],
      ['core.quotepath', 'false'],
      ['gc.auto', '0']
    ]) {
      await this.run(['config', key, value], workTree, 5000, dir)
    }

    this.writeExcludes(dir)
    this.ensureMeta(dir, workTree)
    return dir
  }

  /**
   * 写入/刷新兜底排除规则。
   *
   * <p>必须支持刷新：规则会随版本演进（例如后来补的密钥排除），
   * 「存在就跳过」会让老仓库永远停在旧规则上。</p>
   */
  private writeExcludes(repoDir: string): void {
    const excludeFile = join(repoDir, 'info', 'exclude')
    mkdirSync(join(repoDir, 'info'), { recursive: true })
    try {
      const current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf-8') : ''
      if (current !== DEFAULT_EXCLUDES) writeFileSync(excludeFile, DEFAULT_EXCLUDES, 'utf-8')
    } catch (e) {
      console.warn('[snapshot] 写排除规则失败（快照仍可用）:', e)
    }
  }

  /** 记录来源项目根：清理孤儿仓库、排查问题时必须有据可查。幂等。 */
  private ensureMeta(repoDir: string, workTree: string): void {
    const metaFile = join(repoDir, 'nova-meta.json')
    if (existsSync(metaFile)) return
    try {
      writeFileSync(
        metaFile,
        JSON.stringify({ root: workTree, createdAt: new Date().toISOString() }),
        'utf-8'
      )
    } catch {
      // 元数据写不了不影响快照本身
    }
  }

  /** 把当前工作区提交为一个快照；工作区没变化时返回 HEAD（不产生空提交）。 */
  async commit(
    root: string,
    label: string,
    options: { allowEmpty?: boolean } = {}
  ): Promise<GitCommitResult> {
    const workTree = resolve(root)
    const dir = await this.ensureRepo(workTree)
    return this.withLock(dir, async () => {
      const add = await this.run(['add', '-A', '--', '.'], workTree, EXEC_TIMEOUT_MS, dir)
      if (add.code !== 0) throw new Error(`快照 add 失败: ${add.stderr.trim() || add.code}`)

      const diff = await this.run(['diff', '--cached', '--quiet'], workTree, 5000, dir)
      // exit 1 = 有变化；0 = 无变化；其它 = 出错
      if (diff.code !== 0 && diff.code !== 1) {
        throw new Error(`快照 diff 失败: ${diff.stderr.trim() || diff.code}`)
      }

      if (diff.code === 0) {
        const head = await this.run(['rev-parse', 'HEAD'], workTree, 5000, dir)
        if (head.code === 0) return { sha: head.stdout.trim(), changed: false }
        // 空工作区（刚挂载的项目）：基线也需要一个真实提交，否则首轮没有 pre 树
        if (!options.allowEmpty) return { sha: '', changed: false }
        const empty = await this.run(
          ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', label],
          workTree,
          EXEC_TIMEOUT_MS,
          dir
        )
        if (empty.code !== 0) throw new Error(`空基线提交失败: ${empty.stderr.trim() || empty.code}`)
        const sha = await this.run(['rev-parse', 'HEAD'], workTree, 5000, dir)
        return { sha: sha.stdout.trim(), changed: true }
      }

      const commit = await this.run(
        ['commit', '--quiet', '--no-verify', '-m', label],
        workTree,
        EXEC_TIMEOUT_MS,
        dir
      )
      if (commit.code !== 0) throw new Error(`快照提交失败: ${commit.stderr.trim() || commit.code}`)
      const head = await this.run(['rev-parse', 'HEAD'], workTree, 5000, dir)
      return { sha: head.stdout.trim(), changed: true }
    })
  }

  /** 工作区是否有任何变化（含未跟踪文件，忽略 .gitignore 排除项）。 */
  async hasChanges(root: string): Promise<boolean> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    // 还没有仓库 = 必须先建基线
    if (!existsSync(join(dir, 'config'))) return true
    const result = await this.run(['status', '--porcelain'], workTree, 10_000, dir)
    if (result.code !== 0) return true
    return result.stdout
      .split('\n')
      .some((line) => line.trim().length > 0 && !line.startsWith('!!'))
  }

  /** 已跟踪文件的未提交改动（未跟踪文件不算：回退不会碰它们）。 */
  async status(root: string): Promise<GitDirtyFile[]> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!existsSync(join(dir, 'config'))) return []
    // -z：路径原样输出，中文/空格不会被 C 引号包成 "\344\270\255" 这种转义串
    const result = await this.run(
      ['status', '--porcelain', '-z', '--untracked-files=normal'],
      workTree,
      10_000,
      dir
    )
    if (result.code !== 0) return []
    const dirty: GitDirtyFile[] = []
    const tokens = result.stdout.split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const raw = tokens[i]
      if (raw.length < 4) continue
      const code = raw.slice(0, 2)
      // 重命名/复制：-z 下紧跟一条原路径，必须消费掉，否则它会变成一条假记录
      const renamed = code.includes('R') || code.includes('C')
      if (renamed) i++
      if (code.includes('?')) continue // 未跟踪：保留给用户，不参与冲突
      if (code.includes('!')) continue
      const path = raw.slice(3)
      if (path) dirty.push({ path, status: code.trim() })
    }
    return dirty
  }

  /**
   * 把工作区还原到指定提交（逐文件）。
   *
   * @param force      true = 冲突文件也覆盖；false = 冲突文件跳过并上报，其余文件照常还原
   * @param expectedSha 还原前工作区「本应处于」的提交，用于识别外部改动。缺省 = 当前 HEAD。
   *                    撤销回退时传回退前的目标提交，才能分清「回退造成的差异」与「用户又改的」。
   */
  async restore(
    root: string,
    sha: string,
    force: boolean,
    expectedSha?: string
  ): Promise<GitRestoreResult> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!sha || !existsSync(join(dir, 'config'))) {
      return { ok: false, available: false, restored: 0, removed: 0, conflicts: [], sha: null }
    }

    const exists = await this.run(['cat-file', '-e', `${sha}^{commit}`], workTree, 5000, dir)
    if (exists.code !== 0) {
      return { ok: false, available: false, restored: 0, removed: 0, conflicts: [], sha }
    }

    return this.withLock(dir, async () => {
      // 「工作区 vs 目标提交」的差异（含性质）。让 git 自己比较，换行转换、过滤器、
      // 子模块等口径都与 add/commit 时完全一致；未跟踪文件不出现（用户自建内容不参与回退）。
      const targetDiff = await this.diffAgainst(workTree, dir, sha)
      if (!targetDiff) throw new Error('读取目标快照差异失败')

      const head = await this.run(['rev-parse', 'HEAD'], workTree, 5000, dir)
      const headSha = head.code === 0 ? head.stdout.trim() : ''
      // 还原前工作区「本应处于」的提交；缺省为当前 HEAD
      const expected = expectedSha && expectedSha !== sha ? expectedSha : headSha
      // 与期望状态也有差异 = 在期望状态之后又被改过（用户手改 / 更晚的快照）。
      // 判不出期望状态时（空仓库、缺提交、期望就是目标本身）一律按「有差异即冲突」：
      // 宁可让用户点一次「仍然覆盖」，也不能静默吃掉他刚写的文件。
      const expectedDiff =
        expected && expected !== sha ? await this.diffAgainst(workTree, dir, expected) : null

      const conflicts: GitDirtyFile[] = []
      let restored = 0
      let removed = 0

      for (const [path, status] of Array.from(targetDiff.entries())) {
        const externallyChanged = expectedDiff ? expectedDiff.has(path) : true
        if (externallyChanged && !force) {
          conflicts.push({ path, status })
          continue
        }

        const abs = join(workTree, path)
        try {
          if (status === 'A') {
            // 目标提交里没有这个文件（本轮新建的）→ 回退就是删掉它
            if (existsSync(abs)) {
              rmSync(abs, { force: true })
              removed += 1
            }
            continue
          }
          // 目标里有 → 按字节写回（cat-file 给的是已入库内容，二进制也不会被读坏）
          const blob = await this.runBuffer(
            ['cat-file', 'blob', `${sha}:${path}`],
            workTree,
            15_000,
            dir
          )
          if (blob.code !== 0) {
            conflicts.push({ path, status })
            continue
          }
          mkdirSync(dirname(abs), { recursive: true })
          writeFileSync(abs, blob.stdout)
          restored += 1
        } catch (e) {
          console.warn('[snapshot] 逐文件还原失败:', path, e)
          conflicts.push({ path, status })
        }
      }

      // 「期望状态里有、目标提交里没有」的文件：上一轮还原把它们写回成了**未跟踪**文件，
      // 而 `git diff <目标提交>` 看不见未跟踪文件 —— 不在这里显式处理，它们就会一直留在
      // 工作区（撤销回退后多出一个本该被删掉的文件）。
      //
      // 只删「内容仍等于期望树里那一份」的：那说明是我们自己还原时写回去的残留；
      // 内容变了就是用户改过的，按冲突上报，绝不静默吃掉。
      if (expected && expected !== sha) {
        for (const path of await this.treeExtras(workTree, dir, sha, expected)) {
          const abs = join(workTree, path)
          if (!existsSync(abs)) continue
          const blob = await this.runBuffer(
            ['cat-file', 'blob', `${expected}:${path}`],
            workTree,
            15_000,
            dir
          )
          let same = false
          if (blob.code === 0) {
            try {
              same = Buffer.compare(readFileSync(abs), blob.stdout) === 0
            } catch {
              same = false
            }
          }
          if (same || force) {
            try {
              rmSync(abs, { force: true })
              removed += 1
            } catch (e) {
              console.warn('[snapshot] 删除回退残留失败:', path, e)
              conflicts.push({ path, status: 'D' })
            }
            continue
          }
          conflicts.push({ path, status: 'D' })
        }
      }

      // 有文件因外部改动被跳过时 ok=false：调用方据此让用户决定是否强制覆盖。
      return { ok: conflicts.length === 0, available: true, restored, removed, conflicts, sha }
    })
  }

  /**
   * 两个提交之间「只在 b 里有」的路径（a→b 的 A 项）。
   *
   * <p>给 restore 收尾用：`git diff <commit>` 只比提交与**已跟踪**文件，看不见还原时
   * 顺手写成未跟踪的残留；树对树的比较才看得见它们。</p>
   */
  private async treeExtras(
    workTree: string,
    dir: string,
    a: string,
    b: string
  ): Promise<string[]> {
    const res = await this.run(
      ['diff', '--name-status', '--no-renames', '-z', a, b, '--'],
      workTree,
      20_000,
      dir
    )
    if (res.code !== 0) return []
    const out: string[] = []
    const parts = res.stdout.split('\0').filter((x) => x.length > 0)
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (parts[i].startsWith('A')) out.push(parts[i + 1])
    }
    return out
  }

  /**
   * 工作区与某提交的差异：路径 → 性质（A=目标里没有 / D=目标里有但工作区没了 / M=改过）。
   * 用 `--name-status -z`：路径原样（中文、空格不被转义），状态与路径以 NUL 成对出现。
   */
  private async diffAgainst(
    workTree: string,
    dir: string,
    rev: string
  ): Promise<Map<string, string> | null> {
    const res = await this.run(
      ['diff', '--name-status', '--no-renames', '-z', rev, '--'],
      workTree,
      20_000,
      dir
    )
    if (res.code !== 0) return null
    const map = new Map<string, string>()
    const tokens = res.stdout.split('\0')
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i]
      const path = tokens[i + 1]
      if (!status || !path) continue
      map.set(path, status.charAt(0))
    }
    return map
  }

  /** 当前 HEAD（影子仓库最新快照）；空仓库返回 null。 */
  async head(root: string): Promise<string | null> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!existsSync(join(dir, 'config'))) return null
    const result = await this.run(['rev-parse', 'HEAD'], workTree, 5000, dir)
    return result.code === 0 ? result.stdout.trim() : null
  }

  /** 两个提交之间的文件变化（供弹窗预览）。 */
  async diffFiles(root: string, from: string, to: string): Promise<GitFileChange[]> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!from || !to || !existsSync(join(dir, 'config'))) return []
    const result = await this.run(['diff', '--name-status', from, to], workTree, 15_000, dir)
    if (result.code !== 0) return []
    const changes: GitFileChange[] = []
    for (const line of result.stdout.split('\n')) {
      const [status, path] = line.split('\t')
      if (!status || !path) continue
      const kind: GitFileChange['kind'] = status.startsWith('A')
        ? 'created'
        : status.startsWith('D')
          ? 'deleted'
          : 'modified'
      changes.push({ path, kind })
    }
    return changes
  }

  /**
   * 显式回收：影子仓库禁用了自动 gc，由调用方按周期触发。
   * 保留 30 天内的不可达对象 —— 撤销回退窗口是 7 天，留足余量。
   */
  async gc(root: string, pruneDays = 30): Promise<boolean> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!existsSync(join(dir, 'config'))) return false
    return this.withLock(dir, async () => {
      const result = await this.run(
        ['gc', '--quiet', `--prune=${pruneDays}.days.ago`],
        workTree,
        120_000,
        dir
      )
      return result.code === 0
    })
  }

  /**
   * 节流回收：距上次 gc 不足 intervalDays 时直接跳过。
   *
   * <p>节流时间<b>落盘</b>（`nova-gc.json`）而不是放内存 —— 放内存等于「每次启动都 gc 一遍」，
   * 大仓库启动后的第一个回合就会被一次全量 gc 拖慢。</p>
   */
  async maybeGc(root: string, pruneDays = 30, intervalDays = 7): Promise<boolean> {
    const dir = this.repoDir(resolve(root))
    if (!existsSync(join(dir, 'config'))) return false
    const stamp = join(dir, 'nova-gc.json')
    try {
      if (existsSync(stamp)) {
        const at = (JSON.parse(readFileSync(stamp, 'utf-8')) as { at?: number }).at
        if (typeof at === 'number' && Date.now() - at < intervalDays * 24 * 60 * 60 * 1000) {
          return false
        }
      }
    } catch {
      // 时间戳读不出来就当没跑过：最多多跑一次 gc
    }
    const ok = await this.gc(root, pruneDays)
    if (ok) {
      try {
        writeFileSync(stamp, JSON.stringify({ at: Date.now() }), 'utf-8')
      } catch {
        // 写不进去只是下次会再 gc 一次，不影响正确性
      }
    }
    return ok
  }

  /**
   * 清理孤儿仓库：来源项目目录已不存在、且仓库超过宽限期（默认 30 天）没有更新。
   *
   * <p>「目录不存在」可能是移动硬盘没插 / 网络盘断开，必须叠加时间条件，
   * 否则会误删仍然有用的快照。</p>
   */
  async sweepRepos(maxAgeDays = 30): Promise<{ removed: number }> {
    const reposDir = join(this.baseDir, 'repos')
    if (!existsSync(reposDir)) return { removed: 0 }
    let removed = 0
    for (const name of readdirSync(reposDir)) {
      const repo = join(reposDir, name)
      try {
        if (!statSync(repo).isDirectory()) continue
        const metaFile = join(repo, 'nova-meta.json')
        const meta = existsSync(metaFile)
          ? (JSON.parse(readFileSync(metaFile, 'utf-8')) as { root?: string })
          : null
        // 没有来源信息的老仓库不敢删（无法判断项目是否还在）
        if (!meta?.root) continue
        if (existsSync(meta.root)) continue
        const stale = Date.now() - statSync(repo).mtimeMs > maxAgeDays * 24 * 60 * 60 * 1000
        if (!stale) continue
        rmSync(repo, { recursive: true, force: true })
        removed += 1
      } catch (e) {
        console.warn('[snapshot] 清理孤儿仓库失败:', repo, e)
      }
    }
    if (removed > 0) console.info(`[snapshot] 已清理 ${removed} 个孤儿影子仓库`)
    return { removed }
  }

  /** 删除某项目的影子仓库（会话/项目清理时用）。 */
  drop(root: string): void {
    try {
      rmSync(this.repoDir(resolve(root)), { recursive: true, force: true })
    } catch {
      // 清理失败不影响主流程
    }
  }

  /**
   * 两个快照之间**全部**文件的变更清单（含行数）。
   *
   * <p>为什么要有它：内置写文件工具会自己记变更，但智能体还能用命令行、MCP、
   * 包管理器改文件 —— 这些改动只有 git 看得见。回合结束时用一次 numstat 补齐，
   * 「明明改了文件却不出卡」才不会发生。</p>
   *
   * <p>二进制文件（numstat 为 `-`）不跳过：它没有可展示的行数，但有明确的增/删/改事实。
   * 跳过会让整类文件在变更清单里消失 —— 删除一批 png/gif 时就会出现「明明删了十几个文件，
   * 末尾却没有变更卡片」。行数按 0 记，正文标记为不可用即可。</p>
   */
  async numstatChanges(root: string, from: string, to: string): Promise<GitNumstatChange[]> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!from || !to || from === to || !existsSync(join(dir, 'config'))) return []

    const [numstat, nameStatus] = await Promise.all([
      this.run(['diff', '--numstat', '--no-renames', '-z', from, to], workTree, 20_000, dir),
      this.run(['diff', '--name-status', '--no-renames', '-z', from, to], workTree, 20_000, dir)
    ])
    if (numstat.code !== 0 || nameStatus.code !== 0) return []

    // -z 时 name-status 是「状态 \0 路径 \0」成对出现，路径原样（不转义中文/空格）
    const kinds = new Map<string, GitFileChange['kind']>()
    const tokens = nameStatus.stdout.split('\0')
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const code = tokens[i]
      const path = tokens[i + 1]
      if (!path) continue
      kinds.set(path, code.startsWith('A') ? 'created' : code.startsWith('D') ? 'deleted' : 'modified')
    }

    const out: GitNumstatChange[] = []
    for (const entry of numstat.stdout.split('\0')) {
      if (!entry) continue
      const parts = entry.split('\t')
      if (parts.length < 3) continue
      const [addRaw, delRaw] = parts
      const path = parts.slice(2).join('\t')
      if (!path) continue
      // 二进制：git numstat 给 `-`，行数记 0，但文件变更事实必须保留（否则整类文件凭空消失）
      const binary = addRaw === '-' || delRaw === '-'
      out.push({
        path,
        kind: kinds.get(path) ?? 'modified',
        additions: binary ? 0 : Number(addRaw) || 0,
        deletions: binary ? 0 : Number(delRaw) || 0
      })
    }
    return out
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private withLock<T>(repoDir: string, task: () => Promise<T>): Promise<T> {
    const previous = repoLocks.get(repoDir) ?? Promise.resolve()
    const next = previous.then(task, task)
    // 锁链常驻：条目数 = 项目数，不随提交次数增长
    repoLocks.set(
      repoDir,
      next.catch(() => undefined)
    )
    return next
  }

  private run(
    args: string[],
    cwd: string,
    timeout: number,
    gitDir?: string
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const full = gitDir ? ['--git-dir', gitDir, '--work-tree', cwd, ...args] : args
    return new Promise((resolvePromise) => {
      execFile(
        'git',
        full,
        {
          cwd,
          timeout,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
        },
        (error, stdout, stderr) => {
          const raw = (error as { code?: unknown } | null)?.code
          const code = error ? (typeof raw === 'number' ? raw : 1) : 0
          resolvePromise({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
        }
      )
    })
  }

  /** 与 {@link run} 相同，但按原始字节返回 —— 还原时不能把二进制文件当 UTF-8 读坏。 */
  private runBuffer(
    args: string[],
    cwd: string,
    timeout: number,
    gitDir?: string
  ): Promise<{ code: number; stdout: Buffer }> {
    const full = gitDir ? ['--git-dir', gitDir, '--work-tree', cwd, ...args] : args
    return new Promise((resolvePromise) => {
      execFile(
        'git',
        full,
        {
          cwd,
          timeout,
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
          encoding: 'buffer',
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
        },
        (error, stdout) => {
          const raw = (error as { code?: unknown } | null)?.code
          const code = error ? (typeof raw === 'number' ? raw : 1) : 0
          resolvePromise({ code, stdout: stdout ?? Buffer.alloc(0) })
        }
      )
    })
  }
}
