import { useState } from 'react'
import css from './Knowledge.module.css'

// An explicitly selected parent replaces its descendants. Choosing a child narrows
// the selection without ever expanding the scope to its siblings.
export function toggleFolder(checked, item, nodes) {
  if (checked.includes(item.id)) return checked.filter(id=>id!==item.id)
  const unique = checked.filter(id=>!item.parents?.includes(id) && !nodes.get(id)?.parents?.includes(item.id))
  return [...unique,item.id]
}

export function MailTree({ items, checked, select, expand, busy, errors, t }) {
  const [collapsed,setCollapsed] = useState([])
  const children = new Map()
  const counts = new Map()
  const selected = new Set(checked)
  for (const item of items) {
    const parent = item.parents?.at(-1)
    if (!children.has(parent)) children.set(parent,[])
    children.get(parent).push(item)
    if (selected.has(item.id)) {
      for (const id of item.parents || []) counts.set(id,(counts.get(id)||0)+1)
    }
  }
  function toggle(item) {
    if (!item.loaded) return expand(item)
    setCollapsed(ids=>ids.includes(item.id) ? ids.filter(id=>id!==item.id) : [...ids,item.id])
  }
  function branch(item,depth) {
    const nested = children.get(item.id) || []
    const opened = item.loaded && !collapsed.includes(item.id)
    const blocked = item.partial
    const disk = item.client === 'Coremail' && !item.logical
    const name = item.direct ? t('仅本层邮件','Direct messages only') :
      disk ? t('磁盘目录','Disk folder') + (item.name ? ' · ' + item.name : '') : item.name || item.client
    const hasChildren = item.recursive && (!item.loaded || nested.length || item.next != null)
    const count = counts.get(item.id)
    return <div key={item.id} className={depth ? css.mailChild : css.mailRoot}>
      <div className={css.mailNode} style={{paddingInlineStart:Math.min(depth,4)*10+6}}
        data-selected={selected.has(item.id) || undefined}>
        <label title={item.folder}>
          <input type="checkbox" checked={selected.has(item.id)} disabled={busy || blocked}
            onChange={()=>select(item.id)} />
          <strong>{name}</strong>
          <span>{item.partial ? t('未扫完','Partial') : item.count.toLocaleString() + t(' 封',' emails')}</span>
        </label>
        {!depth && <div className={css.mailPath}>{item.logical ? item.folder.split(' / ')[0] : item.folder}</div>}
        <div className={css.branchControls}>
          {!!hasChildren && <button type="button" aria-expanded={!!opened} disabled={busy}
            onClick={()=>toggle(item)}>{opened ? t('▾ 收起子目录','▾ Collapse') : t('▸ 展开子目录','▸ Show subfolders')}</button>}
          {!!count && <small>{t('已选','Selected')} {count}</small>}
          {!count && item.recursive && !blocked && <small>{t('含子目录','Recursive')}</small>}
        </div>
        {item.count>2000 && !blocked && <small>{t('将按每批 200 封处理','Batches of 200')}</small>}
        {blocked && <p>{hasChildren ? t('请展开后选择已完整扫描的子目录。','Choose fully scanned subfolders.') :
          t('此层无法再细分，请将所需邮件导出到较小的 EML 目录。','No smaller folders here. Export a smaller EML folder.')}</p>}
        {item.loaded && !blocked && !hasChildren && <p>{t('没有更多含邮件的子目录。','No more mail folders.')}</p>}
        {item.limited && <p>{t('目录未完整扫描，请手动选择下级路径。','Incomplete scan. Browse to a subfolder.')}</p>}
        {errors[item.id] && <p role="alert">{errors[item.id]}</p>}
      </div>
      {opened && <>
        {nested.map(child=>branch(child,depth+1))}
        {item.next != null && <button type="button" disabled={busy} className={css.showMore}
          onClick={()=>expand(item)}>{t('加载更多子目录','Load more subfolders')}</button>}
      </>}
    </div>
  }
  return <div className={css.mailTree}>{(children.get(undefined)||[]).map(item=>branch(item,0))}</div>
}
