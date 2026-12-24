import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { streamSSE } from 'hono/streaming'
import { secureHeaders } from 'hono/secure-headers'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response'
import open from 'open'
import { pickNativePath } from './pick-native-path.js'
import { openPrivacyService } from './privacy.js'
import { checkPrivacyApi, resolvePrivacyApi } from './privacy-api.js'
import { SparkACEHarness, LibraryChat } from '@sparkaceharness/core'
import { languageFrom, noticeText } from '@sparkaceharness/core/locale'

export const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
const DIST = path.join(WEB_ROOT, 'dist')
const COOKIE = 'sparkaceharness_session'
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
// Streaming deltas reach the browser in one event per frame; a comment line keeps idle streams open.
const FRAME_MS = 16
const HEARTBEAT_MS = 15_000

const sameToken = (value, token) => typeof value === 'string' && value.length === token.length && timingSafeEqual(Buffer.from(value), Buffer.from(token))

/** Every connected browser tab receives the same events. */
function eventHub() {
  const clients = new Set()
  const emit = (event, data) => Promise.allSettled([...clients].map(stream => stream.writeSSE({ event, data: JSON.stringify(data) })
    .catch(error => { clients.delete(stream); throw error })))
  return { clients, emit }
}

/** The engine's calls, as the browser makes them. */
function engineApi({ engine, hub, uploadsDir, privacy }) {
  const knowledge = engine.knowledge
  const libraryChat = new LibraryChat(engine)
  const startBuild = items => knowledge.startBuild(items, state => { void hub.emit('kb-build',state) })
  const requireIdle = () => {
    if (knowledge.buildStatus?.running) throw Error('请等待当前知识库构建完成 / Build in progress')
  }
  const stream = async (conversationId, text, files) => {
    let batch = [], timer = null
    const flush = () => { timer = null; if (batch.length) { void hub.emit('run-events', { conversationId, events: batch }); batch = [] } }
    try {
      for await (const event of engine.send({ conversationId, text, files })) {
        batch.push(event)
        if (!/delta$/.test(event.type)) flush()
        else timer ??= setTimeout(flush, FRAME_MS)
      }
    } finally {
      clearTimeout(timer); flush()
      await Promise.all(files.filter(file => path.dirname(path.dirname(file)) === uploadsDir).map(file => fs.rm(path.dirname(file), { recursive: true, force: true })))
    }
  }
  return {
    kbList: () => knowledge.run('list'),
    kbRefreshPlan: ()=>knowledge.schedule.refresh.get(),
    kbSaveRefreshPlan(plan) { requireIdle();return knowledge.schedule.refresh.save(plan) },
    kbSchedules: ()=>knowledge.schedule.list(),
    kbSchedule: (action,args)=>knowledge.schedule.edit(action,args),
    kbReport: (id,fmt)=>knowledge.schedule.download(id,fmt),
    kbAgent: scope=>engine.knowledgeConversation(scope),
    kbNotebook: () => knowledge.learning.store.list(),
    kbDocument: (id,offset) => knowledge.learning.store.detail(id,offset),
    kbTopic: id => knowledge.learning.store.topic(id),
    kbForget(kind,id) {
      requireIdle()
      knowledge.learning.pending.clear()
      knowledge.learning.store.remove(kind,id)
    },
    kbLearnPreview(params) {
      requireIdle()
      return knowledge.learning.preview(params)
    },
    kbLearnStart(params) {
      requireIdle()
      return knowledge.learning.start(params, state => { void hub.emit('kb-build',state) })
    },
    kbLearnStop: id => knowledge.learning.stop(id),
    kbSample() {
      requireIdle()
      return knowledge.update('add', { path:path.resolve(WEB_ROOT, '../../examples/briefing') })
    },
    async kbFindMail(client, manual=false) {
      const hint = manual ? await pickNativePath({ mode:'directory', title:'选择邮件存储或 EML 目录 / Select mail folder' }) : null
      if (manual && !hint) return null
      return knowledge.discoverMail(client,hint)
    },
    kbMailChildren: (id,offset) => knowledge.mailChildren(id,offset),
    kbBuild: startBuild,
    kbBuildStatus: () => knowledge.buildStatus,
    kbPreviewURL: (url,browser=false) => knowledge.previewSource('online',url,browser===true),
    kbBrowser(id,action) { requireIdle();return knowledge.browserAction(id,action) },
    kbThreads: args=>knowledge.run('threads',args),
    kbAliases: ()=>knowledge.run('aliases'),
    kbAlias(args) { requireIdle();knowledge.invalidate();return knowledge.run('alias',args) },
    kbAutomatic: ()=>knowledge.run('automatic'),
    async kbPreviewFolder() {
      const folder = await pickNativePath({ mode: 'directory', title: '选择本地资料目录 / Select local folder' })
      return folder ? knowledge.previewSource('documents',folder) : null
    },
    kbChange(action, id) {
      requireIdle()
      if (!['refresh','toggle','remove'].includes(action) || !/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid action')
      if (action === 'refresh') return startBuild([{kind:'indexed',id}])
      return knowledge.update(action, { id })
    },
    kbSearch: params => knowledge.search(params),
    kbQuestionPreview: params => knowledge.customQuestions.preview(params),
    kbQuestionSend: params => knowledge.customQuestions.submit(params),
    kbReview: (id,offset) => knowledge.agent.review(id,offset),
    kbTask: params => knowledge.agent.run(params),
    kbPeriodEvidence: (token,index) => knowledge.agent.periodEvidence(token,index),
    kbExport: (token,format) => knowledge.agent.export(token,format),
    async bootstrap() {
      return { settings: engine.settings(), skills: await engine.skills(), templates: await engine.templates.list(), models: await engine.models.state(), conversations: await engine.conversations.list() }
    },
    conversations: () => engine.conversations.list(),
    conversation: id => libraryChat.view(id),
    kbChat: (id,params)=>libraryChat.ask(id,params),
    kbChatEvidence: (id,turnId)=>libraryChat.evidence(id,turnId),
    createConversation: workspace => engine.createConversation({ workspace: workspace ?? undefined }),
    removeConversation(id) {
      if(libraryChat.active.has(id))throw Error('请等待知识库问答完成后再删除会话。')
      return engine.conversations.remove(id)
    },
    renameConversation: (id, title) => engine.renameConversation(id, title),
    send(conversationId, text, files) {
      if(libraryChat.active.has(conversationId))throw Error('请等待知识库问答完成。')
      stream(conversationId, text, files).catch(error => hub.emit('run-error', { conversationId, message: error.message })) },
    readPrivacySettings: () => privacy.readSettings(),
    privacyStatus: progressId => privacy.status(progressId),
    preparePrivacyEnvironment: () => privacy.prepareEnvironment(),
    downloadPrivacyPackage: () => privacy.downloadPackage(),
    cancelPrivacyPackageDownload: () => privacy.cancelPackageDownload(),
    removePrivacyPackage: () => privacy.removePackage(),
    savePrivacySettings: settings => privacy.saveSettings(settings),
    redactText: request => privacy.redact(request),
    respond: (id, value) => engine.respond(id, value),
    stop: conversationId => engine.stop(conversationId),
    steer: (conversationId, text) => engine.steer(conversationId, text),
    updateSettings: patch => engine.updateSettings(patch),
    models: () => engine.models.state(),
    moveModelDirectory: parent => engine.models.moveDirectory(parent),
    installModel: (id, from) => engine.installModel(id, { from }),
    // Local models one step at a time, as the models section offers them. A download runs in the
    // background and reports through the `models` event; the others answer when done.
    downloadModel(id) { void engine.models.download(id) },
    downloadDraft: id => engine.models.downloadDraft(id),
    cancelDownload: id => engine.models.cancelDownload(id),
    reuseModel: id => engine.models.reuse(id),
    importModel: (id, from) => engine.models.importFile(id, from),
    configureModel: (id, settings) => engine.models.configure(id, settings),
    disableModel: id => engine.models.disable(id),
    removeModel: id => engine.models.remove(id),
    startModel: id => engine.models.start(id),
    stopModels: () => engine.models.stop(),
    modelDevices: () => engine.models.devices().catch(() => []),
    // Skills: built-in and the user's own (Agent Skills directories under the data directory).
    skills: () => engine.skills(),
    skillRuntime: () => engine.pythonStatus,
    setSkillEnabled: (id, enabled) => engine.setSkillEnabled(id, enabled),
    installSkill: source => engine.installSkill(source),
    createSkill: skill => engine.createSkill(skill),
    removeSkill: id => engine.removeSkill(id),
    // MCP servers, connected by the agent kernel in every run.
    mcpServers: () => engine.mcp.list(),
    mcpStatus: () => engine.mcp.status(),
    saveMcpServer: (name, entry, previous) => engine.mcp.save(name, entry, previous ?? name),
    removeMcpServer: name => engine.mcp.remove(name),
    setMcpServerEnabled: (name, enabled) => engine.mcp.setEnabled(name, enabled),
    mcpLogin: name => engine.mcp.login(name),
    mcpLogout: name => engine.mcp.logout(name),
    // Standing instructions and prompt templates.
    instructions: () => engine.instructions.get(),
    saveInstructions: text => engine.instructions.save(text),
    templates: () => engine.templates.list(),
    saveTemplate: (template, previous) => engine.templates.save(template, previous ?? template.name),
    removeTemplate: name => engine.templates.remove(name),
    async openPath(target) { await open(target) },
    /** Opens one of the folders the user adds to (skills, templates, MCP config), creating it first. */
    async openFolder(kind) {
      const folders = { skills: engine.skillLibrary.directory, templates: engine.templates.directory, mcp: engine.mcp.directory }
      if (!Object.hasOwn(folders, kind)) throw new Error('未知文件夹：' + kind)
      await fs.mkdir(folders[kind], { recursive: true })
      await open(folders[kind])
    },
  }
}

function createApp({ engine, hub, token, uploadsDir, frontend, privacy }) {
  const api = engineApi({ engine, hub, uploadsDir, privacy })
  const app = new Hono()
  const unauthenticatedNotice = (c, text) => noticeText(text, languageFrom(c.req.header('accept-language')?.split(',')[0]))

  // DNS rebinding: a page on another origin that resolves to 127.0.0.1 still sends its own Host.
  app.use('*', async (c, next) => {
    const host = c.req.header('host')
    if (!host || !LOOPBACK.has(new URL(`http://${host}`).hostname)) return c.text(unauthenticatedNotice(c, '只接受本机地址访问'), 403)
    await next()
  })

  app.get('/auth', c => {
    if (!sameToken(c.req.query('token'), token)) return c.text(unauthenticatedNotice(c, '链接无效或已过期：请使用终端里本次启动打印的链接'), 401)
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: 'Strict', path: '/' })
    return c.redirect('/')
  })

  app.use('*', async (c, next) => {
    if (!sameToken(getCookie(c, COOKIE), token)) return c.text(unauthenticatedNotice(c, '请使用终端里本次启动打印的链接打开 SparkACEHarness'), 401)
    await next()
  })

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const origin = c.req.header('origin')
    if ((origin && origin !== 'http://' + c.req.header('host')) ||
        c.req.header('sec-fetch-site') === 'cross-site') return c.text('Forbidden', 403)
    if (c.req.path.startsWith('/api/call/') && !c.req.header('content-type')?.startsWith('application/json')) return c.text('JSON required', 415)
    await next()
  })

  let activePicker
  app.post('/api/call/pickPath', async c => {
    const picker = new AbortController()
    const signal = AbortSignal.any([picker.signal, c.req.raw.signal])
    try {
      const { args: [options] } = await c.req.json()
      if (signal.aborted) return c.json({ result: null })
      activePicker?.abort()
      activePicker = picker
      return c.json({ result: await pickNativePath(options, signal) })
    } catch (error) {
      if (signal.aborted) return c.json({ result: null })
      return c.json({ error: error.message }, 500)
    } finally {
      if (activePicker === picker) activePicker = undefined
    }
  })

  app.post('/api/call/:method', async c => {
    const method = c.req.param('method')
    if (!Object.hasOwn(api, method)) return c.json({ error: '未知接口：' + method }, 404)
    const { args } = await c.req.json()
    try { return c.json({ result: (await api[method](...args)) ?? null }) } catch (error) { return c.json({ error: error.message }, 500) }
  })

  app.post('/api/uploads', async c => {
    const body = await c.req.parseBody({ all: true })
    const paths = []
    for (const file of [body.files].flat()) {
      const directory = path.join(uploadsDir, randomUUID())
      await fs.mkdir(directory, { recursive: true })
      const target = path.join(directory, path.basename(file.name))
      await fs.writeFile(target, Buffer.from(await file.arrayBuffer()))
      paths.push(target)
    }
    return c.json({ paths })
  })

  app.get('/api/events', c => streamSSE(c, async stream => {
    hub.clients.add(stream)
    stream.onAbort(() => { hub.clients.delete(stream) })
    await stream.writeSSE({ event: 'connected', data: '{}' })
    if (engine.knowledge.buildStatus) await stream.writeSSE({event:'kb-build',data:JSON.stringify(engine.knowledge.buildStatus)})
    while (!stream.aborted) { await stream.sleep(HEARTBEAT_MS); if (!stream.aborted) await stream.write(': heartbeat\n\n') }
  }))

  // Development: Vite answers on the Node response directly (modules, HMR client, index.html).
  if (frontend) app.use('*', c => new Promise((resolve, reject) => {
    c.env.outgoing.once('close', () => resolve(RESPONSE_ALREADY_SENT))
    frontend.middlewares(c.env.incoming, c.env.outgoing, error => error ? reject(error) : resolve(c.text('Not found', 404)))
  }))
  else {
    app.use('*', secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'], fontSrc: ["'self'", 'data:'], connectSrc: ["'self'"] } }))
    app.use('*', serveStatic({ root: DIST }))
    app.get('*', serveStatic({ path: path.join(DIST, 'index.html') }))
  }
  return app
}

/**
 * Serves the web UI on 127.0.0.1 and opens it in the browser. Access needs the one-time link printed
 * at startup: it trades the token for an HttpOnly cookie. `dev` serves the source through Vite with HMR.
 */
export async function startWeb({ dataDir, resourcesDir, port, openBrowser, dev, warmUp = true }) {
  if (!dev && !await fs.stat(path.join(DIST, 'index.html')).then(() => true, () => false)) throw new Error(`缺少网页构建产物 ${DIST}：请先运行 pnpm --filter @sparkaceharness/web build`)
  const uploadsDir = path.join(dataDir, 'uploads')
  await fs.rm(uploadsDir, { recursive: true, force: true })
  const hub = eventHub()
  let modelsTimer = null
  const engine = await SparkACEHarness.open({ dataDir, resourcesDir, onModelsChange() {
    modelsTimer ??= setTimeout(async () => { modelsTimer = null; void hub.emit('models', await engine.models.state()) }, 200)
  } })
  if (warmUp) engine.warmUp()
  engine.knowledge.schedule.start(state=>{ void hub.emit('kb-build',state) })
  const token = randomBytes(32).toString('base64url')
  const frontend = dev ? { middlewares: null } : null
  const privacy = await openPrivacyService({
    dataDir, resourcesDir,
    isChatBusy: () => engine.runs.size > 0,
    getLocalBase: () => engine.models.filename(engine.models.model('spark-x2.6-1.7b')),
    resolveApi: () => resolvePrivacyApi(engine.settings().model),
    checkApi: checkPrivacyApi,
  })
  const app = createApp({ engine, hub, token, uploadsDir, frontend, privacy })
  const server = await new Promise(resolve => { const instance = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => resolve(instance)) })
  if (dev) {
    const { createServer } = await import('vite')
    const vite = await createServer({ configFile: path.join(WEB_ROOT, 'vite.config.js'), server: { middlewareMode: true, hmr: { server } }, appType: 'spa' })
    frontend.middlewares = vite.middlewares
    server.once('close', () => { void vite.close() })
  }
  const url = `http://127.0.0.1:${server.address().port}/auth?token=${token}`
  if (warmUp) privacy.prepareEnvironment()
  if (openBrowser) await open(url)
  return {
    url,
    async close() {
      clearTimeout(modelsTimer)
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
      await Promise.all([engine.close(), privacy.close()])
    },
  }
}
