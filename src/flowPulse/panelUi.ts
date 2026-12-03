import {
  FLOW_PULSE_CALIBRATION_NOTE,
  type FlowPulseEvent,
  type FlowPulseResult,
} from '../../shared/flowPulse/index.ts';
import type { FlowPulseAnchorStyle, FlowPulseUiOptions } from './types.ts';

function formatEventTime(tsMs: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs).toISOString().slice(11, 19);
  }
}

function stateBadgeText(state: FlowPulseResult['state']): string {
  switch (state) {
    case 'TREND_IGNITION':
      return '⚡ 顺势点火';
    case 'REVERSAL_CONFIRMED':
      return '↺ 反转确认';
    case 'TREND_WATCH':
      return '顺势观察';
    case 'REVERSAL_WATCH':
      return '反转观察';
    case 'WARMING':
      return '热身中';
    default:
      return '中性';
  }
}

function resonanceBadge(tier: FlowPulseResult['resonanceTier']): string {
  if (tier === 'REV_MICRO_CONFIRMED') return '<span class="fp-res fp-res-star" title="微结构同向确认">★</span>';
  if (tier === 'CAUTION_CONFLICT') return '<span class="fp-res fp-res-warn" title="微结构冲突/追高/早盘警示">⚠</span>';
  return '';
}

export interface FlowPulsePanelHandlers {
  onOptionsChange: (next: FlowPulseUiOptions) => void;
  onRunDemoReplay: () => void;
  onClearHistory: () => void;
  onJumpToEvent: (ev: FlowPulseEvent) => void;
  onClose: () => void;
}

export class FlowPulsePanelController {
  private readonly chipEl: HTMLElement;
  private readonly popoverEl: HTMLElement;
  private options: FlowPulseUiOptions;
  private readonly handlers: FlowPulsePanelHandlers;
  private timeZone = 'America/New_York';
  private latest: FlowPulseResult | null = null;
  private logs: readonly FlowPulseEvent[] = [];

  constructor(
    chipEl: HTMLElement,
    popoverEl: HTMLElement,
    initialOptions: FlowPulseUiOptions,
    handlers: FlowPulsePanelHandlers,
  ) {
    this.chipEl = chipEl;
    this.popoverEl = popoverEl;
    this.options = { ...initialOptions };
    this.handlers = handlers;
    this.renderPopoverShell();
    this.bindPopoverEvents();
    this.syncControls();
    this.renderChip();
    this.renderHistory();
  }

  setTimeZone(tz: string): void {
    this.timeZone = tz;
    this.renderHistory();
  }

  setOptions(next: FlowPulseUiOptions): void {
    this.options = { ...next };
    this.syncControls();
    this.renderChip();
  }

  updateState(latest: FlowPulseResult | null, logs: readonly FlowPulseEvent[]): void {
    this.latest = latest;
    this.logs = logs;
    this.renderChip();
    this.renderHistory();
  }

  private renderPopoverShell(): void {
    this.popoverEl.innerHTML = `
      <div class="tv-pop-header">
        <div class="tv-pop-title-row">
          <strong>Flow Pulse 四门脉冲</strong>
          <label class="tv-inline-check smc-master-check">
            <input type="checkbox" data-fp="enabled" />
            <span>启用</span>
          </label>
        </div>
        <div class="tv-pop-actions">
          <button type="button" class="tv-btn-sm" data-fp-action="demo" title="运行 SPX 0DTE 因果回放演示">回放演示</button>
          <button type="button" class="tv-btn-sm" data-fp-action="clear" title="清空脉冲历史">清空</button>
          <button type="button" class="tv-close-btn" data-fp-action="close">✕</button>
        </div>
      </div>
      <div class="tv-pop-body fp-pop-body">
        <div class="fp-note">${FLOW_PULSE_CALIBRATION_NOTE}（只读观察，不接交易接口）</div>
        <div class="fp-controls-grid">
          <label class="tv-inline-check">
            <input type="checkbox" data-fp="collapseSameDirection" />
            <span>15m 同向折叠（仅高亮最新）</span>
          </label>
          <label class="tv-inline-check">
            <input type="checkbox" data-fp="showText" />
            <span>显示图表文字</span>
          </label>
          <label class="tv-inline-check">
            <input type="checkbox" data-fp="soundEnabled" />
            <span>分级提示音（★双音 / 标准单音 / ⚠静音）</span>
          </label>
          <div class="fp-select-row">
            <label for="fp-anchor-select">锚定样式</label>
            <select id="fp-anchor-select" class="tv-select-sm" data-fp="anchorStyle">
              <option value="candle_offset_fade">K线贴身偏移 + 历史渐隐</option>
              <option value="native_anchor">原生现货锚点</option>
            </select>
          </div>
        </div>
        <div class="fp-gates-summary" id="fp-gates-summary"></div>
        <div class="fp-history-header">脉冲历史（点击跳转时间点）</div>
        <div class="fp-history-list" id="fp-history-list"></div>
      </div>
    `;
  }

  private bindPopoverEvents(): void {
    this.popoverEl.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement | null;
      const key = el?.dataset.fp;
      if (!key) return;
      if (key === 'anchorStyle') {
        this.emitPatch({ anchorStyle: (el as HTMLSelectElement).value as FlowPulseAnchorStyle });
      } else if (el instanceof HTMLInputElement && el.type === 'checkbox') {
        this.emitPatch({ [key]: el.checked } as Partial<FlowPulseUiOptions>);
      }
    });
    this.popoverEl.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-fp-action]');
      if (!btn) return;
      const act = btn.dataset.fpAction;
      if (act === 'demo') this.handlers.onRunDemoReplay();
      else if (act === 'clear') this.handlers.onClearHistory();
      else if (act === 'close') this.handlers.onClose();
    });
  }

  private emitPatch(patch: Partial<FlowPulseUiOptions>): void {
    this.options = { ...this.options, ...patch };
    this.syncControls();
    this.handlers.onOptionsChange({ ...this.options });
  }

  private syncControls(): void {
    const chk = (k: keyof FlowPulseUiOptions) => {
      const el = this.popoverEl.querySelector<HTMLInputElement>(`[data-fp="${k}"]`);
      if (el) el.checked = Boolean(this.options[k]);
    };
    chk('enabled');
    chk('collapseSameDirection');
    chk('showText');
    chk('soundEnabled');
    const sel = this.popoverEl.querySelector<HTMLSelectElement>('[data-fp="anchorStyle"]');
    if (sel) sel.value = this.options.anchorStyle;
  }

  private renderChip(): void {
    this.chipEl.classList.toggle('hidden', !this.options.enabled);
    if (!this.options.enabled) return;

    const r = this.latest;
    if (!r) {
      this.chipEl.innerHTML = `<span class="fp-chip-state">Flow Pulse 待机</span><span class="fp-chip-gates">G1 - · G2 - · G3 - · G4 -</span>`;
      return;
    }

    const dir = r.direction === 'C' ? 'CALL' : r.direction === 'P' ? 'PUT' : '-';
    const dirCls = r.direction === 'C' ? 'is-call' : r.direction === 'P' ? 'is-put' : '';
    const isC = r.direction !== 'P';
    const g1 = isC ? r.gates.g1Call : r.gates.g1Put;
    const g2 = isC ? r.gates.g2Call : r.gates.g2Put;
    const g3 = isC ? r.gates.g3Call : r.gates.g3Put;
    const g4 = isC ? r.gates.g4Call : r.gates.g4Put;

    this.chipEl.innerHTML = `
      <span class="fp-chip-state ${dirCls}">${stateBadgeText(r.state)} ${dir} (${r.leadScore}) ${resonanceBadge(r.resonanceTier)}</span>
      <span class="fp-chip-gates">G1:${g1}/30 · G2:${g2}/25 · G3:${g3}/25 · G4:${g4}/20</span>
    `;
  }

  private renderHistory(): void {
    const summaryEl = this.popoverEl.querySelector<HTMLElement>('#fp-gates-summary');
    const listEl = this.popoverEl.querySelector<HTMLElement>('#fp-history-list');
    if (summaryEl) {
      const r = this.latest;
      if (!r) {
        summaryEl.textContent = '暂无快照输入，可点击右上角「回放演示」预览信号。';
      } else {
        const reasonText = r.reasons.join(', ');
        summaryEl.innerHTML = `
          <div><strong>${stateBadgeText(r.state)}</strong> · Call ${r.scoreCall} vs Put ${r.scorePut} (Δ${r.margin}) · ${resonanceBadge(r.resonanceTier)}</div>
          <div class="fp-gates-detail">G1 ${r.gates.g1Call}/${r.gates.g1Put} | G2 ${r.gates.g2Call}/${r.gates.g2Put} | G3 ${r.gates.g3Call}/${r.gates.g3Put} | G4 ${r.gates.g4Call}/${r.gates.g4Put} · ${reasonText}</div>
        `;
      }
    }
    if (!listEl) return;
    listEl.innerHTML = '';
    if (this.logs.length === 0) {
      listEl.innerHTML = '<div class="fp-history-empty">暂无已确认的脉冲事件</div>';
      return;
    }
    for (let i = this.logs.length - 1; i >= 0; i--) {
      const ev = this.logs[i]!;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `fp-history-row ${ev.direction === 'C' ? 'is-call' : 'is-put'}`;
      const icon = ev.state === 'REVERSAL_CONFIRMED' ? '↺' : '⚡';
      const resIcon =
        ev.resonanceTier === 'REV_MICRO_CONFIRMED'
          ? '★'
          : ev.resonanceTier === 'CAUTION_CONFLICT'
            ? '⚠'
            : '';
      row.innerHTML = `
        <span class="fp-hist-main">${icon}${resIcon} ${ev.direction === 'C' ? 'CALL' : 'PUT'} ${ev.leadScore}</span>
        <span class="fp-hist-spot">@ ${ev.spot.toFixed(2)}</span>
        <span class="fp-hist-time">${formatEventTime(ev.tsMs, this.timeZone)}</span>
      `;
      row.addEventListener('click', () => this.handlers.onJumpToEvent(ev));
      listEl.appendChild(row);
    }
  }
}
