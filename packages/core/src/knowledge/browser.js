import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

function safeSiteUrl(value) {
  const url = new URL(String(value || '').trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      [...url.searchParams.keys()].some(key => /(token|password|ticket|signature|secret|session|auth|^code$|^key$)/i.test(key))) {
    throw new Error('浏览器网页地址不能包含端口、凭据或临时令牌')
  }
  url.hash = ''
  return url
}

function sameDocument(original, current) {
  try {
    const a = safeSiteUrl(original), b = safeSiteUrl(current)
    return a.origin === b.origin && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '')
  } catch { return false }
}

async function launchBrowser(directory) {
  const { chromium } = await import('playwright-core')
  for (const channel of ['msedge', 'chrome', undefined]) {
    try {
      return await chromium.launchPersistentContext(directory, {
        channel,
        headless: false,
        acceptDownloads: false,
        permissions: [],
        viewport: null,
        args: ['--disable-sync', '--disable-background-networking', '--disable-save-password-bubble'],
        timeout: 18_000,
      })
    } catch {}
  }
  throw new Error('未找到 Edge 或 Chrome，请先安装浏览器')
}

export class BrowserLibrary {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'knowledge-browser')
    this.sessions = new Map()
    this.opening = new Map()
  }

  async context(url) {
    const origin = url.origin
    if (this.sessions.has(origin)) return this.sessions.get(origin)
    if (!this.opening.has(origin)) {
      const opening = (async () => {
        const directory = path.join(this.root, createHash('sha256').update(origin).digest('hex'))
        await fs.mkdir(directory, { recursive: true, mode: 0o700 })
        const context = await launchBrowser(directory)
        context.on('close', () => { if (this.sessions.get(origin) === context) this.sessions.delete(origin) })
        this.sessions.set(origin, context)
        return context
      })().finally(() => this.opening.delete(origin))
      this.opening.set(origin, opening)
    }
    return this.opening.get(origin)
  }

  async login(value) {
    const url = safeSiteUrl(value)
    const context = await this.context(url)
    const page = context.pages().find(item => sameDocument(url.href, item.url())) || await context.newPage()
    await page.bringToFront()
    if (!sameDocument(url.href, page.url())) await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {})
    return { origin: url.origin }
  }

  async read(value) {
    const url = safeSiteUrl(value)
    const context = await this.context(url)
    let page = context.pages().find(item => sameDocument(url.href, item.url()))
    if (!page) {
      page = await context.newPage()
      const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(error => { throw new Error(`网页打开失败：${error.message}`) })
      if (response && response.status() >= 400) throw new Error(`网页打开失败（HTTP ${response.status()}）`)
    }
    await page.bringToFront()
    let text = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await page.waitForTimeout(attempt ? 1000 : 800)
      if (!sameDocument(url.href, page.url())) throw new Error('网页跳转到了其他文档，请检查最终地址')
      const password = await page.locator('input[type="password"]').count().catch(() => 0)
      text = await page.locator('body').innerText({ timeout: 20_000 }).catch(() => '')
      if (!password && text.trim().length >= 12) break
    }
    if (!text || text.trim().length < 12) throw new Error('页面正文不足，请确认已登录并打开了文档内容')
    return {
      url: url.href,
      title: (await page.title().catch(() => '')) || url.hostname + url.pathname,
      markdown: text.trim().slice(0, 499_999),
      browser: true,
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      sha256: createHash('sha256').update(text.trim()).digest('hex'),
    }
  }

  async close() {
    await Promise.allSettled([...this.opening.values()])
    await Promise.allSettled([...this.sessions.values()].map(context => context.close()))
    this.sessions.clear()
  }
}
