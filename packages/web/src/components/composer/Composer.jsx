import { useLanguage, useTranslation } from '../../i18n.js'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { useStore } from '../../store.js'
import { Icon } from '../../ui/Icon.jsx'
import { FileTypeIcon, fileExtension } from '../../ui/FileTypeIcon.jsx'
import css from '../../ui/InputBar.module.css'
import { PermissionSelect } from './PermissionSelect.jsx'
import { ModelSelect } from './ModelSelect.jsx'
import { LibrarySwitch } from './LibrarySwitch.jsx'
import { ContextUsage } from './ContextUsage.jsx'
import { CommandMenu, slashCommands } from './CommandMenu.jsx'
import fileCss from '../../ui/FileCard.module.css'
import railCss from '../../ui/AttachmentRail.module.css'
import dropCss from '../../ui/DropOverlay.module.css'
import attachmentsCss from '../../ui/ComposerAttachments.module.css'

const ACCEPT = '.docx,.xlsx,.xlsm,.csv,.tsv,.pdf,.txt,.md,.pptx,.json'

function FileCard({ file, onRemove }) {
  const t = useTranslation()
  return (
    <div className={railCss.item} title={file.name}>
      <div className={fileCss.card}>
        <span className={fileCss.icon}>{file.path ? <FileTypeIcon path={file.name} size={28} /> : <span className={fileCss.spinner} aria-label={t("上传中")} />}</span>
        <span className={fileCss.body}>
          <span className={fileCss.name}>{file.name}</span>
          <span className={fileCss.meta}>{file.path ? fileExtension(file.name).toUpperCase() : t("上传中…")}</span>
        </span>
        <button type="button" className={fileCss.remove} aria-label={t("移除 §0", file.name)} onClick={onRemove}><Icon name="close-fill" size={12} /></button>
      </div>
    </div>
  )
}

const SEND = 'M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z'

/** deepseek-harness InputBar: auto-growing draft, attachment rail, permission and model selectors, and the primary send/stop button. */
export function Composer({ hero, running, conversation }) {
  const t = useTranslation(), language = useLanguage()
  const [text, setText] = useState(''), [files, setFiles] = useState([]), [dragging, setDragging] = useState(false), [sending, setSending] = useState(false)
  const composing = useRef(false), input = useRef(null), area = useRef(null)
  const { send, stop, guard, upload, askLibrary, setLibraryMode } = useStore.getState()
  const library=useStore(s=>conversation ? s.library[conversation.id] : s.libraryDraft)
  const libraryOn=!!library?.enabled && !conversation?.kbScope
  const waiting=!!library?.pending && !library.pending.error
  const building=useStore(s=>!!s.kbBuild?.running)
  const zh=language.startsWith('zh')
  const last=conversation?.libraryTurns?.at(-1)
  const canFollow=last && last.scope===(library?.scope || '') && last.after===conversation.messages.length
  useEffect(()=>{
    if(libraryOn && !waiting && !running)area.current?.focus()
  },[libraryOn,waiting,running])
  const templates = useStore(state => state.templates), skills = useStore(state => state.skills)
  const anchor = `--composer-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const [active, setActive] = useState(0), [dismissed, setDismissed] = useState(null)
  const commands = libraryOn || /^\/kb$/i.test(text.trim()) || dismissed === text ? [] : slashCommands({ text, templates, skills, language })
  const pick = item => { setText(`/${item.command} `); setActive(0); area.current.focus() }
  useLayoutEffect(() => {
    const node = area.current
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [text])
  const attach = list => {
    if(libraryOn) {
      useStore.setState({error:zh?'知识库模式只检索已建库资料。请关闭开关后再添加附件。':'Turn off library mode to attach files.'})
      return
    }
    const chosen = [...list].map(file => ({ file, name: file.name, id: crypto.randomUUID(), path: null }))
    if (!chosen.length) return
    setFiles(current => [...current, ...chosen])
    void guard(async () => {
      const paths = await upload(chosen.map(item => item.file))
      setFiles(current => current.map(item => { const index = chosen.findIndex(entry => entry.id === item.id); return index < 0 ? item : { ...item, path: paths[index] } }))
    }).then(() => setFiles(current => current.filter(item => !chosen.some(entry => entry.id === item.id) || item.path)))
  }
  const uploading = files.some(file => !file.path)
  const canSend = Boolean(text.trim()) && !uploading && !sending && !waiting && !(libraryOn && (running || building))
  const submit = () => {
    if (!canSend) return
    const command=/^\/kb(?:\s+|$)/i.test(text.trim())
    if (libraryOn || command) {
      if (conversation?.kbScope || running || files.length || building) {
        useStore.setState({error:zh?'请等待任务结束、移除附件并使用普通会话提问。':'Use an idle regular conversation without attachments.'})
        return
      }
      const value=text.trim().replace(/^\/kb(?:\s+|$)/i,'')
      if(value.length>400) {
        useStore.setState({error:zh?'知识库问题限 400 字，请缩短后重试。':'Use up to 400 characters.'})
        return
      }
      if(!libraryOn)setLibraryMode({enabled:true,scope:''})
      if(!value){setText('');return}
      setText('');setSending(true)
      void guard(async()=>{
        try { await askLibrary(value,{scope:libraryOn ? library.scope : '',follow:library?.follow}) }
        catch(e) { setText(value); throw e }
      }).finally(()=>setSending(false))
      return
    }
    const value = text.trim(), paths = files.map(file => file.path)
    setText(''); setFiles([]); setSending(true)
    void guard(() => send(value, paths)).finally(() => setSending(false))
  }
  const placeholder = libraryOn ? (zh ? '向本地知识库提问，可继续追问或要求导出 Excel、Word' : 'Ask the library, follow up or request an Excel or Word file') : running ? t("补充要求，会在下一步送达…") : hero ? t("说出想要的结果，可以拖入 Word、Excel、PDF 等文件；输入 / 使用模板或技能") : t("继续提要求，Enter 发送，Shift+Enter 换行，/ 使用模板或技能")
  return (
    <div className={clsx(css.root, hero && css.hero)}
      onDragOver={event => { if (!libraryOn && !running && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true) } }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false) }}
      onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); setDragging(false); attach(event.dataTransfer.files) } }}>
      {commands.length > 0 && <CommandMenu anchor={anchor} items={commands} active={Math.min(active, commands.length - 1)} onPick={pick} onHover={setActive} />}
      <div className={css.card} data-composer-card="" style={{ anchorName: anchor }} onClick={event => { if (event.target === event.currentTarget) area.current.focus() }}>
        {dragging && (
          <div className={dropCss.wrap} aria-hidden="true">
            <div className={dropCss.mask} />
            <div className={dropCss.title}>{t("松开即可添加文件")}</div>
            <div className={dropCss.desc}>{t("文件会复制到工作区，随下一条消息发送")}</div>
          </div>
        )}
        {files.length > 0 && (
          <div className={attachmentsCss.rail}><div className={railCss.root}><div className={railCss.rail}>
            {files.map(file => <FileCard key={file.id} file={file} onRemove={() => setFiles(current => current.filter(item => item !== file))} />)}
          </div></div></div>
        )}
        <div className={css.scroll}>
          <div className={css.grow}>
            <textarea ref={area} className={css.input} rows={1} value={text} aria-label={placeholder}
              style={{ display: 'block', width: '100%', border: 0, background: 'transparent', resize: 'none', overflow: 'hidden', fontSize: 'inherit', lineHeight: 'inherit' }}
              onChange={event => { setText(event.target.value); setActive(0) }}
              onPaste={event => { if (!running && event.clipboardData.files.length) { event.preventDefault(); attach(event.clipboardData.files) } }}
              onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
              onKeyDown={event => {
                if (composing.current || event.nativeEvent.isComposing || event.keyCode===229) return
                if (commands.length) {
                  const index = Math.min(active, commands.length - 1)
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setActive((index + (event.key === 'ArrowDown' ? 1 : commands.length - 1)) % commands.length); return }
                  if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); pick(commands[index]); return }
                  if (event.key === 'Escape') { event.preventDefault(); setDismissed(text); return }
                }
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() }
              }} />
            {!text && <div className={css.placeholder} aria-hidden="true">{placeholder}</div>}
          </div>
        </div>
        <div className={css.row}>
          <div className={css.tools}>
            <button type="button" className={css.add} aria-label={t("添加文件")} title={libraryOn ? (zh?'关闭知识库模式后可添加附件':'Turn off library mode to attach files') : running ? t("任务进行中，结束后再添加文件") : t("添加文件")} disabled={running || libraryOn} onClick={() => input.current.click()}>
              <Icon name="plus-outline" weight="medium" size={14} />
            </button>
            <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={event => { attach(event.target.files); event.target.value = '' }} />
            {!conversation?.kbScope && <LibrarySwitch enabled={libraryOn} scope={library?.scope || ''}
              follow={library?.follow} canFollow={canFollow} locked={running || waiting || sending || files.length>0}
              onChange={setLibraryMode} />}
            {!libraryOn && <div className={css.modes}><PermissionSelect locked={false} /></div>}
          </div>
          <div className={css.trailing}>
            <div className={css.standardControls}>
              {!libraryOn && <ContextUsage conversation={conversation} />}
              <ModelSelect locked={running || waiting} />
            </div>
            {running && (
              <button type="button" className={css.primary} aria-label={t("停止")} title={t("停止")} onClick={() => guard(stop)}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" /></svg>
              </button>
            )}
            {(!running || text.trim()) && (
              <button type="button" className={css.primary} aria-label={running ? t("插话") : t("发送")} title={running ? t("插话") : t("发送")} aria-busy={sending || !!library?.pending?.working} data-sending={sending ? '' : undefined} disabled={!canSend} onClick={submit}>
                {(sending || library?.pending?.working)
                  ? <svg className={css.sendingSpinner} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" /><path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
                  : <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d={SEND} fill="currentColor" /></svg>}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
