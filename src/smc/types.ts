export type SmcMode = 'Historical' | 'Present';
export type SmcStyle = 'Colored' | 'Monochrome';
export type SmcStructureFilter = 'All' | 'BOS' | 'CHoCH';
export type SmcLabelSize = 'Tiny' | 'Small' | 'Normal';
export type SmcObFilter = 'Atr' | 'Cumulative Mean Range';
export type SmcObMitigation = 'High/Low' | 'Close';
export type SmcFvgTimeframe = '' | '1m' | '5m' | '15m' | '1h' | '1D' | '1W' | '1M';
export type SmcLineStyle = 'solid' | 'dashed' | 'dotted';

export interface SmcOptions {
  enabled: boolean;

  // Smart Money Concepts (General)
  mode: SmcMode;
  style: SmcStyle;
  colorCandles: boolean;

  // Real Time Internal Structure
  showInternals: boolean;
  showInternalBull: SmcStructureFilter;
  internalBullColor: string;
  showInternalBear: SmcStructureFilter;
  internalBearColor: string;
  internalConfluenceFilter: boolean;
  internalStructureSize: SmcLabelSize;

  // Real Time Swing Structure
  showStructure: boolean;
  showSwingBull: SmcStructureFilter;
  swingBullColor: string;
  showSwingBear: SmcStructureFilter;
  swingBearColor: string;
  showSwings: boolean;
  swingsLength: number;
  showStrongWeakHL: boolean;
  swingStructureSize: SmcLabelSize;

  // Order Blocks
  showInternalOb: boolean;
  internalObCount: number;
  showSwingOb: boolean;
  swingObCount: number;
  obFilter: SmcObFilter;
  obMitigation: SmcObMitigation;
  obHighlightMitigated: boolean;
  internalBullObColor: string;
  internalBearObColor: string;
  swingBullObColor: string;
  swingBearObColor: string;
  mitigatedObColor: string;

  // EQH / EQL
  showEqualHL: boolean;
  equalBarsConfirmation: number;
  equalThreshold: number;
  equalLabelSize: SmcLabelSize;

  // Fair Value Gaps
  showFvg: boolean;
  fvgAutoThreshold: boolean;
  fvgTimeframe: SmcFvgTimeframe;
  bullFvgColor: string;
  bearFvgColor: string;
  fvgExtend: number;

  // Highs & Lows MTF
  showDailyHL: boolean;
  dailyHLStyle: SmcLineStyle;
  dailyHLColor: string;
  showWeeklyHL: boolean;
  weeklyHLStyle: SmcLineStyle;
  weeklyHLColor: string;
  showMonthlyHL: boolean;
  monthlyHLStyle: SmcLineStyle;
  monthlyHLColor: string;

  // Premium & Discount Zones
  showPremiumDiscount: boolean;
  premiumColor: string;
  equilibriumColor: string;
  discountColor: string;
}

export const DEFAULT_SMC_OPTIONS: SmcOptions = {
  enabled: false,

  // General
  mode: 'Historical',
  style: 'Colored',
  colorCandles: false,

  // Real Time Internal Structure
  showInternals: true,
  showInternalBull: 'All',
  internalBullColor: '#089981',
  showInternalBear: 'All',
  internalBearColor: '#f23645',
  internalConfluenceFilter: false,
  internalStructureSize: 'Tiny',

  // Real Time Swing Structure
  showStructure: true,
  showSwingBull: 'All',
  swingBullColor: '#089981',
  showSwingBear: 'All',
  swingBearColor: '#f23645',
  showSwings: false,
  swingsLength: 50,
  showStrongWeakHL: true,
  swingStructureSize: 'Small',

  // Order Blocks
  showInternalOb: true,
  internalObCount: 5,
  showSwingOb: false,
  swingObCount: 5,
  obFilter: 'Atr',
  obMitigation: 'High/Low',
  obHighlightMitigated: false,
  internalBullObColor: '#3179f5',
  internalBearObColor: '#f77c80',
  swingBullObColor: '#1848cc',
  swingBearObColor: '#b22833',
  mitigatedObColor: '#636363',

  // EQH / EQL
  showEqualHL: true,
  equalBarsConfirmation: 3,
  equalThreshold: 0.1,
  equalLabelSize: 'Tiny',

  // Fair Value Gaps
  showFvg: false,
  fvgAutoThreshold: true,
  fvgTimeframe: '',
  bullFvgColor: '#00ff68',
  bearFvgColor: '#ff0008',
  fvgExtend: 1,

  // Highs & Lows MTF
  showDailyHL: false,
  dailyHLStyle: 'solid',
  dailyHLColor: '#2157f3',
  showWeeklyHL: false,
  weeklyHLStyle: 'solid',
  weeklyHLColor: '#2157f3',
  showMonthlyHL: false,
  monthlyHLStyle: 'solid',
  monthlyHLColor: '#2157f3',

  // Premium & Discount Zones
  showPremiumDiscount: false,
  premiumColor: '#f23645',
  equilibriumColor: '#b2b5be',
  discountColor: '#089981',
};

export interface SmcStructureLine {
  startIndex: number;
  endIndex: number;
  price: number;
  label: 'BOS' | 'CHoCH';
  color: string;
  dashed: boolean;
  direction: 'bull' | 'bear';
  size: SmcLabelSize;
  internal: boolean;
}

export interface SmcSwingPoint {
  index: number;
  price: number;
  label: 'HH' | 'LH' | 'HL' | 'LL';
  color: string;
  direction: 'high' | 'low';
}

export interface SmcStrongWeakLine {
  startIndex: number;
  endIndex: number;
  price: number;
  label: 'Strong High' | 'Weak High' | 'Strong Low' | 'Weak Low';
  color: string;
  direction: 'high' | 'low';
}

export interface SmcOrderBlock {
  startIndex: number;
  endIndex: number;
  top: number;
  bottom: number;
  bias: 1 | -1;
  swing: boolean;
  mitigated: boolean;
  mitigatedIndex: number | null;
  fillColor: string;
  borderColor: string;
}

export interface SmcEqualHL {
  startIndex: number;
  startPrice: number;
  endIndex: number;
  endPrice: number;
  label: 'EQH' | 'EQL';
  color: string;
  size: SmcLabelSize;
}

export interface SmcFvg {
  startIndex: number;
  endIndex: number;
  top: number;
  bottom: number;
  mid: number;
  bias: 1 | -1;
  color: string;
}

export interface SmcMtfLevel {
  startIndex: number;
  endIndex: number;
  price: number;
  label: string;
  color: string;
  style: SmcLineStyle;
}

export interface SmcPremiumDiscount {
  startIndex: number;
  endIndex: number;
  trailUp: number;
  trailDn: number;
  premiumTop: number;
  premiumBottom: number;
  eqTop: number;
  eqBottom: number;
  eqMid: number;
  discountTop: number;
  discountBottom: number;
  premiumColor: string;
  eqColor: string;
  discountColor: string;
}

export interface SmcResult {
  structures: SmcStructureLine[];
  swingPoints: SmcSwingPoint[];
  strongWeakLines: SmcStrongWeakLine[];
  orderBlocks: SmcOrderBlock[];
  equalHLs: SmcEqualHL[];
  fvgs: SmcFvg[];
  mtfLevels: SmcMtfLevel[];
  premiumDiscount: SmcPremiumDiscount | null;
  candleColors: Array<string | null>;
}

const STORAGE_KEY_SMC_OPTIONS = 'spx-dashboard.smcOptions.v1';

export function loadSmcOptions(): SmcOptions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SMC_OPTIONS);
    if (!raw) return { ...DEFAULT_SMC_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<SmcOptions>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SMC_OPTIONS };
    return {
      ...DEFAULT_SMC_OPTIONS,
      ...parsed,
      swingsLength: Math.max(10, Math.round(Number(parsed.swingsLength) || DEFAULT_SMC_OPTIONS.swingsLength)),
      internalObCount: Math.max(1, Math.round(Number(parsed.internalObCount) || DEFAULT_SMC_OPTIONS.internalObCount)),
      swingObCount: Math.max(1, Math.round(Number(parsed.swingObCount) || DEFAULT_SMC_OPTIONS.swingObCount)),
      equalBarsConfirmation: Math.max(
        1,
        Math.round(Number(parsed.equalBarsConfirmation) || DEFAULT_SMC_OPTIONS.equalBarsConfirmation),
      ),
      equalThreshold: Math.min(
        0.5,
        Math.max(0, Number.isFinite(Number(parsed.equalThreshold)) ? Number(parsed.equalThreshold) : DEFAULT_SMC_OPTIONS.equalThreshold),
      ),
      fvgExtend: Math.max(0, Math.round(Number(parsed.fvgExtend) ?? DEFAULT_SMC_OPTIONS.fvgExtend)),
    };
  } catch {
    return { ...DEFAULT_SMC_OPTIONS };
  }
}

export function saveSmcOptions(opts: SmcOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY_SMC_OPTIONS, JSON.stringify(opts));
  } catch {
    // ignore storage quota errors
  }
}
