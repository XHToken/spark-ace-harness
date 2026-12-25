function toDay(value) {
  const match = String(value || '').match(/(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/) || String(value || '').match(/(20\d{2})(\d{2})(\d{2})/)
  if (!match) return ''
  return `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3]).padStart(2, '0')}`
}

function numberAfter(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) return Number(match[1].replace(/[,，]/g, ''))
  }
  return null
}

export function parseDailyReport(title, text) {
  const body = String(text || '')
  const dateMatch = body.match(/(?:统计日期|业务日期|日报日期|日期|数据日期)\s*[：:]?\s*(20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}|20\d{6})/) || String(title || '').match(/20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/)
  const day = toDay(dateMatch?.[1] || dateMatch?.[0])
  if (!day) return null
  const row = {
    day,
    title: String(title || ''),
    new: numberAfter(body, [/新增(?:用户(?:数)?|人数)?\s*[：:]?\s*([\d,，]+)/i]),
    uv: numberAfter(body, [/(?:当日)?UV\s*[：:]?\s*([\d,，]+)/i, /独立访客\s*[：:]?\s*([\d,，]+)/i]),
    active: numberAfter(body, [/(?:当日)?活跃(?:用户|UV)?\s*[：:]?\s*([\d,，]+)/i]),
    total: numberAfter(body, [/(?:累计|截止当日|总计)(?:用户)?(?:总数|数量|数)?\s*[：:]?\s*([\d,，]+)/i, /累计用户\s*[：:]?\s*([\d,，]+)/i]),
    pv: numberAfter(body, [/(?:当日)?PV\s*[：:]?\s*([\d,，]+)/i, /浏览量\s*[：:]?\s*([\d,，]+)/i]),
  }
  return Object.values(row).some(value => typeof value === 'number') ? row : null
}

export function dailyStatistics(rows, query = '') {
  const text = String(query || '')
  const wanted = []
  if (/新增/.test(text)) wanted.push('new')
  if (/UV|独立访客|活跃/.test(text)) wanted.push(/活跃/.test(text) && !/当日UV|\bUV\b/i.test(text) ? 'active' : 'uv')
  if (/累计|截止/.test(text)) wanted.push('total')
  if (/PV|浏览量/.test(text)) wanted.push('pv')
  const metrics = [...new Set(wanted.length ? wanted : ['new', 'uv', 'active', 'total', 'pv'])]
  const dates = [...text.matchAll(/20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/g)].map(match => toDay(match[0]))
  const recent = /(?:近|最近|过去)\s*([0-9０-９]+)\s*(?:天|日)/.exec(text)
  const relative = /前天|昨天|今日|今天/.exec(text)
  if (!dates.length && !recent && relative) {
    const offset = relative[0] === '前天' ? -2 : relative[0] === '昨天' ? -1 : 0
    const date = new Date()
    date.setDate(date.getDate() + offset)
    dates.push(date.toISOString().slice(0, 10))
  }
  const selected = dates.length >= 2
    ? rows.filter(row => row.day >= dates[0] && row.day <= dates[1])
    : dates.length === 1 ? rows.filter(row => row.day === dates[0])
      : recent ? [...rows].sort((a, b) => a.day.localeCompare(b.day)).slice(-Number(recent[1].replace(/[０-９]/g, digit => String(digit.charCodeAt(0) - 0xff10))))
        : /趋势|逐日|每天|每日/.test(text) ? rows : rows.slice(-1)
  const grouped = new Map()
  for (const row of selected) {
    const versions = grouped.get(row.day) || []
    versions.push(row)
    grouped.set(row.day, versions)
  }
  const ordered = [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, versions]) => {
    const chosen = { ...versions.sort((a, b) => (a.sentAt || 0) - (b.sentAt || 0)).at(-1), versions: versions.length }
    const conflicts = metrics.filter(metric => new Set(versions.map(row => row[metric]).filter(value => typeof value === 'number')).size > 1)
    if (conflicts.length) chosen.conflicts = conflicts
    return chosen
  })
  const summary = metrics.map(metric => {
    const values = ordered.map(row => row[metric]).filter(value => typeof value === 'number')
    const result = { metric, count: values.length }
    if (values.length) {
      result.first = values[0]
      result.last = values.at(-1)
      if (metric !== 'total' && metric !== 'uv' && metric !== 'active') result.sum = values.reduce((sum, value) => sum + value, 0)
    }
    return result
  })
  let missingDays = 0
  if (dates.length >= 2) {
    const start = new Date(`${dates[0]}T00:00:00`)
    const end = new Date(`${dates[1]}T00:00:00`)
    const seen = new Set(ordered.map(row => row.day))
    for (let day = new Date(start); day <= end; day.setDate(day.getDate() + 1)) {
      const key = day.toISOString().slice(0, 10)
      if (!seen.has(key)) missingDays += 1
    }
  }
  return { rows: ordered, metrics, summary, missingDays, conflicts: ordered.filter(row => row.conflicts?.length).length }
}
