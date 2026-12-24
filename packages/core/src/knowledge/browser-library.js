import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {isIP} from 'node:net'
import {asDocument} from './online.js'

// Browser access is opt-in, interactive and separate from the public direct downloader.
export function siteURL(value) {
  let url
  try { url=new URL(value) } catch { throw Error('请填写完整的网页地址 / Invalid URL') }
  const host=url.hostname.toLowerCase().replace(/\.$/,'').replace(/^\[|\]$/g,'')
  if (typeof value!=='string' || value.length>4096 || !['http:','https:'].includes(url.protocol) ||
      url.username || url.password || /^(localhost|.*\.localhost|0\.|127\.|169\.254\.|metadata\.|.*\.localdomain$)/.test(host) ||
      isIP(host)===6 && /^(::|fe[89ab]|ff)/.test(host) ||
      [...url.searchParams.keys()].some(k=>/(token|password|ticket|signature|secret|session|auth|^code$|^key$)/i.test(k)) ||
      /(?:token|password|secret|ticket)=/i.test(url.hash))
    throw Error('仅允许用户指定的 HTTP(S) 站点。请勿包含登录凭据或临时令牌。 / Check address and credentials.')
  return url
}

export function sameDocument(original, current) {
  try {
    const a=siteURL(original), b=siteURL(current)
    const norm=u=>u.pathname.replace(/\/+$/,'')
    if(a.origin!==b.origin || norm(a)!==norm(b)) return false
    for(const [k,v] of a.searchParams)if(b.searchParams.get(k)!==v)return false
    return !a.hash || a.hash===b.hash
  } catch {return false}
}

async function openChrome(directory) {
  const {chromium}=await import('playwright-core')
  for(const channel of ['msedge','chrome',undefined]){
    try{
      return await chromium.launchPersistentContext(directory,{
        channel,headless:false,acceptDownloads:false,permissions:[],viewport:null,
        args:['--disable-sync','--disable-background-networking','--disable-save-password-bubble'],
        chromiumSandbox:true,timeout:18000
      })
    }catch{}
  }
  throw Error('请安装 Edge 或 Chrome，并关闭占用该站点专用目录的旧窗口。 / Install Edge or Chrome.')
}

const readProblems={
  signIn:['检测到登录页。请在知识库的专用窗口完成登录后重试。','A sign-in page is visible. Sign in in the dedicated window.'],
  denied:['页面提示没有访问权限。请核对专用窗口中的账号和文档权限。','Access denied. Check the account and document permissions.'],
  redirect:['跳转后未回到指定文档。请核对专用窗口最终打开的地址与已保存链接。','The page did not return to the saved document. Check its final address.'],
  changed:['读取时页面跳离原文档。请保持原文档打开，重新刷新。','The page changed while reading. Keep the original document open and retry.'],
  loading:['等待正文超时，页面仍在加载。请等正文显示稳定后重试。','The content did not finish loading. Wait for the document and retry.'],
  empty:['页面已打开，但可读取的正文不足 12 个字符。请检查内容或导出本地文件。','The visible text has fewer than 12 characters. Try a local export.'],
  embedded:['页面含嵌入框架或画布，主页面没有足够的可读文字。请打开正文直链或导出文件。','The page uses a frame or canvas without enough readable text. Try a direct link or export.'],
  timeout:['打开文档超时。请检查网络或等页面加载完成后重试。','Opening the page timed out. Check the network and retry.'],
  notFound:['指定链接返回页面不存在。请核对文档地址是否已变更。','Page not found. Check the saved URL.'],
  network:['文档页面未能打开。请检查网络、证书和地址是否可用。','Navigation failed. Check the network, certificate and URL.'],
  closed:['读取期间专用窗口或标签页已关闭。请重新打开后重试。','The dedicated tab closed during capture. Reopen it and retry.'],
  script:['浏览器未能提取页面文字。请刷新页面后重试，或将文档导出到本地。','The browser could not extract visible text. Reload the page or export it.'],
}

function readError(code,status) {
  const [cn,en]=readProblems[code] || readProblems.script
  const prefix=status ? 'HTTP '+status+' · ' : ''
  return Object.assign(new Error(prefix+cn+' / '+prefix+en),{readCode:code})
}

// This function executes in the visible top-level page. Do not inspect child frames.
function samplePage({href,step,advance}) {
  if(location.href!==href)return {moved:true}
  const visible=el=>el && el.getClientRects().length && getComputedStyle(el).visibility!=='hidden'
  if([...document.querySelectorAll('input[type=password]')].some(visible))return {blocked:true}
  const candidates=Array.from(document.querySelectorAll('main,article,[role=main],[contenteditable=true],.docx-content,.doc-content,.wiki-content,.editor-content'))
    .filter(visible).map(el=>({el,text:el.innerText?.trim() || ''}))
  const main=candidates.sort((a,b)=>b.text.length-a.text.length)[0]
  const el=main?.text.length>=12 ? main.el : document.body
  if(!el)return {href,text:'',done:true}
  let scroll=el
  while(scroll && scroll!==document.body && (scroll.scrollHeight<=scroll.clientHeight+4 || !/auto|scroll/.test(getComputedStyle(scroll).overflowY)))scroll=scroll.parentElement
  if(!scroll || scroll===document.body)scroll=document.scrollingElement || document.body
  if(advance){
    scroll.scrollTop+=Math.max(200,Math.floor(scroll.clientHeight*0.8))
    return
  }
  if(step===0 && scroll.scrollTop>0) {
    scroll.scrollTop=0
    return {href,reset:true}
  }
  const text=el.innerText?.trim() || ''
  const embedded=text.length<12 && [...document.querySelectorAll('iframe,canvas')].some(visible)
  const done=scroll.scrollTop+scroll.clientHeight>=scroll.scrollHeight-3
  return {text:text.slice(0,500000),done,partial:text.length>500000,href,embedded}
}

function pendingReason(result) {
  if(result.blocked)return 'signIn'
  if(result.reset)return 'loading'
  const text=result.text || ''
  if(text.length<1000) {
    if(/无访问权限|申请访问权限|暂无权限|没有访问权限|access denied/i.test(text))return 'denied'
    if(/扫码登录|请先登录|登录后查看|请登录|sign in to|验证码登录/i.test(text))return 'signIn'
    if(/正在加载|加载中[.。…]*$|loading[.。…]+/i.test(text))return 'loading'
  }
  if(text.length<12)return result.embedded ? 'embedded' : 'empty'
}

// A successful HTTP response can be an SSO hop or an app shell. Wait for the
// original document to settle before accepting text, including on an open tab.
async function capture(page,url) {
  let first,reason='loading'
  for(let attempt=0;attempt<40;attempt++){
    if(page.isClosed())throw readError('closed')
    const href=page.url()
    if(!sameDocument(url,href)){
      first=null
      reason='redirect'
    }else{
      let result
      try { result=await page.evaluate(samplePage,{href,step:0}) }
      catch(e){
        if(page.isClosed())throw readError('closed')
        if(!/execution context was destroyed|navigation/i.test(e.message))throw readError('script')
      }
      if(!result || result.moved || !sameDocument(url,page.url()) || (result.href && !sameDocument(url,result.href))){
        first=null
        reason='redirect'
      }else{
        const pending=pendingReason(result)
        if(!pending && first && (first.text===result.text || attempt>=5)) return result
        first=pending ? null : result
        reason=pending || 'loading'
      }
    }
    if(attempt<39)await page.waitForTimeout(500)
  }
  throw readError(reason)
}

export class BrowserLibrary {
  sessions=new Map()
  opening=new Map()
  constructor(dataDir,launch=openChrome) {
    this.root=path.join(dataDir,'knowledge-browser')
    this.launch=launch
  }
  async context(url) {
    const origin=url.origin
    if(this.sessions.has(origin))return this.sessions.get(origin)
    if(!this.opening.has(origin)){
      const opening=(async()=>{
        const dir=path.join(this.root,createHash('sha256').update(origin).digest('hex'))
        await fs.mkdir(dir,{recursive:true,mode:0o700})
        const ctx=await this.launch(dir)
        ctx.on('close',()=>{if(this.sessions.get(origin)===ctx)this.sessions.delete(origin)})
        this.sessions.set(origin,ctx)
        return ctx
      })().finally(()=>this.opening.delete(origin))
      this.opening.set(origin,opening)
    }
    return this.opening.get(origin)
  }
  async login(value) {
    const url=siteURL(value)
    const ctx=await this.context(url)
    const page=ctx.pages().find(p=>sameDocument(value,p.url())) || await ctx.newPage()
    await page.bringToFront()
    if(!sameDocument(value,page.url())) {
      // Allow the user to complete SSO in the visible window. Never index the identity provider.
      await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:30000}).catch(()=>{})
    }
    return {origin:url.origin}
  }
  async read(value) {
    const url=siteURL(value)
    const alreadyOpen=this.sessions.has(url.origin)
    const ctx=await this.context(url)
    if(/\.(pdf|docx|xlsx|txt|md|csv)$/i.test(url.pathname)){
      try {
        const response=await ctx.request.get(url.href,{timeout:30000,maxRedirects:0})
        try {
          if(response.status()!==200 || !sameDocument(url.href,response.url()) ||
             Number(response.headers()['content-length'])>24*1024*1024)throw Error()
          const raw=await response.body()
          if(raw.length>24*1024*1024)throw Error()
          const doc=asDocument(url,response.headers()['content-type']||'',raw)
          if(doc.name.endsWith('.html'))throw Error()
          return {...doc,browser:true}
        }finally{await response.dispose()}
      }catch{throw Error('未取得文档文件，请先登录并确认下载权限或使用本地文件。')}
      finally{if(!alreadyOpen) await ctx.close().catch(()=>{})}
    }
    let page=ctx.pages().find(p=>sameDocument(url.href,p.url()))
    let created=false,success=false
    try {
      if(!page){
        page=await ctx.newPage()
        created=true
        const response=await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:45000}).catch(e=>{
          throw readError(e.name==='TimeoutError' ? 'timeout' : 'network')
        })
        const status=response?.status()
        if(status>=400)throw readError(status===401?'signIn':status===403?'denied':status===404?'notFound':'network',status)
      }
      let result=await capture(page,url.href)
      const snapshots=[]
      const lines=new Set()
      let size=0,partial=false
      for(let i=0;i<30;i++){
        if(i){
          const href=page.url()
          if(!sameDocument(url.href,href))throw readError('changed')
          result=await page.evaluate(samplePage,{href,step:i})
        }
        if(result.blocked)throw readError('signIn')
        if(result.moved || !sameDocument(url.href,result.href) || !sameDocument(url.href,page.url()))throw readError('changed')
        const pending=pendingReason(result)
        if(pending)throw readError(pending)
        const content=result.text
        if(!i || !snapshots.includes(content)){
          const fresh=content.split('\n').filter(line=>!lines.has(line)).join('\n')
          for(const line of content.split('\n'))lines.add(line)
          if(fresh.trim()){snapshots.push(fresh);size+=fresh.length}
        }
        partial ||= result.partial
        if(result.done)break
        if(i===29 || size>=490000){partial=true;break}
        await page.evaluate(samplePage,{href:result.href,step:i,advance:true})
        await page.waitForTimeout(450)
      }
      const text=snapshots.join('\n').trim()
      if(text.length<12)throw readError('empty')
      if(!sameDocument(url.href,page.url()))throw readError('changed')
      const doc=asDocument(url,'text/plain',Buffer.from(text.slice(0,499999)))
      success=true
      return {...doc,browser:true,partial:partial||text.length>499999}
    } catch (error) {
      if(page?.isClosed())throw readError('closed')
      if(page)await page.bringToFront().catch(()=>{})
      throw error.readCode ? error : readError('script')
    } finally {
      if(created && success && !alreadyOpen && page && sameDocument(value,page.url())) {
        // Login can require a user gesture. Keep a failed window available for retry.
        await ctx.close().catch(()=>{})
      }
    }
  }
  async clear(value) {
    const url=siteURL(value)
    const ctx=await (this.sessions.get(url.origin) || this.opening.get(url.origin))
    if(ctx)await ctx.close()
    this.sessions.delete(url.origin)
    const dir=path.join(this.root,createHash('sha256').update(url.origin).digest('hex'))
    await fs.rm(dir,{recursive:true,force:true})
  }
  async close() {
    await Promise.allSettled(this.opening.values())
    await Promise.allSettled([...this.sessions.values()].map(ctx=>ctx.close()))
    this.sessions.clear()
  }
}
