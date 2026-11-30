import { DEFAULT_VRVP_OPTIONS } from './types.ts';
import type { VrvpOptions, VrvpPlacement, VrvpVolumeMode } from './types.ts';

export class VrvpSettingsPopover {
  private readonly root: HTMLElement;
  private options: VrvpOptions;
  private readonly onChange: (next: VrvpOptions) => void;
  private readonly onClose: () => void;

  constructor(
    container: HTMLElement,
    initialOptions: VrvpOptions,
    handlers: {
      onChange: (next: VrvpOptions) => void;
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

  syncFromOptions(next: VrvpOptions): void {
    this.options = { ...next };
    this.syncInputsFromOptions();
  }

  private emitChange(patch: Partial<VrvpOptions>): void {
    this.options = { ...this.options, ...patch };
    this.syncInputsFromOptions();
    this.onChange({ ...this.options });
  }

  private render(): void {
    this.root.innerHTML = `
      <div class="tv-pop-header">
        <div class="tv-pop-title-row">
          <strong>Visible Range Volume Profile (VRVP)</strong>
          <label class="tv-inline-check smc-master-check">
            <input type="checkbox" data-vrvp="enabled" />
            <span>启用</span>
          </label>
        </div>
        <div class="tv-pop-actions">
          <button type="button" class="tv-btn-sm" data-vrvp-action="reset" title="恢复 VRVP 默认参数">恢复默认</button>
          <button type="button" class="tv-close-btn" data-vrvp-action="close">✕</button>
        </div>
      </div>

      <div class="tv-pop-body smc-pop-body">
        <!-- 1. Profile Parameters -->
        <div class="smc-section">
          <div class="smc-sec-title">分布参数</div>
          <div class="smc-row">
            <label class="smc-lbl">行数</label>
            <input type="number" class="smc-num" data-vrvp="rowCount" min="10" max="200" step="2" />
            <label class="smc-lbl">价值区 %</label>
            <input type="number" class="smc-num" data-vrvp="valueAreaPercent" min="10" max="100" step="5" />
            <label class="smc-lbl">宽度 %</label>
            <input type="number" class="smc-num" data-vrvp="widthPercent" min="10" max="60" step="5" />
          </div>
          <div class="smc-row">
            <label class="smc-lbl">位置</label>
            <select class="tv-select-sm" data-vrvp="placement">
              <option value="right">右侧</option>
              <option value="left">左侧</option>
            </select>
            <label class="smc-lbl">柱体</label>
            <select class="tv-select-sm" data-vrvp="volumeMode">
              <option value="upDown">涨跌分色</option>
              <option value="total">总成交量</option>
            </select>
            <label class="hm-opacity-inline smc-chk-right">
              <span>透明</span>
              <input type="range" data-vrvp="opacity" min="15" max="100" step="5" />
              <span data-vrvp-opacity-val>55%</span>
            </label>
          </div>
        </div>

        <!-- 2. Key Levels & Colors -->
        <div class="smc-section">
          <div class="smc-sec-title">关键位与配色</div>
          <div class="smc-row">
            <label class="tv-inline-check">
              <input type="checkbox" data-vrvp="showPoc" />
              <span>POC 线</span>
            </label>
            <label class="tv-inline-check">
              <input type="checkbox" data-vrvp="showVaLines" />
              <span>VAH / VAL 线</span>
            </label>
            <label class="tv-inline-check">
              <input type="checkbox" data-vrvp="showLabels" />
              <span>价格标签</span>
            </label>
          </div>
          <div class="smc-row smc-colors-row">
            <label class="smc-color-item"><span>上涨量</span><input type="color" class="smc-color" data-vrvp="upColor" /></label>
            <label class="smc-color-item"><span>下跌量</span><input type="color" class="smc-color" data-vrvp="downColor" /></label>
            <label class="smc-color-item"><span>总量</span><input type="color" class="smc-color" data-vrvp="totalColor" /></label>
            <label class="smc-color-item"><span>POC</span><input type="color" class="smc-color" data-vrvp="pocColor" /></label>
            <label class="smc-color-item"><span>VAH</span><input type="color" class="smc-color" data-vrvp="vahColor" /></label>
            <label class="smc-color-item"><span>VAL</span><input type="color" class="smc-color" data-vrvp="valColor" /></label>
          </div>
        </div>

        <div class="vrvp-note">
          成交量来源跟随工具栏 <code>量:SPX / ES / SPY</code> 设置，缩放或平移图表时自动按当前可视范围重算；价值区外柱体自动降低透明度。
        </div>
      </div>
    `;
  }

  private bindEvents(): void {
    const closeBtn = this.root.querySelector<HTMLButtonElement>('[data-vrvp-action="close"]');
    closeBtn?.addEventListener('click', () => this.onClose());

    const resetBtn = this.root.querySelector<HTMLButtonElement>('[data-vrvp-action="reset"]');
    resetBtn?.addEventListener('click', () => {
      const keepEnabled = this.options.enabled;
      this.emitChange({ ...DEFAULT_VRVP_OPTIONS, enabled: keepEnabled });
    });

    const inputs = this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-vrvp]');
    inputs.forEach((el) => {
      const eventName = el instanceof HTMLInputElement && el.type === 'range' ? 'input' : 'change';
      el.addEventListener(eventName, () => {
        const key = el.dataset.vrvp as keyof VrvpOptions | undefined;
        if (!key) return;

        if (el instanceof HTMLInputElement && el.type === 'checkbox') {
          this.emitChange({ [key]: el.checked } as Partial<VrvpOptions>);
          return;
        }

        if (el instanceof HTMLInputElement && el.type === 'range' && key === 'opacity') {
          const pct = Math.min(100, Math.max(15, Number(el.value) || 55));
          this.emitChange({ opacity: pct / 100 });
          return;
        }

        if (el instanceof HTMLInputElement && el.type === 'number') {
          let num = Number(el.value);
          if (!Number.isFinite(num)) return;
          if (key === 'rowCount') num = Math.min(200, Math.max(10, Math.round(num)));
          else if (key === 'valueAreaPercent') num = Math.min(100, Math.max(10, Math.round(num)));
          else if (key === 'widthPercent') num = Math.min(60, Math.max(10, Math.round(num)));
          el.value = String(num);
          this.emitChange({ [key]: num } as Partial<VrvpOptions>);
          return;
        }

        if (el instanceof HTMLInputElement && el.type === 'color') {
          this.emitChange({ [key]: el.value } as Partial<VrvpOptions>);
          return;
        }

        if (el instanceof HTMLSelectElement) {
          if (key === 'placement') {
            this.emitChange({ placement: el.value as VrvpPlacement });
          } else if (key === 'volumeMode') {
            this.emitChange({ volumeMode: el.value as VrvpVolumeMode });
          }
        }
      });
    });
  }

  private syncInputsFromOptions(): void {
    const inputs = this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-vrvp]');
    inputs.forEach((el) => {
      const key = el.dataset.vrvp as keyof VrvpOptions | undefined;
      if (!key) return;
      const val = this.options[key];
      if (el instanceof HTMLInputElement && el.type === 'checkbox') {
        el.checked = Boolean(val);
      } else if (el instanceof HTMLInputElement && el.type === 'range' && key === 'opacity') {
        const pct = Math.round(Number(val) * 100);
        el.value = String(pct);
      } else {
        el.value = String(val ?? '');
      }
    });
    const opacityLabel = this.root.querySelector<HTMLElement>('[data-vrvp-opacity-val]');
    if (opacityLabel) {
      opacityLabel.textContent = `${Math.round(this.options.opacity * 100)}%`;
    }
  }
}
