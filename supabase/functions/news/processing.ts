export type Candidate = { url: string; title: string; source: string; text: string; date: string; discovered?: boolean };
export type Agent = { id: string; topic: string; instruction: string; mode: 'sources' | 'search' | 'mixed'; keywords: string[]; excluded: string[] };

export function canonicalUrl(input: string) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Недопустимая ссылка');
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|yclid$)/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.toString();
}

export function pick(items: Candidate[], agent: Agent, now = Date.now()) {
  const byUrl = new Map<string, Candidate>();
  for (const item of items) {
    const date = Date.parse(item.date);
    if (!item.title.trim() || !Number.isFinite(date) || date > now + 300000 || date < now - 72 * 3600000) continue;
    const value = (item.title + ' ' + item.text).toLowerCase();
    if (agent.excluded.some(word => value.includes(word.toLowerCase()))) continue;
    if (agent.keywords.length && !agent.keywords.some(word => value.includes(word.toLowerCase()))) continue;
    try {
      const url = canonicalUrl(item.url);
      const existing = byUrl.get(url);
      if (!existing || item.text.length > existing.text.length) byUrl.set(url, { ...item, url, date: new Date(date).toISOString() });
    } catch { /* Некорректная ссылка из источника */ }
  }
  return [...byUrl.values()].sort((a,b) => b.date.localeCompare(a.date)).slice(0, 8);
}

export type Result = { summary: string; detail: string; limited: boolean };
export async function summarize(item: Candidate, agent: Agent, model?: (item: Candidate, agent: Agent) => Promise<{ include: boolean; summary?: string; detail?: string }>): Promise<Result | null> {
  if (model && item.text) {
    try {
      const result = await model(item, agent);
      if (result.include === false) return null;
      if (result.include === true && result.summary?.trim() && result.detail?.trim()) {
        return { summary: result.summary.trim().slice(0, 420), detail: result.detail.trim().slice(0, 1700), limited: false };
      }
    } catch { /* Базовый режим сохраняет доступное описание */ }
  }
  const detail = item.text.trim().slice(0, 1500) || 'Источник предоставил только заголовок. Подробности доступны по ссылке.';
  return { summary: detail.length > 320 ? detail.slice(0, 317).trimEnd() + '…' : detail, detail, limited: true };
}
