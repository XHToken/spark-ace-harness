// Model answers are checked only against the excerpts actually supplied.
// Diagnostics are conservative; a matching reference is not a proof of truth.
export function questionPolicy(query) {
  const rules=[]
  if (/汇报|趋势|分析材料|健康/.test(query))
    rules.push('给出观察区间、关键数据及相反证据，说明口径和局限。')
  if (/收费|费用|计费|必选/.test(query))
    rules.push('逐组核对所有门槛、且与或、有效期和边界，区分标价与实际账单。不要补造币种和周期。')
  if (/人数|多少[人名位]|机型|型号/.test(query))
    rules.push('核对所问的每个字段，区分请求样本量和交付量。')
  if (/多久|工期|参与/.test(query))
    rules.push('区分计划与实际完成，邮件收发人不等于参与者。不要根据邮件跨度推断工期。')
  if (/自然月|激活|观察期/.test(query))
    rules.push('区分入组日期和每个对象的观察时长，避免混用自然月和滚动天数。')
  if (/SQL/i.test(query))
    rules.push('只引用完整、直接相关的原始查询，不能补写缺失条件。')
  if (/地址|链接|入口/.test(query))
    rules.push('只给与所问对象明确关联的地址，不混入相邻系统。')
  return rules.length ? '\n'+rules.join('') : ''
}

export function checkAnswer(query,answer,hits) {
  if(!answer)return []
  const warnings=[]
  const body=hits.map(h=>h.body).join('\n')
  const plain=answer.replace(/\[\d+\]/g,'')
  if (/多少[人位名]|人数/.test(query) && /top\s*\d+|\d+\s*[人名位]/i.test(body) &&
      !/top\s*\d+|[\d一二三四五六七八九十百千万]+\s*[人名位]/i.test(plain))
    warnings.push('回答未给出所问数量，请核对原文。')
  if (/多久|工期/.test(query) && !/工期|时长|多久|历时|耗时|无法确定|[\d一二三四五六七八九十]+\s*(天|周|个月|小时)/.test(plain))
    warnings.push('回答未说明工期，邮件日期不能代替开工和验收日期。')
  if (/按自然月|即为自然月/.test(plain) && !/不按自然月/.test(plain) &&
      /(?:激活|注册|开通).{0,10}\d+\s*天/.test(body) && !body.includes('自然月'))
    warnings.push('原文按事件发生后天数统计，回答中的自然月口径缺乏依据。')
  if (/SQL/i.test(query) && /select\b/i.test(plain) && /(?:=|\bwhere|\band|\bjoin|\bor)\s*(?:\x60|$)/im.test(plain))
    warnings.push('查询条件可能被截断，请核对 SQL 原文件。')
  if (/\d\s*(?:元|美元)|人民币/.test(plain) && !/(?:元|人民币|[¥￥$])/.test(body))
    warnings.push('原文没有明确该币种。')
  const urls=plain.match(/https?:\/\/[^\s，。；、）\x60]+/gi) || []
  if (urls.some(url=>!body.includes(url)))warnings.push('有地址无法在所选原文中核对。')
  // Check numeric claims locally at the sentence level, without another API call.
  const sentences=answer.replace(/([。！？])\s*((?:\[\d+\]\s*)+)/g,'$2$1').split(/[。！？\n]/)
  for (const sentence of sentences) {
    const marks=Array.from(sentence.matchAll(/\[(\d+)\]/g),m=>hits[Number(m[1])-1]).filter(Boolean)
    if(!marks.length)continue
    const evidence=marks.map(h=>h.body).join(' ').replace(/[,，](?=\d{3})/g,'')
    const values=sentence.replace(/\[\d+\]/g,'').replace(/[,，](?=\d{3})/g,'').match(/\d+(?:\.\d+)?(?=\s*(?:%|人|名|位|天|万|亿|元|小时))/g) || []
    const supported=new Set((evidence.match(/\d+(?:\.\d+)?/g)||[]).map(Number))
    if (values.some(x=>!supported.has(Number(x)))) {
      warnings.push('部分数值未直接出现在对应引用中，请核对计算依据。')
      break
    }
  }
  return warnings
}
