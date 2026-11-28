import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Pencil, Pin } from 'lucide-react'
import { Button, Spinner, Textarea, Toggle, showToast } from '@/components/ui'
import { useMemoryStore } from '@/stores/memoryStore'
import { STORAGE_KEYS } from '@/utils/constants'
import { listCloudMemories, pinCloudMemory, replaceAllCloudMemories } from '@/services/memory'
import { SettingsBlock, SettingsCard, SettingsPage, SettingsRow } from './SettingsPrimitives'
import type { CloudMemory, MemoryEntry } from '@shared/types'

/**
 * 设置 →「记忆」。
 *
 * <h3>为什么是两层而不是一层</h3>
 * 云端存的是**用户本人**的偏好（换设备、换项目都该在）；本地存的是**这个项目**的约定
 * （换项目就该消失，跟着仓库走）。两者作用域不同，混成一个列表会让用户分不清
 * "这条为什么在新项目里还在"。
 *
 * <h3>为什么云端记忆是「一整块可滚动文本 + 整篇编辑」</h3>
 * 逐条编辑适合精确改某一条，但用户经常做的是**整体改写**——合并两条、调语气、重排顺序，
 * 这些操作在逐条编辑里极其别扭。所以呈现做成一份连续文档，点「编辑」切整篇 Markdown，
 * 保存时按 `## 标题` 解析回条目，服务端以标题为键算出「更新 / 新增 / 删除」。
 *
 * <p>代价是改标题等于删旧建新（规矩标记会丢），编辑态里直接写明这一点。</p>
 *
 * <h3>为什么本地那份没有编辑入口</h3>
 * 它就是 `<项目根>/.nova/memory/project.md` 一个文件。给文件做一个编辑器，不如让用户
 * 用自己习惯的编辑器——这里只负责告诉他在哪，以及让他看见写了什么。
 */

/** 从本地偏好取当前项目路径：设置页没有活动会话上下文，只能尽力而为。 */
function currentProjectPath(): string | undefined {
  const raw = localStorage.getItem(STORAGE_KEYS.PROJECT_PATH)
  return raw && raw.trim() ? raw : undefined
}

const TYPE_LABEL: Record<string, string> = {
  preference: '偏好',
  decision: '决策',
  fact: '事实',
  convention: '约定'
}

const SOURCE_LABEL: Record<string, string> = {
  extracted: '自动提取',
  agent: '对话中记录',
  user_marked: '手动添加'
}

/** 空态/加载态共用的行内提示，统一内边距，与卡片细线对齐。 */
function Inline({ children }: { children: ReactNode }): JSX.Element {
  return <div className="px-5 py-4 text-[13px] leading-[1.75] text-muted-foreground">{children}</div>
}

/**
 * 条目 → 整篇 Markdown。
 *
 * <p>与主进程 `memoryFormat.renderEntries` 同构但不复用：那一份服务于项目记忆文件
 * （含文件头与 pinned 语义），这一份只处理云端条目，且必须保持「标题在上、正文在下」
 * 的阅读顺序。两边格式将来若分叉，各自演进即可。</p>
 */
function toMarkdown(list: CloudMemory[]): string {
  return list.map((m) => `## ${m.title}\n\n${m.content}`).join('\n\n')
}

/** 整篇 Markdown → 条目。空标题或空正文的段落被丢弃。 */
function parseMarkdown(text: string): Array<{ title: string; content: string }> {
  const out: Array<{ title: string; content: string }> = []
  let current: { title: string; content: string } | null = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      if (current) out.push(current)
      current = { title: heading[1], content: '' }
    } else if (current) {
      current.content += `${line}\n`
    }
  }
  if (current) out.push(current)
  return out
    .map((e) => ({ title: e.title.trim(), content: e.content.trim() }))
    .filter((e) => e.title.length > 0 && e.content.length > 0)
}

export function MemorySettingsPanel(): JSX.Element {
  const cloudEnabled = useMemoryStore((s) => s.cloudEnabled)
  const localEnabled = useMemoryStore((s) => s.localEnabled)
  const setCloudEnabled = useMemoryStore((s) => s.setCloudEnabled)
  const setLocalEnabled = useMemoryStore((s) => s.setLocalEnabled)

  const projectPath = useMemo(currentProjectPath, [])

  const [memories, setMemories] = useState<CloudMemory[]>([])
  const [localEntries, setLocalEntries] = useState<MemoryEntry[]>([])
  const [localPath, setLocalPath] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)

  /** 整篇编辑态：draft 是 Markdown 原文，取消即丢弃。 */
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [cloud, local] = await Promise.all([
        cloudEnabled ? listCloudMemories(projectPath).catch(() => []) : Promise.resolve([]),
        window.nova?.isElectron && localEnabled
          ? window.nova.readProjectMemory(projectPath).catch(() => null)
          : Promise.resolve(null)
      ])
      setMemories(Array.isArray(cloud) ? cloud : [])
      setLocalEntries(local?.ok && Array.isArray(local.entries) ? local.entries : [])
      setLocalPath(local?.path ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取记忆失败')
    } finally {
      setLoading(false)
    }
  }, [cloudEnabled, localEnabled, projectPath])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * 长期遵守的条目（图钉）与可编辑条目分开。
   *
   * <p>规矩是「用户明确要求长期遵守的约束」，它的正文不该被随手改——否则约束会悄悄变样。
   * 所以整篇编辑只覆盖普通条目，保存时把规矩原样并回去。要改某条规矩，先取消图钉。</p>
   */
  const pinnedMemories = memories.filter((m) => m.pinned)
  const editableMemories = memories.filter((m) => !m.pinned)

  async function handleSaveAll(): Promise<void> {
    const pinnedTitles = new Set(pinnedMemories.map((m) => m.title))
    // 编辑区里若出现与规矩同名的段落，以规矩原文为准（规矩不可被编辑覆盖）
    const parsed = parseMarkdown(draft).filter((i) => !pinnedTitles.has(i.title))
    // 规矩原样并回去：批量同步以标题为键，不带它们就会被当成「已删除」
    const items = [
      ...parsed,
      ...pinnedMemories.map((m) => ({ title: m.title, content: m.content, type: m.type }))
    ]
    if (items.length === 0) {
      showToast('error', '至少保留一条：用「## 标题」开头，下一行起写正文')
      return
    }
    setSaving(true)
    try {
      const next = await replaceAllCloudMemories(items, projectPath)
      setMemories(Array.isArray(next) ? next : [])
      setEditing(false)
      showToast('success', '已保存')
    } catch {
      showToast('error', '保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  async function handlePin(item: CloudMemory): Promise<void> {
    setBusyId(item.id)
    try {
      await pinCloudMemory(item.id, !item.pinned)
      await load()
    } catch {
      showToast('error', '操作失败，请重试')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <SettingsPage
      eyebrow="偏好设置"
      title="记忆"
      description="云端记忆跟着账号走，记的是你这个人；项目记忆跟着仓库走，记的是这个项目。两者可以分别关掉。"
    >
      {/* ── 开关 ─────────────────────────────────────────────────────── */}
      <SettingsCard title="记忆开关">
        <SettingsRow label="云端记忆" hint="记住你的偏好与习惯，换设备、换项目都还在。">
          <Toggle checked={cloudEnabled} onChange={setCloudEnabled} label="云端记忆" />
        </SettingsRow>
        <SettingsRow label="项目记忆" hint="记录这个项目的约定与决策，存成项目里的文件。">
          <Toggle checked={localEnabled} onChange={setLocalEnabled} label="项目记忆" />
        </SettingsRow>
      </SettingsCard>

      {error ? (
        <div className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-[11.5px] text-destructive">
          <span className="min-w-0 flex-1">{error}</span>
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : null}

      {/* ── 管理云端记忆 ─────────────────────────────────────────────── */}
      <SettingsCard
        title="管理云端记忆"
        description={
          cloudEnabled ? '每轮对话自动整理，可随时查看和编辑。' : '已关闭，不再读取也不再注入。'
        }
        action={
          editing ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={!cloudEnabled || loading}
              onClick={() => {
                setDraft(toMarkdown(editableMemories))
                setEditing(true)
              }}
            >
              <Pencil className="mr-1 h-3.5 w-3.5" />
              编辑
            </Button>
          )
        }
      >
        {!cloudEnabled ? (
          <Inline>已关闭，对话里不会读取也不会写入云端记忆。</Inline>
        ) : editing ? (
          <SettingsBlock className="space-y-2">
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={16}
              className="font-mono text-[12px] leading-relaxed"
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground/80">
              用 <code className="rounded bg-muted px-1">## 标题</code> 分隔每一条，下一行起写正文。
              改标题等于删旧建新——那条的「长期遵守」标记会丢失。
              {pinnedMemories.length > 0
                ? `标有图钉的 ${pinnedMemories.length} 条长期条目不在编辑范围内，要改它请先取消图钉。`
                : ''}
            </p>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button size="sm" disabled={saving} onClick={() => void handleSaveAll()}>
                {saving ? '保存中…' : '保存'}
              </Button>
            </div>
          </SettingsBlock>
        ) : loading ? (
          <Inline>
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" />
              正在读取…
            </span>
          </Inline>
        ) : memories.length === 0 ? (
          <Inline>还没有记忆。对话里说一句「记住……」，它会自动出现在这里。</Inline>
        ) : (
          /* 一整块可滚动容器：像读文档，而不是操作表格 */
          <div className="max-h-[420px] overflow-y-auto rounded-xl border border-border/60 bg-muted/30">
            <div className="space-y-4 p-4">
              {memories.map((m) => (
                <article
                  key={m.id}
                  className="group"
                  title={`${TYPE_LABEL[m.type] ?? m.type} · ${SOURCE_LABEL[m.source] ?? m.source}`}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium leading-[1.75] text-foreground">
                      {m.title}
                    </span>
                    <button
                      type="button"
                      title={m.pinned ? '取消长期遵守' : '设为长期遵守'}
                      disabled={busyId === m.id}
                      onClick={() => void handlePin(m)}
                      className={
                        'ml-auto rounded p-0.5 transition-opacity disabled:opacity-50 ' +
                        (m.pinned
                          ? 'text-foreground/60'
                          : 'text-muted-foreground/40 opacity-0 group-hover:opacity-100 hover:text-foreground')
                      }
                    >
                      <Pin className="h-3 w-3" />
                    </button>
                  </div>
                  <p className="mt-0.5 whitespace-pre-wrap text-[13px] leading-[1.75] text-foreground">
                    {m.content}
                  </p>
                </article>
              ))}
            </div>
          </div>
        )}
      </SettingsCard>

      {/* ── 项目记忆（本地文件） ─────────────────────────────────────── */}
      <SettingsCard
        title="项目记忆"
        description={
          localEnabled
            ? '存在项目目录里，可以直接用编辑器修改；该目录默认不进 git。'
            : '已关闭，不再读取也不再注入。'
        }
      >
        {localEnabled && localPath ? (
          <SettingsBlock className="py-3">
            <code className="block truncate rounded-md bg-muted/70 px-2 py-1 font-mono text-[11px] text-muted-foreground">
              {localPath}
            </code>
          </SettingsBlock>
        ) : null}

        {!localEnabled ? (
          <Inline>已关闭。</Inline>
        ) : !projectPath ? (
          <Inline>先选择一个项目文件夹，才会生成项目记忆。</Inline>
        ) : localEntries.length === 0 ? (
          <Inline>这个项目还没有记忆条目。</Inline>
        ) : (
          <div className="max-h-[240px] overflow-y-auto rounded-xl border border-border/60 bg-muted/30">
            <div className="space-y-3 p-4">
              {localEntries.map((entry) => (
                <article key={entry.title}>
                  <div className="text-[13px] font-medium leading-[1.75] text-foreground">
                    {entry.title}
                  </div>
                  <p className="mt-0.5 whitespace-pre-wrap text-[13px] leading-[1.75] text-foreground">
                    {entry.content || '（无正文）'}
                  </p>
                </article>
              ))}
            </div>
          </div>
        )}
      </SettingsCard>
    </SettingsPage>
  )
}
