// Per-conversation UI state. Normal send/steer never receives a library turn.
export function createLibraryChat(set,get) {
  function patch(id,change) {
    set(state=>id ? {library:{...state.library,[id]:{...state.library[id],...change}}}
      : {libraryDraft:{...state.libraryDraft,...change}})
  }
  function finish(id,pending,turn) {
    const chat=get().open[id]
    if(!chat || get().library[id]?.pending?.key!==pending.key)return
    if(turn?.preview || turn?.result?.clarification) {
      patch(id,{pending:{...turn,key:pending.key}})
      return
    }
    patch(id,{pending:null})
    if(!turn)return
    const turns=(chat.libraryTurns || []).filter(t=>t.id!==turn.id)
    const title=!turns.length && !chat.messages.length && chat.title==='新对话' ? turn.text.slice(0,40) : chat.title
    set({open:{...get().open,[id]:{...chat,title,libraryTurns:[...turns,turn]}}})
    void get().guard(()=>get().refreshList())
  }
  async function request(id,params,turn) {
    const pending={...turn,key:crypto.randomUUID(),working:true}
    patch(id,{pending})
    try {
      const response=await get().api('kbChat',id,params)
      finish(id,pending,response)
    } catch(error) {
      if(get().library[id]?.pending?.key===pending.key) {
        const message=error.message.includes('未知接口') ? '请重启 pnpm web 并打开新页面以使用主对话知识库问答。' : error.message
        patch(id,{pending:{...pending,working:false,preview:null,error:message}})
      }
    }
  }
  return {
    library:{},libraryDraft:null,
    setLibraryMode(change) {
      const id=get().currentId
      if (id && get().library[id]?.pending?.error) patch(id,{pending:null})
      patch(id,change)
    },
    async askLibrary(text,options={}) {
      let id=get().currentId
      const ui=(id ? get().library[id] : get().libraryDraft) || {}
      if(ui.pending?.working || ui.pending?.preview || get().open[id]?.run)return
      const scope=options.scope ?? ui.scope ?? ''
      if(!id) {
        const workspace=get().draftWorkspace
        const chat=await get().api('createConversation',workspace)
        set({open:{...get().open,[chat.id]:chat}})
        id=chat.id
        patch(id,{enabled:true,scope})
        if(!get().currentId && get().draftWorkspace===workspace){
          set({libraryDraft:null})
          await get().select(id)
        }
        void get().guard(()=>get().refreshList())
      }
      const chat=get().open[id]
      const last=chat.libraryTurns?.at(-1)
      const previousId=options.independent ? undefined : last?.id
      patch(id,{enabled:true,scope,follow:false})
      return request(id,{text,scope,previousId,follow:!!options.follow},
        {text,scope,source:options.source,after:chat.messages.length,createdAt:Date.now()})
    },
    async confirmLibrary(id,refs) {
      const pending=get().library[id]?.pending
      if(!pending?.preview || pending.working || get().currentId!==id)return
      const token=pending.preview.token
      return request(id,{token,refs,confirmed:true},pending)
    },
    cancelLibrary(id) {
      const pending=get().library[id]?.pending
      if(!pending || pending.working)return
      patch(id,{pending:null})
      if(pending.preview)void get().api('kbChat',id,{token:pending.preview.token,cancel:true}).catch(()=>{})
    },
  }
}
