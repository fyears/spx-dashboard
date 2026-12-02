/// <reference types="vite/client" />
import type { ChartSymbol, StoredKeyLevel } from '../shared/types.ts';
import { isStockSymbol } from '../shared/types.ts';
import { parseGenericKeyLevels } from '../shared/keyLevelsParser.ts';
import type { KeyLevel, KeyLevelExtension } from '../shared/levelExtension.ts';
import type { RenderedLevelLine } from './levelsPrimitive.ts';

export type { KeyLevel, KeyLevelExtension };

export interface KeyLevelBatch {
  id: string;
  date: string;
  label: string;
  levels: KeyLevel[];
}

// Optional private client extensions (gitignored `extensions/*/client.ts`).
// In pure open-source builds with no `extensions/` directory, Vite resolves this to `{}` with zero errors.
const extensionModules = import.meta.glob<{ default?: KeyLevelExtension }>(
  '../extensions/*/client.ts',
  { eager: true },
);

const activeExtensions: KeyLevelExtension[] = Object.values(extensionModules)
  .map((mod) => mod?.default)
  .filter((ext): ext is KeyLevelExtension => Boolean(ext && typeof ext.name === 'string'));

export function getActiveLevelExtension(): KeyLevelExtension | null {
  return activeExtensions[0] ?? null;
}

export function parseKeyLevelsInput(rawText: string, symbol = 'US..SPX'): KeyLevelBatch[] {
  let stored: StoredKeyLevel[] | null = null;
  for (const ext of activeExtensions) {
    if (ext.parseText) {
      const res = ext.parseText(rawText, symbol);
      if (res && res.length > 0) {
        stored = res;
        break;
      }
    }
  }
  if (!stored) {
    stored = parseGenericKeyLevels(rawText, symbol);
  }

  const byDate = new Map<string, KeyLevel[]>();
  for (const row of stored) {
    let arr = byDate.get(row.tradeDate);
    if (!arr) {
      arr = [];
      byDate.set(row.tradeDate, arr);
    }
    arr.push({
      price: row.price,
      role: row.role,
      strength: row.strength,
      direction: row.direction,
      kind: row.kind,
    });
  }

  let idx = 0;
  return Array.from(byDate.entries()).map(([date, levels]) => {
    const sorted = [...levels].sort((a, b) => b.price - a.price);
    idx += 1;
    return {
      id: `${date}__${idx}`,
      date,
      label: `${date} (${sorted.length}条)`,
      levels: sorted,
    };
  });
}

export function indexLevelsByDate(batches: readonly KeyLevelBatch[]): Map<string, KeyLevel[]> {
  const byDate = new Map<string, KeyLevel[]>();
  for (const b of batches) {
    if (!byDate.has(b.date) && b.levels.length > 0) {
      byDate.set(b.date, b.levels);
    }
  }
  return byDate;
}

export function roundEsTick(price: number): number {
  return Math.round(price * 4) / 4;
}

export function formatLevelPrice(price: number, isEs: boolean): string {
  if (isEs) {
    return Number.isInteger(price) ? price.toFixed(0) : price.toFixed(2);
  }
  return Number.isInteger(price) ? String(price) : price.toFixed(2);
}

export function roundSpyStrike(spxPrice: number, ratio: number): number {
  return Math.round(spxPrice / ratio);
}

/**
 * Formats a concise display tag for a level (e.g. via active extensions like "UT" / "DB M"),
 * falling back to `role · strength` for generic levels.
 */
export function formatLevelTag(lv: KeyLevel): string {
  for (const ext of activeExtensions) {
    if (ext.formatTag) {
      const custom = ext.formatTag(lv);
      if (custom) return custom;
    }
  }
  const roleText = lv.role && lv.role !== 'Level' ? lv.role : '';
  const strengthText = lv.strength ?? '';
  return [roleText, strengthText].filter(Boolean).join(' · ');
}

/**
 * Converts SPX-denominated Key Levels to the currently selected chart's primary price axis:
 * - US..SPX:   original SPX price
 * - US.ESmain: roundEsTick(spx + basis)
 * - US.SPY:    spx / ratio
 * - NDX family: empty (SPX levels do not apply to Nasdaq coordinates)
 */
export function buildLevelPriceLines(
  levels: readonly KeyLevel[],
  basisOffset: number | null,
  ratio: number | null,
  activeSymbol: ChartSymbol = 'US..SPX',
  includeMultiAssetText = false,
  isHistorical = false,
): RenderedLevelLine[] {
  if (activeSymbol === 'US..NDX' || activeSymbol === 'US.NQmain' || activeSymbol === 'US.QQQ') {
    return [];
  }
  // SPX-coordinate key levels never apply to single stocks.
  if (isStockSymbol(activeSymbol)) {
    return [];
  }
  if (activeSymbol === 'US.ESmain' && basisOffset === null) {
    return [];
  }
  if (activeSymbol === 'US.SPY' && (ratio === null || ratio <= 0)) {
    return [];
  }

  const alphaMul = isHistorical ? 0.55 : 1;

  return levels.map((lv) => {
    const spxText = formatLevelPrice(lv.price, false);
    const esVal = basisOffset !== null ? roundEsTick(lv.price + basisOffset) : null;
    const spyExact = ratio !== null && ratio > 0 ? +(lv.price / ratio).toFixed(2) : null;
    const spyStrike = ratio !== null && ratio > 0 ? roundSpyStrike(lv.price, ratio) : null;

    let plotPrice = lv.price;
    let primaryText = spxText;
    const extras: string[] = [];

    if (activeSymbol === 'US.ESmain' && esVal !== null) {
      plotPrice = esVal;
      primaryText = formatLevelPrice(esVal, true);
      if (includeMultiAssetText) {
        extras.push(`SPX ${spxText}`);
        if (spyStrike !== null) extras.push(`SPY ${spyStrike}`);
      }
    } else if (activeSymbol === 'US.SPY' && spyExact !== null) {
      plotPrice = spyExact;
      primaryText = spyExact.toFixed(2);
      if (includeMultiAssetText) {
        extras.push(`SPX ${spxText}`);
        if (esVal !== null) extras.push(`ES ${formatLevelPrice(esVal, true)}`);
      }
    } else if (includeMultiAssetText) {
      if (esVal !== null) extras.push(`ES ${formatLevelPrice(esVal, true)}`);
      if (spyStrike !== null) extras.push(`SPY ${spyStrike}`);
    }

    // Allow optional local extension to supply custom formatting / styling
    for (const ext of activeExtensions) {
      if (ext.formatLine) {
        const custom = ext.formatLine({
          level: lv,
          plotPrice,
          primaryText,
          extras,
          isHistorical,
        });
        if (custom) {
          return { price: plotPrice, ...custom };
        }
      }
    }

    // Default clean open-source styling for generic key levels
    const suffixText = formatLevelTag(lv);
    const suffix = suffixText ? ` ${suffixText}` : '';
    const label =
      extras.length > 0
        ? `◇ ${primaryText} (${extras.join('/')})${suffix}`
        : `◇ ${primaryText}${suffix}`;

    if (lv.direction === 'neutral' && lv.kind === 'balance') {
      return {
        price: plotPrice,
        label,
        color: `rgba(202, 138, 4, ${(0.82 * alphaMul).toFixed(2)})`,
        textColor: isHistorical ? 'rgba(161, 98, 7, 0.7)' : '#a16207',
        style: 'solid',
        lineWidth: isHistorical ? 1 : 1.5,
      };
    }

    if (lv.direction === 'upside') {
      const isMajor = lv.kind === 'balance';
      return {
        price: plotPrice,
        label,
        color: `rgba(22, 163, 74, ${((isMajor ? 0.56 : 0.44) * alphaMul).toFixed(2)})`,
        textColor: isHistorical ? 'rgba(21, 128, 61, 0.65)' : '#15803d',
        style: isMajor ? 'solid' : 'dashed',
        lineWidth: 1,
      };
    }

    if (lv.direction === 'downside') {
      const isMajor = lv.kind === 'balance';
      return {
        price: plotPrice,
        label,
        color: `rgba(220, 38, 38, ${((isMajor ? 0.56 : 0.44) * alphaMul).toFixed(2)})`,
        textColor: isHistorical ? 'rgba(185, 28, 28, 0.65)' : '#dc2626',
        style: isMajor ? 'solid' : 'dashed',
        lineWidth: 1,
      };
    }

    return {
      price: plotPrice,
      label,
      color: `rgba(100, 116, 139, ${(0.5 * alphaMul).toFixed(2)})`,
      textColor: isHistorical ? 'rgba(71, 85, 105, 0.65)' : '#475569',
      style: 'dashed',
      lineWidth: 1,
    };
  });
}
