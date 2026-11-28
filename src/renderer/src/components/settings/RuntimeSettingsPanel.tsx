import { useCallback, useEffect } from 'react'
import { AlertTriangle, FolderOpen, RefreshCw } from 'lucide-react'
import { Button, Spinner, showToast } from '@/components/ui'
import { useRuntimeStore } from '@/stores/runtimeStore'
import {
  SettingsCard,
  SettingsPage,
  SettingsRow,
  SettingsStatusTag
} from './SettingsPrimitives'
import type { ProbeResult, RuntimeInfo } from '@shared/types'

/**
 * 设置 →「运行环境」：只读状态页，不做"装不装"的选择。
 *
 * <h3>为什么没有"安装"按钮</h3>
 * 产品决策 D9：缺 Python 时由主进程在命令失败那一刻自动补装并重试，用户不需要决策。
 * 这一页的职责是**让状态可见**——装在哪、是什么版本、来自系统还是 Nova 私有。
 *
 * <h3>状态为什么放在 store 而不是组件里</h3>
 * 第一版用组件局部 state，出现了"点完下载、关掉设置再打开就没有状态"：面板重新挂载时
 * 既要从头探测（中间一段空档），安装中途关掉还会把进行态一起丢掉。现在探测结果与进度
 * 都在 `useRuntimeStore` 里，关面板不丢、重开即见。
 */

const STATUS_LABEL: Record<RuntimeInfo['status'], string> = {
  custom: '自定义',
  managed: 'Nova 私有',
  system: '系统自带',
  electron: 'Electron 内置',
  missing: '未安装',
  broken: '异常'
}

/** 状态色：私有=主色（自己装的、最可控），系统/内置=中性，缺失/异常=警示。 */
const STATUS_TONE: Record<
  RuntimeInfo['status'],
  'neutral' | 'primary' | 'warn' | 'danger' | 'success'
> = {
  custom: 'success',
  managed: 'primary',
  system: 'neutral',
  electron: 'neutral',
  missing: 'warn',
  broken: 'danger'
}

const RUNTIME_ORDER: Array<{ key: keyof ProbeResult['runtimes']; label: string }> = [
  { key: 'python', label: 'Python' },
  { key: 'node', label: 'Node' },
  { key: 'java', label: 'Java' },
  { key: 'git', label: 'Git' }
]

export function RuntimeSettingsPanel(): JSX.Element {
  const probe = useRuntimeStore((s) => s.probe)
  const loading = useRuntimeStore((s) => s.loading)
  const error = useRuntimeStore((s) => s.error)
  const installing = useRuntimeStore((s) => s.installing)
  const progress = useRuntimeStore((s) => s.progress)
  const refresh = useRuntimeStore((s) => s.refresh)
  const ensureLoaded = useRuntimeStore((s) => s.ensureLoaded)
  const install = useRuntimeStore((s) => s.install)
  const prefs = useRuntimeStore((s) => s.prefs)
  const loadPrefs = useRuntimeStore((s) => s.loadPrefs)
  const setOverride = useRuntimeStore((s) => s.setOverride)
  const setRootDir = useRuntimeStore((s) => s.setRootDir)

  // 有缓存就直接画（不闪 loading）；没有才去探一次。
  useEffect(() => {
    ensureLoaded()
    void loadPrefs()
  }, [ensureLoaded, loadPrefs])

  /** 选可执行文件并写进偏好；用户取消则什么都不做。 */
  const pickOverride = useCallback(
    async (name: 'python' | 'node' | 'java' | 'git'): Promise<void> => {
      const res = await window.nova?.pickPath?.('exe', `选择 ${name} 可执行文件`)
      if (!res || res.canceled || !res.path) return
      const applied = await setOverride(name, res.path)
      if (applied) showToast('success', '已保存自定义路径')
      else showToast('error', '这个路径不可用，已保持原设置')
    },
    [setOverride]
  )

  const pickRootDir = useCallback(async (): Promise<void> => {
    const res = await window.nova?.pickPath?.('dir', '选择运行时存储位置')
    if (!res || res.canceled || !res.path) return
    await setRootDir(res.path)
    showToast('success', '存储位置已更新')
  }, [setRootDir])

  const handleReinstall = useCallback(async (): Promise<void> => {
    const res = await install()
    if (res.ok) showToast('success', 'Python 已就绪')
    else showToast('error', res.message ?? '安装失败')
  }, [install])

  const handleOpenDir = useCallback(async (): Promise<void> => {
    const res = await window.nova?.openRuntimeDir?.()
    if (res && !res.ok && res.message) showToast('error', res.message)
  }, [])

  const refreshButton = (
    <Button size="sm" variant="outline" onClick={() => void refresh(true)} isLoading={loading}>
      {loading ? null : <RefreshCw className="mr-1 h-3.5 w-3.5" />}
      重新检测
    </Button>
  )

  // 只在"从没有过数据"时整屏 loading；有旧数据就照常展示，避免每次打开都闪一下。
  if (!probe && loading) {
    return (
      <SettingsPage eyebrow="运行与安全" title="运行环境">
        <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <Spinner size="sm" />
          正在检测运行环境…
        </div>
      </SettingsPage>
    )
  }

  if (!probe) {
    return (
      <SettingsPage eyebrow="运行与安全" title="运行环境">
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-foreground">无法检测运行环境</div>
              <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
                {error ?? '未知错误'}
              </p>
              <Button size="sm" className="mt-2" onClick={() => void refresh(true)}>
                重试
              </Button>
            </div>
          </div>
        </div>
      </SettingsPage>
    )
  }

  return (
    <SettingsPage
      eyebrow="运行与安全"
      title="运行环境"
      description="需要时由 Nova 自动准备；这里只展示现状与位置。"
      actions={refreshButton}
    >
      <SettingsCard title="运行时">
        <SettingsRow
          label="系统环境"
          hint={
            <>
              {probe.probe.os.label} {probe.probe.os.arch}
              {' · '}
              Shell <span className="font-mono">{probe.probe.shell.default}</span>
              {probe.probe.shell.powershell ? `（PowerShell ${probe.probe.shell.powershell}）` : ''}
            </>
          }
        />
        {RUNTIME_ORDER.map(({ key, label }) => {
          const info = probe.probe.runtimes[key]
          return (
            <SettingsRow
              key={key}
              label={
                <span className="flex items-center gap-2">
                  {label}
                  <SettingsStatusTag tone={STATUS_TONE[info.status]}>
                    {STATUS_LABEL[info.status]}
                  </SettingsStatusTag>
                </span>
              }
              hint={
                <>
                  <span className="font-mono text-foreground/80">{info.version ?? '—'}</span>
                  {info.path ? (
                    <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground/80" title={info.path}>
                      {info.path}
                    </span>
                  ) : null}
                  {info.note ? <span className="mt-0.5 block">{info.note}</span> : null}
                </>
              }
            >
              {/* 任意运行时都可以指定自己的可执行文件；已指定时给出「恢复自动」 */}
              {info.status === 'custom' ? (
                <Button size="sm" variant="ghost" onClick={() => void setOverride(key, null)}>
                  恢复自动
                </Button>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => void pickOverride(key)}>
                  更改
                </Button>
              )}
              {/*
                system：系统版正在生效，D2 明确"私有版只在系统缺失时启用"，这里不给安装按钮，
                否则会出现"点了安装、装完也不生效"的困惑。
                managed：给「重新安装」当修复/升级入口。
                missing / broken：给「准备内置版」，这是唯一需要真的下载的情况。
                custom：用户已指定自己的，不需要再装。
              */}
              {key === 'python' && info.status !== 'system' && info.status !== 'custom' ? (
                <Button
                  size="sm"
                  variant="outline"
                  isLoading={installing}
                  onClick={() => void handleReinstall()}
                >
                  {info.status === 'managed' ? '重新安装' : '准备内置版'}
                </Button>
              ) : null}
            </SettingsRow>
          )
        })}

        {/* 安装进行中：只要 store 里还在装就显示，与面板何时打开无关 */}
        {installing ? (
          <SettingsRow
            label={
              <span className="flex items-center gap-2 text-muted-foreground">
                <Spinner size="sm" />
                正在准备 Python 运行环境
              </span>
            }
            hint={progress?.message ?? undefined}
          />
        ) : null}
      </SettingsCard>

      <SettingsCard
        title="存储位置"
        description="运行时与私有依赖的存放位置。"
      >
        <SettingsRow
          label="运行时目录"
          hint={
            <code className="mt-0.5 block truncate rounded-md bg-muted/70 px-2 py-1 font-mono text-[11px] text-muted-foreground" title={probe.rootPath}>
              {probe.rootPath}
            </code>
          }
        >
          <Button size="sm" variant="ghost" onClick={() => void pickRootDir()}>
            更改
          </Button>
          {prefs?.rootDir ? (
            <Button size="sm" variant="ghost" onClick={() => void setRootDir(null)}>
              恢复默认
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => void handleOpenDir()}>
            <FolderOpen className="mr-1 h-3.5 w-3.5" />
            打开
          </Button>
        </SettingsRow>
      </SettingsCard>
    </SettingsPage>
  )
}
