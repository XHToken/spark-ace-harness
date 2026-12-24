// Mount the entry and its portal, not just isolated child components. No real user profile.
import assert from 'node:assert/strict'
import {parseHTML} from 'linkedom'
import {createServer} from 'vite'
import {fileURLToPath} from 'node:url'

const vite = await createServer({root:fileURLToPath(new URL('..',import.meta.url)),
  server:{middlewareMode:true,hmr:false},appType:'custom',optimizeDeps:{noDiscovery:true}})
try {
  const {window,document}=parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>')
  Object.assign(globalThis,{window,document,localStorage:{getItem:()=>null},IS_REACT_ACT_ENVIRONMENT:true})
  // Expose input event support so React skips its legacy IE keyboard polyfill.
  Object.defineProperty(document,'oninput',{value:null,writable:true})
  const proto=Object.getPrototypeOf(document.createElement('dialog'))
  proto.showModal=function(){this.setAttribute('open','')}
  proto.close=function(){this.removeAttribute('open')}
  const {act,createElement,StrictMode}=await import('react')
  const {createRoot}=await import('react-dom/client')
  const {useStore}=await vite.ssrLoadModule('/src/store.js')
  const {KnowledgeEntry}=await vite.ssrLoadModule('/src/components/Knowledge.jsx')
  const source={id:'web',kind:'online',name:'example.org',url:'https://example.org/',enabled:1,updated:1,files:1,indexedBlocks:17}
  const calls=[]
  let failList=false
  let rows=[source]
  let refreshPlan={enabled:false,interval:0,time:'09:00',ids:null,next:null,last:null}
  let failLink=true
  const urls=[]
  const hits=['a.md','b.md','a.md'].map((title,i)=>({
    title,ref:'part'+i,location:'line '+(i+1),name:'Demo',body:'text '+(i+1)
  }))
  let preview={token:'preview',origin:'https://example.org',query:'demo',modelId:'fixture',hits}
  let search
  async function api(name,params,offset){
    calls.push(name)
    if(name==='kbList' && failList)throw Error('mock list failed')
    if(name==='kbList')return rows
    if(name==='kbRefreshPlan')return refreshPlan
    if(name==='kbSaveRefreshPlan'){
      refreshPlan={...params,next:params.enabled ? Date.now()+3600000 : null}
      return refreshPlan
    }
    if(name==='kbPreviewURL'){
      urls.push(params)
      if(failLink && params.endsWith('/retry')) throw Error('mock link failed')
      return {id:params,kind:'online',url:params,name:'Example',browser:true}
    }
    if(name==='kbThreads')return {total:1,items:[{id:'demo',title:'Synthetic discussion',count:1}]}
    if(name==='kbPreviewFolder')return {id:'docs',kind:'documents',count:1,name:'Demo folder',names:['demo.md']}
    if(name==='kbFindMail')return {folderProtocol:1,candidates:[
      {id:'mail1',client:'eml',count:42,name:'Test Inbox',folder:'example',recursive:true}
    ]}
    if(name==='kbMailChildren')return {candidates:[{id:'sub',name:'Demo subfolder',count:4}]}
    if(name==='kbReview'){
      return {hits:[hits[0]],steps:[],cards:[{ref:1,kind:'待办',text:'review '+offset}],page:{id:params,offset,next:offset ? null : 16}}
    }
    if(name==='kbQuestionPreview')return preview
    if(name==='kbSearch'){
      search=params
      return {hits,answer:params.ask ? 'demo answer [3]' : null}
    }
    if(name==='kbChange')throw Error('mock source error')
    if(name==='kbBrowser')return [{...source,files:2}]
    if(name==='kbNotebook')return {documents:[],topics:[]}
    if(['kbAliases','kbAutomatic','kbSchedules'].includes(name))return []
    throw Error('Unexpected call: '+name)
  }
  useStore.setState({api,settings:{language:'zh-CN',model:{source:'custom',modelId:'fixture'}}})
  const root=createRoot(document.querySelector('#root'))
  const dialog=()=>document.querySelector('dialog[open]')
  const entry=()=>document.querySelector('button[aria-label="本地知识库"]')
  const click=async node=>{assert.ok(node,'Missing control');await act(async()=>{node.click()})}
  const byText=(label,parent=dialog())=>Array.from(parent.querySelectorAll('button')).find(b=>b.textContent.trim()===label)
  const article=()=>dialog().querySelector('article')
  const submit=()=>act(async()=>article().querySelector('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  const checkSimple=()=>{
    assert.equal(article().querySelectorAll('textarea').length,1)
    assert.equal(article().querySelectorAll('button').length,1)
    assert.ok(article().querySelector('button[type=submit]'))
    assert.ok(!article().querySelector('nav,select'))
    assert.ok(!article().textContent.includes('管理模型'))
  }
  const close=()=>click(document.querySelector('button[aria-label="关闭"]'))
  try {
    await act(async()=>root.render(createElement(StrictMode,null,createElement(KnowledgeEntry,{wide:true,css:{}}))))
    await click(entry())
    assert.ok(dialog(),'Portal did not open')
    assert.equal(dialog().querySelectorAll('[data-kind]').length,3)
    checkSimple()
    assert.ok(article().querySelector('button').disabled)
    const mail = dialog().querySelector('[data-kind=mail]')
    const online = dialog().querySelector('[data-kind=online]')
    const popup=()=>dialog().querySelector('dialog[open]')
    const done=()=>click(byText('完成',popup()))
    const openSource=label=>click(dialog().querySelector('button[aria-label="'+label+'"]'))
    assert.ok(!popup() && !online.textContent.includes(source.url))
    await openSource('查看在线文档')
    assert.ok(popup().textContent.includes(source.url))
    assert.ok(!popup().querySelector('textarea'))
    await click(byText('停用',popup()))
    assert.ok(popup().textContent.includes('mock source error'))
    await act(async()=>popup().dispatchEvent(new window.Event('cancel',{bubbles:true,cancelable:true})))
    assert.ok(dialog() && !popup())
    await openSource('添加在线文档')
    assert.ok(!popup() && online.querySelector('textarea') && !online.textContent.includes(source.url))
    await openSource('添加邮件')
    assert.ok(!popup() && !online.querySelector('textarea'))
    await click(byText('自动识别目录',mail))
    assert.ok(!popup() && mail.textContent.includes('Test Inbox'))
    await click(byText('▸ 展开子目录',mail))
    assert.ok(mail.textContent.includes('Demo subfolder'))
    const child=mail.querySelectorAll('input[type=checkbox]')[1]
    child.checked=true
    await click(child)
    await openSource('收起邮件')
    assert.ok(!popup() && !mail.textContent.includes('Test Inbox'))
    await click(byText('邮件预览 · 已选 1 ›',mail))
    assert.ok(!popup())
    assert.equal(mail.querySelectorAll('input[type=checkbox]')[1].checked,true)
    await openSource('查看邮件')
    assert.ok(!popup().textContent.includes('Test Inbox') && !popup().querySelector('select'))
    assert.ok(!popup().textContent.includes('mock source error'))
    await click(byText('＋ 添加',popup()))
    assert.ok(!popup() && mail.querySelector('select'))
    const docs=dialog().querySelector('[data-kind=documents]')
    await openSource('添加本地文档')
    assert.ok(!popup() && docs.textContent.includes('Demo folder') && !mail.querySelector('select'))
    await click(byText('待添加 1 · 已选 1 收起',docs))
    assert.ok(!docs.textContent.includes('Demo folder'))
    await click(byText('待添加 1 · 已选 1 ›',docs))
    assert.ok(!popup() && docs.textContent.includes('Demo folder'))
    await openSource('添加本地文档')
    assert.equal(calls.filter(c=>c==='kbPreviewFolder').length,2)
    assert.ok(!popup())
    assert.ok(dialog().textContent.includes('已选 2 个来源'))
    assert.equal(byText('生成知识库').disabled,false)
    await openSource('添加在线文档')
    const links=['https://example.org/first','https://example.org/retry','https://example.org/last']
    const input=online.querySelector('textarea')
    await act(async()=>{
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),'value').set.call(input,links.join('\n'))
      input.dispatchEvent(new window.Event('input',{bubbles:true}))
    })
    const browser=online.querySelector('input[type=checkbox]')
    browser.checked=true
    await click(browser)
    const addLinks=()=>act(async()=>online.querySelector('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
    await addLinks()
    assert.deepEqual(urls,links)
    assert.equal(input.value,links[1])
    assert.ok(online.textContent.includes('mock link failed'))
    assert.ok(dialog().textContent.includes('已选 4 个来源'))
    failLink=false
    await addLinks()
    assert.deepEqual(urls,[...links,links[1]])
    assert.equal(input.value,'')
    assert.ok(dialog().textContent.includes('已选 5 个来源'))
    await openSource('收起在线文档')
    const more=()=>dialog().querySelector('header button[aria-label="更多工具"]')
    const tools=()=>dialog().querySelector('header [role=group]')
    assert.ok(!tools() && !dialog().querySelector('aside').textContent.includes('更多工具'))
    await click(more())
    assert.ok(tools().querySelector('select'))
    assert.equal(more().getAttribute('aria-expanded'),'true')
    await act(async()=>dialog().dispatchEvent(new window.Event('cancel',{cancelable:true})))
    assert.ok(dialog() && !tools())
    await click(more())
    await act(async()=>article().dispatchEvent(new window.Event('pointerdown',{bubbles:true})))
    assert.ok(!tools())
    for(const label of ['逐篇总结','知识主题','邮件与别名','定时报告']){
      await click(more())
      await click(byText(label,tools()))
      assert.ok(!tools() && article().textContent.includes(label))
      assert.ok(!dialog().querySelector('[role="alert"]'))
      await click(byText('← 返回问答'))
      checkSimple()
    }
    await openSource('查看在线文档')
    await click(byText('读取并总结',popup()))
    assert.ok(!popup())
    assert.ok(calls.includes('kbBrowser'))
    assert.ok(dialog(), 'The current view must remain open after its own update')
    assert.ok(!tools() && article().textContent.includes('逐篇总结'))
    assert.ok(dialog().textContent.includes('2 份'))
    await close()
    assert.ok(!dialog() && entry())
    failList=true
    await click(entry())
    assert.ok(dialog().textContent.includes('mock list failed'))
    assert.ok(!byText('导入示例并搜索「星港」'))
    failList=false
    await click(byText('重新加载来源'))
    assert.ok(dialog() && !dialog().textContent.includes('mock list failed'))
    await close()
    await act(async()=>window.dispatchEvent(new window.CustomEvent('knowledge-task',{detail:'demo'})))
    assert.equal(dialog().querySelector('article textarea').value,'demo')
    await submit()
    assert.ok(article().textContent.includes('确认发送范围'))
    assert.ok(byText('确认发送 (0)').disabled)
    await click(byText('取消'))
    await submit()
    await act(async()=>useStore.setState({settings:{language:'zh-CN',model:{source:'custom',modelId:'second'}}}))
    assert.ok(!article().textContent.includes('确认发送范围'))
    assert.ok(!calls.includes('kbQuestionSend'))
    preview={daily:true,hits:[hits[0]],answer:'demo [1]\n\ncoverage'}
    await submit()
    assert.ok(article().querySelector('small').textContent.includes('coverage'))
    await click(byText('[1]'))
    assert.ok(document.querySelector('#kb-hit-1').closest('details').open)
    preview={direct:true,kind:'sql',answer:'demo SQL [1]',sql:'SELECT demo FROM sample;',hits:[hits[0]]}
    await submit()
    assert.equal(article().querySelector('pre code').textContent,preview.sql)
    assert.ok(!article().textContent.includes('确认发送范围'))
    await click(byText('[1]'))
    assert.ok(document.querySelector('#kb-hit-1').closest('details').open)
    preview={daily:true,answer:'demo table',token:'export',table:{
      fields:[{key:'count',label:'count'}],rows:[{day:'2025-01-01',values:{count:3},refs:[]}]
    }}
    await submit()
    assert.ok(article().querySelector('table') && byText('下载 Excel'))
    assert.ok(!article().textContent.includes('确认发送范围'))
    await act(async()=>useStore.setState({settings:{language:'zh-CN',model:{source:'local',id:'test'}},
      models:{models:[{id:'test',installed:true,settings:{}}]}}))
    const key=async props=>act(async()=>{
      const event=new window.Event('keydown',{bubbles:true,cancelable:true})
      article().querySelector('textarea').dispatchEvent(Object.assign(event,{key:'Enter',...props}))
    })
    await key({isComposing:true})
    await key({shiftKey:true})
    assert.equal(search,undefined)
    await key({})
    assert.deepEqual(search,{query:'demo',id:'',ask:true})
    assert.equal(article().querySelectorAll('details').length,2)
    await click(byText('[3]'))
    const group=document.querySelector('#kb-hit-3').closest('details')
    assert.ok(group.open && group.contains(document.querySelector('#kb-hit-1')))
    assert.ok(!group.contains(document.querySelector('#kb-hit-2')))
    await openSource('查看在线文档')
    await click(byText('查看提炼 · 17',popup()))
    assert.ok(article().textContent.includes('review 0'))
    await click(byText('原文 [1]'))
    assert.ok(document.querySelector('#kb-review-hit-1').closest('details').open)
    await click(byText('下一页'))
    assert.ok(article().textContent.includes('review 16'))
    assert.ok(byText('下一页').disabled)
    await click(byText('← 返回问答'))
    assert.ok(group.open && article().textContent.includes('demo answer'))
    assert.equal(article().querySelector('textarea').value,'demo')
    await click(more())
    await click(byText('知识主题',tools()))
    await click(byText('← 返回问答'))
    assert.equal(article().querySelector('textarea').value,'demo')
    assert.ok(article().textContent.includes('demo answer'))
    assert.equal(document.querySelector('#kb-hit-3').closest('details'),group)
    assert.ok(group.open)
    await act(async()=>useStore.setState({models:{models:[]}}))
    await submit()
    assert.equal(search.ask,false)
    assert.equal(search.id,'')
    assert.ok(article().textContent.includes('未启用问答模型'))
    await click(more())
    const scope=tools().querySelector('select')
    // linkedom does not deselect the other option across optgroups.
    scope.options[0].selected=false
    scope.querySelector('option[value=web]').selected=true
    assert.equal(scope.value,'web')
    await act(async()=>scope.dispatchEvent(new window.Event('change',{bubbles:true})))
    await click(more())
    await submit()
    assert.equal(search.id,'web')
    const job={id:'fixture',total:1,completed:0,kind:'online',running:true,succeeded:[],errors:{}}
    await act(async()=>useStore.setState({kbBuild:job}))
    assert.ok(dialog().querySelector('progress'))
    rows=[{...source,id:'another',name:'Another source'}]
    await act(async()=>useStore.setState({kbBuild:{...job,running:false,succeeded:['web']}}))
    assert.ok(article().textContent.includes('来源不可用'))
    assert.ok(article().querySelector('button[type=submit]').disabled)
    await click(article().querySelector('[aria-label="恢复所有已启用来源"]'))
    assert.ok(!article().querySelector('button[type=submit]').disabled)
    await close()
    await act(async()=>useStore.setState({kbBuild:null}))
    rows=[{...source,id:'mail',name:'Test mail',kind:'mail',url:undefined}]
    await click(entry())
    await click(more())
    await click(byText('邮件与别名',tools()))
    await click(byText('查找讨论'))
    assert.ok(article().textContent.includes('Synthetic discussion'))
    rows=[]
    await act(async()=>useStore.setState({kbBuild:{...job,id:'updated',running:false}}))
    assert.ok(!article().textContent.includes('Synthetic discussion'))
    await close()
    const builds=[]
    rows=[source,{...source,kind:'mail',name:'Mail',id:'mail',url:undefined},
      {...source,kind:'documents',name:'Docs',id:'docs',url:undefined},
      {...source,kind:'documents',name:'Off',id:'off',url:undefined,enabled:false}]
    await act(async()=>useStore.setState({startBuild:async items=>builds.push(items),kbBuild:null}))
    await click(entry())
    const refresh=byText('刷新已有知识库')
    await click(refresh)
    assert.deepEqual(builds[0],[{kind:'indexed',id:'mail'},{kind:'indexed',id:'docs'}])
    const includeWeb=refresh.parentNode.querySelector('input')
    includeWeb.checked=true
    await click(includeWeb)
    await click(refresh)
    assert.deepEqual(builds[1].map(s=>s.id),['web','mail','docs'])
    assert.equal(includeWeb.checked,false)
    await click(more())
    await click(byText('定时更新',tools()))
    const enable=article().querySelector('input[type=checkbox]')
    enable.checked=true
    await click(enable)
    assert.ok(article().querySelector('input[type=time]'))
    assert.ok(!byText('保存设置').disabled)
    await act(async()=>byText('保存设置').closest('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
    assert.deepEqual(refreshPlan.ids,['mail','docs'])
    assert.ok(article().textContent.includes('下次更新'))
    await close()
    await click(entry())
    await click(more())
    await click(byText('定时更新',tools()))
    const disable=article().querySelector('input[type=checkbox]')
    assert.equal(disable.checked,true)
    disable.checked=false
    await click(disable)
    assert.ok(!byText('保存设置').disabled)
    await act(async()=>byText('保存设置').closest('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
    assert.equal(refreshPlan.enabled,false)
    await close()
    rows[1]={...rows[1],client:'coremail',logical:true,name:'demo@example.org / 收件箱 / 测试'}
    const failedJob={...job,id:'failures',refresh:true,running:false,total:3,completed:3,succeeded:['web'],
      errors:{mail:'检测到 Coremail 写入日志（WAL）。 / Previous index kept.',docs:'来源目录不可用。 / Missing folder.'}}
    await act(async()=>useStore.setState({kbBuild:failedJob}))
    await click(entry())
    const failures=dialog().querySelector('aside [role=alert]')
    assert.ok(failures.textContent.includes('成功 1 · 失败 2'))
    assert.ok(failures.textContent.includes('Coremail · 收件箱 / 测试'))
    assert.ok(failures.textContent.includes('WAL') && failures.textContent.includes('来源目录不可用'))
    assert.ok(!failures.textContent.includes('@') && !failures.textContent.includes('Previous index kept'))
    await click(byText('查看来源 ›',failures))
    assert.ok(popup().querySelector('details[open]').textContent.includes('收件箱'))
    await done()
    rows.push({...source,id:'second',url:'https://example.org/second'})
    await act(async()=>useStore.setState({kbBuild:{...failedJob,id:'links',errors:{web:'文档页面未能打开',second:'等待正文超时'}}}))
    const buttons=dialog().querySelectorAll('aside [role=alert] button')
    assert.equal(buttons.length,2)
    await click(buttons[1])
    assert.equal(popup().querySelectorAll('details[open]').length,1)
    assert.ok(popup().querySelector('details[open]').textContent.includes('/second'))
    await done()
    await act(async()=>useStore.setState({kbBuild:{...failedJob,id:'success',succeeded:['web','mail','docs'],errors:{}}}))
    assert.ok(!dialog().querySelector('aside [role=alert]'))
    await close()
    console.log('PASS detailed refresh failures, manual refresh, opt-in online updates, schedule settings, source reload, link retries, findings, scope, model changes, thread refresh, library entry, saved source dialogs, inline additions, mail subfolders, selection, overflow menu, online refresh, recovery, /kb, consent, reports, local answers and grouped evidence')
  } finally {await act(async()=>root.unmount())}
} finally {await vite.close()}
