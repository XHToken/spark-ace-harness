import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {readJson,writeJson} from '../engine/store.js'

const exportRequest=/(?:导出|下载|生成|制作|整理|保存|输出|做成|转成|转为|export|create).{0,50}(?:excel|xlsx|word|docx|表格|台账|简报|工作簿)|^(?:excel|xlsx|word|docx)(?:版|格式)?[。？?]?$/i
const dateWords=/(?:最近|过去|最新|近)\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*(?:[天日期]|个?(?:星期|礼拜|周))|今天|今日|昨天|昨日|前天|前日|上周|本周|上月|本月|上个月|这个月|20\d\d[-/.年]\d{1,2}[-/.月]\d{1,2}日?|20\d{6}/g
const metricWords=/新增用户数?|新增|活跃(?:用户|UV)?|日活|累计用户(?:数|量|规模)?|总用户(?:数|量)?|UV|PV|下载量/ig

// Only carry forward an earlier library question, never an answer, raw excerpt,
// attachment or ordinary chat message. The effective question is shown before sharing.
export function continueQuestion(text,previous,explicit=false) {
  if (!previous) return text
  const short=text.replace(/^(?:那换成|那(?:么)?|再看|换成|改成|还有|如果是|请问)/,'').replace(/(?:呢|怎么样|如何)?[?？。!！]*$/,'').trim()
  const dates=short.match(dateWords), metrics=short.match(metricWords)
  const [base,...recent]=previous.split('\n追问：')
  const remainder=short.replace(dateWords,'').replace(metricWords,'').replace(/[和及的、，\s]|趋势|统计|是什么样的|是多少|多少|表现|情况|数据/g,'')
  const onlyExport=exportRequest.test(text) && !text.replace(/(?:请|帮我|把|上面|上述|刚才|以上|这个|这些|结果|数据|内容|为|成|一份|一个|整理|导出|下载|生成|保存|转为|做成|输出|excel|xlsx|word|docx|表格|文档|报告|简报|格式|版|export|as|[?？。，\s])/ig,'')
  if (onlyExport) return base+' '+text
  if (!remainder && (dates || metrics)) {
    // Keep the product and requested time/metrics, dropping conversational filler
    // left behind when a follow-up replaces multiple metrics from one question.
    const originalMetrics=base.match(metricWords)
    const originalDates=base.match(dateWords)
    if (originalMetrics?.length && originalDates?.length) {
      const subject=base.replace(dateWords,' ').replace(metricWords,' ')
        .replace(/帮我|请问|请|统计一下|统计|分析一下|查询|看一下|看看|顺便说一下|表现怎么样|怎么样|是什么样的|如何|趋势|逐日|每天|每日|是多少|多少|截止|截至|导出(?:为)?\s*(?:Excel|Word)/gi,' ')
        .replace(/[，,。?？!！、]/g,' ').replace(/\s+/g,' ').replace(/(?:^|\s)(?:和|及|与|的)(?=\s|$)/g,' ').trim().replace(/的$/,'').trim()
      if (subject) {
        const when=dates ? '' : originalDates.join(' ')
        const what=metrics ? '' : [...new Set(originalMetrics)].join('、')
        return [subject,when,short,what].filter(Boolean).join(' ')
      }
    }
    let topic=base
    if (dates) topic=topic.replace(dateWords,' ').replace(/趋势|逐日|每天|每日/g,' ')
    if (metrics) topic=topic.replace(metricWords,' ')
    return (topic.replace(/[?？。!！]/g,' ').replace(/\s+/g,' ').trim()+' '+short).trim()
  }
  if (!explicit && !/^(?:它|该|上述|其中|刚才|前面|这[个些份]|那[么再]|继续|展开|具体说|为什么[?？]?$)|(?:呢[?？]?$)/.test(text)) return text
  return [base,...recent.slice(-1),text].join('\n追问：')
}

function summary(turn) {
  const {result, ...meta}=turn
  const {answer,sql,kind,cited,warnings}=result
  // Only retain the visible response. Raw source bodies and short-lived preview
  // and download capabilities must never end up in conversation files.
  return {...meta,archived:true,summary:{answer,sql,kind,cited,warnings,
    refs:(result.hits || []).map(h=>h.ref),exported:!!result.token}}
}

export class LibraryChat {
  pending=new Map()
  active=new Set()
  constructor(engine) { this.engine=engine }
  file(id) { return path.join(this.engine.conversations.directory(id),'library-chat.json') }
  async history(id) { return readJson(this.file(id),[]) }
  async view(id) {
    const conversation=await this.engine.snapshot(id)
    return {...conversation,libraryTurns:await this.history(id)}
  }
  async evidence(id,turnId) {
    const turn=(await this.history(id)).find(t=>t.id===turnId)
    const refs=turn?.summary?.refs
    if(!refs?.length)throw Error('没有可查阅的引用。')
    const kb=this.engine.knowledge
    const revision=kb.revision
    const hits=await kb.run('chatEvidence',{id:turn.scope,refs})
    if(revision!==kb.revision || hits.length!==refs.length)throw Error('原文已变更或来源已停用，请重新检索。')
    return hits
  }
  async save(id,turn) {
    const conversation=await this.engine.snapshot(id)
    if (conversation.run || conversation.messages.length!==turn.after) throw Error('会话已变化，请重新提问。')
    const history=await this.history(id)
    if (!history.length && !turn.after && conversation.title==='新对话') {
      conversation.title=turn.text.replace(/\s+/g,' ').slice(0,40)
    }
    await writeJson(this.file(id),[...history,summary(turn)])
    await this.engine.conversations.save(conversation)
    return turn
  }
  async ask(id,params) {
    if (this.active.has(id)) throw Error('请等待当前知识库问答完成。')
    this.active.add(id)
    try {
      const kb=this.engine.knowledge
      const token=params?.token
      if (token) {
        const turn=this.pending.get(token)
        if (!turn || turn.conversationId!==id) throw Error('确认已失效，请重新提问。')
        this.pending.delete(token)
        if (params.cancel) { kb.customQuestions.pending.delete(token); return null }
        const chat=await this.engine.snapshot(id)
        if(chat.run || chat.messages.length!==turn.after || chat.kbScope || kb.buildStatus?.running)
          throw Error('资料或会话已发生变化，请重新提问。')
        const result=await kb.customQuestions.submit({token,refs:params.refs,confirmed:params.confirmed})
        return await this.save(id,{...turn,result})
      }
      const {text,scope='',previousId,follow=false}=params || {}
      if(typeof text!=='string'||!text.trim()||text.length>400||typeof scope!=='string')throw Error('请输入 1 至 400 个字符的问题。')
      if (kb.buildStatus?.running) throw Error('知识库正在更新，请完成后再提问。')
      const conversation=await this.engine.snapshot(id)
      if(conversation.kbScope || conversation.run) throw Error('当前会话正在执行或已绑定 Agent。')
      const after=conversation.messages.length
      const sources=await kb.run('list')
      const available=sources.filter(s=>s.files && s.enabled && (!scope || scope===s.id))
      if (!available.length)throw Error('当前范围没有可用资料，请检查知识库来源。')
      const last=previousId ? (await this.history(id)).at(-1) : null
      const previous=last && last.id===previousId && last.scope===scope && last.after===after ? last.query : ''
      const query=continueQuestion(text.trim(),previous,follow)
      if (query.length>400)throw Error('包含上文后问题超过 400 字，请缩短问题或重新表述。')
      const turn={id:randomUUID(),conversationId:id,after,text,query,scope,
        source:scope ? available[0].name : '',createdAt:Date.now()}
      const model=this.engine.settings().model
      let result
      if (exportRequest.test(text)) {
        result=await kb.agent.run({query,id:scope,ai:false})
      } else if(model.source==='custom'){
        const preview=await kb.customQuestions.preview({query,id:scope})
        if(preview.token && preview.origin) {
          for (const key of this.pending.keys()) if(!kb.customQuestions.pending.has(key))this.pending.delete(key)
          this.pending.set(preview.token,turn)
          return {...turn,preview}
        }
        result=preview
      } else {
        const ask=model.source==='local' && !!this.engine.models.settings[model.id]
        result=await kb.search({query,id:scope,ask},true)
        if(!result.direct && !result.daily)result={...result,ask:ask && !result.inferenceError,fallback:!ask}
      }
      if(result.clarification) return {...turn,result}
      return await this.save(id,{...turn,result})
    } finally { this.active.delete(id) }
  }
}
