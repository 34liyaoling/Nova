import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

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
 * <p><b>还原语义</b>：`reset --hard <sha>` 恢复/删除<b>已被跟踪</b>的文件；
 * 未跟踪文件（用户后来新建、还没被任何快照收录）一律不动 —— 宁可少删，不误删。</p>
 *
 * <p><b>冲突判定</b>：还原前看 `status --porcelain`。已跟踪文件有未提交改动 = 冲突，
 * 调用方决定覆盖还是跳过。未跟踪文件不算冲突（reset 不会碰它们）。</p>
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

  /** 已跟踪文件的未提交改动（未跟踪文件不算：reset 不会碰它们）。 */
  async status(root: string): Promise<GitDirtyFile[]> {
    const workTree = resolve(root)
    const dir = this.repoDir(workTree)
    if (!existsSync(join(dir, 'config'))) return []
    const result = await this.run(['status', '--porcelain'], workTree, 10_000, dir)
    if (result.code !== 0) return []
    const dirty: GitDirtyFile[] = []
    for (const line of result.stdout.split('\n')) {
      if (line.length < 4) continue
      const code = line.slice(0, 2)
      if (code.includes('?')) continue // 未跟踪：保留给用户，不参与冲突
      if (code.includes('!')) continue
      dirty.push({ path: line.slice(3).trim(), status: code.trim() })
    }
    return dirty
  }

  /**
   * 把工作区还原到指定提交。
   *
   * @param force false 时若已跟踪文件有未提交改动，返回冲突且一个文件都不动；
   *              true 时直接覆盖（未跟踪文件仍然保留）
   */
  async restore(root: string, sha: string, force: boolean): Promise<GitRestoreResult> {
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
      const conflicts = await this.status(workTree)
      if (!force && conflicts.length > 0) {
        return { ok: false, available: true, restored: 0, removed: 0, conflicts, sha }
      }

      const head = await this.run(['rev-parse', 'HEAD'], workTree, 5000, dir)
      const from = head.code === 0 ? head.stdout.trim() : ''

      const reset = await this.run(['reset', '--hard', sha], workTree, EXEC_TIMEOUT_MS, dir)
      if (reset.code !== 0) {
        throw new Error(`还原失败: ${reset.stderr.trim() || reset.code}`)
      }

      let restored = 0
      let removed = 0
      if (from) {
        const diff = await this.run(['diff', '--name-status', from, sha], workTree, 15_000, dir)
        for (const line of diff.stdout.split('\n')) {
          const [status] = line.split('\t')
          if (!status) continue
          if (status.startsWith('D')) removed += 1
          else restored += 1
        }
      }
      return { ok: true, available: true, restored, removed, conflicts: [], sha }
    })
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
}
