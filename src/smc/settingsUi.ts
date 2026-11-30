import { DEFAULT_SMC_OPTIONS } from './types.ts';
import type {
  SmcFvgTimeframe,
  SmcLabelSize,
  SmcLineStyle,
  SmcMode,
  SmcObFilter,
  SmcObMitigation,
  SmcOptions,
  SmcStructureFilter,
  SmcStyle,
} from './types.ts';

export class SmcSettingsPopover {
  private readonly root: HTMLElement;
  private options: SmcOptions;
  private readonly onChange: (next: SmcOptions) => void;
  private readonly onClose: () => void;

  constructor(
    container: HTMLElement,
    initialOptions: SmcOptions,
    handlers: {
      onChange: (next: SmcOptions) => void;
      onClose: () => void;
    },
  ) {
    this.root = container;
    this.options = { ...initialOptions };
    this.onChange = handlers.onChange;
    this.onClose = handlers.onClose;
    this.render();
    this.bindEvents();
    this.syncInputsFromOptions();
  }

  syncFromOptions(next: SmcOptions): void {
    this.options = { ...next };
    this.syncInputsFromOptions();
  }

  private emitChange(patch: Partial<SmcOptions>): void {
    this.options = { ...this.options, ...patch };
    this.syncInputsFromOptions();
    this.onChange({ ...this.options });
  }

  private render(): void {
    this.root.innerHTML = `
      <div class="tv-pop-header">
        <div class="tv-pop-title-row">
          <strong>Smart Money Concepts [LuxAlgo]</strong>
          <label class="tv-inline-check smc-master-check">
            <input type="checkbox" data-smc="enabled" />
            <span>启用</span>
          </label>
        </div>
        <div class="tv-pop-actions">
          <button type="button" class="tv-btn-sm" data-smc-action="reset" title="恢复 LuxAlgo 默认参数">恢复默认</button>
          <button type="button" class="tv-close-btn" data-smc-action="close">✕</button>
        </div>
      </div>

      <div class="tv-pop-body smc-pop-body">
        <!-- 1. Smart Money Concepts (General) -->
        <div class="smc-section">
          <div class="smc-sec-title">Smart Money Concepts</div>
          <div class="smc-row">
            <label class="smc-lbl">Mode</label>
            <select class="tv-select-sm" data-smc="mode">
              <option value="Historical">Historical</option>
              <option value="Present">Present</option>
            </select>
            <label class="smc-lbl">Style</label>
            <select class="tv-select-sm" data-smc="style">
              <option value="Colored">Colored</option>
              <option value="Monochrome">Monochrome</option>
            </select>
            <label class="tv-inline-check smc-chk-right">
              <input type="checkbox" data-smc="colorCandles" />
              <span>Color Candles</span>
            </label>
          </div>
        </div>

        <!-- 2. Real Time Internal Structure -->
        <div class="smc-section">
          <div class="smc-sec-title">Real Time Internal Structure</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showInternals" />
              <span>Show Internal Structure</span>
            </label>
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="internalConfluenceFilter" />
              <span>Confluence Filter</span>
            </label>
            <label class="smc-lbl smc-chk-right">Size</label>
            <select class="tv-select-sm" data-smc="internalStructureSize">
              <option value="Tiny">Tiny</option>
              <option value="Small">Small</option>
              <option value="Normal">Normal</option>
            </select>
          </div>
          <div class="smc-row">
            <label class="smc-lbl">Bullish Structure</label>
            <select class="tv-select-sm" data-smc="showInternalBull">
              <option value="All">All</option>
              <option value="BOS">BOS</option>
              <option value="CHoCH">CHoCH</option>
            </select>
            <input type="color" class="smc-color" data-smc="internalBullColor" />
            <label class="smc-lbl">Bearish Structure</label>
            <select class="tv-select-sm" data-smc="showInternalBear">
              <option value="All">All</option>
              <option value="BOS">BOS</option>
              <option value="CHoCH">CHoCH</option>
            </select>
            <input type="color" class="smc-color" data-smc="internalBearColor" />
          </div>
        </div>

        <!-- 3. Real Time Swing Structure -->
        <div class="smc-section">
          <div class="smc-sec-title">Real Time Swing Structure</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showStructure" />
              <span>Show Swing Structure</span>
            </label>
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showStrongWeakHL" />
              <span>Show Strong/Weak High/Low</span>
            </label>
          </div>
          <div class="smc-row">
            <label class="smc-lbl">Bullish Structure</label>
            <select class="tv-select-sm" data-smc="showSwingBull">
              <option value="All">All</option>
              <option value="BOS">BOS</option>
              <option value="CHoCH">CHoCH</option>
            </select>
            <input type="color" class="smc-color" data-smc="swingBullColor" />
            <label class="smc-lbl">Bearish Structure</label>
            <select class="tv-select-sm" data-smc="showSwingBear">
              <option value="All">All</option>
              <option value="BOS">BOS</option>
              <option value="CHoCH">CHoCH</option>
            </select>
            <input type="color" class="smc-color" data-smc="swingBearColor" />
          </div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showSwings" />
              <span>Show Swings Points</span>
            </label>
            <input type="number" class="smc-num" data-smc="swingsLength" min="10" max="500" step="1" title="Swings Length (min 10)" />
            <label class="smc-lbl smc-chk-right">Label Size</label>
            <select class="tv-select-sm" data-smc="swingStructureSize">
              <option value="Tiny">Tiny</option>
              <option value="Small">Small</option>
              <option value="Normal">Normal</option>
            </select>
          </div>
        </div>

        <!-- 4. Order Blocks -->
        <div class="smc-section">
          <div class="smc-sec-title">Order Blocks</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showInternalOb" />
              <span>Internal Order Blocks</span>
            </label>
            <input type="number" class="smc-num" data-smc="internalObCount" min="1" max="50" step="1" />
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showSwingOb" />
              <span>Swing Order Blocks</span>
            </label>
            <input type="number" class="smc-num" data-smc="swingObCount" min="1" max="50" step="1" />
          </div>
          <div class="smc-row">
            <label class="smc-lbl">OB Filter</label>
            <select class="tv-select-sm" data-smc="obFilter">
              <option value="Atr">Atr</option>
              <option value="Cumulative Mean Range">Cumulative Mean Range</option>
            </select>
            <label class="smc-lbl">Mitigation</label>
            <select class="tv-select-sm" data-smc="obMitigation">
              <option value="High/Low">High/Low</option>
              <option value="Close">Close</option>
            </select>
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="obHighlightMitigated" />
              <span>Highlight Mitigated</span>
            </label>
          </div>
          <div class="smc-row smc-colors-row">
            <label class="smc-color-item"><span>Int Bull OB</span><input type="color" class="smc-color" data-smc="internalBullObColor" /></label>
            <label class="smc-color-item"><span>Int Bear OB</span><input type="color" class="smc-color" data-smc="internalBearObColor" /></label>
            <label class="smc-color-item"><span>Swing Bull OB</span><input type="color" class="smc-color" data-smc="swingBullObColor" /></label>
            <label class="smc-color-item"><span>Swing Bear OB</span><input type="color" class="smc-color" data-smc="swingBearObColor" /></label>
            <label class="smc-color-item"><span>Mitigated</span><input type="color" class="smc-color" data-smc="mitigatedObColor" /></label>
          </div>
        </div>

        <!-- 5. EQH / EQL -->
        <div class="smc-section">
          <div class="smc-sec-title">EQH/EQL</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showEqualHL" />
              <span>Equal High/Low</span>
            </label>
            <label class="smc-lbl">Bars Confirmation</label>
            <input type="number" class="smc-num" data-smc="equalBarsConfirmation" min="1" max="50" step="1" />
            <label class="smc-lbl">Threshold</label>
            <input type="number" class="smc-num" data-smc="equalThreshold" min="0" max="0.5" step="0.1" />
            <label class="smc-lbl">Size</label>
            <select class="tv-select-sm" data-smc="equalLabelSize">
              <option value="Tiny">Tiny</option>
              <option value="Small">Small</option>
              <option value="Normal">Normal</option>
            </select>
          </div>
        </div>

        <!-- 6. Fair Value Gaps -->
        <div class="smc-section">
          <div class="smc-sec-title">Fair Value Gaps</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showFvg" />
              <span>Fair Value Gaps</span>
            </label>
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="fvgAutoThreshold" />
              <span>Auto Threshold</span>
            </label>
            <label class="smc-lbl">Timeframe</label>
            <select class="tv-select-sm" data-smc="fvgTimeframe">
              <option value="">Chart</option>
              <option value="1m">1m</option>
              <option value="5m">5m</option>
              <option value="15m">15m</option>
              <option value="1h">1h</option>
              <option value="1D">1D</option>
              <option value="1W">1W</option>
              <option value="1M">1M</option>
            </select>
          </div>
          <div class="smc-row">
            <label class="smc-color-item"><span>Bullish FVG</span><input type="color" class="smc-color" data-smc="bullFvgColor" /></label>
            <label class="smc-color-item"><span>Bearish FVG</span><input type="color" class="smc-color" data-smc="bearFvgColor" /></label>
            <label class="smc-lbl">Extend FVG</label>
            <input type="number" class="smc-num" data-smc="fvgExtend" min="0" max="100" step="1" />
          </div>
        </div>

        <!-- 7. Highs & Lows MTF -->
        <div class="smc-section">
          <div class="smc-sec-title">Highs &amp; Lows MTF</div>
          <div class="smc-row">
            <label class="tv-inline-check smc-mtf-chk"><input type="checkbox" data-smc="showDailyHL" /><span>Daily</span></label>
            <select class="tv-select-sm" data-smc="dailyHLStyle">
              <option value="solid">⎯⎯⎯</option>
              <option value="dashed">----</option>
              <option value="dotted">····</option>
            </select>
            <input type="color" class="smc-color" data-smc="dailyHLColor" />

            <label class="tv-inline-check smc-mtf-chk"><input type="checkbox" data-smc="showWeeklyHL" /><span>Weekly</span></label>
            <select class="tv-select-sm" data-smc="weeklyHLStyle">
              <option value="solid">⎯⎯⎯</option>
              <option value="dashed">----</option>
              <option value="dotted">····</option>
            </select>
            <input type="color" class="smc-color" data-smc="weeklyHLColor" />

            <label class="tv-inline-check smc-mtf-chk"><input type="checkbox" data-smc="showMonthlyHL" /><span>Monthly</span></label>
            <select class="tv-select-sm" data-smc="monthlyHLStyle">
              <option value="solid">⎯⎯⎯</option>
              <option value="dashed">----</option>
              <option value="dotted">····</option>
            </select>
            <input type="color" class="smc-color" data-smc="monthlyHLColor" />
          </div>
        </div>

        <!-- 8. Premium & Discount Zones -->
        <div class="smc-section">
          <div class="smc-sec-title">Premium &amp; Discount Zones</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-smc="showPremiumDiscount" />
              <span>Premium/Discount Zones</span>
            </label>
            <label class="smc-color-item"><span>Premium</span><input type="color" class="smc-color" data-smc="premiumColor" /></label>
            <label class="smc-color-item"><span>Equilibrium</span><input type="color" class="smc-color" data-smc="equilibriumColor" /></label>
            <label class="smc-color-item"><span>Discount</span><input type="color" class="smc-color" data-smc="discountColor" /></label>
          </div>
        </div>
      </div>
    `;
  }

  private bindEvents(): void {
    const closeBtn = this.root.querySelector<HTMLButtonElement>('[data-smc-action="close"]');
    closeBtn?.addEventListener('click', () => this.onClose());

    const resetBtn = this.root.querySelector<HTMLButtonElement>('[data-smc-action="reset"]');
    resetBtn?.addEventListener('click', () => {
      const keepEnabled = this.options.enabled;
      this.emitChange({ ...DEFAULT_SMC_OPTIONS, enabled: keepEnabled });
    });

    const inputs = this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-smc]');
    inputs.forEach((el) => {
      el.addEventListener('change', () => {
        const key = el.dataset.smc as keyof SmcOptions | undefined;
        if (!key) return;

        if (el instanceof HTMLInputElement && el.type === 'checkbox') {
          this.emitChange({ [key]: el.checked } as Partial<SmcOptions>);
          return;
        }

        if (el instanceof HTMLInputElement && el.type === 'number') {
          let num = Number(el.value);
          if (!Number.isFinite(num)) return;
          if (key === 'swingsLength') num = Math.max(10, Math.round(num));
          else if (key === 'internalObCount' || key === 'swingObCount' || key === 'equalBarsConfirmation') {
            num = Math.max(1, Math.round(num));
          } else if (key === 'fvgExtend') {
            num = Math.max(0, Math.round(num));
          } else if (key === 'equalThreshold') {
            num = Math.min(0.5, Math.max(0, Math.round(num * 10) / 10));
          }
          el.value = String(num);
          this.emitChange({ [key]: num } as Partial<SmcOptions>);
          return;
        }

        if (el instanceof HTMLInputElement && el.type === 'color') {
          this.emitChange({ [key]: el.value } as Partial<SmcOptions>);
          return;
        }

        if (el instanceof HTMLSelectElement) {
          const val = el.value;
          switch (key) {
            case 'mode':
              this.emitChange({ mode: val as SmcMode });
              break;
            case 'style':
              this.emitChange({ style: val as SmcStyle });
              break;
            case 'showInternalBull':
            case 'showInternalBear':
            case 'showSwingBull':
            case 'showSwingBear':
              this.emitChange({ [key]: val as SmcStructureFilter } as Partial<SmcOptions>);
              break;
            case 'internalStructureSize':
            case 'swingStructureSize':
            case 'equalLabelSize':
              this.emitChange({ [key]: val as SmcLabelSize } as Partial<SmcOptions>);
              break;
            case 'obFilter':
              this.emitChange({ obFilter: val as SmcObFilter });
              break;
            case 'obMitigation':
              this.emitChange({ obMitigation: val as SmcObMitigation });
              break;
            case 'fvgTimeframe':
              this.emitChange({ fvgTimeframe: val as SmcFvgTimeframe });
              break;
            case 'dailyHLStyle':
            case 'weeklyHLStyle':
            case 'monthlyHLStyle':
              this.emitChange({ [key]: val as SmcLineStyle } as Partial<SmcOptions>);
              break;
          }
        }
      });
    });
  }

  private syncInputsFromOptions(): void {
    const inputs = this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-smc]');
    inputs.forEach((el) => {
      const key = el.dataset.smc as keyof SmcOptions | undefined;
      if (!key) return;
      const val = this.options[key];
      if (el instanceof HTMLInputElement && el.type === 'checkbox') {
        el.checked = Boolean(val);
      } else {
        el.value = String(val ?? '');
      }
    });
  }
}
