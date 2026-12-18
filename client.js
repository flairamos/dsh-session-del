/**
 * Browser half of the session-del bundle.
 *
 * Two seats: one page in Settings that owns the whole inventory, and one row in
 * the Session action menu for deleting a single archived Session. Both call the
 * same Host route, so there is one implementation behind every affordance.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-session-del',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const RPC_PATH = '/dsh-session-del/rpc'

    // Translated through `ctx.locale` when the page has it; the English table is
    // also the runtime fallback, so an unknown locale shows real words, not keys.
    const DICTIONARIES = {
      en: {
        nav: 'Storage cleanup',
        heading: 'Storage cleanup',
        lead: 'Archived Sessions and stale scratch files leave your disk but stay recoverable in the trash until you empty it.',
        archivedHeading: 'Archived Sessions',
        archivedEmpty: 'No Session is archived right now.',
        selectAll: 'Select all',
        deleteSelected: 'Move to trash',
        confirmDeleteText: 'Move the selected Sessions to the trash? The project files stay untouched.',
        skippedLabel: 'skipped',
        confirm: 'Confirm',
        cancel: 'Cancel',
        trashHeading: 'Trash',
        trashEmpty: 'The trash is empty.',
        restore: 'Restore',
        emptyTrash: 'Empty trash',
        confirmEmpty: 'Permanently delete everything in the trash? This cannot be undone.',
        tempHeading: 'Scratch files',
        tempHintText: 'Harness scratch directories in the OS temp folder that no process touched for a while.',
        tempEmpty: 'Nothing stale was found.',
        purgeTemp: 'Move to trash',
        purgeConfirm: count => `Move ${count} scratch directories to the trash? You can restore them later.`,
        refresh: 'Refresh',
        loading: 'Reading disk…',
        sessionWord: 'Session(s)',
        itemWord: 'item(s)',
        menuDelete: 'Move to trash',
        deleting: 'Moving…',
        failed: 'Failed',
        done: 'Done.',
        roots: 'Locations',
        missingFiles: 'files already gone',
        cleaned: 'Stale registrations cleared.',
        leftoversHeading: 'Rows left behind',
        leftoversHint: 'Sessions whose log is already gone but whose row the page still shows. Removing a row here only hides it; nothing on disk changes.',
        leftoversRemove: 'Remove from the list',
        reasonNotArchived: 'This Session is not archived, so it stays.',
        reasonRunning: 'This Session is running; stop it first.',
        reasonArchiveRecord: 'The archive record could not be cleared, so the change was rolled back.',
        reasonNoSelection: 'Select at least one Session to delete.',
        reasonInvalidBatch: 'That trash batch id is not valid.',
        errorUnknown: 'The operation failed.',
        nothingChanged: 'Nothing was removed.',
        restoreIncomplete: 'Some items could not be restored and remain in the trash.',
        restoreInvalidEntry: 'invalid manifest entry',
        restoreConflict: 'both the trash copy and the original path exist',
        restoreMissing: 'missing from both the trash and the original path',
        restoreMoveFailed: 'moving the files back failed',
        refreshFailed: 'The operation finished, but refreshing the page state failed.',
        trashCorrupt: 'Unreadable trash batch',
        trashPartial: 'Partially restored batch',
        trashIncomplete: 'Incomplete batch',
        warningsLabel: 'warnings',
        warnWorkspaceMissing: 'The original Workspace no longer exists.',
        warnReattach: 'The Session could not be reattached to its Workspace.',
        warnRearchive: 'The Session was restored but its archive flag could not be restored.',
        warnPositionLost: 'The original list position was lost.',
        warnUnknown: 'A non-fatal warning was reported.',
        reasonBusy: 'Another cleanup operation is still running. Try again.',
        reasonInvalidManifest: 'The trash manifest is missing or malformed; nothing was restored.',
        reasonRollbackIncomplete: 'The operation failed and rollback was incomplete. Check the Trash for a recoverable batch.',
        reasonDescendantLimit: 'The descendant chain exceeded the safety limit, so this Session was not touched.',
        reasonDeleteFailed: 'The deletion failed and was rolled back.',
        reasonRegistryUnavailable: 'The Workspace registry is unavailable; nothing was changed.',
      },
      zh: {
        nav: '存储清理',
        heading: '存储清理',
        lead: '已归档的会话与过期的临时文件会从磁盘移走，但在清空隔离区之前都还能恢复；项目源码不受影响。',
        archivedHeading: '已归档会话',
        archivedEmpty: '当前没有已归档的会话。',
        selectAll: '全选',
        deleteSelected: '移入隔离区',
        confirmDeleteText: '将所选会话移入隔离区？项目文件不会被动到。',
        skippedLabel: '已跳过',
        confirm: '确认',
        cancel: '取消',
        trashHeading: '隔离区',
        trashEmpty: '隔离区是空的。',
        restore: '恢复',
        emptyTrash: '清空隔离区',
        confirmEmpty: '永久删除隔离区里的全部内容？此操作不可撤销。',
        tempHeading: '临时文件',
        tempHintText: '系统临时目录里长时间未被任何进程改动的 Harness 临时目录。',
        tempEmpty: '没有发现可清理的临时目录。',
        purgeTemp: '移入隔离区',
        purgeConfirm: count => `将 ${count} 个临时目录移入隔离区？之后仍可恢复。`,
        refresh: '刷新',
        loading: '正在读取磁盘…',
        sessionWord: '个会话',
        itemWord: '项',
        menuDelete: '移入隔离区',
        deleting: '移入隔离区中…',
        failed: '失败',
        done: '已完成。',
        roots: '位置',
        missingFiles: '文件已不在',
        cleaned: '已清理失效的归档登记。',
        leftoversHeading: '残留的行',
        leftoversHint: '日志已经不在、但页面仍在显示的会话。这里只会把它从列表里去掉，不会改动磁盘。',
        leftoversRemove: '从列表移除',
        reasonNotArchived: '该会话没有归档，因此保持原样。',
        reasonRunning: '该会话正在运行，请先停止。',
        reasonArchiveRecord: '归档登记未能清除，操作已回滚。',
        reasonNoSelection: '请至少选择一个要删除的会话。',
        reasonInvalidBatch: '隔离批次 id 无效。',
        errorUnknown: '操作失败。',
        nothingChanged: '没有移除任何内容。',
        restoreIncomplete: '部分内容无法恢复，仍保留在隔离区。',
        restoreInvalidEntry: '隔离清单条目无效',
        restoreConflict: '隔离区副本与原路径同时存在',
        restoreMissing: '隔离区与原路径都找不到文件',
        restoreMoveFailed: '文件移回失败',
        refreshFailed: '操作已完成，但刷新页面状态失败。',
        trashCorrupt: '无法读取的隔离批次',
        trashPartial: '部分已恢复的批次',
        trashIncomplete: '未完成的批次',
        warningsLabel: '条警告',
        warnWorkspaceMissing: '原工作区已不存在。',
        warnReattach: '会话无法重新挂回原工作区。',
        warnRearchive: '会话已恢复，但归档状态未能恢复。',
        warnPositionLost: '原列表位置未能恢复。',
        warnUnknown: '存在未影响操作完成的警告。',
        reasonBusy: '另一个清理操作仍在进行，请稍后重试。',
        reasonInvalidManifest: '隔离清单缺失或损坏，未恢复任何内容。',
        reasonRollbackIncomplete: '操作失败且回滚未完成，请在隔离区中恢复对应批次。',
        reasonDescendantLimit: '后代链超过安全上限，该会话未被处理。',
        reasonDeleteFailed: '删除失败，已回滚。',
        reasonRegistryUnavailable: '工作区注册表不可用，未做任何更改。',
      },
    }

    const TOKENS = {      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l1)',
      layer: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      error: 'var(--dsw-alias-state-error-primary)',
      brand: 'var(--dsw-alias-brand-primary)',
    }

    async function rpc(action, payload) {
      const response = await fetch(RPC_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-cleanup': '1' },
        body: JSON.stringify({ action, payload }),
      })
      if (!response.ok) throw new Error(`The cleanup endpoint answered ${response.status}.`)
      const body = await response.json()
      if (body === null || body.ok !== true) {
        const failure = new Error(body?.error ?? 'The cleanup endpoint failed.')
        failure.code = body?.code
        throw failure
      }
      return body.value
    }

    const FALLBACK = DICTIONARIES.en
    const COMPOSED = new Set(['confirmDelete', 'sessionsUnit', 'itemsUnit', 'tempHint', 'skippedSummary', 'purgeConfirm'])

    function createTranslator(ctx) {
      let bound
      let registered = false

      const bindLocale = () => {
        let locale
        try {
          locale = ctx.get('locale')
        } catch {
          return
        }
        if (locale === undefined) return
        if (!registered && typeof locale.register === 'function') {
          registered = true
          const registerAll = () => {
            const disposers = []
            for (const [localeId, dict] of Object.entries(DICTIONARIES)) {
              try {
                const dispose = locale.register('session-del', localeId, dict)
                if (typeof dispose === 'function') disposers.push(dispose)
              } catch {
                // A locale the runtime refuses simply stays on English.
              }
            }
            return () => {
              for (const dispose of disposers) {
                try {
                  dispose()
                } catch {
                  // Already gone.
                }
              }
            }
          }
          try {
            if (typeof ctx.effect === 'function') ctx.effect(registerAll)
            else registerAll()
          } catch {
            // Registration is optional: the English table below still renders.
          }
        }
        if (bound === undefined && typeof locale.bind === 'function') {
          try {
            bound = locale.bind('session-del')
          } catch {
            // Stay on the fallback table.
          }
        }
      }

      bindLocale()
      const read = (key) => {
        if (bound === undefined) {
          // A late locale service or a runtime without eager services can still
          // start translating as soon as the service is reachable.
          bindLocale()
        }
        if (bound !== undefined) {
          try {
            const value = bound(key)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch {
            // Fall through to the English table.
          }
        }
        return FALLBACK[key] ?? key
      }
      const t = {}
      for (const key of Object.keys(FALLBACK)) {
        if (COMPOSED.has(key)) continue
        Object.defineProperty(t, key, { get: () => read(key), enumerable: true })
      }
      t.confirmDelete = count => `${read('confirmDeleteText')} (${count})`
      t.sessionsUnit = count => `${count} ${read('sessionWord')}`
      t.itemsUnit = count => `${count} ${read('itemWord')}`
      t.tempHint = hours => `${read('tempHintText')} (${hours} h)`
      t.skippedSummary = skipped => {
        const items = (skipped ?? []).filter(s => s?.code)
        if (items.length === 0) return ''
        return `(${items.length} ${read('skippedLabel')}): ${items.map(s => skipText(t, s)).join('; ')}`
      }
      return t
    }

    /** Localized text for one refused Session. */
    function skipText(t, skipped) {
      switch (skipped?.code) {
        case 'not-archived':
          return t.reasonNotArchived
        case 'running':
          return t.reasonRunning
        case 'archive-record':
          return t.reasonArchiveRecord
        case 'delete-failed':
          return t.reasonDeleteFailed
        case 'rollback-incomplete':
          return t.reasonRollbackIncomplete
        case 'descendant-limit':
          return t.reasonDescendantLimit
        default:
          return typeof skipped?.code === 'string' ? `${t.errorUnknown} (${skipped.code})` : t.errorUnknown
      }
    }

    /** Localized text for one non-fatal restore warning. */
    function warningText(t, warning) {
      switch (warning?.code) {
        case 'workspace-missing':
          return t.warnWorkspaceMissing
        case 'reattach':
          return t.warnReattach
        case 'rearchive':
          return t.warnRearchive
        case 'position-lost':
        case 'position':
          return t.warnPositionLost
        case undefined:
          return t.warnUnknown
        default:
          return `${t.warnUnknown} (${warning.code})`
      }
    }

    /** Localized text for one restore failure entry. */
    function restoreFailureText(t, failure) {
      switch (failure?.code) {
        case 'invalid-entry':
          return t.restoreInvalidEntry
        case 'restore-conflict':
          return t.restoreConflict
        case 'restore-missing':
          return t.restoreMissing
        case undefined:
          return t.restoreMoveFailed
        default:
          return failure.code === 'restore-failed'
            ? t.restoreMoveFailed
            : `${t.restoreMoveFailed} (${failure.code})`
      }
    }

    /** Short suffix for non-fatal warnings returned by a successful RPC. */
    function warningSummary(t, value) {
      const warnings = Array.isArray(value?.warnings) ? value.warnings : []
      if (warnings.length === 0) return ''
      return ` (${warnings.length} ${t.warningsLabel}: ${warnings.map(item => warningText(t, item)).join('; ')})`
    }

    /** Localized text for one failed request. */
    function failureText(t, failure) {
      switch (failure?.code) {
        case 'no-selection':
          return t.reasonNoSelection
        case 'invalid-batch':
          return t.reasonInvalidBatch
        case 'invalid-manifest':
          return t.reasonInvalidManifest
        case 'busy':
          return t.reasonBusy
        case 'rollback-incomplete':
          return t.reasonRollbackIncomplete
        case 'not-archived':
          return t.reasonNotArchived
        case 'running':
          return t.reasonRunning
        case 'archive-record':
          return t.reasonArchiveRecord
        case 'delete-failed':
          return t.reasonDeleteFailed
        case 'registry-unavailable':
          return t.reasonRegistryUnavailable
        default:
          return typeof failure?.code === 'string' ? `${t.errorUnknown} (${failure.code})` : t.errorUnknown
      }
    }

    function formatBytes(bytes) {
      const value = typeof bytes === 'number' ? bytes : 0
      if (value < 1024) return `${value} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let size = value / 1024
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return `${size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
    }

    function formatTime(value, fallback) {
      const ms = typeof value === 'number' ? value : (typeof value === 'string' ? Date.parse(value) : NaN)
      if (!Number.isFinite(ms)) return fallback
      try {
        return new Date(ms).toLocaleString()
      } catch {
        return fallback
      }
    }

    function trashTitle(t, batch) {
      if (batch.corrupt === true) return `${t.trashCorrupt} · ${batch.batchId}`
      const base = batch.kind === 'temp'
        ? `${t.tempHeading} · ${t.itemsUnit((batch.temp ?? []).length)}`
        : `${t.sessionsUnit((batch.sessions ?? []).length)}`
      if (batch.phase === 'partial') return `${t.trashPartial} · ${base}`
      if (batch.phase === 'deleting' || batch.phase === 'moving' || batch.phase === 'rollback-failed') {
        return `${t.trashIncomplete} · ${base}`
      }
      return base
    }

    const styles = {
      section: { display: 'flex', flexDirection: 'column', gap: 20, padding: '4px 0 24px', color: TOKENS.text },
      heading: { fontSize: 18, fontWeight: 600, margin: 0 },
      lead: { margin: 0, color: TOKENS.muted, fontSize: 13, lineHeight: 1.6, maxWidth: 680 },
      block: { display: 'flex', flexDirection: 'column', gap: 10 },
      blockHead: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      blockTitle: { fontSize: 14, fontWeight: 600, margin: 0 },
      counter: { color: TOKENS.muted, fontSize: 12 },
      hint: { color: TOKENS.muted, fontSize: 12, margin: 0, lineHeight: 1.6 },
      row: {
        display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px',
        border: `1px solid ${TOKENS.border}`, borderRadius: 10, background: TOKENS.layer,
      },
      rowMain: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 },
      rowTitle: { fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      rowMeta: { fontSize: 11, color: TOKENS.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      button: {
        appearance: 'none', border: `1px solid ${TOKENS.border}`, background: TOKENS.layer2,
        color: TOKENS.text, borderRadius: 8, padding: '6px 12px', fontSize: 12, cursor: 'pointer',
        fontFamily: 'inherit',
      },
      buttonPrimary: {
        appearance: 'none', border: `1px solid ${TOKENS.brand}`, background: TOKENS.brand,
        color: '#ffffff', borderRadius: 8, padding: '6px 12px', fontSize: 12, cursor: 'pointer',
        fontFamily: 'inherit',
      },
      buttonSmall: {
        appearance: 'none', border: `1px solid ${TOKENS.border}`, background: 'transparent',
        color: TOKENS.text, borderRadius: 7, padding: '4px 10px', fontSize: 12, cursor: 'pointer',
        fontFamily: 'inherit',
      },
      error: { color: TOKENS.error, fontSize: 12, margin: 0 },
      notice: { color: TOKENS.muted, fontSize: 12, margin: 0 },
      empty: { color: TOKENS.muted, fontSize: 12, margin: 0, padding: '8px 0' },
      confirmBar: {
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        padding: '10px 12px', borderRadius: 10, border: `1px solid ${TOKENS.brand}`,
        background: TOKENS.layer2, fontSize: 12,
      },
      roots: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, color: TOKENS.muted, wordBreak: 'break-all' },
    }

    function Button({ variant, children, ...rest }) {
      const style = variant === 'primary' ? styles.buttonPrimary : (variant === 'small' ? styles.buttonSmall : styles.button)
      return h('button', { type: 'button', style, ...rest }, children)
    }

    function CleanupPage({ dictionary, refreshSessions }) {
      const t = dictionary
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [selected, setSelected] = useState([])
      const [pendingAction, setPendingAction] = useState(null)

      const loadState = useCallback(async () => {
        try {
          const next = await rpc('state')
          setState(next)
          setSelected(previous => previous.filter(id => (next.archived ?? []).some(row => row.id === id)))
          return ''
        } catch (failure) {
          return failureText(t, failure)
        }
      }, [t])

      const refresh = useCallback(async () => {
        const failure = await loadState()
        if (failure !== '') setError(failure)
        else setError('')
        return failure
      }, [loadState])

      useEffect(() => {
        refresh()
      }, [refresh])

      const perform = useCallback(async (task, message, options) => {
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const value = await task()
          // The mutation already succeeded; a failed state refresh must not be
          // mistaken for a failed deletion or restore.
          const stateFailure = await loadState()
          if (typeof refreshSessions === 'function') {
            try {
              await refreshSessions(options)
            } catch {
              // The Host announcements still drop the rows they can.
            }
          }
          const raw = typeof message === 'function' ? message(value) : { text: message ?? t.done }
          const outcome = typeof raw === 'string' ? { text: raw } : (raw ?? { text: t.done })
          const errors = []
          if (stateFailure !== '') errors.push(`${t.refreshFailed} (${stateFailure})`)
          if (outcome.error === true) errors.push(outcome.text ?? t.errorUnknown)
          else if (typeof outcome.text === 'string' && outcome.text !== '') setNotice(outcome.text)
          if (errors.length > 0) setError(errors.join(' '))
          return value
        } catch (failure) {
          setError(failureText(t, failure))
          return undefined
        } finally {
          setBusy(false)
          setPendingAction(null)
        }
      }, [loadState, refreshSessions, t])

      const archived = state?.archived ?? []
      const trash = state?.trash ?? []
      const temp = state?.temp ?? []
      const leftovers = state?.leftovers ?? []
      const allSelected = archived.length > 0 && selected.length === archived.length
      const trashBytes = useMemo(() => trash.reduce((sum, batch) => sum + (batch.bytes ?? 0), 0), [trash])
      const tempBytes = useMemo(() => temp.reduce((sum, item) => sum + (item.bytes ?? 0), 0), [temp])

      const toggle = useCallback((id) => {
        setSelected(previous => previous.includes(id) ? previous.filter(value => value !== id) : [...previous, id])
      }, [])

      const requestDelete = () => {
        if (selected.length === 0) return
        setPendingAction({ kind: 'delete', ids: selected })
      }

      const confirmPending = () => {
        if (pendingAction === null) return
        if (pendingAction.kind === 'delete') {
          const ids = pendingAction.ids
          perform(
            () => rpc('deleteSessions', { ids }),
            result => {
              const deletedCount = result?.deleted?.length ?? 0
              const cleanedCount = result?.cleaned?.length ?? 0
              const removed = deletedCount + cleanedCount
              const skippedMsg = t.skippedSummary(result?.skipped)
              let text
              if (removed === 0) {
                text = skippedMsg ? `${t.nothingChanged} ${skippedMsg}` : t.nothingChanged
              } else {
                const base = deletedCount === 0 ? t.cleaned : t.done
                text = skippedMsg ? `${base} ${skippedMsg}` : base
              }
              text += warningSummary(t, result)
              return { text, error: removed === 0 }
            },
            { refresh: false },
          )
          return
        }
        if (pendingAction.kind === 'empty') {
          perform(() => rpc('emptyTrash'), result => {
            const count = result?.batches ?? 0
            if (count === 0) return { text: t.nothingChanged, error: true }
            return { text: `${t.done} (${t.itemsUnit(count)})` }
          }, { refresh: false })
          return
        }
        if (pendingAction.kind === 'temp') {
          const names = pendingAction.names
          perform(
            () => rpc('purgeTemp', { names }),
            result => {
              const moved = result?.moved?.length ?? 0
              if (moved === 0) {
                return { text: `${t.nothingChanged}${warningSummary(t, result)}`, error: true }
              }
              return { text: `${t.done}${warningSummary(t, result)}` }
            },
            { refresh: false },
          )
        }
      }

      return h('div', { style: styles.section },
        h('div', { style: styles.block },
          h('h2', { style: styles.heading }, t.heading),
          h('p', { style: styles.lead }, t.lead),
        ),

        h('div', { style: styles.blockHead },
          h(Button, { onClick: () => refresh(), disabled: busy }, busy ? t.loading : t.refresh),
          error !== '' ? h('p', { style: styles.error }, error) : null,
          error === '' && notice !== '' ? h('p', { style: styles.notice }, notice) : null,
        ),

        h('div', { style: styles.block },
          h('div', { style: styles.blockHead },
            h('h3', { style: styles.blockTitle }, t.archivedHeading),
            h('span', { style: styles.counter }, t.sessionsUnit(archived.length)),
            archived.length > 0 ? h(Button, {
              variant: 'small',
              onClick: () => setSelected(allSelected ? [] : archived.map(row => row.id)),
              disabled: busy,
            }, t.selectAll) : null,
            selected.length > 0 ? h(Button, {
              variant: 'primary',
              onClick: requestDelete,
              disabled: busy,
            }, `${t.deleteSelected} (${selected.length})`) : null,
          ),
          pendingAction?.kind === 'delete' ? h('div', { style: styles.confirmBar },
            h('span', null, t.confirmDelete(pendingAction.ids.length)),
            h(Button, { variant: 'primary', onClick: confirmPending, disabled: busy }, t.confirm),
            h(Button, { onClick: () => setPendingAction(null), disabled: busy }, t.cancel),
          ) : null,
          archived.length === 0
            ? h('p', { style: styles.empty }, t.archivedEmpty)
            : archived.map(row => h('label', { key: row.id, style: styles.row },
              h('input', {
                type: 'checkbox',
                checked: selected.includes(row.id),
                onChange: () => toggle(row.id),
                disabled: busy,
                style: { marginTop: 2 },
              }),
              h('span', { style: styles.rowMain },
                h('span', { style: styles.rowTitle }, row.title ?? row.id),
                h('span', { style: styles.rowMeta },
                  [row.cwd, formatTime(row.createdAt, ''), row.missing === true ? t.missingFiles : formatBytes(row.bytes)].filter(Boolean).join(' · ')),
                h('span', { style: styles.rowMeta }, row.id),
              ),
            )),
        ),

        h('div', { style: styles.block },
          h('div', { style: styles.blockHead },
            h('h3', { style: styles.blockTitle }, t.trashHeading),
            h('span', { style: styles.counter }, `${trash.length} · ${formatBytes(trashBytes)}`),
            trash.length > 0 ? h(Button, {
              variant: 'small',
              onClick: () => setPendingAction({ kind: 'empty' }),
              disabled: busy,
            }, t.emptyTrash) : null,
          ),
          pendingAction?.kind === 'empty' ? h('div', { style: styles.confirmBar },
            h('span', null, t.confirmEmpty),
            h(Button, { variant: 'primary', onClick: confirmPending, disabled: busy }, t.confirm),
            h(Button, { onClick: () => setPendingAction(null), disabled: busy }, t.cancel),
          ) : null,
          trash.length === 0
            ? h('p', { style: styles.empty }, t.trashEmpty)
            : trash.map(batch => h('div', { key: batch.batchId, style: styles.row },
              h('span', { style: styles.rowMain },
                h('span', { style: styles.rowTitle }, trashTitle(t, batch)),
                h('span', { style: styles.rowMeta },
                  (batch.sessions ?? []).map(entry => entry.id).concat((batch.temp ?? []).map(entry => entry.name)).join(', ')),
                h('span', { style: styles.rowMeta },
                  [formatTime(batch.createdAt, batch.batchId), formatBytes(batch.bytes)].join(' · ')),
              ),
              batch.corrupt === true ? null : h(Button, {
                variant: 'small',
                onClick: () => perform(
                  () => rpc('restore', { batchId: batch.batchId }),
                  result => {
                    const failed = Array.isArray(result?.failed) ? result.failed : []
                    const suffix = warningSummary(t, result)
                    if (failed.length > 0) {
                      return {
                        text: `${t.restoreIncomplete} ${failed.map(item => `${item.id}: ${restoreFailureText(t, item)}`).join('; ')}${suffix}`,
                        error: true,
                      }
                    }
                    return { text: `${t.done}${suffix}` }
                  },
                ),
                disabled: busy,
              }, t.restore),
            )),
        ),

        h('div', { style: styles.block },
          h('div', { style: styles.blockHead },
            h('h3', { style: styles.blockTitle }, t.tempHeading),
            h('span', { style: styles.counter }, `${temp.length} · ${formatBytes(tempBytes)}`),
            temp.length > 0 ? h(Button, {
              variant: 'primary',
              onClick: () => setPendingAction({ kind: 'temp', names: temp.map(item => item.name) }),
              disabled: busy,
            }, t.purgeTemp) : null,
          ),
          h('p', { style: styles.hint }, t.tempHint(state?.tempAgeHours ?? 12)),
          pendingAction?.kind === 'temp' ? h('div', { style: styles.confirmBar },
            h('span', null, t.purgeConfirm(pendingAction.names.length)),
            h(Button, { variant: 'primary', onClick: confirmPending, disabled: busy }, t.confirm),
            h(Button, { onClick: () => setPendingAction(null), disabled: busy }, t.cancel),
          ) : null,
          temp.length === 0
            ? h('p', { style: styles.empty }, t.tempEmpty)
            : temp.map(item => h('div', { key: item.name, style: styles.row },
              h('span', { style: styles.rowMain },
                h('span', { style: styles.rowTitle }, item.name),
                h('span', { style: styles.rowMeta },
                  [formatBytes(item.bytes), formatTime(item.mtime, '')].filter(Boolean).join(' · ')),
              ),
            )),
        ),

        leftovers.length > 0 ? h('div', { style: styles.block },
          h('div', { style: styles.blockHead },
            h('h3', { style: styles.blockTitle }, t.leftoversHeading),
            h('span', { style: styles.counter }, t.sessionsUnit(leftovers.length)),
            h(Button, {
              variant: 'primary',
              onClick: () => perform(
                () => rpc('announceRemoved', {}),
                result => `${t.done} (${result?.announced ?? 0})`,
                { refresh: false },
              ),
              disabled: busy,
            }, t.leftoversRemove),
          ),
          h('p', { style: styles.hint }, t.leftoversHint),
          leftovers.map(row => h('div', { key: row.id, style: styles.row },
            h('span', { style: styles.rowMain },
              h('span', { style: styles.rowTitle }, row.id),
              h('span', { style: styles.rowMeta }, formatTime(row.createdAt, '') || t.missingFiles),
            ),
          )),
        ) : null,

        state?.roots ? h('div', { style: styles.block },
          h('h3', { style: styles.blockTitle }, t.roots),
          h('div', { style: styles.roots },
            h('span', null, `home · ${state.roots.home}`),
            h('span', null, `sessions · ${state.roots.sessions}`),
            h('span', null, `trash · ${state.roots.trash}`),
            h('span', null, `temp · ${state.roots.temp}`),
          ),
        ) : null,
      )
    }

    function SessionDeleteAction({ sessionId, dictionary, refreshSessions, ...props }) {
      const t = dictionary
      // The row's slot hands us the Workspace snapshot, so the entry can stay
      // hidden on every Session it would refuse. An unreadable snapshot falls
      // back to showing it: the Host still refuses and explains why.
      let archived
      try {
        archived = typeof props.useWorkspaces === 'function' ? props.useWorkspaces(state => state) : undefined
      } catch {
        archived = undefined
      }
      const archivedIds = archived?.archivedSessionIds ?? archived?.archived
      const [busy, setBusy] = useState(false)
      const [failure, setFailure] = useState('')

      const remove = useCallback(async (event) => {
        event?.preventDefault?.()
        event?.stopPropagation?.()
        if (busy || typeof sessionId !== 'string' || sessionId === '') return
        if (typeof window.confirm === 'function' && !window.confirm(t.confirmDeleteText)) return
        setBusy(true)
        setFailure('')
        try {
          const result = await rpc('deleteSessions', { ids: [sessionId] })
          // No list pull here: the Host announced the removal, and re-listing a
          // resident Session would bring the row straight back.
          if (typeof refreshSessions === 'function') {
            try {
              await refreshSessions({ refresh: false })
            } catch {
              // The deletion already succeeded; a refresh hiccup is not a failure.
            }
          }
          const skipped = Array.isArray(result?.skipped) ? result.skipped : []
          const removed = (result?.deleted?.length ?? 0) + (result?.cleaned?.length ?? 0)
          if (removed === 0) {
            const reason = skipped.length > 0
              ? skipped.map(item => skipText(t, item)).join('; ')
              : t.nothingChanged
            setFailure(reason)
          } else if (skipped.length > 0) {
            setFailure(skipped.map(item => skipText(t, item)).join('; '))
          }
        } catch (error) {
          setFailure(failureText(t, error))
        } finally {
          setBusy(false)
        }
      }, [busy, refreshSessions, sessionId, t])
      if (Array.isArray(archivedIds) && !archivedIds.includes(sessionId)) return null

      const label = busy
        ? t.deleting
        : (failure !== '' ? `${t.failed}: ${failure}` : t.menuDelete)
      const title = failure !== '' ? failure : t.menuDelete

      return h('button', {
        type: 'button',
        role: 'menuitem',
        onClick: remove,
        disabled: busy,
        title,
        style: {
          appearance: 'none',
          display: 'block',
          width: '100%',
          textAlign: 'left',
          border: 0,
          background: 'transparent',
          color: TOKENS.error,
          font: 'inherit',
          fontSize: 12,
          padding: '6px 10px',
          borderRadius: 6,
          cursor: busy ? 'default' : 'pointer',
          opacity: busy ? 0.6 : 1,
        },
      }, label)
    }

    return {
      // `locale` is async behind the desktop bridge; injecting it makes Cordis
      // wait until it is provided, otherwise `ctx.get('locale')` ran too early
      // and the UI stayed on the English fallback for the whole page lifetime.
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionary = createTranslator(ctx)
        // A deleted Session must not be pulled back: the Host already announced
        // its removal, and re-listing a resident Session would resurrect the row.
        // Everything else re-lists first, then hides whatever is still retired.
        const refreshSessions = async (options = {}) => {
          if (options.refresh !== false) {
            const sessions = ctx.get('sessions')
            if (sessions !== undefined && typeof sessions.refresh === 'function') {
              try {
                await sessions.refresh()
              } catch {
                // The announcement below still drops the rows it can.
              }
            }
          }
          try {
            await rpc('replayRemovals')
          } catch {
            // Older Host halves have no such action.
          }
        }
        // A page that opens later still has to forget rows deleted earlier.
        setTimeout(() => {
          rpc('replayRemovals').catch(() => {})
        }, 2500)

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'session-del',
          order: 16,
          label: () => dictionary.nav,
        }, props => h(CleanupPage, { ...props, dictionary, refreshSessions })))

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-del-delete',
          order: 90,
          label: () => dictionary.menuDelete,
        }, props => {
          try {
            return h(SessionDeleteAction, { ...props, dictionary, refreshSessions })
          } catch {
            return null
          }
        }))
      },
    }
  },
})
