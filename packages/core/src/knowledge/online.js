import https from 'node:https'
import { lookup } from 'node:dns/promises'
import { BlockList, isIPv4 } from 'node:net'

const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24],
  ['203.0.113.0',24], ['224.0.0.0',4], ['240.0.0.0',4],
]) blocked.addSubnet(net, bits)

export function publicAddress(ip) {
  return isIPv4(ip) && !blocked.check(ip)
}

export function documentURL(value) {
  const invalid = new Error('请使用公开 HTTPS 链接，不带账号、查询参数或自定义端口 / Use a public HTTPS URL without credentials, query or port')
  if (typeof value !== 'string' || value.length > 1500) throw invalid
  let url
  try { url = new URL(value) } catch { throw invalid }
  const host = url.hostname.replace(/\.$/,'')
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search ||
    !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/.test(host) ||
    (isIPv4(host) && !publicAddress(host))) throw invalid
  url.hash = ''
  return url
}

const formats = new Map([
  ['text/html','html'], ['application/xhtml+xml','html'], ['text/plain','txt'],
  ['text/markdown','md'], ['text/csv','csv'], ['application/pdf','pdf'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document','docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','xlsx'],
])

export function asDocument(url, type, raw) {
  const mime = type.split(';')[0].trim().toLowerCase()
  const ext = formats.get(mime) || (mime === 'application/octet-stream' &&
    /\.(pdf|docx|xlsx|txt|csv|md)$/i.exec(url.pathname)?.[1]?.toLowerCase())
  if (!ext || !raw.length) throw Error('empty or unsupported')
  if (['html','txt','csv','md'].includes(ext)) {
    const charset = /charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(type)?.[1] || 'utf-8'
    raw = Buffer.from(new TextDecoder(charset, { fatal:true }).decode(raw))
  }
  return { url:url.href, host:url.hostname, name:'document.'+ext, content:raw.toString('base64') }
}

// Resolve once, validate every IPv4 answer, then dial that exact address with TLS for the named host.
// No proxies, redirects, cookies, subresources or model credentials.
export async function fetchDocument(value) {
  const url = documentURL(value)
  const signal = AbortSignal.timeout(25000)
  try {
    // A stalled DNS resolver must share the transfer deadline.
    const addresses = await Promise.race([
      lookup(url.hostname,{all:true,family:4}),
      new Promise((_,reject) => signal.addEventListener('abort', () => reject(signal.reason), { once:true })),
    ])
    if (!addresses.length || !addresses.every(a => publicAddress(a.address))) throw Error('address')
    const res = await new Promise((resolve,reject) => {
      const req = https.get(url, {agent:false, signal, family:4, autoSelectFamily:false,
        rejectUnauthorized:true, lookup:(_host,_opts,cb) => cb(null,addresses[0].address,4),
        headers:{'Accept-Encoding':'identity','User-Agent':'SparkACEKnowledge/0.1'}
      },resolve)
      req.once('error',reject)
    })
    if (res.statusCode !== 200 || Number(res.headers['content-length']) > 8*1024*1024) {
      res.destroy()
      throw Error('response')
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of res) {
      bytes += chunk.length
      if (bytes > 8*1024*1024) throw Error('length')
      chunks.push(chunk)
    }
    if (!res.complete || (res.headers['content-length'] !== undefined &&
        Number(res.headers['content-length']) !== bytes)) throw Error('incomplete response')
    return asDocument(url,res.headers['content-type'] || '',Buffer.concat(chunks))
  } catch {
    throw new Error('读取失败。仅支持可直达的公开 HTTPS 网页或文档，最大 8 MiB。请检查网络与链接，或把文件下载到本地再索引。 / Use a direct public document or import a local copy.')
  }
}
