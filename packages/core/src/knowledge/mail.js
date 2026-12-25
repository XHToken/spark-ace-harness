import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.git', '.venv', 'venv', 'cache', 'caches', 'temp', 'tmp'])
const MAX_DIRECTORIES = 1600
const MAX_CANDIDATES = 100
const UNSUPPORTED_EXTS = new Set(['.pst', '.ost', '.mbox', '.box', '.msg', '.emlx', '.data'])

function knownRoots() {
  const home = os.homedir()
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const roots = [
    path.join(home, 'Coremail'), path.join(home, 'Documents', 'Coremail'),
    path.join(appData, 'Coremail'), path.join(localAppData, 'Coremail'),
    path.join(programFiles, 'Coremail'), path.join(programFilesX86, 'Coremail'),
    path.join(home, 'Foxmail'), path.join(home, 'Documents', 'Foxmail'),
    path.join(appData, 'Foxmail'), path.join(localAppData, 'Foxmail'),
    path.join(programFiles, 'Foxmail'), path.join(programFilesX86, 'Foxmail'),
    path.join(appData, 'Thunderbird', 'Profiles'), path.join(home, '.thunderbird'),
    path.join(home, 'Documents', 'Outlook Files'), path.join(localAppData, 'Microsoft', 'Outlook'),
    path.join(home, 'Documents', 'EML'), path.join(home, 'Documents', 'Mail'),
    path.join(home, 'Documents', 'Emails'), path.join(home, 'Documents', '邮件'),
    path.join(home, 'Downloads', 'EML'), path.join(home, 'Downloads', 'Emails'),
    path.join(home, 'Desktop', 'EML'), path.join(home, 'Desktop', '邮件'),
  ]
  if (process.platform === 'win32') {
    for (const drive of ['C', 'D', 'E', 'F', 'G']) {
      const base = `${drive}:\\`
      for (const name of ['Coremail', 'Foxmail', 'Mail', 'EML', 'Emails', '邮件', '邮件导出', 'Outlook Files']) roots.push(path.join(base, name))
    }
  }
  return roots
}

function clientName(folder) {
  const text = folder.toLowerCase()
  if (text.includes('coremail')) return 'Coremail'
  if (text.includes('thunderbird')) return 'Thunderbird'
  if (text.includes('foxmail')) return 'Foxmail'
  if (text.includes('outlook')) return 'Outlook'
  return 'EML 文件夹'
}

async function mappedMailPaths(file) {
  const stat = await fs.stat(file).catch(() => null)
  if (!stat || stat.size > 32 * 1024) return []
  const raw = await fs.readFile(file).catch(() => null)
  if (!raw) return []
  const text = raw.slice(0, 2).equals(Buffer.from([0xff, 0xfe]))
    ? raw.toString('utf16le')
    : raw.toString('utf8')
  return text.split(/\r?\n/).map(line => line.trim().replace(/^\+|\*$/g, '').replace(/^"|"$/g, ''))
    .filter(Boolean)
    .map(line => path.resolve(path.dirname(file), line))
}

async function discoverMappedCoremailRoots() {
  const home = os.homedir()
  const starts = [
    path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'),
    path.join(home, 'Documents'), path.join(home, 'Coremail'),
    ...(process.platform === 'win32' ? ['C:\\', 'D:\\', 'E:\\'] : []),
  ]
  const found = []
  const visited = new Set()
  const queue = starts.map(dir => ({ dir, depth: 0 }))
  while (queue.length && visited.size < 2500) {
    const item = queue.shift()
    const real = await fs.realpath(item.dir).catch(() => null)
    if (!real || visited.has(real)) continue
    visited.add(real)
    const driveRoot = /^[A-Z]:\\$/i.test(real)
    const entries = await fs.readdir(real, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('~$') || entry.isSymbolicLink()) continue
      const full = path.join(real, entry.name)
      if (entry.isFile() && entry.name.toLowerCase() === 'datapath.dat') {
        for (const mapped of await mappedMailPaths(full)) {
          if (/(?:^|[\\/])(?:mails|archmails)(?:[\\/]|$)/i.test(mapped) || /coremail/i.test(mapped)) found.push(mapped)
        }
      } else if (entry.isDirectory() && item.depth < 5 && !SKIP_DIRS.has(entry.name.toLowerCase()) &&
        (!driveRoot || /mail|coremail|foxmail|outlook|thunderbird|邮件/i.test(entry.name))) {
        queue.push({ dir: full, depth: item.depth + 1 })
      }
    }
  }
  return found
}

/** Finds local EML directories by metadata only. It never opens mail contents. */
export async function discoverMailFolders() {
  const mappedRoots = await discoverMappedCoremailRoots()
  const roots = [...new Set([...knownRoots(), ...mappedRoots].map(item => path.resolve(item)))]
  const visited = new Set()
  const candidates = []
  for (const root of roots) {
    const rootStat = await fs.stat(root).catch(() => null)
    if (!rootStat?.isDirectory()) continue
    const queue = [{ dir: root, depth: 0 }]
    while (queue.length && visited.size < MAX_DIRECTORIES && candidates.length < MAX_CANDIDATES) {
      const { dir, depth } = queue.shift()
      const real = await fs.realpath(dir).catch(() => null)
      if (!real || visited.has(real)) continue
      visited.add(real)
      let entries
      try { entries = await fs.readdir(real, { withFileTypes: true }) } catch { continue }
      let count = 0
      let unsupportedCount = 0
      let maildirCount = 0
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue
        if (entry.isSymbolicLink()) continue
        if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase()
          if (ext === '.eml') count += 1
          else if (UNSUPPORTED_EXTS.has(ext)) unsupportedCount += 1
          else if (!ext && /(?:\\|\/)(?:mail|imapmail)(?:\\|\/)/i.test(`${real}${path.sep}`)) maildirCount += 1
          if (entry.name.toLowerCase() === 'datapath.dat' && clientName(real) === 'Coremail') {
            for (const mapped of await mappedMailPaths(path.join(real, entry.name))) {
              if (mapped !== real && !visited.has(mapped)) queue.push({ dir: mapped, depth: depth + 1 })
            }
          }
        }
        if (entry.isDirectory() && depth < 8 && !SKIP_DIRS.has(entry.name.toLowerCase())) {
          queue.push({ dir: path.join(real, entry.name), depth: depth + 1 })
        }
      }
      if (clientName(real) === 'Coremail' && /^(mails|archmails)$/i.test(path.basename(real))) {
        candidates.push({ path: real, name: path.basename(real), client: 'Coremail', count: 0, supported: true, recursive: true })
      }
      if (count) candidates.push({ path: real, name: path.basename(real), client: clientName(real), count, supported: true })
      else if ((unsupportedCount || maildirCount) && depth <= 1) {
        candidates.push({
          path: real,
          name: path.basename(real),
          client: clientName(real),
          count: 0,
          unsupportedCount: unsupportedCount || maildirCount,
          supported: false,
          reason: unsupportedCount ? '需要先导出为 EML' : '检测到无扩展名邮件文件，当前需要先导出为 EML',
        })
      }
    }
  }
  return candidates.sort((a, b) => Number(Boolean(b.supported)) - Number(Boolean(a.supported)) || b.count - a.count || a.path.localeCompare(b.path)).slice(0, MAX_CANDIDATES)
}

/** Lists immediate mail subdirectories and counts supported messages without opening them. */
export async function listMailChildren(folderPath) {
  const root = await fs.realpath(folderPath)
  if (/^(mails|archmails)$/i.test(path.basename(root))) return []
  const entries = await fs.readdir(root, { withFileTypes: true })
  const result = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name.toLowerCase())) continue
    const directory = path.join(root, entry.name)
    let count = 0
    const queue = [{ dir: directory, depth: 0 }]
    while (queue.length && count < 20000) {
      const current = queue.shift()
      const items = await fs.readdir(current.dir, { withFileTypes: true }).catch(() => [])
      for (const item of items) {
        if (item.name.startsWith('.') || item.name.startsWith('~$')) continue
        if (item.isFile() && ['.eml', '.data'].includes(path.extname(item.name).toLowerCase())) count += 1
        else if (item.isDirectory() && current.depth < 8 && !SKIP_DIRS.has(item.name.toLowerCase())) queue.push({ dir: path.join(current.dir, item.name), depth: current.depth + 1 })
      }
    }
    if (count) result.push({ path: directory, name: entry.name, client: clientName(directory), count })
  }
  return result.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}
