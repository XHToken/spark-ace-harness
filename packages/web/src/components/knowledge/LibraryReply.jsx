import { useState } from 'react'
import clsx from 'clsx'
import { useLanguage, useTranslation } from '../../i18n.js'
import { useStore } from '../../store.js'
import { Button } from '../../ui/primitives.jsx'
import { Icon } from '../../ui/Icon.jsx'
import { FileTypeIcon } from '../../ui/FileTypeIcon.jsx'
import { Markdown } from '../../ui/Markdown.jsx'
import css from './LibraryReply.module.css'

function downloadBase64({ name, content }) {
  const bytes = Uint8Array.from(atob(content), c => c.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes]))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 15_000)
}

export function LibraryTurn({ turn }) {
  const zh = useLanguage().startsWith('zh')
  const { api, guard } = useStore.getState()
  const [openIdx, setOpenIdx] = useState(null)
  const [saved, setSaved] = useState(false)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(null)
  const active = openIdx !== null ? turn.hits?.[openIdx] : null

  const doExport = format => void guard(async () => {
    const file = await api('kbExport', {
      token: turn.exportToken,
      format,
      title: turn.query.slice(0, 24),
      question: turn.query,
      answer: turn.answer,
      citations: turn.hits,
    })
    downloadBase64(file)
  })

  const saveAsNote = () => void guard(async () => {
    const refs = (turn.hits || []).map((h, i) => `- [${i + 1}] ${h.title} (${h.location})`).join('\n')
    const content = `## 问题\n\n${turn.query}\n\n## 结论\n\n${turn.answer}${refs ? `\n\n## 参考来源\n\n${refs}` : ''}`
    await api('kbSaveNoteDoc', { title: turn.query.slice(0, 32), content, tags: ['对话沉淀'] })
    setSaved(true)
  })

  const checkEvidence = () => void guard(async () => {
    setChecking(true)
    try {
      const evidence = await api('kbChatEvidence', turn.conversationId, turn.id)
      setChecked(evidence)
    } finally {
      setChecking(false)
    }
  })

  return (
    <div className={css.turn}>
      <div className={css.userRow}>
        <div className={css.userBubble}>
          <span className={css.modeTag}>
            <Icon name="database-outline" size={11} />
            <span>{turn.sourceName || (zh ? '知识库' : 'Library')}</span>
          </span>
          <span>{turn.query}</span>
        </div>
      </div>

      <div className={css.answerWrap}>
        <Markdown text={turn.answer} />
        {turn.hits?.length > 0 && (
          <div className={css.citations}>
            {turn.hits.map((hit, idx) => (
              <button key={hit.ref} type="button"
                className={clsx(css.citationBtn, openIdx === idx && css.citationBtnActive)}
                onClick={() => setOpenIdx(cur => (cur === idx ? null : idx))}>
                <span className={css.citationNum}>[{idx + 1}]</span>
                <FileTypeIcon path={hit.title} size={14} />
                <span className={css.citationTitle}>{hit.title}</span>
              </button>
            ))}
          </div>
        )}
        {active && (
          <div className={css.excerpt}>
            <div className={css.excerptMeta}>
              <span>{active.sourceName} · {active.title} · {active.location}</span>
              <button type="button" className={css.actionBtn} style={{ height: 20, padding: '0 6px' }} onClick={() => setOpenIdx(null)}>
                {zh ? '收起' : 'Hide'}
              </button>
            </div>
            <pre className={css.excerptText}>{active.text}</pre>
          </div>
        )}
        <div className={css.actions}>
          {turn.hits?.length > 0 && (
            <button type="button" className={css.actionBtn} disabled={checking} onClick={checkEvidence}>
              <Icon name="shield-outline" size={12} />
              <span>{checking ? (zh ? '核对中…' : 'Checking…') : (zh ? '核对原文' : 'Verify source')}</span>
            </button>
          )}
          <button type="button" className={css.actionBtn} disabled={saved} onClick={saveAsNote}>
            <Icon name={saved ? 'check-outline' : 'save-outline'} size={12} />
            <span>{saved ? (zh ? '已沉淀' : 'Saved') : (zh ? '沉淀为笔记' : 'Save note')}</span>
          </button>
          {turn.hits?.length > 0 && (
            <>
              <button type="button" className={css.actionBtn} onClick={() => doExport('docx')}>
                <Icon name="download-outline" size={12} />
                <span>Word</span>
              </button>
              <button type="button" className={css.actionBtn} onClick={() => doExport('xlsx')}>
                <Icon name="download-outline" size={12} />
                <span>Excel</span>
              </button>
            </>
          )}
        </div>
        {checked && <div className={css.evidenceNotice}>{zh ? `已核对 ${checked.length} 份原文，来源未发生变化` : `Verified ${checked.length} sources with no changes`}</div>}
      </div>
    </div>
  )
}

export function LibraryPending({ conversationId, pending }) {
  const t = useTranslation()
  const zh = useLanguage().startsWith('zh')
  const { confirmLibraryChat, cancelLibraryChat } = useStore.getState()
  const [selected, setSelected] = useState(() => new Set((pending.preview?.hits || []).map(h => h.ref)))
  const [redact, setRedact] = useState(true)

  if (pending.working) {
    return (
      <div className={css.turn}>
        <div className={css.userRow}>
          <div className={css.userBubble}>
            <span className={css.modeTag}><Icon name="database-outline" size={11} /><span>{zh ? '知识库' : 'Library'}</span></span>
            <span>{pending.query}</span>
          </div>
        </div>
        <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-secondary)' }}>
          {zh ? '正在检索本地知识库并生成带引用的回答…' : 'Searching local library and drafting cited answer…'}
        </div>
      </div>
    )
  }

  if (!pending.preview) return null
  const { preview } = pending
  return (
    <div className={css.previewCard}>
      <strong>
        {zh
          ? `向外部模型 (${preview.origin} · ${preview.modelId}) 发送 ${selected.size} 条知识库片段前请确认`
          : `Confirm sending ${selected.size} library excerpts to ${preview.origin}`}
      </strong>
      {preview.hits.map((h, i) => (
        <label key={h.ref} style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
          <input type="checkbox" checked={selected.has(h.ref)}
            onChange={e => setSelected(cur => { const next = new Set(cur); e.target.checked ? next.add(h.ref) : next.delete(h.ref); return next })} />
          <span><strong>[{i + 1}] {h.title}</strong> ({h.location}): {h.text.slice(0, 120)}…</span>
        </label>
      ))}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <input type="checkbox" checked={redact} onChange={e => setRedact(e.target.checked)} />
          <span>{zh ? '发送前经本机脱敏引擎脱敏' : 'Redact locally before sending'}</span>
        </label>
        <div style={{ display: 'flex', gap: 6 }}>
          <Button size="sm" variant="ghost" onClick={() => cancelLibraryChat(conversationId)}>{t('取消')}</Button>
          <Button size="sm" variant="primary" disabled={!selected.size}
            onClick={() => void confirmLibraryChat(conversationId, [...selected], redact)}>
            {zh ? '确认发送' : 'Confirm'}
          </Button>
        </div>
      </div>
    </div>
  )
}
