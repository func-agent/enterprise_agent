const CLAUSE_PATTERN = /^财行〔2026〕(\d+)号\s*第([一二三四五六七八九十]+)条$/;

function sourceText(source) {
  return [source?.title, source?.snippet, source?.content].filter(Boolean).join('\n');
}

function numbersIn(text) {
  return (String(text).match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function articleText(source, article) {
  const text = source?.snippet ?? source?.content ?? '';
  const start = text.indexOf(article);
  if (start < 0) return '';
  const rest = text.slice(start + article.length);
  const next = rest.search(/第[一二三四五六七八九十]+条/);
  return text.slice(start, next < 0 ? undefined : start + article.length + next);
}

export function clauseInPolicy(sources, clause) {
  const match = String(clause).match(CLAUSE_PATTERN);
  if (!match) return { found: false, why: '引用格式无法解析' };
  const code = `财行〔2026〕${match[1]}号`;
  const article = `第${match[2]}条`;
  const source = sources.find((item) => {
    const text = sourceText(item);
    return text.includes(code) && text.includes(article);
  });
  return {
    found: Boolean(source),
    code,
    article,
    source,
    articleText: source ? articleText(source, article) : '',
    why: source ? '' : '同一份来源文档中找不到该条款编号',
  };
}

export function buildGroundingChecks(structured, sources, expected) {
  const checks = [];
  const push = (name, pass, detail = '') => checks.push({ name, pass, detail });
  const cited = Array.isArray(structured.citedClauses) ? structured.citedClauses : [];
  push('模型引用了制度条款', cited.length > 0, cited.join(' / ') || '未引用任何条款');
  push('风险等级属于 low / medium / high', ['low', 'medium', 'high'].includes(structured.riskLevel), structured.riskLevel);

  for (const clause of cited) {
    const result = clauseInPolicy(sources, clause);
    push(`引用条款可追溯到同一份来源文档：${clause}`, result.found, result.why || `命中 ${result.code} ${result.article}`);
  }

  const limits = Array.isArray(structured.policyLimits) ? structured.policyLimits : [];
  push('模型给出了结构化制度限额', limits.length > 0, `共 ${limits.length} 项`);
  for (const [index, limit] of limits.entries()) {
    const valid = limit && typeof limit === 'object' && typeof limit.clause === 'string'
      && typeof limit.amount === 'number' && Number.isFinite(limit.amount)
      && typeof limit.unit === 'string' && limit.unit.includes('元');
    if (!valid) {
      push(`制度限额 ${index + 1} 结构合法`, false, '需要 clause、有限 amount 和带货币单位的 unit');
      continue;
    }
    push(`制度限额 ${index + 1} 已纳入引用清单`, cited.includes(limit.clause), limit.clause);
    const result = clauseInPolicy(sources, limit.clause);
    push(`制度限额 ${index + 1} 的条款可追溯`, result.found, result.why || limit.clause);
    const sourceNumbers = numbersIn(result.articleText);
    push(
      `制度限额 ${index + 1} 的金额来自引用原文：${limit.amount}`,
      sourceNumbers.includes(limit.amount),
      result.source ? '已核对来源文档' : '没有来源文档',
    );
  }

  if (expected.excessAmount !== undefined) {
    push(
      `超标金额为 ${expected.excessAmount}`,
      structured.excessAmount === expected.excessAmount,
      `实际 ${structured.excessAmount}`,
    );
  }
  return checks;
}
