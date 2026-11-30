export type VrvpPlacement = 'right' | 'left';
export type VrvpVolumeMode = 'upDown' | 'total';

export interface VrvpOptions {
  enabled: boolean;
  rowCount: number;
  valueAreaPercent: number;
  widthPercent: number;
  placement: VrvpPlacement;
  volumeMode: VrvpVolumeMode;
  showPoc: boolean;
  showVaLines: boolean;
  showLabels: boolean;
  opacity: number;
  upColor: string;
  downColor: string;
  totalColor: string;
  pocColor: string;
  vahColor: string;
  valColor: string;
}

export interface VrvpRow {
  low: number;
  high: number;
  mid: number;
  upVol: number;
  downVol: number;
  totalVol: number;
  inValueArea: boolean;
  isPoc: boolean;
}

export interface VrvpResult {
  rows: VrvpRow[];
  maxRowVol: number;
  totalVolume: number;
  pocPrice: number;
  vahPrice: number;
  valPrice: number;
  minPrice: number;
  maxPrice: number;
}

export const DEFAULT_VRVP_OPTIONS: VrvpOptions = {
  enabled: false,
  rowCount: 48,
  valueAreaPercent: 70,
  widthPercent: 30,
  placement: 'right',
  volumeMode: 'upDown',
  showPoc: true,
  showVaLines: true,
  showLabels: true,
  opacity: 0.55,
  upColor: '#26a69a',
  downColor: '#ef5350',
  totalColor: '#2962ff',
  pocColor: '#ef5350',
  vahColor: '#2962ff',
  valColor: '#2962ff',
};

const STORAGE_KEY_VRVP_OPTIONS = 'spx-dashboard.vrvpOptions.v1';

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function loadVrvpOptions(): VrvpOptions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_VRVP_OPTIONS);
    if (!raw) return { ...DEFAULT_VRVP_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<VrvpOptions>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_VRVP_OPTIONS };
    return {
      ...DEFAULT_VRVP_OPTIONS,
      ...parsed,
      rowCount: clampInt(parsed.rowCount, DEFAULT_VRVP_OPTIONS.rowCount, 10, 200),
      valueAreaPercent: clampInt(parsed.valueAreaPercent, DEFAULT_VRVP_OPTIONS.valueAreaPercent, 10, 100),
      widthPercent: clampInt(parsed.widthPercent, DEFAULT_VRVP_OPTIONS.widthPercent, 10, 60),
      placement: parsed.placement === 'left' ? 'left' : 'right',
      volumeMode: parsed.volumeMode === 'total' ? 'total' : 'upDown',
      opacity: clampFloat(parsed.opacity, DEFAULT_VRVP_OPTIONS.opacity, 0.15, 1.0),
    };
  } catch {
    return { ...DEFAULT_VRVP_OPTIONS };
  }
}

export function saveVrvpOptions(opts: VrvpOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY_VRVP_OPTIONS, JSON.stringify(opts));
  } catch {
    // ignore storage quota errors
  }
}
