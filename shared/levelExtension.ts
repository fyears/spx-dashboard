import type { LevelDirection, LevelKind, StoredKeyLevel } from './types.ts';

export interface KeyLevel {
  price: number;
  role: string;
  strength: string | null;
  direction: LevelDirection;
  kind: LevelKind;
}

export interface KeyLevelLineStyle {
  label: string;
  color: string;
  textColor: string;
  style: 'solid' | 'dashed' | 'dotted';
  lineWidth?: number;
}

export interface KeyLevelFormatContext {
  level: KeyLevel;
  plotPrice: number;
  primaryText: string;
  extras: string[];
  isHistorical: boolean;
}

/**
 * Minimal optional extension contract for custom Key Levels text parsers and line formatters.
 * Open-source builds run with zero extensions registered and use the built-in generic parser.
 * Private extensions can be placed under `extensions/<name>/{client,server}.ts` (gitignored).
 */
export interface KeyLevelExtension {
  name: string;
  /** Optional custom text parser; return null/undefined to fall back to generic parser */
  parseText?: (rawText: string, symbol?: string) => StoredKeyLevel[] | null | undefined;
  /** Optional custom line style & label formatter; return null/undefined to fall back to generic style */
  formatLine?: (ctx: KeyLevelFormatContext) => KeyLevelLineStyle | null | undefined;
  /** Optional compact tag formatter for preview chips; return null/undefined to fall back */
  formatTag?: (level: KeyLevel) => string | null | undefined;
}
