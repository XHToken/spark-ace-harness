import assert from 'node:assert/strict'
import {parseHTML} from 'linkedom'
import {createServer} from 'vite'
import {fileURLToPath} from 'node:url'

const vite=await createServer({root:fileURLToPath(new URL('..',import.meta.url)),
  server:{middlewareMode:true,hmr:false},appType:'custom',optimizeDeps:{noDiscovery:true}})
try {
  const {document,window}=parseHTML('<html><body><div id="root"></div></body></html>')
  Object.defineProperty(document,'oninput',{value:null,writable:true})
  Object.assign(globalThis,{window,document,location:{hash:'',pathname:'/'},history:{pushState(){}},
    localStorage:{getItem:()=>null},IS_REACT_ACT_ENVIRONMENT:true})
  const {act,createElement:h}=await import('react')
  const {createRoot}=await import('react-dom/client')
  const {useStore}=await vite.ssrLoadModule('/src/store.js')
  const {Composer}=await vite.ssrLoadModule('/src/components/composer/Composer.jsx')
  const {ChatFlow}=await vite.ssrLoadModule('/src/components/chat/ChatFlow.jsx')
  const calls=[],messages=[]
  const hit={ref:'one',name:'Demo',title:'memo.txt',location:'line 1',body:'fixture evidence'}
  const settings={model:{source:'custom',modelId:'fixture'},language:'zh-CN',toolMode:'confirm',workspace:'demo'}
  let seq=0
  const api=async(method,id,p)=>{
    if(method==='kbList')return [{kind:'documents',id:'docs',name:'Documents',files:1,enabled:1}]
    if(method==='createConversation')return {messages:[],title:'新对话',id:'c1',workspace:id}
    if(method==='conversations')return []
    if(method!=='kbChat')throw Error('Unexpected '+method)
    calls.push(p)
    const base={text:p.text,query:p.text,scope:p.scope,id:'t'+(++seq),createdAt:10,after:0}
    if(p.cancel)return null
    if(p.token){
      assert.deepEqual(p.refs,['one'])
      assert.equal(p.confirmed,true)
      return {...base,text:'model',query:'model',scope:'docs',result:{hits:[hit],answer:'custom reply [1]'}}
    }
    if(p.text==='model')return {...base,preview:{token:'fixture',origin:'https://example.org',hits:[hit],query:p.text,modelId:'test'}}
    return {...base,result:{hits:[hit],answer:'direct reply [1]',direct:true}}
  }
  useStore.setState({api,settings,models:{models:[]},draftWorkspace:'demo',templates:[],skills:[],
    send:async text=>messages.push(text)})
  function App(){
    const chat=useStore(s=>s.open[s.currentId])
    return h('div',null,chat && h(ChatFlow,{conversation:chat}),h(Composer,{key:chat?.id || 'draft',conversation:chat,hero:!chat,running:false}))
  }
  const root=createRoot(document.getElementById('root'))
  const el=selector=>document.querySelector(selector)
  const label=text=>el('[aria-label="'+text+'"]')
  const click=async node=>{assert.ok(node);await act(async()=>node.click())}
  const byText=value=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===value)
  const submit=async value=>{
    const input=el('textarea')
    await act(async()=>{
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),'value').set.call(input,value)
      input.dispatchEvent(new window.Event('input',{bubbles:true}))
    })
    await click(label('发送'))
  }
  try{
    await act(async()=>root.render(h(App)))
    assert.ok(!label('知识任务'))
    const toggle=()=>label('本地知识库')
    assert.equal(toggle().getAttribute('aria-pressed'),'false')
    await click(toggle())
    assert.ok(!el('dialog'))
    const scope=label('知识库检索范围')
    scope.options[0].selected=false
    scope.querySelector('option[value=docs]').selected=true
    await act(async()=>scope.dispatchEvent(new window.Event('change',{bubbles:true})))
    await submit('demo')
    assert.equal(calls[0].scope,'docs')
    assert.ok(document.body.textContent.includes('direct reply'))
    assert.equal(toggle().getAttribute('aria-pressed'),'true')
    await submit('再说一下')
    assert.equal(calls[1].previousId,'t1')
    const citations=Array.from(document.querySelectorAll('button')).filter(n=>n.textContent==='[1]')
    assert.equal(citations.length,2)
    await click(citations[1])
    assert.ok(el('#chat-hit-t2-1').closest('details').open)
    assert.ok(!el('#chat-hit-t1-1').closest('details').open)
    await submit('model')
    assert.ok(byText('确认发送 (0)').disabled)
    assert.equal(calls.length,3)
    await click(byText('取消'))
    assert.equal(calls.at(-1).cancel,true)
    await submit('model')
    const check=el('input[type=checkbox]')
    check.checked=true
    await click(check)
    await click(byText('确认发送 (1)'))
    assert.ok(document.body.textContent.includes('custom reply'))
    assert.equal(messages.length,0)
    await click(toggle())
    await submit('normal')
    assert.deepEqual(messages,['normal'])
    await act(async()=>useStore.getState().newConversation('demo'))
    assert.equal(toggle().getAttribute('aria-pressed'),'false')
    await submit('/kb demo')
    assert.equal(calls.at(-1).scope,'')
    assert.equal(calls.at(-1).text,'demo')
    assert.ok(!el('dialog'))
    console.log('PASS inline composer, scope, citations, consent, follow-ups, normal mode and /kb')
  }finally{await act(async()=>root.unmount())}
}finally{await vite.close()}
