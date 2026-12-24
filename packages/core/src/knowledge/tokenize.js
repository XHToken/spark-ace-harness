/**
 * Multilingual CJK + Latin tokenization using V8/ICU built-in Intl.Segmenter.
 * Zero external dependencies, zero hardcoded domain vocabularies.
 */
const wordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff]+/g

/**
 * Produces space-separated searchable tokens for FTS5 indexing.
 * Emits ICU semantic words plus overlapping CJK bigrams for multi-character runs
 * so both short 2-char Chinese queries and partial compound matches hit reliably.
 */
export function tokenizeForIndex(text) {
  if (!text) return ''
  const normalized = String(text).normalize('NFKC').toLowerCase()
  const tokens = []
  for (const { segment, isWordLike } of wordSegmenter.segment(normalized)) {
    if (!isWordLike) continue
    const clean = segment.trim()
    if (!clean) continue
    tokens.push(clean)
    if (clean.length > 2 && /[\u3400-\u9fff]/.test(clean)) {
      for (const match of clean.matchAll(CJK_RUN)) {
        const run = match[0]
        for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2))
      }
    }
  }
  // Also preserve cross-word CJK bigrams within contiguous Chinese clauses
  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = match[0]
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2))
    }
  }
  return tokens.join(' ')
}

const STOP_WORDS = new Set([
  '的', '了', '和', '是', '在', '有', '吗', '呢', '吧', '啊', '呀', '请', '帮', '我',
  '一下', '什么', '哪些', '怎么', '如何', '为什么', '有没有', '多少', '请问', '关于',
  'the', 'a', 'an', 'of', 'to', 'in', 'is', 'are', 'for', 'on', 'with', 'what', 'how',
])

/**
 * Extracts distinct query terms for FTS5 MATCH (quoted safely against FTS syntax errors).
 * Returns `{ terms, ftsQuery }` where `ftsQuery` uses OR so BM25 naturally ranks multi-term hits highest.
 */
export function buildFtsQuery(query) {
  const normalized = String(query || '').normalize('NFKC').toLowerCase().trim()
  if (!normalized) return { terms: [], ftsQuery: '' }
  const seen = new Set()
  const raw = []
  for (const { segment, isWordLike } of wordSegmenter.segment(normalized)) {
    if (!isWordLike) continue
    const w = segment.trim()
    if (!w || seen.has(w)) continue
    seen.add(w)
    raw.push(w)
  }
  // Prefer non-stop words; fall back to all words if the entire query consists of stop words.
  const filtered = raw.filter(w => !STOP_WORDS.has(w))
  const base = filtered.length ? filtered : raw
  const terms = []
  const added = new Set()
  const push = token => {
    const safe = token.replace(/["*^():]/g, '').trim()
    if (!safe || added.has(safe)) return
    added.add(safe)
    terms.push(safe)
  }
  for (const w of base) {
    push(w)
    if (w.length > 2 && /[\u3400-\u9fff]/.test(w)) {
      for (const match of w.matchAll(CJK_RUN)) {
        const run = match[0]
        for (let i = 0; i < run.length - 1; i++) push(run.slice(i, i + 2))
      }
    }
  }
  // Combine adjacent single-char CJK segments (e.g. proper nouns like "星"+"港" -> "星港")
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i].length === 1 && raw[i + 1].length === 1 &&
        /^[\u3400-\u9fff]$/.test(raw[i]) && /^[\u3400-\u9fff]$/.test(raw[i + 1]) &&
        !STOP_WORDS.has(raw[i]) && !STOP_WORDS.has(raw[i + 1])) {
      push(raw[i] + raw[i + 1])
    }
  }
  const capped = terms.slice(0, 24)
  const ftsQuery = capped.map(term => `"${term}"`).join(' OR ')
  return { terms: capped, ftsQuery }
}
