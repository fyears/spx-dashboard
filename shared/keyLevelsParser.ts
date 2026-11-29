import type { LevelDirection, LevelKind, StoredKeyLevel } from './types.ts';

function classifyGenericRole(role: string): { direction: LevelDirection; kind: LevelKind } {
  const lower = role.toLowerCase();
  const isUpside =
    lower.includes('upside') ||
    lower.includes('resist') ||
    lower.includes('high') ||
    lower.includes('call') ||
    lower.includes('target') ||
    lower.includes('压力') ||
    lower.includes('阻力') ||
    lower.includes('上沿');
  const isDownside =
    lower.includes('downside') ||
    lower.includes('support') ||
    lower.includes('low') ||
    lower.includes('put') ||
    lower.includes('支撑') ||
    lower.includes('下沿');

  const direction: LevelDirection = isUpside ? 'upside' : isDownside ? 'downside' : 'neutral';

  const isBalance =
    lower.includes('balance') ||
    lower.includes('pivot') ||
    lower.includes('major') ||
    lower.includes('key') ||
    lower.includes('中枢') ||
    lower.includes('平衡') ||
    lower.includes('强');
  const isTest =
    lower.includes('test') ||
    lower.includes('minor') ||
    lower.includes('target') ||
    lower.includes('测试') ||
    lower.includes('目标');

  const kind: LevelKind = isBalance ? 'balance' : isTest ? 'test' : 'other';
  return { direction, kind };
}

export function normalizeDateToken(raw: string): string {
  const cleaned = raw.trim().replace(/\//g, '-');
  const match = cleaned.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) return '';
  return `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`;
}

/**
 * Generic open-source key-levels parser.
 * Accepts flexible date + level syntax:
 *   YYYY-MM-DD            (or DATE|YYYY-MM-DD)
 *   7300 | Resistance | Strong
 *   7200 | Pivot
 *   7100, Support, Major
 *   7050
 *
 * Output schema (`StoredKeyLevel`) is 100% shared across open-source and private extensions.
 */
export function parseGenericKeyLevels(
  rawText: string,
  symbol = 'US..SPX',
): StoredKeyLevel[] {
  const lines = rawText.split(/\r?\n/);
  const blocks: Array<{ date: string; rows: Map<number, StoredKeyLevel> }> = [];
  let current: { date: string; rows: Map<number, StoredKeyLevel> } | null = null;

  for (const rawLine of lines) {
    const cleaned = rawLine.replace(/`/g, '').replace(/｜/g, '|').replace(/，/g, ',').trim();
    if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('//')) continue;

    // Bare date header line: `2026-11-28` or `2026/11/28`
    const bareDate = normalizeDateToken(cleaned);
    if (bareDate) {
      current = { date: bareDate, rows: new Map() };
      blocks.push(current);
      continue;
    }

    const sep = cleaned.includes('|') ? '|' : cleaned.includes(',') ? ',' : '\t';
    const parts = cleaned
      .split(sep)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length === 0) continue;

    // `DATE|YYYY-MM-DD` header line
    if (parts[0]!.toUpperCase() === 'DATE' && parts.length >= 2) {
      const date = normalizeDateToken(parts[1]!);
      if (date) {
        current = { date, rows: new Map() };
        blocks.push(current);
      } else {
        current = null;
      }
      continue;
    }

    if (!current) continue;
    const price = Number(parts[0]!.replace(/,/g, ''));
    if (!Number.isFinite(price) || price <= 0) continue;

    const role = parts[1] ?? 'Level';
    const strength = parts.length >= 3 ? parts.slice(2).join(' | ') : null;
    const { direction, kind } = classifyGenericRole(role);
    current.rows.set(price, {
      symbol,
      tradeDate: current.date,
      price,
      role,
      strength,
      direction,
      kind,
    });
  }

  const seenDates = new Set<string>();
  const out: StoredKeyLevel[] = [];
  for (const b of blocks) {
    if (b.rows.size === 0 || seenDates.has(b.date)) continue;
    seenDates.add(b.date);
    const sorted = Array.from(b.rows.values()).sort((a, c) => c.price - a.price);
    out.push(...sorted);
  }
  return out;
}

/** Formats stored DB levels back into clean canonical `DATE|YYYY-MM-DD` text (newest date first). */
export function serializeKeyLevelsToText(levels: readonly StoredKeyLevel[]): string {
  const byDate = new Map<string, StoredKeyLevel[]>();
  for (const lv of levels) {
    let arr = byDate.get(lv.tradeDate);
    if (!arr) {
      arr = [];
      byDate.set(lv.tradeDate, arr);
    }
    arr.push(lv);
  }
  const datesDesc = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a));
  const blocks: string[] = [];
  for (const d of datesDesc) {
    const rows = byDate.get(d)!.sort((a, b) => b.price - a.price);
    const lines = [`DATE|${d}`];
    for (const r of rows) {
      lines.push(r.strength ? `${r.price}|${r.role}|${r.strength}` : `${r.price}|${r.role}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}
