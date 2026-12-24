import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { useLanguage } from '../../i18n.js'
import { useStore } from '../../store.js'
import { Icon } from '../../ui/Icon.jsx'
import css from './LibrarySwitch.module.css'

export function LibrarySwitch({ enabled, sourceId, locked, onToggle, onSourceChange }) {
  const zh = useLanguage().startsWith('zh')
  const { api } = useStore.getState()
  const [sources, setSources] = useState([])

  useEffect(() => {
    if (!enabled) return
    void api('kbOverview').then(ov => setSources((ov?.sources || []).filter(s => s.enabled))).catch(() => {})
  }, [enabled])

  return (
    <div className={css.wrap}>
      <button type="button" className={clsx(css.toggle, enabled && css.toggleOn)} aria-pressed={enabled}
        disabled={locked} title={zh ? '开启后本次提问检索本地知识库并附带原文引用（不干扰普通 Agent 对话）' : 'Query your local knowledge library with citations'}
        onClick={() => onToggle(!enabled)}>
        <Icon name="database-outline" size={14} />
        <span>{zh ? '知识库' : 'Library'}</span>
      </button>
      {enabled && sources.length > 0 && (
        <select className={css.scope} value={sourceId} disabled={locked}
          aria-label={zh ? '知识库范围' : 'Library scope'}
          onChange={e => onSourceChange(e.target.value)}>
          <option value="">{zh ? '全部来源' : 'All sources'}</option>
          {sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      )}
    </div>
  )
}
