import './style.css';
import type {
  AccountProfileResponse,
  AtmStraddlePoint,
  CollectorStatusResponse,
  DashboardSnapshot,
  DataProvider,
  HeatmapBackfillEstimateResponse,
  HeatmapBackfillPlanResponse,
  HeatmapBackfillStepResponse,
  HeatmapDteFilter,
  HeatmapStatsResponse,
  HeatmapTicker,
  LevelsApiResponse,
  OpeningDealerGexFetchResponse,
  StorageStatsResponse,
  StraddleFillInputPoint,
  StraddleFillResponse,
  StraddleLiveResponse,
  StraddleRecordLiveResponse,
  StraddleTicker,
  TickEvent,
  TimeframeKey,
  ChartSymbol,
  TrackedSymbol,
  TransportStatus,
  VolumeSourceMode,
  YehangsheQuotaInfo,
} from '../shared/types.ts';
import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  isStockSymbol,
  isYehangsheChartSymbol,
  normalizeStockTicker,
  stockSymbolToTicker,
} from '../shared/types.ts';
import { CollectorWsClient } from './collectorWs.ts';
import { UnifiedSpxChartPanel } from './chartPanel.ts';
import type {
  ChartMode,
  DataFilterMode,
  HeatmapOverlayOptions,
  HeatmapViewportGapRequest,
  HeatmapViewportGapTask,
  SessionFilterMode,
  StraddleViewportGapRequest,
  TimezoneId,
} from './chartPanel.ts';
import { SmcSettingsPopover, loadSmcOptions, saveSmcOptions } from './smc/index.ts';
import type { SmcOptions } from './smc/index.ts';
import { VrvpSettingsPopover, loadVrvpOptions, saveVrvpOptions } from './vrvp/index.ts';
import type { VrvpOptions } from './vrvp/index.ts';
import {
  FlowEventTracker,
  FlowPulsePanelController,
  calculate_flow_pulse,
  loadFlowPulseOptions,
  playFlowPulseChime,
  runFlowPulseDemoReplay,
  saveFlowPulseOptions,
  type FlowGeneration,
  type FlowPulseAnalytics,
  type FlowPulseResult,
  type FlowPulseUiOptions,
} from './flowPulse/index.ts';
import { HeatmapLivePoller, symbolToHeatmapTicker } from './heatmapPoller.ts';
import type { HeatmapPollSelection, HeatmapPollerStatus } from './heatmapPoller.ts';
import {
  formatLevelPrice,
  formatLevelTag,
  indexLevelsByDate,
  parseKeyLevelsInput,
  roundEsTick,
  roundSpyStrike,
} from './keyLevels.ts';
import type { KeyLevel } from './keyLevels.ts';
import { FutuBrowserWsClient } from './futuBrowserWs.ts';
import type { WsConnectionState } from '../shared/types.ts';
import { installApiAuthFetchInterceptor } from './apiAuth.ts';

installApiAuthFetchInterceptor();

const STORAGE_KEY_PROVIDER = 'spx-dashboard.provider.v3';
const STORAGE_KEY_HEATMAP_OPTS = 'spx-dashboard.heatmapOverlay.v2';
const STORAGE_KEY_HEATMAP_POLL = 'spx-dashboard.heatmapPoll.v1';
const STORAGE_KEY_STRADDLE_VISIBLE = 'spx-dashboard.straddleVisible.v1';
const STORAGE_KEY_STRADDLE_AUTOFILL = 'spx-dashboard.straddleAutoFill.v1';
const STORAGE_KEY_SYMBOL = 'spx-dashboard.symbol.v3';
const STORAGE_KEY_TIMEFRAME = 'spx-dashboard.timeframe.v3';
const STORAGE_KEY_TZ = 'spx-dashboard.tz.v3';
const STORAGE_KEY_SESSION_FILTER = 'spx-dashboard.sessionFilter.v3';
const STORAGE_KEY_DATA_FILTER = 'spx-dashboard.dataFilter.v3';
const STORAGE_KEY_VOL_FUTU = 'spx-dashboard.volSourceFutu.v1';
const LEGACY_STORAGE_KEY_VOL_YHS = 'spx-dashboard.volSourceYhs.v1';
const STORAGE_KEY_VOL_YHS = 'spx-dashboard.volSourceYhs.v2';
const YHS_QUOTA_POLL_MS = 60 * 60 * 1000; // 1 hour (GET /v1/discover is 0 credits)

const mainContainer = document.getElementById('panel-main')!;
const connDot = document.getElementById('conn-dot')!;
const providerGroup = document.getElementById('provider-group')!;
const symGroup = document.getElementById('sym-group')!;
const symFamilyDiv = document.getElementById('sym-family-div')!;
const tfGroup = document.getElementById('tf-group')!;
const toggleSessionsBtn = document.getElementById('toggle-sessions-btn') as HTMLButtonElement;
const toggleLevelsBtn = document.getElementById('toggle-levels-btn') as HTMLButtonElement;
const toggleVwapBtn = document.getElementById('toggle-vwap-btn') as HTMLButtonElement;
const toggleHeatmapBtn = document.getElementById('toggle-heatmap-btn') as HTMLButtonElement;
const toggleStraddleBtn = document.getElementById('toggle-straddle-btn') as HTMLButtonElement;
const toggleStraddleAutofillBtn = document.getElementById(
  'toggle-straddle-autofill-btn',
) as HTMLButtonElement;
const toggleVrvpBtn = document.getElementById('toggle-vrvp-btn') as HTMLButtonElement;
const toggleSmcBtn = document.getElementById('toggle-smc-btn') as HTMLButtonElement;
const toggleFlowPulseBtn = document.getElementById('toggle-flow-pulse-btn') as HTMLButtonElement;
const toggleChartModeBtn = document.getElementById('toggle-chart-mode-btn') as HTMLButtonElement;
const toggleSessionFilterBtn = document.getElementById(
  'toggle-session-filter-btn',
) as HTMLButtonElement;
const toggleDataFilterBtn = document.getElementById('toggle-data-filter-btn') as HTMLButtonElement;
const volSourceSelect = document.getElementById('vol-source-select') as HTMLSelectElement;
const toggleAuxBtn = document.getElementById('toggle-aux-btn') as HTMLButtonElement;
const tzToggleBtn = document.getElementById('tz-toggle-btn') as HTMLButtonElement;
const levelsPopoverBtn = document.getElementById('levels-popover-btn') as HTMLButtonElement;
const storagePopoverBtn = document.getElementById('storage-popover-btn') as HTMLButtonElement;
const heatmapPopoverBtn = document.getElementById('heatmap-popover-btn') as HTMLButtonElement;
const vrvpPopoverBtn = document.getElementById('vrvp-popover-btn') as HTMLButtonElement;
const smcPopoverBtn = document.getElementById('smc-popover-btn') as HTMLButtonElement;
const flowPulsePopoverBtn = document.getElementById('flow-pulse-popover-btn') as HTMLButtonElement;
const yehangsheCreditBtn = document.getElementById('yehangshe-credit-btn') as HTMLButtonElement;
const oauthFastBtn = document.getElementById('oauth-fast-btn') as HTMLButtonElement;
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;

// Mobile TV-style top pills, bottom bar & bottom sheets
const mobileSymSheetBtn = document.getElementById('mobile-sym-sheet-btn') as HTMLButtonElement;
const mobileSymLabel = document.getElementById('mobile-sym-label')!;
const mobileProviderLabel = document.getElementById('mobile-provider-label')!;
const mobileTfSheetBtn = document.getElementById('mobile-tf-sheet-btn') as HTMLButtonElement;
const mobileTfLabel = document.getElementById('mobile-tf-label')!;
const tvSheetBackdrop = document.getElementById('tv-sheet-backdrop')!;
const mobileSymSheet = document.getElementById('mobile-sym-sheet')!;
const mobileTfSheet = document.getElementById('mobile-tf-sheet')!;
const mobileLayersSheet = document.getElementById('mobile-layers-sheet')!;
const mobileMoreSheet = document.getElementById('mobile-more-sheet')!;
const mobNavLayers = document.getElementById('mob-nav-layers') as HTMLButtonElement;
const mobNavLevels = document.getElementById('mob-nav-levels') as HTMLButtonElement;
const mobNavHeatmap = document.getElementById('mob-nav-heatmap') as HTMLButtonElement;
const mobNavStorage = document.getElementById('mob-nav-storage') as HTMLButtonElement;
const mobNavMore = document.getElementById('mob-nav-more') as HTMLButtonElement;
const mobProviderGroup = document.getElementById('mob-provider-group')!;
const mobSymGrid = document.getElementById('mob-sym-grid')!;
const mobTfGrid = document.getElementById('mob-tf-grid')!;
const mobToggleSessions = document.getElementById('mob-toggle-sessions') as HTMLButtonElement;
const mobToggleLevels = document.getElementById('mob-toggle-levels') as HTMLButtonElement;
const mobToggleVwap = document.getElementById('mob-toggle-vwap') as HTMLButtonElement;
const mobToggleHeatmap = document.getElementById('mob-toggle-heatmap') as HTMLButtonElement;
const mobToggleStraddle = document.getElementById('mob-toggle-straddle') as HTMLButtonElement;
const mobToggleStraddleAutofill = document.getElementById(
  'mob-toggle-straddle-autofill',
) as HTMLButtonElement;
const mobToggleVrvp = document.getElementById('mob-toggle-vrvp') as HTMLButtonElement;
const mobToggleSmc = document.getElementById('mob-toggle-smc') as HTMLButtonElement;
const mobToggleFlowPulse = document.getElementById('mob-toggle-flow-pulse') as HTMLButtonElement;
const mobToggleChartMode = document.getElementById('mob-toggle-chart-mode') as HTMLButtonElement;
const mobChartModeVal = document.getElementById('mob-chart-mode-val')!;
const mobToggleAux = document.getElementById('mob-toggle-aux') as HTMLButtonElement;
const mobAuxVal = document.getElementById('mob-aux-val')!;
const mobToggleSessionFilter = document.getElementById('mob-toggle-session-filter') as HTMLButtonElement;
const mobSessionFilterVal = document.getElementById('mob-session-filter-val')!;
const mobToggleDataFilter = document.getElementById('mob-toggle-data-filter') as HTMLButtonElement;
const mobDataFilterVal = document.getElementById('mob-data-filter-val')!;
const mobVolSourceSection = document.getElementById('mob-vol-source-section')!;
const mobVolSourceGroup = document.getElementById('mob-vol-source-group')!;
const mobTzToggleBtn = document.getElementById('mob-tz-toggle-btn') as HTMLButtonElement;
const mobTzVal = document.getElementById('mob-tz-val')!;
const mobVrvpSettingsBtn = document.getElementById('mob-vrvp-settings-btn') as HTMLButtonElement;
const mobVrvpVal = document.getElementById('mob-vrvp-val')!;
const mobSmcSettingsBtn = document.getElementById('mob-smc-settings-btn') as HTMLButtonElement;
const mobSmcVal = document.getElementById('mob-smc-val')!;
const mobFlowPulseSettingsBtn = document.getElementById('mob-flow-pulse-settings-btn') as HTMLButtonElement;
const mobFlowPulseVal = document.getElementById('mob-flow-pulse-val')!;
const mobYhsKeysBtn = document.getElementById('mob-yhs-keys-btn') as HTMLButtonElement;
const mobYhsKeysVal = document.getElementById('mob-yhs-keys-val')!;
const mobWsBtn = document.getElementById('mob-ws-btn') as HTMLButtonElement;
const mobWsVal = document.getElementById('mob-ws-val')!;
const mobRefreshBtn = document.getElementById('mob-refresh-btn') as HTMLButtonElement;

const yehangshePopover = document.getElementById('yehangshe-popover')!;
const yehangshePopoverClose = document.getElementById('yehangshe-popover-close') as HTMLButtonElement;
const yehangsheKeyInput = document.getElementById('yehangshe-key-input') as HTMLInputElement;
const yhsToggleVisBtn = document.getElementById('yhs-toggle-vis-btn') as HTMLButtonElement;
const yhsSaveKeyBtn = document.getElementById('yhs-save-key-btn') as HTMLButtonElement;
const yhsClearKeyBtn = document.getElementById('yhs-clear-key-btn') as HTMLButtonElement;
const yhsCheckQuotaBtn = document.getElementById('yhs-check-quota-btn') as HTMLButtonElement;
const yhsQuotaPill = document.getElementById('yhs-quota-pill')!;
const yhsStatusLine = document.getElementById('yhs-status-line')!;
const yehangsheHmKeyInput = document.getElementById('yehangshe-hm-key-input') as HTMLInputElement;
const yhsHmToggleVisBtn = document.getElementById('yhs-hm-toggle-vis-btn') as HTMLButtonElement;
const yhsHmCopyQuoteBtn = document.getElementById('yhs-hm-copy-quote-btn') as HTMLButtonElement;
const yhsHmSaveKeyBtn = document.getElementById('yhs-hm-save-key-btn') as HTMLButtonElement;
const yhsHmClearKeyBtn = document.getElementById('yhs-hm-clear-key-btn') as HTMLButtonElement;
const yhsHmCheckQuotaBtn = document.getElementById('yhs-hm-check-quota-btn') as HTMLButtonElement;
const yhsHmQuotaPill = document.getElementById('yhs-hm-quota-pill')!;
const yhsHmStatusLine = document.getElementById('yhs-hm-status-line')!;
const accountUsernameBadge = document.getElementById('account-username-badge')!;
const accountLogoutBtn = document.getElementById('account-logout-btn') as HTMLButtonElement;
const accSpotWatchlistInput = document.getElementById('acc-spot-watchlist-input') as HTMLInputElement;
const accHmWatchlistInput = document.getElementById('acc-hm-watchlist-input') as HTMLInputElement;
const accSaveWatchlistBtn = document.getElementById('acc-save-watchlist-btn') as HTMLButtonElement;
const doFlushBtn = document.getElementById('do-flush-btn') as HTMLButtonElement;
const doWake30Btn = document.getElementById('do-wake30-btn') as HTMLButtonElement;
const doReloadBtn = document.getElementById('do-reload-btn') as HTMLButtonElement;
const doResetCapBtn = document.getElementById('do-reset-cap-btn') as HTMLButtonElement;
const doStatusSummary = document.getElementById('do-status-summary')!;

const heatmapPopover = document.getElementById('heatmap-popover')!;
const vrvpPopover = document.getElementById('vrvp-popover')!;
const smcPopover = document.getElementById('smc-popover')!;
const flowPulsePopover = document.getElementById('flow-pulse-popover')!;
const flowPulseChip = document.getElementById('flow-pulse-chip')!;
const stockPopover = document.getElementById('stock-popover')!;
const stockPopoverClose = document.getElementById('stock-popover-close') as HTMLButtonElement;
const heatmapPopoverClose = document.getElementById('heatmap-popover-close') as HTMLButtonElement;
const hmOpenKeysBtn = document.getElementById('hm-open-keys-btn') as HTMLButtonElement;
const hmStatsRefreshBtn = document.getElementById('hm-stats-refresh-btn') as HTMLButtonElement;
const hmDbInfoEl = document.getElementById('hm-db-info')!;
const hmOverlayEnable = document.getElementById('hm-overlay-enable') as HTMLInputElement;
const hmDteGroup = document.getElementById('hm-dte-group')!;
const hmSignGroup = document.getElementById('hm-sign-group')!;
const hmTopGroup = document.getElementById('hm-top-group')!;
const hmOpacitySlider = document.getElementById('hm-opacity-slider') as HTMLInputElement;
const hmOpacityVal = document.getElementById('hm-opacity-val')!;
const hmPollCurrent = document.getElementById('hm-poll-current') as HTMLInputElement;
const hmPollSpx = document.getElementById('hm-poll-spx') as HTMLInputElement;
const hmPollSpy = document.getElementById('hm-poll-spy') as HTMLInputElement;
const hmPollQqq = document.getElementById('hm-poll-qqq') as HTMLInputElement;
const hmPollCreditEst = document.getElementById('hm-poll-credit-est')!;
const hmFetchOpeningGexBtn = document.getElementById('hm-fetch-opening-gex-btn') as HTMLButtonElement;
const hmPollNowBtn = document.getElementById('hm-poll-now-btn') as HTMLButtonElement;
const hmPollStatusLine = document.getElementById('hm-poll-status-line')!;
const hmDbTbody = document.getElementById('hm-db-tbody')!;
const hmBfSpx = document.getElementById('hm-bf-spx') as HTMLInputElement;
const hmBfSpy = document.getElementById('hm-bf-spy') as HTMLInputElement;
const hmBfQqq = document.getElementById('hm-bf-qqq') as HTMLInputElement;
const hmBfStart = document.getElementById('hm-bf-start') as HTMLInputElement;
const hmBfEnd = document.getElementById('hm-bf-end') as HTMLInputElement;
const hmBfDte = document.getElementById('hm-bf-dte') as HTMLSelectElement;
const hmBfEstPill = document.getElementById('hm-bf-est-pill')!;
const hmBfStartBtn = document.getElementById('hm-bf-start-btn') as HTMLButtonElement;
const hmBfProgress = document.getElementById('hm-bf-progress')!;

const levelsPopover = document.getElementById('levels-popover')!;
const levelsPopoverClose = document.getElementById('levels-popover-close') as HTMLButtonElement;
const levelsActiveDateEl = document.getElementById('levels-active-date')!;
const levelsBasisPill = document.getElementById('levels-basis-pill')!;
const levelsMultiTextCheckbox = document.getElementById(
  'levels-multi-text-checkbox',
) as HTMLInputElement;
const levelsInput = document.getElementById('levels-input') as HTMLTextAreaElement;
const levelsApplyBtn = document.getElementById('levels-apply-btn') as HTMLButtonElement;
const levelsMergeBtn = document.getElementById('levels-merge-btn') as HTMLButtonElement;
const levelsClearBtn = document.getElementById('levels-clear-btn') as HTMLButtonElement;
const levelsSummaryEl = document.getElementById('levels-summary')!;
const levelsPreviewEl = document.getElementById('levels-preview')!;

const storagePopover = document.getElementById('storage-popover')!;
const storagePopoverClose = document.getElementById('storage-popover-close') as HTMLButtonElement;
const storageDbInfoEl = document.getElementById('storage-db-info')!;
const storageProgressEl = document.getElementById('storage-progress')!;
const backfillGroupSelect = document.getElementById('backfill-group-select') as HTMLSelectElement;
const backfillDaysSelect = document.getElementById('backfill-days-select') as HTMLSelectElement;
const backfillStartBtn = document.getElementById('backfill-start-btn') as HTMLButtonElement;
const storageRefreshBtn = document.getElementById('storage-refresh-btn') as HTMLButtonElement;
const storageTbody = document.getElementById('storage-tbody')!;

let latestTransport: TransportStatus | null = null;
let activeProvider: DataProvider = 'yehangshe';
let yehangsheQuota: YehangsheQuotaInfo | null = null;
let yehangsheHeatmapQuota: YehangsheQuotaInfo | null = null;
let accountProfile: AccountProfileResponse | null = null;
let collectorStatus: CollectorStatusResponse | null = null;
let isDoCollectorRuntime = false;
let liveFlowPulseHandler: ((res: FlowPulseResult) => void) | null = null;
let collectorWsClient: CollectorWsClient | null = null;

function hasEffectiveYhsKey(kind: 'market' | 'heatmap' = 'market'): boolean {
  if (kind === 'heatmap') {
    return Boolean(accountProfile?.hasYehangsheHeatmapKey || accountProfile?.hasYehangsheKey);
  }
  return Boolean(accountProfile?.hasYehangsheKey);
}

function hasEffectiveFutuOAuth(): boolean {
  return Boolean(accountProfile?.hasFutuOAuth || latestTransport?.oauthAuthorized);
}
let heatmapOpts: HeatmapOverlayOptions = {
  enabled: true,
  dte: '0',
  sign: 'all',
  topPerSide: 5,
  opacity: 0.3,
};
let heatmapPollSel: HeatmapPollSelection = {
  followCurrent: false,
  spx: false,
  spy: false,
  qqq: false,
};
let heatmapBackfillTimer: number | null = null;
let heatmapLiveTimer: number | null = null;
let lastSeenCollectorHeatmapAtMs: number | null = null;
let collectorWsHasConnectedOnce = false;
let clientBackfillRunning = false;
let autoHeatmapFillRunning = false;
const attemptedAutoHeatmapKeys = new Set<string>();
let autoStraddleFillRunning = false;
let straddleAutoFillEnabled = true;
let pendingStraddleRecheck = false;
let straddleCooldownUntilMs = 0;
let straddleConsecutiveRateLimits = 0;
let straddleRetryTimer: number | null = null;
const attemptedAutoStraddleKeys = new Set<string>();
let straddleLiveTimer: number | null = null;
let straddleBgRecordLastMinSec = 0;
let straddleBgRecordInFlight = false;
let straddleBgRecordDisabledForSession = false;

const etRthClockFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function isUsRegularTradingHoursNow(nowMs = Date.now()): boolean {
  const parts = etRthClockFmt.formatToParts(new Date(nowMs));
  let weekday = '';
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') weekday = p.value;
    if (p.type === 'hour') hour = Number(p.value) % 24;
    if (p.type === 'minute') minute = Number(p.value);
  }
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const mins = hour * 60 + minute;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}
let yehangsheQuotaTimer: number | null = null;

let activeSymbol: ChartSymbol = 'US..SPX';
/** Hooks installed by init*Controls so a symbol switch can force-reset the heatmap / ATM toggles for single stocks. */
let heatmapUiSyncHook: (() => void) | null = null;
let straddleUiSyncHook: ((next: boolean) => void) | null = null;
/** Index-symbol heatmap / ATM preferences parked while a single stock is displayed (never persisted as "off"). */
let stockExtrasSaved: {
  heatmap: boolean;
  heatmapDte: HeatmapDteFilter;
  straddle: boolean;
} | null = null;
const STOCK_POLL_MS = 8_000;
const STORAGE_KEY_STOCK_TICKERS = 'spx-dashboard.stockTickers.v1';
const MAX_RECENT_STOCKS = 15;
let activeStream: EventSource | null = null;
let isWorkerRuntime = false;
let workerPollTimer: number | null = null;
let streamConnectSeq = 0;
const MINUTE_CLOSE_BACKFILL_DELAY_MS = 4_000;
let minuteCloseBackfillTimer: number | null = null;
let minuteCloseBackfillKey: string | null = null;
let minuteCloseBackfillDoneKey: string | null = null;
let futuBrowserWsState: WsConnectionState = 'disconnected';
let futuBrowserWsDetail = '';
let liveTradingDate = '';
let currentViewportDate: string | null = null;
let levelsByDate = new Map<string, KeyLevel[]>();

let sessionsOn = true;
let levelsOn = true;
let vwapOn = true;
let chartMode: ChartMode = 'candlestick';
let sessionFilter: SessionFilterMode = 'eth';
let dataFilter: DataFilterMode = 'with-synth';
let volSourceFutu: VolumeSourceMode = 'self';
let volSourceYhs: VolumeSourceMode = 'self';
let currentTz: TimezoneId = 'America/New_York';

const panel = new UnifiedSpxChartPanel(mainContainer);

panel.onVisibleDateChange((date) => {
  currentViewportDate = date;
  renderKeyLevels();
});

panel.onMappingsUpdated(() => {
  renderKeyLevels();
});

panel.onYehangsheQuota((quota) => {
  renderYehangsheQuota(quota);
});

const renderPollerStatus = (st: HeatmapPollerStatus): void => {
  hmPollCreditEst.textContent = st.active
    ? `已开启 · ${st.selectedTickers.join('/')} 预计 ${st.estimatedDailyCredits} credits/日`
    : st.selectedTickers.length > 0
      ? `未就绪 (${st.selectedTickers.join('/')}) · 预计 ${st.estimatedDailyCredits} credits/日`
      : '未开启 · 预计 0 credits/日';
  hmPollCreditEst.classList.toggle('warn', !st.active || st.estimatedDailyCredits > 0);
  const details = (['SPX', 'SPY', 'QQQ'] as const)
    .map((t) => `${t}: ${st.perTickerInfo[t]}`)
    .join('  |  ');
  hmPollStatusLine.textContent = `${st.stateLabel} — ${details}`;
};

const hmPoller = new HeatmapLivePoller({
  onBucketsReceived: (ticker, buckets) => {
    panel.ingestLiveHeatmapBuckets(ticker, buckets);
    if (!heatmapPopover.classList.contains('hidden')) {
      void fetchHeatmapStatsFn?.();
    }
  },
  onOpeningGexReceived: (record) => {
    panel.ingestOpeningDealerGex(record);
  },
  onQuotaUpdate: (quota) => {
    renderHeatmapQuota(quota);
  },
  onStatusChange: (st) => {
    renderPollerStatus(st);
  },
});
let fetchHeatmapStatsFn: (() => Promise<void>) | null = null;

async function runAutoHeatmapViewportFill(req: HeatmapViewportGapRequest): Promise<void> {
  const st = hmPoller.getStatus();
  const isOnDemandStock =
    isStockSymbol(activeSymbol) &&
    heatmapOpts.enabled &&
    symbolToHeatmapTicker(activeSymbol) === req.ticker;
  if (
    (!isOnDemandStock && (!st.active || !st.selectedTickers.includes(req.ticker))) ||
    !hasEffectiveYhsKey('heatmap') ||
    clientBackfillRunning ||
    autoHeatmapFillRunning
  ) {
    return;
  }

  const filteredTasks: HeatmapViewportGapTask[] = [];
  for (const task of req.tasks) {
    const remaining = task.bucketSecs.filter(
      (sec) => !attemptedAutoHeatmapKeys.has(`${task.ticker}|${task.expiration}|${sec}`),
    );
    if (remaining.length === 0) continue;
    for (const sec of remaining) {
      attemptedAutoHeatmapKeys.add(`${task.ticker}|${task.expiration}|${sec}`);
    }
    const minSec = remaining[0]!;
    const maxSec = remaining[remaining.length - 1]!;
    filteredTasks.push({
      ...task,
      fromIso: new Date(minSec * 1000).toISOString(),
      toIso: new Date((maxSec + 300) * 1000).toISOString(),
      bucketSecs: remaining,
    });
  }
  if (filteredTasks.length === 0) return;

  autoHeatmapFillRunning = true;
  let totalBuckets = 0;
  let totalPages = 0;
  const MAX_PAGES_PER_RUN = 12;

  try {
    panel.setHeatmapAutoFillStatus(`⏳ 自动补拉视野内 ${req.ticker} Heatmap 缺口...`);
    outer: for (let ti = 0; ti < filteredTasks.length; ti++) {
      const task = filteredTasks[ti]!;
      let cursor: string | null = null;
      while (totalPages < MAX_PAGES_PER_RUN) {
        panel.setHeatmapAutoFillStatus(
          `⏳ 自动补拉 ${task.ticker} ${task.expiration} (${ti + 1}/${filteredTasks.length})...`,
        );
        const stepHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
        const res = await fetch('/api/heatmap/backfill/step', {
          method: 'POST',
          headers: stepHeaders,
          body: JSON.stringify({
            ticker: task.ticker,
            expiration: task.expiration,
            fromIso: task.fromIso,
            toIso: task.toIso,
            winStart: task.winStart,
            winEnd: task.winEnd,
            cursor,
            maxPages: 2,
            isFirstStep: false,
          }),
        });
        totalPages += 2;
        if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) {
          break outer;
        }
        const data = (await res.json().catch(() => ({}))) as Partial<HeatmapBackfillStepResponse>;
        if (!res.ok || data.ok === false) {
          break;
        }
        totalBuckets += data.bucketsWritten ?? 0;
        if (data.done || !data.nextCursor) {
          break;
        }
        cursor = data.nextCursor;
        await new Promise<void>((r) => window.setTimeout(r, 150));
      }
    }
  } catch (err) {
    console.warn('[heatmap:auto-fill]', err);
  } finally {
    autoHeatmapFillRunning = false;
    panel.setHeatmapAutoFillStatus(null);
    if (totalBuckets > 0) {
      panel.invalidateHeatmapCache();
      void fetchHeatmapKeyQuota(true);
      if (!heatmapPopover.classList.contains('hidden')) {
        void fetchHeatmapStatsFn?.();
      }
    }
  }
}

panel.onHeatmapViewportGap((req) => {
  void runAutoHeatmapViewportFill(req);
});

function scheduleStraddleRetry(delayMs: number): void {
  if (straddleRetryTimer !== null) {
    window.clearTimeout(straddleRetryTimer);
    straddleRetryTimer = null;
  }
  if (!straddleAutoFillEnabled || !panel.isStraddleVisible()) return;
  straddleRetryTimer = window.setTimeout(() => {
    straddleRetryTimer = null;
    if (straddleAutoFillEnabled && panel.isStraddleVisible()) {
      panel.triggerStraddleViewportGapCheck(true);
    }
  }, Math.max(200, delayMs));
}

async function runAutoStraddleViewportFill(req: StraddleViewportGapRequest): Promise<void> {
  if (!straddleAutoFillEnabled || !panel.isStraddleVisible()) {
    return;
  }
  if (isDoCollectorRuntime && isStockSymbol(activeSymbol) && isTickerInAccountSpotWatchlist(activeSymbol)) {
    return;
  }
  if (autoStraddleFillRunning) {
    pendingStraddleRecheck = true;
    return;
  }
  const nowMs = Date.now();
  if (nowMs < straddleCooldownUntilMs) {
    const waitSec = Math.max(1, Math.ceil((straddleCooldownUntilMs - nowMs) / 1000));
    panel.setStraddleAutoFillStatus(`⏳ Futu 期权接口冷却中，${waitSec}s 后自动继续补录...`);
    scheduleStraddleRetry(straddleCooldownUntilMs - nowMs + 250);
    return;
  }
  if (!hasEffectiveFutuOAuth()) {
    panel.setStraddleAutoFillStatus('需先完成富途授权以自动补录 Straddle');
    window.setTimeout(() => {
      if (!autoStraddleFillRunning) panel.setStraddleAutoFillStatus(null);
    }, 3000);
    return;
  }

  const remaining: StraddleFillInputPoint[] = [];
  for (const pt of req.points) {
    const k = `${req.ticker}|${pt.timeSec}`;
    if (attemptedAutoStraddleKeys.has(k)) continue;
    remaining.push(pt);
  }
  if (remaining.length === 0) return;

  autoStraddleFillRunning = true;
  pendingStraddleRecheck = false;
  const MAX_BATCHES_PER_PASS = 4;
  let pendingPoints = remaining;
  let totalWritten = 0;
  let hitBlockingError = false;
  let statusNotice: string | null = null;
  let retryDelayMs: number | null = null;

  try {
    for (let batch = 0; batch < MAX_BATCHES_PER_PASS && pendingPoints.length > 0; batch++) {
      if (!straddleAutoFillEnabled || !panel.isStraddleVisible()) break;
      panel.setStraddleAutoFillStatus(
        `⏳ 自动补录 ${req.ticker} Straddle (已补 ${totalWritten} 点)...`,
      );
      const res = await fetch('/api/straddle/fill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticker: req.ticker,
          points: pendingPoints,
          maxStrikes: 2,
        }),
      });
      if (res.status === 401) {
        statusNotice = '需先完成富途授权以补录 Straddle';
        hitBlockingError = true;
        break;
      }
      if (res.status === 403) {
        statusNotice = '当前富途账号无期权行情权限';
        hitBlockingError = true;
        break;
      }
      const data = (await res.json().catch(() => ({}))) as Partial<StraddleFillResponse>;
      const received = Array.isArray(data.points) ? data.points : [];
      if (received.length > 0) {
        totalWritten += received.length;
        panel.mergeStraddlePoints(req.ticker, received);
      }
      const coveredList =
        Array.isArray(data.attemptedTimeSecs) && data.attemptedTimeSecs.length > 0
          ? data.attemptedTimeSecs
          : received.map((p) => p.timeSec);
      const covered = new Set(coveredList);
      for (const sec of covered) {
        attemptedAutoStraddleKeys.add(`${req.ticker}|${sec}`);
      }
      pendingPoints = pendingPoints.filter((p) => !covered.has(p.timeSec));

      if (res.status === 429 || data.rateLimited) {
        straddleConsecutiveRateLimits += 1;
        const retrySec = Math.min(
          45,
          (data.retryAfterSec ?? 15) * Math.min(3, straddleConsecutiveRateLimits),
        );
        straddleCooldownUntilMs = Date.now() + retrySec * 1000;
        retryDelayMs = retrySec * 1000 + 250;
        statusNotice = `⏳ Futu 期权接口限频，${retrySec}s 后自动继续补录...`;
        hitBlockingError = true;
        break;
      }

      if (!res.ok || data.ok === false) {
        hitBlockingError = true;
        break;
      }

      straddleConsecutiveRateLimits = 0;
      if (covered.size === 0) {
        break;
      }
      const remStrikes = typeof data.remainingStrikes === 'number' ? data.remainingStrikes : 0;
      panel.setStraddleAutoFillStatus(
        `⏳ 自动补录 ${req.ticker} Straddle (已补 ${totalWritten} 点${remStrikes > 0 ? `，剩余 ${remStrikes} 档` : ''})...`,
      );
      if (data.done || pendingPoints.length === 0) {
        break;
      }
      await new Promise<void>((r) => window.setTimeout(r, 1200));
    }
  } catch (err) {
    console.warn('[straddle:auto-fill]', err);
    hitBlockingError = true;
  } finally {
    autoStraddleFillRunning = false;
    if (retryDelayMs !== null && straddleAutoFillEnabled && panel.isStraddleVisible()) {
      panel.setStraddleAutoFillStatus(statusNotice);
      scheduleStraddleRetry(retryDelayMs);
    } else {
      const needFollowup =
        !hitBlockingError &&
        straddleAutoFillEnabled &&
        panel.isStraddleVisible() &&
        (pendingStraddleRecheck || pendingPoints.length > 0);
      if (needFollowup) {
        pendingStraddleRecheck = false;
        window.setTimeout(() => {
          panel.triggerStraddleViewportGapCheck(true);
        }, 1200);
      } else if (statusNotice) {
        panel.setStraddleAutoFillStatus(statusNotice);
        window.setTimeout(() => {
          if (!autoStraddleFillRunning) panel.setStraddleAutoFillStatus(null);
        }, 3500);
      } else if (totalWritten > 0) {
        panel.setStraddleAutoFillStatus(
          `✅ 视野内 ${req.ticker} Straddle 补录完成 (+${totalWritten} 点)`,
        );
        window.setTimeout(() => {
          if (!autoStraddleFillRunning) panel.setStraddleAutoFillStatus(null);
        }, 2200);
      } else {
        panel.setStraddleAutoFillStatus(null);
      }
    }
  }
}

panel.onStraddleViewportGap((req) => {
  void runAutoStraddleViewportFill(req);
});

const futuBrowserWsClient = new FutuBrowserWsClient({
  onStatus: (state, detail) => {
    futuBrowserWsState = state;
    futuBrowserWsDetail = detail;
    if (activeProvider === 'futu' && latestTransport) {
      renderTransportStatus(latestTransport, liveTradingDate);
    }
  },
  onTick: (tick) => {
    if (activeProvider === 'futu') {
      panel.applyLiveExternalTick(tick);
      return;
    }
    if (
      activeProvider === 'yehangshe' &&
      activeSymbol === 'US..SPX' &&
      tick.symbol === 'US..SPX' &&
      volSourceYhs === 'self' &&
      !(isDoCollectorRuntime && collectorStatus?.futuWsState === 'connected')
    ) {
      panel.applyLiveExternalTick({ ...tick, volumeOnly: true });
    }
  },
});

function shouldUseBrowserFutuSpxVolFallback(): boolean {
  if (activeProvider !== 'yehangshe') return false;
  if (!isWorkerRuntime || activeSymbol !== 'US..SPX' || volSourceYhs !== 'self') return false;
  if (!hasEffectiveFutuOAuth()) return false;
  if (isDoCollectorRuntime && collectorStatus?.futuWsState === 'connected') return false;
  if (collectorStatus && collectorStatus.marketWindow !== 'RTH') return false;
  return true;
}

function syncAuxiliaryFutuSpxWs(): void {
  if (activeProvider === 'futu') {
    futuBrowserWsClient.setMode('full');
    return;
  }
  if (shouldUseBrowserFutuSpxVolFallback()) {
    futuBrowserWsClient.setMode('spx-volume-only');
    futuBrowserWsClient.start();
  } else if (futuBrowserWsClient.getState() !== 'disconnected') {
    futuBrowserWsClient.stop('DO 已接管或无需 SPX 成交量流');
  }
}

function formatCompactNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString('en-US');
}

function syncTopCreditBtn(): void {
  if (activeProvider === 'yehangshe') {
    if (!hasEffectiveYhsKey('market')) {
      yehangsheCreditBtn.textContent = '配置 Key';
      yehangsheCreditBtn.classList.add('warn');
      return;
    }
    if (!yehangsheQuota) {
      yehangsheCreditBtn.textContent = accountProfile?.hasYehangsheKey
        ? isDoCollectorRuntime && collectorStatus?.streamWsState === 'connected'
          ? 'DO 在线'
          : '云端 Key'
        : '额度 --';
      yehangsheCreditBtn.classList.remove('warn');
      return;
    }
    if (yehangsheQuota.unlimited) {
      yehangsheCreditBtn.textContent = '额度 不限';
      yehangsheCreditBtn.classList.remove('warn');
      return;
    }
    const rem = yehangsheQuota.monthlyRemaining ?? 0;
    const lim = yehangsheQuota.monthlyLimit ?? 0;
    const low = lim > 0 && rem / lim < 0.1;
    yehangsheCreditBtn.textContent =
      lim > 0 ? `额度 ${formatCompactNum(rem)}/${formatCompactNum(lim)}` : `额度 ${rem.toLocaleString()}`;
    yehangsheCreditBtn.classList.toggle('warn', low);
    return;
  }

  // Futu K-line mode: display independent Heatmap key status/quota cleanly
  if (!hasEffectiveYhsKey('heatmap')) {
    yehangsheCreditBtn.textContent = 'YHS Keys';
    yehangsheCreditBtn.classList.remove('warn');
    return;
  }
  if (!yehangsheHeatmapQuota) {
    yehangsheCreditBtn.textContent = 'HM Key 已配';
    yehangsheCreditBtn.classList.remove('warn');
    return;
  }
  if (yehangsheHeatmapQuota.unlimited) {
    yehangsheCreditBtn.textContent = 'HM 不限';
    yehangsheCreditBtn.classList.remove('warn');
    return;
  }
  const rem = yehangsheHeatmapQuota.monthlyRemaining ?? 0;
  const lim = yehangsheHeatmapQuota.monthlyLimit ?? 0;
  const low = lim > 0 && rem / lim < 0.1;
  yehangsheCreditBtn.textContent =
    lim > 0 ? `HM ${formatCompactNum(rem)}/${formatCompactNum(lim)}` : `HM ${rem.toLocaleString()}`;
  yehangsheCreditBtn.classList.toggle('warn', low);
}

function renderYehangsheQuota(quota: YehangsheQuotaInfo | null, errMsg?: string): void {
  yehangsheQuota = quota;
  if (errMsg) {
    yhsQuotaPill.textContent = `查询失败: ${errMsg.slice(0, 40)}`;
    yhsQuotaPill.classList.add('warn');
    syncTopCreditBtn();
    return;
  }
  if (!hasEffectiveYhsKey('market')) {
    yhsQuotaPill.textContent = '未配置 Key';
    yhsQuotaPill.classList.add('warn');
    syncTopCreditBtn();
    return;
  }
  if (!quota) {
    yhsQuotaPill.textContent = '待查询';
    yhsQuotaPill.classList.remove('warn');
    syncTopCreditBtn();
    return;
  }
  if (quota.unlimited) {
    yhsQuotaPill.textContent = `不限月度配额 (RPM ${quota.rpmLimit ?? 60})`;
    yhsQuotaPill.classList.remove('warn');
    syncTopCreditBtn();
    return;
  }
  const rem = quota.monthlyRemaining ?? 0;
  const lim = quota.monthlyLimit ?? 0;
  const low = lim > 0 && rem / lim < 0.1;
  const resetTxt = quota.monthlyResetAt ? ` · 重置 ${quota.monthlyResetAt.slice(0, 10)}` : '';
  yhsQuotaPill.textContent = `剩余 ${rem.toLocaleString()} / ${lim.toLocaleString()} units${resetTxt}`;
  yhsQuotaPill.classList.toggle('warn', low);
  syncTopCreditBtn();
}

function renderHeatmapQuota(quota: YehangsheQuotaInfo | null, errMsg?: string): void {
  yehangsheHeatmapQuota = quota;
  if (errMsg) {
    yhsHmQuotaPill.textContent = `查询失败: ${errMsg.slice(0, 40)}`;
    yhsHmQuotaPill.classList.add('warn');
    yhsHmStatusLine.textContent = `状态：额度查询异常 (${errMsg})`;
    syncTopCreditBtn();
    return;
  }
  if (!hasEffectiveYhsKey('heatmap')) {
    yhsHmQuotaPill.textContent = '未配置 Key';
    yhsHmQuotaPill.classList.add('warn');
    yhsHmStatusLine.textContent = '状态：尚未配置 Heatmap 专用 Key（默认复用账号行情 Key）';
    syncTopCreditBtn();
    return;
  }
  yhsHmStatusLine.textContent = accountProfile?.hasYehangsheHeatmapKey
    ? `状态：账号已加密保存独立 Heatmap Key (${accountProfile.yehangsheHeatmapKeyHint ?? '已绑定'})`
    : `状态：账号默认复用行情 Key (${accountProfile?.yehangsheKeyHint ?? '已绑定'})`;
  if (!quota) {
    yhsHmQuotaPill.textContent = '待查询';
    yhsHmQuotaPill.classList.remove('warn');
    syncTopCreditBtn();
    return;
  }
  if (quota.unlimited) {
    yhsHmQuotaPill.textContent = `不限月度配额 (RPM ${quota.rpmLimit ?? 60})`;
    yhsHmQuotaPill.classList.remove('warn');
    syncTopCreditBtn();
    return;
  }
  const rem = quota.monthlyRemaining ?? 0;
  const lim = quota.monthlyLimit ?? 0;
  const low = lim > 0 && rem / lim < 0.1;
  const resetTxt = quota.monthlyResetAt ? ` · 重置 ${quota.monthlyResetAt.slice(0, 10)}` : '';
  yhsHmQuotaPill.textContent = `剩余 ${rem.toLocaleString()} / ${lim.toLocaleString()} units${resetTxt}`;
  yhsHmQuotaPill.classList.toggle('warn', low);
  syncTopCreditBtn();
}

const etShortHmFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatCollectorFutuSyncText(st: CollectorStatusResponse): string {
  const etTimeShort = st.lastFutuRestSyncAtMs
    ? etShortHmFmt.format(new Date(st.lastFutuRestSyncAtMs))
    : '--:--';
  if (st.futuRestSyncState === 'ok') {
    const eodTag = st.futuEodSyncedDate === st.etDate ? ',日线✓' : '';
    return `FutuSync:ok(${etTimeShort} ET,+${st.dailyStats.futuBarsWritten}行${eodTag})`;
  }
  if (
    st.futuRestSyncState === 'paused-auth' ||
    st.futuRestSyncState === 'rate-limited' ||
    st.futuRestSyncState === 'error'
  ) {
    return `FutuSync:${st.futuRestSyncState}(${st.futuRestSyncDetail})`;
  }
  return `FutuSync:${st.futuRestSyncState}`;
}

function renderCollectorStatusSummary(st: CollectorStatusResponse | null): void {
  collectorStatus = st;
  if (!st) {
    doStatusSummary.textContent = 'DO 状态：暂不可用';
    return;
  }
  const lagTxt = st.lastBiTemporalLagMs !== null ? ` · 延迟 ${st.lastBiTemporalLagMs}ms` : '';
  const spotTxt = st.latestSpot ? ` · SPX ${st.latestSpot.toFixed(2)}` : '';
  const r2Mb = (st.dailyStats.r2BytesWritten / (1024 * 1024)).toFixed(2);
  const futuSyncTxt = formatCollectorFutuSyncText(st);
  doStatusSummary.textContent = `${st.runtime === 'worker-do' ? 'CF DO' : 'Node'} [${st.mode}/${st.marketWindow}] ${st.etTimeHms} ET · Stream:${st.streamWsState} · Flow:${st.flowWsState} · FutuWS:${st.futuWsState} (${st.subscribedContractsCount}合约${spotTxt}${lagTxt}) · D1:${st.dailyStats.d1RowsWritten} R2:${st.dailyStats.r2Puts}次(${r2Mb}MB) · ${futuSyncTxt}`;
  if (activeProvider === 'yehangshe') {
    renderYehangsheConnectionStatus();
  }
  syncAuxiliaryFutuSpxWs();
  syncTopCreditBtn();
}

function renderYehangsheConnectionStatus(): void {
  if (activeProvider !== 'yehangshe') return;
  const hasCloudKey = Boolean(accountProfile?.hasYehangsheKey);
  const keyDesc = hasCloudKey
    ? `账号加密 Key (${accountProfile?.yehangsheKeyHint ?? '已配置'})`
    : '尚未配置行情 Key';

  if (isDoCollectorRuntime && collectorStatus) {
    const st = collectorStatus;
    yhsStatusLine.textContent = `状态：DO 云端直采 [${st.marketWindow}] · Stream=${st.streamWsState} · Flow=${st.flowWsState} · FutuWS=${st.futuWsState} · FutuSync=${st.futuRestSyncState} · ${keyDesc}`;
    if (!hasEffectiveYhsKey('market')) {
      connDot.className = 'dot';
      oauthFastBtn.classList.remove('active');
      oauthFastBtn.textContent = '配置 Key';
      mobWsVal.textContent = '配置 Key';
      return;
    }
    if (st.streamWsState === 'connected') {
      connDot.className = 'dot live';
      oauthFastBtn.classList.add('active');
      oauthFastBtn.textContent = st.flowWsState === 'connected' ? 'DO 24×5 实时' : 'DO WS 在线';
      const futuAuthNote = st.futuRestSyncState === 'paused-auth' ? ' (需重新授权Futu)' : '';
      oauthFastBtn.title = `CF Durable Object 采集运行中 (${st.subscribedContractsCount} 合约 · 双时间落盘) · FutuSync=${st.futuRestSyncState}${futuAuthNote}；点击管理账号与 DO`;
      mobWsVal.textContent = 'DO 实时';
    } else if (st.mode === 'sleeping') {
      connDot.className = 'dot';
      oauthFastBtn.classList.remove('active');
      oauthFastBtn.textContent = st.futuWsState === 'connected' ? 'DO 夜盘(Futu)' : 'DO 休眠省费';
      oauthFastBtn.title = `${st.streamWsDetail}；非交易时段自动休眠（0 GB-s 计费）`;
      mobWsVal.textContent = 'DO 休眠';
    } else {
      connDot.className = st.streamWsState === 'connecting' ? 'dot' : 'dot offline';
      oauthFastBtn.classList.remove('active');
      oauthFastBtn.textContent = `DO ${st.streamWsState}`;
      oauthFastBtn.title = st.streamWsDetail;
      mobWsVal.textContent = `DO ${st.streamWsState}`;
    }
    return;
  }

  yhsStatusLine.textContent = hasCloudKey
    ? `状态：后端托管 REST (${keyDesc})`
    : '状态：尚未配置 API Key（所有凭证均由后端加密保存）';

  if (!hasCloudKey) {
    connDot.className = 'dot';
    oauthFastBtn.classList.remove('active');
    oauthFastBtn.textContent = '配置 YHS Key';
    oauthFastBtn.title = '配置夜航社 API Key（加密存后端）';
    mobWsVal.textContent = '配置 YHS Key';
    return;
  }

  connDot.className = 'dot live';
  oauthFastBtn.classList.add('active');
  oauthFastBtn.textContent = '云端 Key 已绑定';
  oauthFastBtn.title = `服务端账号已绑定夜航社 Key (${accountProfile?.yehangsheKeyHint ?? '已配置'})；点击查看或更新`;
  mobWsVal.textContent = '云端 Key';
}

async function fetchYehangsheQuota(silent = false, source?: string): Promise<void> {
  if (!hasEffectiveYhsKey('market')) {
    renderYehangsheQuota(null);
    return;
  }
  try {
    const qs = source ? `?source=${encodeURIComponent(source)}` : '';
    const res = await fetch(`/api/yehangshe/quota${qs}`);
    const data = (await res.json()) as { ok?: boolean; quota?: YehangsheQuotaInfo; error?: string };
    if (res.ok && data.quota) {
      renderYehangsheQuota(data.quota);
    } else if (!silent) {
      renderYehangsheQuota(null, data.error ?? `HTTP ${res.status}`);
    }
  } catch (err) {
    if (!silent) {
      renderYehangsheQuota(null, err instanceof Error ? err.message : '网络异常');
    }
  }
}

async function fetchHeatmapKeyQuota(silent = false, source?: string): Promise<void> {
  if (!hasEffectiveYhsKey('heatmap')) {
    renderHeatmapQuota(null);
    return;
  }
  try {
    const qs = source ? `?source=${encodeURIComponent(source)}&kind=heatmap` : '?kind=heatmap';
    const res = await fetch(`/api/yehangshe/quota${qs}`);
    const data = (await res.json()) as { ok?: boolean; quota?: YehangsheQuotaInfo; error?: string };
    if (res.ok && data.quota) {
      renderHeatmapQuota(data.quota);
    } else if (!silent) {
      renderHeatmapQuota(null, data.error ?? `HTTP ${res.status}`);
    }
  } catch (err) {
    if (!silent) {
      renderHeatmapQuota(null, err instanceof Error ? err.message : '网络异常');
    }
  }
}

function startYehangsheQuotaHourlyPolling(initialSource?: string): void {
  stopYehangsheQuotaHourlyPolling();
  if (!hasEffectiveYhsKey('market')) return;
  void fetchYehangsheQuota(false, initialSource);
  yehangsheQuotaTimer = window.setInterval(() => {
    if (activeProvider === 'yehangshe' && hasEffectiveYhsKey('market')) {
      void fetchYehangsheQuota(true);
    }
  }, YHS_QUOTA_POLL_MS);
}

function stopYehangsheQuotaHourlyPolling(): void {
  if (yehangsheQuotaTimer !== null) {
    window.clearInterval(yehangsheQuotaTimer);
    yehangsheQuotaTimer = null;
  }
}

function cancelMinuteCloseBackfill(): void {
  if (minuteCloseBackfillTimer !== null) {
    window.clearTimeout(minuteCloseBackfillTimer);
    minuteCloseBackfillTimer = null;
  }
  minuteCloseBackfillKey = null;
}

async function runMinuteCloseBackfill(
  provider: DataProvider,
  symbol: ChartSymbol,
  key: string,
  isRetry: boolean,
): Promise<void> {
  minuteCloseBackfillTimer = null;
  minuteCloseBackfillKey = null;
  if (activeProvider !== provider || activeSymbol !== symbol) return;
  if (provider === 'yehangshe' && !hasEffectiveYhsKey('market')) return;
  if (provider === 'futu' && !hasEffectiveFutuOAuth()) return;

  minuteCloseBackfillDoneKey = key;
  try {
    const qsParts = [
      `symbol=${encodeURIComponent(symbol)}`,
      `provider=${encodeURIComponent(provider)}`,
      'auto=1',
      'scope=minute',
    ];
    if (provider === 'yehangshe') {
      const includeSpy =
        symbol !== 'US..SPX' || volSourceYhs === 'etf' || dataFilter === 'with-synth';
      qsParts.push(`includeSpy=${includeSpy ? '1' : '0'}`);
    }
    const res = await fetch(`/api/refresh?${qsParts.join('&')}`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const snap = (await res.json()) as DashboardSnapshot;
    if (activeProvider !== provider || activeSymbol !== symbol) return;
    if (provider === 'futu') {
      futuBrowserWsClient.setMarketPhase(snap.live.marketPhase);
      renderTransportStatus(snap.transport, snap.live.liveTradingDate);
    } else {
      futuBrowserWsClient.setMarketPhase(snap.live.marketPhase);
      liveTradingDate = snap.live.liveTradingDate;
      if (snap.yehangsheQuota) renderYehangsheQuota(snap.yehangsheQuota);
    }
    panel.applySnapshot(snap);
  } catch (err) {
    console.warn('[auto-minute-backfill]', err);
    if (!isRetry && activeProvider === provider && activeSymbol === symbol) {
      minuteCloseBackfillDoneKey = null;
      minuteCloseBackfillKey = key;
      minuteCloseBackfillTimer = window.setTimeout(() => {
        void runMinuteCloseBackfill(provider, symbol, key, true);
      }, 5_000);
    }
  }
}

/**
 * Non-watchlist stocks never auto-load the dealer heatmap or the ATM straddle (credits / option-quote cost).
 * Watchlist stocks under the DO collector retain the user's heatmap / flow-straddle overlay preference.
 * Switching to any stock parks the index preferences and restores them when switching back.
 */
function isTickerInAccountHeatmapWatchlist(sym: ChartSymbol): boolean {
  if (!isStockSymbol(sym)) return false;
  const tk = stockSymbolToTicker(sym);
  const wl = accountProfile?.settings.heatmapWatchlist ?? DEFAULT_HEATMAP_WATCHLIST;
  return wl.some((x) => x.toUpperCase() === tk.toUpperCase());
}

function isTickerInAccountSpotWatchlist(sym: ChartSymbol): boolean {
  if (!isStockSymbol(sym)) return false;
  const tk = stockSymbolToTicker(sym);
  const wl = accountProfile?.settings.spotWatchlist ?? DEFAULT_SPOT_WATCHLIST;
  return wl.some((x) => x.toUpperCase() === tk.toUpperCase());
}

function enforceStockExtrasPolicy(): void {
  if (!heatmapUiSyncHook || !straddleUiSyncHook) return;
  if (isStockSymbol(activeSymbol)) {
    const allowStockHeatmap = isTickerInAccountHeatmapWatchlist(activeSymbol);
    const allowStockStraddle = isDoCollectorRuntime && isTickerInAccountSpotWatchlist(activeSymbol);
    if (!stockExtrasSaved) {
      stockExtrasSaved = {
        heatmap: heatmapOpts.enabled,
        heatmapDte: heatmapOpts.dte,
        straddle: panel.isStraddleVisible(),
      };
    }
    heatmapOpts.enabled = allowStockHeatmap ? stockExtrasSaved.heatmap : false;
    heatmapOpts.dte = 'all';
    heatmapUiSyncHook();
    straddleUiSyncHook(allowStockStraddle ? stockExtrasSaved.straddle : false);
  } else if (stockExtrasSaved) {
    const saved = stockExtrasSaved;
    stockExtrasSaved = null;
    heatmapOpts.enabled = saved.heatmap;
    heatmapOpts.dte = saved.heatmapDte;
    heatmapUiSyncHook();
    straddleUiSyncHook(saved.straddle);
  }
}

function scheduleMinuteCloseBackfill(
  provider: DataProvider,
  symbol: ChartSymbol,
  snap: DashboardSnapshot,
  requestStartedAtMs: number,
): void {
  // Single stocks are re-polled every few seconds; no minute-close server backfill needed.
  if (isStockSymbol(symbol)) return;
  if (snap.live.marketPhase === 'CLOSED') return;
  if (provider === 'yehangshe' && !hasEffectiveYhsKey('market')) return;
  if (provider === 'futu' && !snap.transport.oauthAuthorized && !hasEffectiveFutuOAuth()) return;

  const loadedMinuteSec = Math.floor(requestStartedAtMs / 60_000) * 60;
  const key = `${provider}|${symbol}|${loadedMinuteSec}`;
  if (minuteCloseBackfillDoneKey === key || minuteCloseBackfillKey === key) return;

  cancelMinuteCloseBackfill();
  minuteCloseBackfillKey = key;
  const targetMs = (loadedMinuteSec + 60) * 1000 + MINUTE_CLOSE_BACKFILL_DELAY_MS;
  const delayMs = Math.max(1500, targetMs - Date.now());
  minuteCloseBackfillTimer = window.setTimeout(() => {
    void runMinuteCloseBackfill(provider, symbol, key, false);
  }, delayMs);
}

async function loadYehangsheSnapshot(): Promise<void> {
  const snapSymbol = activeSymbol;
  const requestStartedAtMs = Date.now();
  try {
    const includeSpy =
      snapSymbol !== 'US..SPX' || volSourceYhs === 'etf' || dataFilter === 'with-synth';
    const res = await fetch(
      `/api/snapshot?symbol=${encodeURIComponent(snapSymbol)}&provider=yehangshe&includeSpy=${includeSpy ? '1' : '0'}`,
    );
    if (!res.ok) return;
    const snap = (await res.json()) as DashboardSnapshot;
    if (activeProvider !== 'yehangshe' || activeSymbol !== snapSymbol) return;
    futuBrowserWsClient.setMarketPhase(snap.live.marketPhase);
    liveTradingDate = snap.live.liveTradingDate;
    if (snap.yehangsheQuota) {
      renderYehangsheQuota(snap.yehangsheQuota);
    }
    panel.applySnapshot(snap);
    scheduleMinuteCloseBackfill('yehangshe', snapSymbol, snap, requestStartedAtMs);
    void fetchStorageStats();
  } catch (err) {
    console.warn('[yehangshe:snapshot]', err);
  }
}

function fmtSigned(val: number | null): string {
  if (val === null) return '--';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}`;
}

function fmtBytes(bytes: number): string {
  if (!bytes) return 'D1/云端';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtShortEt(sec: number | null): string {
  if (!sec) return '--';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(sec * 1000));
}

function renderKeyLevelsPreview(
  date: string | null,
  levels: readonly KeyLevel[] | undefined,
  basis: number | null,
  ratio: number | null,
): void {
  if (!levels || levels.length === 0) {
    levelsPreviewEl.innerHTML = `<span style="font-size:11px;color:#787b86">${date ? `${date} 暂无点位（直接输入日期与价位即可自动画线，例如 ${date}）` : '暂无点位'}</span>`;
    return;
  }
  levelsPreviewEl.innerHTML = levels
    .map((lv) => {
      const cls =
        lv.direction === 'neutral'
          ? 'pivot'
          : lv.direction === 'upside'
            ? 'upside'
            : 'downside';
      const esVal =
        basis !== null ? formatLevelPrice(roundEsTick(lv.price + basis), true) : '--';
      const spyVal = ratio !== null && ratio > 0 ? String(roundSpyStrike(lv.price, ratio)) : '--';
      const tag = formatLevelTag(lv);
      const fullDesc = [lv.role, lv.strength].filter(Boolean).join(' · ').replace(/"/g, '&quot;');
      const titleAttr = fullDesc && fullDesc !== tag ? ` title="${fullDesc}"` : '';
      return `<span class="level-chip ${cls}"${titleAttr}><strong>${lv.price}</strong><span>ES ${esVal}</span><span>SPY ${spyVal}</span>${tag ? `<span>${tag}</span>` : ''}</span>`;
    })
    .join('');
}

let levelsDbStatusNote = '';

function renderKeyLevels(): void {
  const dates = Array.from(levelsByDate.keys()).sort();
  const baseSummary =
    dates.length > 0 ? `${dates.length} 交易日 (${dates[0]} ~ ${dates[dates.length - 1]})` : '0 交易日';
  levelsSummaryEl.textContent = levelsDbStatusNote ? `${baseSummary} · ${levelsDbStatusNote}` : baseSummary;

  const activeDate = currentViewportDate ?? (liveTradingDate || dates[dates.length - 1] || null);
  const activeLevels = activeDate ? levelsByDate.get(activeDate) : undefined;
  const mapping = panel.resolveMappingForDate(activeDate);

  levelsActiveDateEl.textContent = activeDate
    ? `视野日: ${activeDate}${activeLevels ? ` (${activeLevels.length}条)` : ''}`
    : '视野日: --';
  levelsBasisPill.textContent =
    `基差 ${fmtSigned(mapping.basis)} · 比率 ${mapping.ratio ? mapping.ratio.toFixed(3) + 'x' : '--'} (${mapping.source})`;

  renderKeyLevelsPreview(activeDate, activeLevels, mapping.basis, mapping.ratio);
  panel.setDailyLevels(levelsByDate, levelsOn, levelsMultiTextCheckbox.checked);
}

function applyLevelsFromApiResponse(data: LevelsApiResponse, note = '已存后端 DB'): void {
  levelsInput.value = data.text;
  const byDate = new Map<string, KeyLevel[]>();
  for (const row of data.levels) {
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
  levelsByDate = byDate;
  levelsDbStatusNote = `${note} (${data.levelCount}条)`;
  renderKeyLevels();
}

async function fetchLevelsFromBackend(): Promise<void> {
  try {
    const res = await fetch('/api/levels?symbol=US..SPX');
    if (res.ok) {
      applyLevelsFromApiResponse((await res.json()) as LevelsApiResponse, '后端 DB');
    }
  } catch (err) {
    console.warn('[levels:fetch]', err);
  }
}

async function saveLevelsToBackend(mode: 'merge' | 'replace'): Promise<void> {
  levelsApplyBtn.disabled = true;
  levelsMergeBtn.disabled = true;
  try {
    const res = await fetch('/api/levels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'US..SPX',
        rawText: levelsInput.value,
        mode,
      }),
    });
    if (res.ok) {
      applyLevelsFromApiResponse(
        (await res.json()) as LevelsApiResponse,
        mode === 'merge' ? '已合并入库' : '已保存入库',
      );
    }
  } finally {
    levelsApplyBtn.disabled = false;
    levelsMergeBtn.disabled = false;
  }
}

function initToolbarControls(): void {
  // Load active provider UI preference (all third-party credentials live strictly server-side in D1)
  try {
    const savedProvider = localStorage.getItem(STORAGE_KEY_PROVIDER) as DataProvider | null;
    if (savedProvider === 'futu' || savedProvider === 'yehangshe') {
      activeProvider = savedProvider;
    }
  } catch {
    activeProvider = 'futu';
  }
  yehangsheKeyInput.value = '';
  yehangsheHmKeyInput.value = '';
  renderHeatmapQuota(null);

  // Symbol switcher (Futu: SPX/ES/SPY | NDX/NQ/QQQ; Yehangshe: SPX/SPY/QQQ only)
  const validSyms: TrackedSymbol[] = [
    'US..SPX',
    'US.ESmain',
    'US.SPY',
    'US..NDX',
    'US.NQmain',
    'US.QQQ',
  ];
  try {
    const savedSym = localStorage.getItem(STORAGE_KEY_SYMBOL);
    if (savedSym && (validSyms.includes(savedSym as TrackedSymbol) || isStockSymbol(savedSym))) {
      activeSymbol = savedSym as ChartSymbol;
    }
    const savedVolFutu = localStorage.getItem(STORAGE_KEY_VOL_FUTU) as VolumeSourceMode | null;
    if (savedVolFutu === 'self' || savedVolFutu === 'future' || savedVolFutu === 'etf') {
      volSourceFutu = savedVolFutu;
    }
    const savedVolYhs = localStorage.getItem(STORAGE_KEY_VOL_YHS) as VolumeSourceMode | null;
    if (savedVolYhs === 'self' || savedVolYhs === 'etf' || savedVolYhs === 'none') {
      volSourceYhs = savedVolYhs;
    } else {
      const legacyVolYhs = localStorage.getItem(LEGACY_STORAGE_KEY_VOL_YHS) as VolumeSourceMode | null;
      volSourceYhs = legacyVolYhs === 'etf' ? 'etf' : 'self';
    }
  } catch {
    activeSymbol = 'US..SPX';
    volSourceFutu = 'self';
    volSourceYhs = 'self';
  }

  const providerButtons = Array.from(
    providerGroup.querySelectorAll<HTMLButtonElement>('.provider-btn'),
  );
  const symButtons = Array.from(symGroup.querySelectorAll<HTMLButtonElement>('.sym-btn[data-sym]'));

  const syncVolSourceControl = () => {
    const isIdx = activeSymbol === 'US..SPX' || activeSymbol === 'US..NDX';
    if (!isIdx) {
      volSourceSelect.classList.add('hidden');
      mobVolSourceSection.classList.add('hidden');
      panel.setVolumeSource('self');
      return;
    }
    volSourceSelect.classList.remove('hidden');
    mobVolSourceSection.classList.remove('hidden');
    if (activeProvider === 'yehangshe') {
      volSourceSelect.innerHTML =
        '<option value="self">量:SPX(Futu)</option>' +
        '<option value="etf">量:SPY</option>' +
        '<option value="none">量:无</option>';
      volSourceSelect.value = volSourceYhs;
      volSourceSelect.classList.toggle('muted', volSourceYhs === 'none');
      volSourceSelect.classList.toggle('alt', volSourceYhs === 'etf');
      mobVolSourceGroup.innerHTML =
        `<button type="button" class="tv-sheet-seg-btn${volSourceYhs === 'self' ? ' active' : ''}" data-vol="self">SPX(Futu)</button>` +
        `<button type="button" class="tv-sheet-seg-btn${volSourceYhs === 'etf' ? ' active' : ''}" data-vol="etf">SPY 代理</button>` +
        `<button type="button" class="tv-sheet-seg-btn${volSourceYhs === 'none' ? ' active' : ''}" data-vol="none">无成交量</button>`;
      panel.setVolumeSource(volSourceYhs);
    } else {
      const idx = activeSymbol === 'US..NDX' ? 'NDX' : 'SPX';
      const fut = activeSymbol === 'US..NDX' ? 'NQ' : 'ES';
      const etf = activeSymbol === 'US..NDX' ? 'QQQ' : 'SPY';
      volSourceSelect.innerHTML =
        `<option value="self">量:${idx}</option>` +
        `<option value="future">量:${fut}</option>` +
        `<option value="etf">量:${etf}</option>`;
      volSourceSelect.value = volSourceFutu;
      volSourceSelect.classList.remove('muted');
      volSourceSelect.classList.toggle('alt', volSourceFutu !== 'self');
      mobVolSourceGroup.innerHTML =
        `<button type="button" class="tv-sheet-seg-btn${volSourceFutu === 'self' ? ' active' : ''}" data-vol="self">${idx}</button>` +
        `<button type="button" class="tv-sheet-seg-btn${volSourceFutu === 'future' ? ' active' : ''}" data-vol="future">${fut}</button>` +
        `<button type="button" class="tv-sheet-seg-btn${volSourceFutu === 'etf' ? ' active' : ''}" data-vol="etf">${etf}</button>`;
      panel.setVolumeSource(volSourceFutu);
    }
  };

  const applyVolSourceValue = (val: VolumeSourceMode) => {
    if (activeProvider === 'yehangshe') {
      volSourceYhs = val === 'etf' || val === 'none' ? val : 'self';
      try {
        localStorage.setItem(STORAGE_KEY_VOL_YHS, volSourceYhs);
      } catch {
        // ignore
      }
      syncVolSourceControl();
      syncAuxiliaryFutuSpxWs();
      if (volSourceYhs === 'etf') {
        void loadYehangsheSnapshot();
      }
    } else {
      volSourceFutu = val === 'future' || val === 'etf' ? val : 'self';
      try {
        localStorage.setItem(STORAGE_KEY_VOL_FUTU, volSourceFutu);
      } catch {
        // ignore
      }
      syncVolSourceControl();
    }
  };

  volSourceSelect.addEventListener('change', () => {
    applyVolSourceValue(volSourceSelect.value as VolumeSourceMode);
  });

  mobVolSourceGroup.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-vol]');
    const val = btn?.dataset.vol as VolumeSourceMode | undefined;
    if (val) applyVolSourceValue(val);
  });

  const mobSymCards = Array.from(mobSymGrid.querySelectorAll<HTMLButtonElement>('[data-sym]'));
  const mobProviderBtns = Array.from(
    mobProviderGroup.querySelectorAll<HTMLButtonElement>('[data-provider]'),
  );
  const SYMBOL_SHORT_LABELS: Record<string, string> = {
    'US..SPX': 'SPX',
    'US.ESmain': 'ES',
    'US.SPY': 'SPY',
    'US..NDX': 'NDX',
    'US.NQmain': 'NQ',
    'US.QQQ': 'QQQ',
  };

  // ---- Arbitrary single-stock tickers (Futu quotes only; heatmap / ATM are opt-in) ----
  const stockDiv = document.getElementById('stock-div')!;
  const stockPickerBtn = document.getElementById('stock-picker-btn') as HTMLButtonElement;
  const stockPickerLabel = document.getElementById('stock-picker-label')!;
  const stockChipsEl = document.getElementById('stock-chips')!;
  const stockForm = document.getElementById('stock-form') as HTMLFormElement;
  const stockInput = document.getElementById('stock-input') as HTMLInputElement;
  const mobStockSection = document.getElementById('mob-stock-section')!;
  const mobStockForm = document.getElementById('mob-stock-form') as HTMLFormElement;
  const mobStockInput = document.getElementById('mob-stock-input') as HTMLInputElement;
  const mobStockGrid = document.getElementById('mob-stock-grid')!;

  let recentStocks: string[] = [];
  const defaultRecentStocks = DEFAULT_SPOT_WATCHLIST.filter(
    (t) => t !== 'SPX' && t !== 'NDX' && t !== 'SPY' && t !== 'QQQ',
  );
  try {
    const storedRaw = localStorage.getItem(STORAGE_KEY_STOCK_TICKERS);
    if (storedRaw === null) {
      recentStocks = [...defaultRecentStocks];
    } else {
      const raw = JSON.parse(storedRaw) as unknown;
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const tk = typeof item === 'string' ? normalizeStockTicker(item) : null;
          if (tk && !recentStocks.includes(tk)) recentStocks.push(tk);
        }
        recentStocks = recentStocks.slice(0, MAX_RECENT_STOCKS);
      }
      if (recentStocks.length === 0) {
        recentStocks = [...defaultRecentStocks];
      }
    }
  } catch {
    recentStocks = [...defaultRecentStocks];
  }
  if (isStockSymbol(activeSymbol) && !recentStocks.includes(stockSymbolToTicker(activeSymbol))) {
    recentStocks.unshift(stockSymbolToTicker(activeSymbol));
    recentStocks = recentStocks.slice(0, MAX_RECENT_STOCKS);
  }

  const persistRecentStocks = () => {
    try {
      localStorage.setItem(STORAGE_KEY_STOCK_TICKERS, JSON.stringify(recentStocks));
    } catch {
      // ignore
    }
  };

  const syncSymbolActiveState = (target: ChartSymbol) => {
    for (const btn of symButtons) {
      btn.classList.toggle('active', btn.dataset.sym === target);
    }
    const onStock = isStockSymbol(target);
    stockPickerBtn.classList.toggle('active', onStock);
    stockPickerLabel.textContent = onStock ? stockSymbolToTicker(target) : '+ 个股';
    for (const btn of stockChipsEl.querySelectorAll<HTMLButtonElement>('.stock-chip')) {
      btn.classList.toggle('active', btn.dataset.sym === target);
    }
    for (const card of mobSymCards) {
      card.classList.toggle('active', card.dataset.sym === target);
    }
    for (const card of mobStockGrid.querySelectorAll<HTMLButtonElement>('[data-sym]')) {
      card.classList.toggle('active', card.dataset.sym === target);
    }
  };

  const renderStockChips = () => {
    stockChipsEl.replaceChildren();
    mobStockGrid.replaceChildren();
    for (const tk of recentStocks) {
      const sym = `US.${tk}`;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sym-btn stock-chip';
      chip.dataset.sym = sym;
      chip.title = `${tk}`;
      chip.append(document.createTextNode(tk));
      const x = document.createElement('span');
      x.className = 'stock-chip-x';
      x.dataset.remove = tk;
      x.textContent = '\u00d7';
      chip.append(x);
      stockChipsEl.append(chip);

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'tv-sheet-card';
      card.dataset.sym = sym;
      const title = document.createElement('span');
      title.className = 'tv-sheet-card-title';
      title.textContent = tk;
      card.append(title);
      mobStockGrid.append(card);
    }
    syncSymbolActiveState(activeSymbol);
  };

  const rememberStock = (tk: string) => {
    if (recentStocks[0] !== tk) {
      recentStocks = [tk, ...recentStocks.filter((x) => x !== tk)].slice(0, MAX_RECENT_STOCKS);
    }
    persistRecentStocks();
    renderStockChips();
  };

  const forgetStock = (tk: string) => {
    recentStocks = recentStocks.filter((x) => x !== tk);
    persistRecentStocks();
    if (activeSymbol === `US.${tk}`) {
      applySymbol('US..SPX', true);
    }
    renderStockChips();
  };

  const FAMILY_ALIASES: Record<string, TrackedSymbol> = {
    SPX: 'US..SPX',
    NDX: 'US..NDX',
    ES: 'US.ESmain',
    ESMAIN: 'US.ESmain',
    NQ: 'US.NQmain',
    NQMAIN: 'US.NQmain',
    SPY: 'US.SPY',
    QQQ: 'US.QQQ',
  };

  const submitStock = (input: HTMLInputElement) => {
    const tk = normalizeStockTicker(input.value);
    if (!tk) {
      input.classList.remove('invalid');
      void input.offsetWidth;
      input.classList.add('invalid');
      window.setTimeout(() => input.classList.remove('invalid'), 600);
      return;
    }
    input.value = '';
    input.blur();
    stockPopover.classList.add('hidden');
    mobileSymSheet.classList.add('hidden');
    const canonical: ChartSymbol = FAMILY_ALIASES[tk] ?? `US.${tk}`;
    if (activeProvider === 'yehangshe' && !isYehangsheChartSymbol(canonical)) {
      // Stocks and futures/NDX are Futu-only: switch provider first (applyProvider re-reads activeSymbol).
      applyProvider('futu', false);
    }
    if (activeSymbol !== canonical) {
      applySymbol(canonical, true);
    } else if (isStockSymbol(canonical)) {
      rememberStock(tk);
    }
  };

  const onStockChipClick = (ev: Event) => {
    const el = ev.target as HTMLElement;
    const rm = el.closest<HTMLElement>('[data-remove]');
    if (rm?.dataset.remove) {
      ev.stopPropagation();
      forgetStock(rm.dataset.remove);
      return;
    }
    const sym = el.closest<HTMLElement>('[data-sym]')?.dataset.sym as ChartSymbol | undefined;
    if (sym && sym !== activeSymbol) {
      applySymbol(sym, true);
    }
    stockPopover.classList.add('hidden');
    mobileSymSheet.classList.add('hidden');
  };
  stockChipsEl.addEventListener('click', onStockChipClick);
  mobStockGrid.addEventListener('click', onStockChipClick);
  stockForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitStock(stockInput);
  });
  mobStockForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitStock(mobStockInput);
  });
  renderStockChips();

  const syncSymbolButtonsForProvider = () => {
    const isYhs = activeProvider === 'yehangshe';
    symFamilyDiv.classList.toggle('hidden', isYhs);
    // Keep M7/SNDK/MU quick chips & +个股 search active in both Yehangshe and Futu modes
    stockDiv.classList.remove('hidden');
    stockPickerBtn.classList.remove('hidden');
    mobStockSection.classList.remove('hidden');
    for (const btn of symButtons) {
      const sym = btn.dataset.sym as TrackedSymbol | undefined;
      const supported = !isYhs || (sym !== undefined && isYehangsheChartSymbol(sym));
      btn.classList.toggle('hidden', !supported);
    }
    for (const card of mobSymCards) {
      const sym = card.dataset.sym as TrackedSymbol | undefined;
      const supported = !isYhs || (sym !== undefined && isYehangsheChartSymbol(sym));
      card.classList.toggle('hidden', !supported);
    }
    mobileProviderLabel.textContent = isYhs ? '夜航社' : 'Futu';
    for (const btn of mobProviderBtns) {
      btn.classList.toggle('active', btn.dataset.provider === activeProvider);
    }
  };

  const applySymbol = (sym: ChartSymbol, reconnect: boolean) => {
    const target =
      activeProvider === 'yehangshe' && !isYehangsheChartSymbol(sym)
        ? sym === 'US..NDX' || sym === 'US.NQmain'
          ? 'US.QQQ'
          : 'US..SPX'
        : sym;
    activeSymbol = target;
    if (isStockSymbol(target)) {
      rememberStock(stockSymbolToTicker(target));
    }
    syncSymbolActiveState(target);
    mobileSymLabel.textContent = isStockSymbol(target)
      ? stockSymbolToTicker(target)
      : (SYMBOL_SHORT_LABELS[target] ?? target);
    panel.setActiveSymbol(target);
    futuBrowserWsClient.setExtraSymbol(isStockSymbol(target) ? target : null);
    hmPoller.configure({ activeSymbol: target });
    syncVolSourceControl();
    syncAuxiliaryFutuSpxWs();
    try {
      localStorage.setItem(STORAGE_KEY_SYMBOL, target);
    } catch {
      // ignore
    }
    renderKeyLevels();
    // Single stocks: heatmap / ATM straddle start unloaded until the user explicitly turns them on.
    enforceStockExtrasPolicy();
    if (reconnect) {
      cancelMinuteCloseBackfill();
      if (activeProvider === 'yehangshe') {
        void loadYehangsheSnapshot();
      } else {
        connectStream();
      }
    }
  };

  const applyProvider = (provider: DataProvider, interactive: boolean) => {
    cancelMinuteCloseBackfill();
    const previousProvider = activeProvider;
    activeProvider = provider;
    for (const btn of providerButtons) {
      btn.classList.toggle('active', btn.dataset.provider === provider);
    }
    try {
      localStorage.setItem(STORAGE_KEY_PROVIDER, provider);
    } catch {
      // ignore
    }

    syncSymbolButtonsForProvider();
    panel.setDataProvider(provider);
    syncVolSourceControl();
    syncTopCreditBtn();

    if (provider === 'yehangshe') {
      stopFutuStreamAndWs();
      if (!isYehangsheChartSymbol(activeSymbol)) {
        applySymbol(
          activeSymbol === 'US..NDX' || activeSymbol === 'US.NQmain' ? 'US.QQQ' : 'US..SPX',
          false,
        );
      }
      renderYehangsheQuota(yehangsheQuota);
      renderYehangsheConnectionStatus();
      void loadYehangsheSnapshot();
      if (isDoCollectorRuntime) {
        collectorWsClient?.start();
        if (hasEffectiveYhsKey('market')) {
          startYehangsheQuotaHourlyPolling();
        }
      } else if (hasEffectiveYhsKey('market')) {
        startYehangsheQuotaHourlyPolling();
      } else if (interactive) {
        levelsPopover.classList.add('hidden');
        storagePopover.classList.add('hidden');
        heatmapPopover.classList.add('hidden');
        yehangshePopover.classList.remove('hidden');
        yehangsheKeyInput.focus();
      }
      syncAuxiliaryFutuSpxWs();
    } else {
      const switchedFromYhs = previousProvider === 'yehangshe';
      stopYehangsheQuotaHourlyPolling();
      futuBrowserWsClient.setMode('full');
      if (latestTransport) {
        renderTransportStatus(latestTransport, liveTradingDate);
      }
      connectStream(switchedFromYhs);
    }
  };

  syncSymbolButtonsForProvider();
  applySymbol(activeSymbol, false);
  for (const btn of symButtons) {
    btn.addEventListener('click', () => {
      const sym = btn.dataset.sym as TrackedSymbol | undefined;
      if (sym && sym !== activeSymbol) {
        applySymbol(sym, true);
      }
    });
  }
  for (const card of mobSymCards) {
    card.addEventListener('click', () => {
      const sym = card.dataset.sym as TrackedSymbol | undefined;
      if (sym && sym !== activeSymbol) {
        applySymbol(sym, true);
      }
      mobileSymSheet.classList.add('hidden');
    });
  }

  for (const btn of providerButtons) {
    btn.addEventListener('click', () => {
      const p = btn.dataset.provider as DataProvider | undefined;
      if (p && p !== activeProvider) {
        applyProvider(p, true);
      }
    });
  }
  for (const btn of mobProviderBtns) {
    btn.addEventListener('click', () => {
      const p = btn.dataset.provider as DataProvider | undefined;
      if (p && p !== activeProvider) {
        applyProvider(p, true);
      }
    });
  }

  // Yehangshe Dual API Keys Popover wiring (browser localStorage ONLY)
  yehangsheCreditBtn.addEventListener('click', () => {
    levelsPopover.classList.add('hidden');
    storagePopover.classList.add('hidden');
    heatmapPopover.classList.add('hidden');
    stockPopover.classList.add('hidden');
    yehangshePopover.classList.toggle('hidden');
  });
  yehangshePopoverClose.addEventListener('click', () => {
    yehangshePopover.classList.add('hidden');
  });
  yhsToggleVisBtn.addEventListener('click', () => {
    const showing = yehangsheKeyInput.type === 'text';
    yehangsheKeyInput.type = showing ? 'password' : 'text';
    yhsToggleVisBtn.textContent = showing ? '显示' : '隐藏';
  });
  const saveAccountCredentials = async (payload: {
    yehangsheApiKey?: string | null;
    yehangsheHeatmapApiKey?: string | null;
    settings?: { spotWatchlist?: string[]; heatmapWatchlist?: string[] };
  }): Promise<AccountProfileResponse | null> => {
    try {
      const res = await fetch('/api/account/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        window.alert(`保存失败: ${err.error ?? `HTTP ${res.status}`}`);
        return null;
      }
      const nextProfile = (await res.json()) as AccountProfileResponse;
      accountProfile = nextProfile;
      accountUsernameBadge.textContent = nextProfile.username;
      accSpotWatchlistInput.value = nextProfile.settings.spotWatchlist.join(',');
      accHmWatchlistInput.value = nextProfile.settings.heatmapWatchlist.join(',');
      hmPoller.configure({
        serverManaged: isDoCollectorRuntime,
        hasServerKey: Boolean(nextProfile.hasYehangsheKey || nextProfile.hasYehangsheHeatmapKey),
      });
      renderYehangsheConnectionStatus();
      syncTopCreditBtn();
      return nextProfile;
    } catch (err) {
      window.alert(`保存异常: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  accountLogoutBtn.addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    window.location.reload();
  });

  accSaveWatchlistBtn.addEventListener('click', async () => {
    const parseList = (raw: string) =>
      raw
        .split(/[,\s]+/)
        .map((x) => normalizeStockTicker(x))
        .filter((x): x is string => Boolean(x));
    const spotWatchlist = parseList(accSpotWatchlistInput.value);
    const heatmapWatchlist = parseList(accHmWatchlistInput.value);
    accSaveWatchlistBtn.disabled = true;
    try {
      const prof = await saveAccountCredentials({
        settings: {
          spotWatchlist: spotWatchlist.length ? spotWatchlist : [...DEFAULT_SPOT_WATCHLIST],
          heatmapWatchlist: heatmapWatchlist.length ? heatmapWatchlist : [...DEFAULT_HEATMAP_WATCHLIST],
        },
      });
      if (prof) {
        for (const tk of prof.settings.spotWatchlist.filter(
          (t) => t !== 'SPX' && t !== 'NDX' && t !== 'SPY' && t !== 'QQQ',
        )) {
          if (!recentStocks.includes(tk)) recentStocks.push(tk);
        }
        recentStocks = recentStocks.slice(0, MAX_RECENT_STOCKS);
        persistRecentStocks();
        renderStockChips();
      }
    } finally {
      accSaveWatchlistBtn.disabled = false;
    }
  });

  const runCollectorControl = async (
    action: 'flush' | 'force_wake_30m' | 'reload' | 'wake' | 'reset_cap',
  ) => {
    try {
      const res = await fetch('/api/collector/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = (await res.json().catch(() => ({}))) as { status?: CollectorStatusResponse };
      if (data.status) renderCollectorStatusSummary(data.status);
    } catch {
      // ignore
    }
  };
  doFlushBtn.addEventListener('click', () => void runCollectorControl('flush'));
  doWake30Btn.addEventListener('click', () => void runCollectorControl('force_wake_30m'));
  doReloadBtn.addEventListener('click', () => void runCollectorControl('reload'));
  doResetCapBtn.addEventListener('click', () => void runCollectorControl('reset_cap'));

  yhsSaveKeyBtn.addEventListener('click', async () => {
    const val = yehangsheKeyInput.value.trim();
    if (!val) {
      window.alert('请输入夜航社行情 Key（如需清除请点击「清除」）');
      yehangsheKeyInput.focus();
      return;
    }
    yhsSaveKeyBtn.disabled = true;
    try {
      const saved = await saveAccountCredentials({ yehangsheApiKey: val });
      if (!saved) return;
      yehangsheKeyInput.value = '';
      if (activeProvider === 'yehangshe') {
        if (isDoCollectorRuntime) {
          collectorWsClient?.start();
        }
        startYehangsheQuotaHourlyPolling('save_market_key');
        void loadYehangsheSnapshot();
      } else {
        void fetchYehangsheQuota(false, 'save_market_key');
      }
    } finally {
      yhsSaveKeyBtn.disabled = false;
    }
  });
  yhsClearKeyBtn.addEventListener('click', async () => {
    if (!window.confirm('确定从云端账号清除已加密保存的行情 Key 吗？')) return;
    yhsClearKeyBtn.disabled = true;
    try {
      yehangsheKeyInput.value = '';
      await saveAccountCredentials({ yehangsheApiKey: '' });
      stopYehangsheQuotaHourlyPolling();
      renderYehangsheQuota(null);
      renderYehangsheConnectionStatus();
    } finally {
      yhsClearKeyBtn.disabled = false;
    }
  });
  yhsCheckQuotaBtn.addEventListener('click', () => {
    void fetchYehangsheQuota(false);
  });

  // Independent Heatmap API Key controls (backend-encrypted only)
  yhsHmToggleVisBtn.addEventListener('click', () => {
    const showing = yehangsheHmKeyInput.type === 'text';
    yehangsheHmKeyInput.type = showing ? 'password' : 'text';
    yhsHmToggleVisBtn.textContent = showing ? '显示' : '隐藏';
  });
  yhsHmCopyQuoteBtn.addEventListener('click', async () => {
    const q = yehangsheKeyInput.value.trim();
    if (q) {
      yehangsheHmKeyInput.value = q;
      yhsHmSaveKeyBtn.click();
      return;
    }
    if (!accountProfile?.hasYehangsheKey) {
      window.alert('账号尚未保存行情 Key，请先在上方填写并保存');
      return;
    }
    const saved = await saveAccountCredentials({ yehangsheHeatmapApiKey: '' });
    if (saved) {
      yehangsheHmKeyInput.value = '';
      yhsHmStatusLine.textContent = `状态：已设为复用账号行情 Key (${saved.yehangsheKeyHint ?? '已绑定'})`;
      void fetchHeatmapKeyQuota(false, 'save_heatmap_key');
      panel.triggerHeatmapViewportGapCheck(true);
    }
  });
  yhsHmSaveKeyBtn.addEventListener('click', async () => {
    const val = yehangsheHmKeyInput.value.trim();
    if (!val) {
      window.alert('请输入独立 Heatmap Key（若需复用上方行情 Key 请点「同行情Key」）');
      yehangsheHmKeyInput.focus();
      return;
    }
    yhsHmSaveKeyBtn.disabled = true;
    try {
      const saved = await saveAccountCredentials({ yehangsheHeatmapApiKey: val });
      if (!saved) return;
      yehangsheHmKeyInput.value = '';
      renderHeatmapQuota(null);
      if (hasEffectiveYhsKey('heatmap')) {
        void fetchHeatmapKeyQuota(false, 'save_heatmap_key');
        attemptedAutoHeatmapKeys.clear();
      }
      hmPoller.configure({ hasServerKey: hasEffectiveYhsKey('heatmap') });
      if (hasEffectiveYhsKey('heatmap')) panel.triggerHeatmapViewportGapCheck(true);
    } finally {
      yhsHmSaveKeyBtn.disabled = false;
    }
  });
  yhsHmClearKeyBtn.addEventListener('click', async () => {
    if (!window.confirm('确定清除云端账号中的独立 Heatmap Key 吗？（清除后仍会默认复用行情 Key）')) return;
    yhsHmClearKeyBtn.disabled = true;
    try {
      yehangsheHmKeyInput.value = '';
      await saveAccountCredentials({ yehangsheHeatmapApiKey: '' });
      renderHeatmapQuota(null);
      hmPoller.configure({ hasServerKey: hasEffectiveYhsKey('heatmap') });
    } finally {
      yhsHmClearKeyBtn.disabled = false;
    }
  });
  yhsHmCheckQuotaBtn.addEventListener('click', () => {
    void fetchHeatmapKeyQuota(false);
  });

  // Apply initial provider after controls are wired (deferred to end of initToolbarControls)
  (window as unknown as {
    __applyInitialProvider?: () => void;
    __mergeAccountWatchlistStocks?: (wl: string[]) => void;
  }).__applyInitialProvider = () => {
    applyProvider(activeProvider, false);
  };
  (window as unknown as {
    __mergeAccountWatchlistStocks?: (wl: string[]) => void;
  }).__mergeAccountWatchlistStocks = (wl: string[]) => {
    let changed = false;
    for (const rawTk of wl) {
      const tk = normalizeStockTicker(rawTk);
      if (tk && tk !== 'SPX' && tk !== 'NDX' && tk !== 'SPY' && tk !== 'QQQ' && !recentStocks.includes(tk)) {
        recentStocks.push(tk);
        changed = true;
      }
    }
    if (changed) {
      recentStocks = recentStocks.slice(0, MAX_RECENT_STOCKS);
      renderStockChips();
    }
  };

  // Timeframes (default 5m for clean 24h overview matching TradingView)
  const validTfs: TimeframeKey[] = ['1m', '2m', '5m', '10m', '15m', '1h', '1D', '1W', '1M', '1Y'];
  let savedTf: TimeframeKey = '5m';
  try {
    const raw = localStorage.getItem(STORAGE_KEY_TIMEFRAME) as TimeframeKey | null;
    if (raw && validTfs.includes(raw)) {
      savedTf = raw;
    }
  } catch {
    savedTf = '5m';
  }
  const tfButtons = Array.from(tfGroup.querySelectorAll<HTMLButtonElement>('.tf-btn'));
  const mobTfCards = Array.from(mobTfGrid.querySelectorAll<HTMLButtonElement>('[data-tf]'));
  const applyTf = (tf: TimeframeKey) => {
    for (const btn of tfButtons) {
      btn.classList.toggle('active', btn.dataset.tf === tf);
    }
    for (const card of mobTfCards) {
      card.classList.toggle('active', card.dataset.tf === tf);
    }
    mobileTfLabel.textContent = tf;
    panel.setTimeframe(tf);
    try {
      localStorage.setItem(STORAGE_KEY_TIMEFRAME, tf);
    } catch {
      // ignore
    }
  };
  applyTf(savedTf);
  for (const btn of tfButtons) {
    btn.addEventListener('click', () => {
      const tf = btn.dataset.tf as TimeframeKey | undefined;
      if (tf) applyTf(tf);
    });
  }
  for (const card of mobTfCards) {
    card.addEventListener('click', () => {
      const tf = card.dataset.tf as TimeframeKey | undefined;
      if (tf) applyTf(tf);
      mobileTfSheet.classList.add('hidden');
    });
  }

  // Timezone (default America/New_York ET!)
  try {
    const savedTz = localStorage.getItem(STORAGE_KEY_TZ) as TimezoneId | null;
    if (savedTz === 'America/New_York' || savedTz === 'Asia/Shanghai') {
      currentTz = savedTz;
    }
  } catch {
    currentTz = 'America/New_York';
  }
  const applyTz = (tz: TimezoneId) => {
    currentTz = tz;
    const label = tz === 'America/New_York' ? 'ET (美东)' : 'UTC+8 (北京)';
    tzToggleBtn.textContent = label;
    mobTzVal.textContent = label;
    panel.setTimezone(tz);
    flowPulseController?.setTimeZone(tz);
    try {
      localStorage.setItem(STORAGE_KEY_TZ, tz);
    } catch {
      // ignore
    }
  };
  applyTz(currentTz);
  const toggleTz = () => {
    applyTz(currentTz === 'America/New_York' ? 'Asia/Shanghai' : 'America/New_York');
  };
  tzToggleBtn.addEventListener('click', toggleTz);
  mobTzToggleBtn.addEventListener('click', toggleTz);

  // Responsive Auxiliary Price Axes (auto-hidden on mobile <= 680px to maximize candle width; user-toggleable anytime)
  let auxUserOverride: boolean | null = null;
  let auxOn = window.innerWidth > 680;
  const applyAuxVisible = (visible: boolean) => {
    auxOn = visible;
    toggleAuxBtn.classList.toggle('active', visible);
    mobToggleAux.classList.toggle('active', visible);
    mobAuxVal.textContent = visible ? '开' : '关';
    panel.setAuxAxisVisible(visible);
  };
  applyAuxVisible(auxOn);
  const handleToggleAux = () => {
    auxUserOverride = !auxOn;
    applyAuxVisible(!auxOn);
  };
  toggleAuxBtn.addEventListener('click', handleToggleAux);
  mobToggleAux.addEventListener('click', handleToggleAux);
  window.addEventListener('resize', () => {
    if (auxUserOverride === null) {
      const shouldShow = window.innerWidth > 680;
      if (shouldShow !== auxOn) applyAuxVisible(shouldShow);
    }
  });

  const syncToggleCard = (el: HTMLButtonElement, active: boolean) => {
    el.classList.toggle('active', active);
    const pill = el.querySelector('.tv-sheet-pill');
    if (pill) pill.textContent = active ? '开' : '关';
  };

  const handleToggleSessions = () => {
    sessionsOn = !sessionsOn;
    toggleSessionsBtn.classList.toggle('active', sessionsOn);
    syncToggleCard(mobToggleSessions, sessionsOn);
    panel.setSessionsVisible(sessionsOn);
  };
  toggleSessionsBtn.addEventListener('click', handleToggleSessions);
  mobToggleSessions.addEventListener('click', handleToggleSessions);

  const handleToggleLevels = () => {
    levelsOn = !levelsOn;
    toggleLevelsBtn.classList.toggle('active', levelsOn);
    syncToggleCard(mobToggleLevels, levelsOn);
    renderKeyLevels();
  };
  toggleLevelsBtn.addEventListener('click', handleToggleLevels);
  mobToggleLevels.addEventListener('click', handleToggleLevels);

  const handleToggleVwap = () => {
    vwapOn = !vwapOn;
    toggleVwapBtn.classList.toggle('active', vwapOn);
    syncToggleCard(mobToggleVwap, vwapOn);
    panel.setVwapVisible(vwapOn);
  };
  toggleVwapBtn.addEventListener('click', handleToggleVwap);
  mobToggleVwap.addEventListener('click', handleToggleVwap);

  const handleToggleChartMode = () => {
    chartMode = chartMode === 'candlestick' ? 'area' : 'candlestick';
    const label = chartMode === 'candlestick' ? 'K线' : '面积';
    toggleChartModeBtn.textContent = label;
    mobChartModeVal.textContent = label;
    mobToggleChartMode.classList.toggle('active', chartMode === 'area');
    panel.setChartMode(chartMode);
  };
  toggleChartModeBtn.addEventListener('click', handleToggleChartMode);
  mobToggleChartMode.addEventListener('click', handleToggleChartMode);

  // Session filter: ETH (全时段 24h) vs RTH (仅常规盘 09:30-16:00 ET)
  try {
    const saved = localStorage.getItem(STORAGE_KEY_SESSION_FILTER) as SessionFilterMode | null;
    if (saved === 'eth' || saved === 'rth') sessionFilter = saved;
  } catch {
    sessionFilter = 'eth';
  }
  const applySessionFilter = (mode: SessionFilterMode) => {
    sessionFilter = mode;
    const label = mode === 'rth' ? '常规盘' : '全时段';
    toggleSessionFilterBtn.textContent = label;
    toggleSessionFilterBtn.classList.toggle('active', mode === 'eth');
    toggleSessionFilterBtn.classList.toggle('filtered', mode === 'rth');
    mobSessionFilterVal.textContent = label;
    mobToggleSessionFilter.classList.toggle('active', mode === 'eth');
    mobToggleSessionFilter.classList.toggle('filtered', mode === 'rth');
    panel.setSessionFilter(mode);
    try {
      localStorage.setItem(STORAGE_KEY_SESSION_FILTER, mode);
    } catch {
      // ignore
    }
  };
  applySessionFilter(sessionFilter);
  const handleToggleSessionFilter = () => {
    applySessionFilter(sessionFilter === 'eth' ? 'rth' : 'eth');
  };
  toggleSessionFilterBtn.addEventListener('click', handleToggleSessionFilter);
  mobToggleSessionFilter.addEventListener('click', handleToggleSessionFilter);

  // Data filter: with-synth (含拟合) vs real-only (仅真实)
  try {
    const saved = localStorage.getItem(STORAGE_KEY_DATA_FILTER) as DataFilterMode | null;
    if (saved === 'with-synth' || saved === 'real-only') dataFilter = saved;
  } catch {
    dataFilter = 'with-synth';
  }
  const applyDataFilter = (mode: DataFilterMode) => {
    dataFilter = mode;
    const label = mode === 'real-only' ? '仅真实' : '含拟合';
    toggleDataFilterBtn.textContent = label;
    toggleDataFilterBtn.classList.toggle('active', mode === 'with-synth');
    toggleDataFilterBtn.classList.toggle('filtered', mode === 'real-only');
    mobDataFilterVal.textContent = label;
    mobToggleDataFilter.classList.toggle('active', mode === 'with-synth');
    mobToggleDataFilter.classList.toggle('filtered', mode === 'real-only');
    panel.setDataFilter(mode);
    try {
      localStorage.setItem(STORAGE_KEY_DATA_FILTER, mode);
    } catch {
      // ignore
    }
  };
  applyDataFilter(dataFilter);
  const handleToggleDataFilter = () => {
    const next: DataFilterMode = dataFilter === 'with-synth' ? 'real-only' : 'with-synth';
    applyDataFilter(next);
    if (activeProvider === 'yehangshe' && activeSymbol === 'US..SPX' && next === 'with-synth') {
      void loadYehangsheSnapshot();
    }
    if (panel.isStraddleVisible()) {
      panel.triggerStraddleViewportGapCheck(true, true);
    }
  };
  toggleDataFilterBtn.addEventListener('click', handleToggleDataFilter);
  mobToggleDataFilter.addEventListener('click', handleToggleDataFilter);

  // Popover & Mobile Sheet toggles (mutually exclusive)
  const mobileSheets = [mobileSymSheet, mobileTfSheet, mobileLayersSheet, mobileMoreSheet];
  const allOverlays = [
    levelsPopover,
    storagePopover,
    yehangshePopover,
    heatmapPopover,
    vrvpPopover,
    smcPopover,
    flowPulsePopover,
    stockPopover,
    ...mobileSheets,
  ];

  const closeAllPopovers = () => {
    for (const el of allOverlays) el.classList.add('hidden');
  };

  const syncOverlayChrome = () => {
    const anyOpen = allOverlays.some((el) => !el.classList.contains('hidden'));
    const isMobile = window.innerWidth <= 680;
    tvSheetBackdrop.classList.toggle('hidden', !(anyOpen && isMobile));
    levelsPopoverBtn.classList.toggle('active', !levelsPopover.classList.contains('hidden'));
    storagePopoverBtn.classList.toggle('active', !storagePopover.classList.contains('hidden'));
    heatmapPopoverBtn.classList.toggle('active', !heatmapPopover.classList.contains('hidden'));
    vrvpPopoverBtn.classList.toggle('active', !vrvpPopover.classList.contains('hidden'));
    smcPopoverBtn.classList.toggle('active', !smcPopover.classList.contains('hidden'));
    flowPulsePopoverBtn.classList.toggle('active', !flowPulsePopover.classList.contains('hidden'));
    yehangsheCreditBtn.classList.toggle('active', !yehangshePopover.classList.contains('hidden'));
    mobNavLayers.classList.toggle('active', !mobileLayersSheet.classList.contains('hidden'));
    mobNavLevels.classList.toggle('active', !levelsPopover.classList.contains('hidden'));
    mobNavHeatmap.classList.toggle('active', !heatmapPopover.classList.contains('hidden'));
    mobNavStorage.classList.toggle('active', !storagePopover.classList.contains('hidden'));
    mobNavMore.classList.toggle(
      'active',
      !mobileMoreSheet.classList.contains('hidden') ||
        !yehangshePopover.classList.contains('hidden') ||
        !vrvpPopover.classList.contains('hidden') ||
        !smcPopover.classList.contains('hidden') ||
        !flowPulsePopover.classList.contains('hidden'),
    );
  };

  const overlayObserver = new MutationObserver(syncOverlayChrome);
  for (const el of allOverlays) {
    overlayObserver.observe(el, { attributes: true, attributeFilter: ['class'] });
  }
  window.addEventListener('resize', syncOverlayChrome);

  tvSheetBackdrop.addEventListener('click', closeAllPopovers);
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-close-sheet]')) {
    btn.addEventListener('click', closeAllPopovers);
  }

  const toggleSheet = (sheet: HTMLElement) => {
    const wasHidden = sheet.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) sheet.classList.remove('hidden');
  };

  mobileSymSheetBtn.addEventListener('click', () => toggleSheet(mobileSymSheet));
  mobileTfSheetBtn.addEventListener('click', () => toggleSheet(mobileTfSheet));
  mobNavLayers.addEventListener('click', () => toggleSheet(mobileLayersSheet));
  mobNavMore.addEventListener('click', () => {
    mobYhsKeysVal.textContent = yehangsheCreditBtn.textContent || 'YHS Keys';
    mobWsVal.textContent = oauthFastBtn.textContent || '连接 WS';
    toggleSheet(mobileMoreSheet);
  });

  mobToggleHeatmap.addEventListener('click', () => toggleHeatmapBtn.click());
  mobToggleStraddle.addEventListener('click', () => toggleStraddleBtn.click());
  mobToggleStraddleAutofill.addEventListener('click', () => toggleStraddleAutofillBtn.click());
  mobToggleVrvp.addEventListener('click', () => toggleVrvpBtn.click());
  mobToggleSmc.addEventListener('click', () => toggleSmcBtn.click());
  mobToggleFlowPulse.addEventListener('click', () => toggleFlowPulseBtn.click());
  mobVrvpSettingsBtn.addEventListener('click', () => {
    closeAllPopovers();
    vrvpPopover.classList.remove('hidden');
  });
  mobSmcSettingsBtn.addEventListener('click', () => {
    closeAllPopovers();
    smcPopover.classList.remove('hidden');
  });
  mobFlowPulseSettingsBtn.addEventListener('click', () => {
    closeAllPopovers();
    flowPulsePopover.classList.remove('hidden');
  });
  mobYhsKeysBtn.addEventListener('click', () => {
    closeAllPopovers();
    yehangshePopover.classList.remove('hidden');
  });
  mobWsBtn.addEventListener('click', () => {
    closeAllPopovers();
    oauthFastBtn.click();
  });
  mobRefreshBtn.addEventListener('click', () => {
    closeAllPopovers();
    refreshBtn.click();
  });

  const toggleLevelsPopover = () => {
    const wasHidden = levelsPopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) levelsPopover.classList.remove('hidden');
  };
  levelsPopoverBtn.addEventListener('click', toggleLevelsPopover);
  mobNavLevels.addEventListener('click', toggleLevelsPopover);
  levelsPopoverClose.addEventListener('click', () => {
    levelsPopover.classList.add('hidden');
  });

  const toggleStoragePopover = () => {
    const wasHidden = storagePopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) {
      storagePopover.classList.remove('hidden');
      void fetchStorageStats();
    }
  };
  storagePopoverBtn.addEventListener('click', toggleStoragePopover);
  mobNavStorage.addEventListener('click', toggleStoragePopover);
  storagePopoverClose.addEventListener('click', () => {
    storagePopover.classList.add('hidden');
  });

  const toggleHeatmapPopover = () => {
    const wasHidden = heatmapPopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) {
      heatmapPopover.classList.remove('hidden');
      void fetchHeatmapStatsFn?.();
    }
  };
  heatmapPopoverBtn.addEventListener('click', toggleHeatmapPopover);
  mobNavHeatmap.addEventListener('click', toggleHeatmapPopover);
  heatmapPopoverClose.addEventListener('click', () => {
    heatmapPopover.classList.add('hidden');
  });
  vrvpPopoverBtn.addEventListener('click', () => {
    const wasHidden = vrvpPopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) vrvpPopover.classList.remove('hidden');
  });
  smcPopoverBtn.addEventListener('click', () => {
    const wasHidden = smcPopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) smcPopover.classList.remove('hidden');
  });
  flowPulsePopoverBtn.addEventListener('click', () => {
    const wasHidden = flowPulsePopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) flowPulsePopover.classList.remove('hidden');
  });
  stockPickerBtn.addEventListener('click', () => {
    const wasHidden = stockPopover.classList.contains('hidden');
    closeAllPopovers();
    if (wasHidden) {
      const rect = stockPickerBtn.getBoundingClientRect();
      const leftPx = Math.max(8, Math.min(window.innerWidth - 272, Math.round(rect.left)));
      stockPopover.style.left = `${leftPx}px`;
      stockPopover.classList.remove('hidden');
      stockInput.focus();
    }
  });
  stockPopoverClose.addEventListener('click', () => {
    stockPopover.classList.add('hidden');
  });
  document.addEventListener('pointerdown', (ev) => {
    if (stockPopover.classList.contains('hidden')) return;
    const t = ev.target as HTMLElement | null;
    if (t && (stockPopover.contains(t) || stockPickerBtn.contains(t))) return;
    stockPopover.classList.add('hidden');
  });
  hmOpenKeysBtn.addEventListener('click', () => {
    closeAllPopovers();
    yehangshePopover.classList.remove('hidden');
    yehangsheHmKeyInput.focus();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeAllPopovers();
    }
  });
}

function initKeyLevels(): void {
  void fetchLevelsFromBackend();

  levelsMultiTextCheckbox.addEventListener('change', () => {
    renderKeyLevels();
  });

  levelsApplyBtn.addEventListener('click', () => void saveLevelsToBackend('replace'));
  levelsMergeBtn.addEventListener('click', () => void saveLevelsToBackend('merge'));

  let inputDebounce: number | null = null;
  levelsInput.addEventListener('input', () => {
    if (inputDebounce !== null) window.clearTimeout(inputDebounce);
    inputDebounce = window.setTimeout(() => {
      levelsByDate = indexLevelsByDate(parseKeyLevelsInput(levelsInput.value));
      levelsDbStatusNote = '未保存草稿';
      renderKeyLevels();
    }, 300);
  });

  levelsClearBtn.addEventListener('click', async () => {
    if (!window.confirm('确定清空后端数据库中的 US..SPX Key Levels 吗？')) return;
    levelsInput.value = '';
    await saveLevelsToBackend('replace');
  });
}

function renderStorageStats(stats: StorageStatsResponse): void {
  const total1m = stats.instruments.reduce((acc, i) => acc + i.bar1mCount, 0);
  const total1d = stats.instruments.reduce((acc, i) => acc + i.bar1dCount, 0);
  storageDbInfoEl.textContent = `${fmtBytes(stats.dbSizeBytes)} · 1m ${total1m.toLocaleString()} · 1d ${total1d}`;

  if (stats.backfillProgress) {
    storageProgressEl.textContent = stats.backfillProgress;
    storageProgressEl.classList.remove('hidden');
  } else {
    storageProgressEl.classList.add('hidden');
  }

  backfillStartBtn.disabled = stats.backfillRunning;
  backfillStartBtn.textContent = stats.backfillRunning ? '回填中...' : '回填历史';

  storageTbody.innerHTML = stats.instruments
    .map((inst) => {
      const range =
        inst.earliest1mSec && inst.latest1mSec
          ? `${fmtShortEt(inst.earliest1mSec)} ~ ${fmtShortEt(inst.latest1mSec)}`
          : '暂无数据';
      return `
        <tr>
          <td><strong>${inst.symbol}</strong></td>
          <td>${inst.name}</td>
          <td>${inst.bar1mCount.toLocaleString()}</td>
          <td>${inst.bar1dCount.toLocaleString()}</td>
          <td>${range}</td>
          <td><button type="button" class="mini-btn" data-backfill-sym="${inst.symbol}" ${stats.backfillRunning ? 'disabled' : ''}>回填</button></td>
        </tr>
      `;
    })
    .join('');
}

async function fetchStorageStats(): Promise<void> {
  try {
    const res = await fetch('/api/storage/stats');
    if (res.ok) {
      renderStorageStats((await res.json()) as StorageStatsResponse);
    }
  } catch (err) {
    console.warn('[storage:stats]', err);
  }
}

async function triggerBackfill(symbols: string[], days: number): Promise<void> {
  if (activeProvider === 'yehangshe' && !hasEffectiveYhsKey('market')) {
    storagePopover.classList.add('hidden');
    yehangshePopover.classList.remove('hidden');
    yehangsheKeyInput.focus();
    return;
  }
  backfillStartBtn.disabled = true;
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const targetSymbols =
      activeProvider === 'yehangshe'
        ? symbols.filter((s) => isYehangsheChartSymbol(s))
        : symbols;
    const res = await fetch('/api/storage/backfill', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: activeProvider,
        symbols: targetSymbols.length > 0 ? targetSymbols : ['US..SPX', 'US.SPY', 'US.QQQ'],
        days,
        includeDaily: true,
      }),
    });
    const data = (await res.json()) as { stats?: StorageStatsResponse; error?: string };
    if (data.stats) renderStorageStats(data.stats);
    else if (!res.ok) window.alert(data.error ?? '回填启动失败');
  } finally {
    await fetchStorageStats();
    if (activeProvider === 'yehangshe' && hasEffectiveYhsKey('market')) {
      void fetchYehangsheQuota(true);
    }
  }
}

function initStoragePanel(): void {
  storageRefreshBtn.addEventListener('click', () => void fetchStorageStats());

  backfillStartBtn.addEventListener('click', () => {
    const group = backfillGroupSelect.value;
    const days = Number(backfillDaysSelect.value) || 7;
    const symbols =
      group === 'spx'
        ? ['US..SPX', 'US.ESmain', 'US.SPY']
        : group === 'ndx'
          ? ['US..NDX', 'US.NQmain', 'US.QQQ']
          : ['US..SPX', 'US.ESmain', 'US.SPY', 'US..NDX', 'US.NQmain', 'US.QQQ'];
    void triggerBackfill(symbols, days);
  });

  storageTbody.addEventListener('click', (ev) => {
    const sym = (ev.target as HTMLElement | null)?.getAttribute('data-backfill-sym');
    if (!sym) return;
    void triggerBackfill([sym], Number(backfillDaysSelect.value) || 7);
  });

  void fetchStorageStats();
}

function stopFutuStreamAndWs(): void {
  cancelMinuteCloseBackfill();
  streamConnectSeq += 1;
  if (activeStream) {
    activeStream.close();
    activeStream = null;
  }
  if (workerPollTimer !== null) {
    window.clearTimeout(workerPollTimer);
    workerPollTimer = null;
  }
  futuBrowserWsClient.stop('已切换数据源');
}

function renderTransportStatus(transport: TransportStatus, tradingDate: string): void {
  const effectiveAuthorized = transport.oauthAuthorized || Boolean(accountProfile?.hasFutuOAuth);
  const effectiveWsState: WsConnectionState = isWorkerRuntime
    ? effectiveAuthorized
      ? futuBrowserWsState
      : 'disconnected'
    : transport.wsState;
  latestTransport = {
    ...transport,
    oauthAuthorized: effectiveAuthorized,
    wsState: effectiveWsState,
  };
  liveTradingDate = tradingDate;

  if (effectiveAuthorized) {
    oauthFastBtn.classList.add('active');
    const hasTicks = isWorkerRuntime ? futuBrowserWsClient.getTickCount() > 0 : true;
    const wsTxt =
      effectiveWsState === 'connected'
        ? hasTicks
          ? 'WS 实时'
          : 'WS 已连(待推)'
        : effectiveWsState === 'connecting' || effectiveWsState === 'authenticating'
          ? 'WS 连接中'
          : effectiveWsState === 'error'
            ? futuBrowserWsDetail || 'WS 异常'
            : isWorkerRuntime
              ? '云端 REST'
              : `云端(${effectiveWsState})`;
    oauthFastBtn.textContent = wsTxt;
    oauthFastBtn.title = `纯云端只读 (${transport.oauthScope})${futuBrowserWsDetail ? ` · ${futuBrowserWsDetail}` : ''}；点击断开`;
    if (effectiveWsState === 'connected') {
      connDot.className = 'dot live';
    } else if (effectiveWsState === 'connecting' || effectiveWsState === 'authenticating') {
      connDot.className = 'dot';
    } else {
      connDot.className = 'dot offline';
    }
  } else {
    connDot.className = 'dot';
    oauthFastBtn.classList.remove('active');
    oauthFastBtn.textContent = '授权云端 WS';
    oauthFastBtn.title = '授权富途纯只读 quote:read 以启用云端 WebSocket 实时推流';
  }
  mobWsVal.textContent = oauthFastBtn.textContent || '连接 WS';
}

function scheduleWorkerSnapshotPoll(
  seq: number,
  streamSymbol: ChartSymbol,
  retryDelayMs?: number,
): void {
  if (workerPollTimer !== null) {
    window.clearTimeout(workerPollTimer);
    workerPollTimer = null;
  }
  const delayMs =
    retryDelayMs ??
    (isStockSymbol(streamSymbol)
      ? STOCK_POLL_MS
      : futuBrowserWsState === 'connected'
      ? 30_000
      : hasEffectiveFutuOAuth()
        ? 15_000
        : 30_000);
  workerPollTimer = window.setTimeout(() => {
    workerPollTimer = null;
    if (seq !== streamConnectSeq || activeProvider !== 'futu' || activeSymbol !== streamSymbol) {
      return;
    }
    void fetchFutuWorkerSnapshot(seq, streamSymbol, false, true);
  }, delayMs);
}

async function fetchFutuWorkerSnapshot(
  seq: number,
  streamSymbol: ChartSymbol,
  repairVol = false,
  incremental = false,
): Promise<boolean> {
  const requestStartedAtMs = Date.now();
  try {
    const qsParts: string[] = [];
    if (repairVol) qsParts.push('repairVol=1');
    if (incremental && !repairVol) {
      const latestSec = panel.getLatest1mBarTime();
      if (latestSec !== null) {
        qsParts.push(`since=${Math.max(0, latestSec - 600)}`);
      }
    }
    const qs = qsParts.length > 0 ? `&${qsParts.join('&')}` : '';
    const res = await fetch(
      `/api/snapshot?symbol=${encodeURIComponent(streamSymbol)}&provider=futu${qs}`,
    );
    if (seq !== streamConnectSeq || activeProvider !== 'futu') return false;
    if (res.headers.get('X-Dashboard-Runtime') === 'worker') {
      isWorkerRuntime = true;
      if (!isDoCollectorRuntime) {
        collectorWsClient?.start();
      }
    }
    if (!res.ok) {
      connDot.className = 'dot offline';
      if (isWorkerRuntime || isStockSymbol(streamSymbol)) scheduleWorkerSnapshotPoll(seq, streamSymbol, 5000);
      return false;
    }
    const snap = (await res.json()) as DashboardSnapshot;
    if (seq !== streamConnectSeq || activeProvider !== 'futu') return false;
    futuBrowserWsClient.setMarketPhase(snap.live.marketPhase);
    renderTransportStatus(snap.transport, snap.live.liveTradingDate);
    panel.applySnapshot(snap);
    if (!incremental) {
      scheduleMinuteCloseBackfill('futu', streamSymbol, snap, requestStartedAtMs);
    }

    if (isWorkerRuntime) {
      if (snap.transport.oauthAuthorized || accountProfile?.hasFutuOAuth) {
        futuBrowserWsClient.start();
      } else {
        futuBrowserWsClient.stop('未授权');
      }
      scheduleWorkerSnapshotPoll(seq, streamSymbol);
    } else if (isStockSymbol(streamSymbol)) {
      // Single stocks have no SSE/WS channel: plain polling (visible state shown via the dot).
      connDot.className = 'dot live';
      scheduleWorkerSnapshotPoll(seq, streamSymbol);
    }
    return true;
  } catch {
    if (seq !== streamConnectSeq || activeProvider !== 'futu') return false;
    connDot.className = 'dot offline';
    if (isWorkerRuntime || isStockSymbol(streamSymbol)) scheduleWorkerSnapshotPoll(seq, streamSymbol, 5000);
    return false;
  }
}

function connectStream(repairVol = false): void {
  streamConnectSeq += 1;
  const seq = streamConnectSeq;
  if (activeStream) {
    activeStream.close();
    activeStream = null;
  }
  if (workerPollTimer !== null) {
    window.clearTimeout(workerPollTimer);
    workerPollTimer = null;
  }
  const streamSymbol = activeSymbol;

  void (async () => {
    const ok = await fetchFutuWorkerSnapshot(seq, streamSymbol, repairVol, false);
    if (seq !== streamConnectSeq || activeProvider !== 'futu') return;
    // On Cloudflare Worker, authenticated cookie polling + backend-authenticated `/api/futu/ws` proxy replaces SSE.
    if (isWorkerRuntime || isStockSymbol(streamSymbol)) return;
    if (!ok) {
      workerPollTimer = window.setTimeout(() => {
        workerPollTimer = null;
        if (seq === streamConnectSeq && activeProvider === 'futu') {
          connectStream(repairVol);
        }
      }, 4000);
      return;
    }

    const es = new EventSource(`/api/stream?symbol=${encodeURIComponent(streamSymbol)}`);
    activeStream = es;

    es.onopen = () => {
      if (activeStream !== es) return;
      connDot.className = 'dot live';
    };

    es.addEventListener('snapshot', (ev: MessageEvent<string>) => {
      if (activeStream !== es) return;
      const snap = JSON.parse(ev.data) as DashboardSnapshot;
      connDot.className = 'dot live';
      renderTransportStatus(snap.transport, snap.live.liveTradingDate);
      panel.applySnapshot(snap);
    });

    es.addEventListener('tick', (ev: MessageEvent<string>) => {
      if (activeStream !== es) return;
      const tick = JSON.parse(ev.data) as TickEvent;
      connDot.className = 'dot live';
      renderTransportStatus(tick.transport, tick.live.liveTradingDate);
      panel.applyTick(tick);
    });

    es.addEventListener('storage', (ev: MessageEvent<string>) => {
      if (activeStream !== es) return;
      renderStorageStats(JSON.parse(ev.data) as StorageStatsResponse);
    });

    es.addEventListener('levels', (ev: MessageEvent<string>) => {
      if (activeStream !== es) return;
      applyLevelsFromApiResponse(JSON.parse(ev.data) as LevelsApiResponse, '后端同步');
    });

    es.onerror = () => {
      if (activeStream !== es) return;
      connDot.className = 'dot offline';
    };
  })();
}

refreshBtn.addEventListener('click', async () => {
  if (activeProvider === 'yehangshe' && !hasEffectiveYhsKey('market')) {
    levelsPopover.classList.add('hidden');
    storagePopover.classList.add('hidden');
    heatmapPopover.classList.add('hidden');
    yehangshePopover.classList.remove('hidden');
    yehangsheKeyInput.focus();
    return;
  }
  refreshBtn.disabled = true;
  const refreshSymbol = activeSymbol;
  const refreshProvider = activeProvider;
  const requestStartedAtMs = Date.now();
  try {
    const res = await fetch(
      `/api/refresh?symbol=${encodeURIComponent(refreshSymbol)}&provider=${encodeURIComponent(refreshProvider)}`,
      { method: 'POST' },
    );
    if (res.ok) {
      const snap = (await res.json()) as DashboardSnapshot;
      if (activeProvider !== refreshProvider || activeSymbol !== refreshSymbol) return;
      if (refreshProvider === 'futu') {
        futuBrowserWsClient.setMarketPhase(snap.live.marketPhase);
        renderTransportStatus(snap.transport, snap.live.liveTradingDate);
      } else {
        liveTradingDate = snap.live.liveTradingDate;
        if (snap.yehangsheQuota) renderYehangsheQuota(snap.yehangsheQuota);
      }
      panel.applySnapshot(snap);
      scheduleMinuteCloseBackfill(refreshProvider, refreshSymbol, snap, requestStartedAtMs);
      void fetchStorageStats();
    } else if (refreshProvider === 'yehangshe') {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      window.alert(`夜航社刷新失败: ${err.error ?? `HTTP ${res.status}`}`);
    }
  } finally {
    refreshBtn.disabled = false;
  }
});

async function refreshAccountProfileFromServer(): Promise<void> {
  try {
    const res = await fetch('/api/account/me');
    if (!res.ok) return;
    const me = (await res.json()) as AccountProfileResponse;
    if (!me.ok) return;
    accountProfile = me;
    accountUsernameBadge.textContent = me.username;
    hmPoller.configure({
      serverManaged: isDoCollectorRuntime,
      hasServerKey: hasEffectiveYhsKey('heatmap'),
    });
    renderYehangsheConnectionStatus();
    syncTopCreditBtn();
  } catch {
    // ignore transient error
  }
}

oauthFastBtn.addEventListener('click', async () => {
  if (activeProvider === 'yehangshe') {
    levelsPopover.classList.add('hidden');
    storagePopover.classList.add('hidden');
    heatmapPopover.classList.add('hidden');
    yehangshePopover.classList.toggle('hidden');
    return;
  }
  if (hasEffectiveFutuOAuth()) {
    if (!window.confirm('确定断开富途云端只读 OAuth 授权吗？')) return;
    futuBrowserWsClient.stop('已断开授权');
    const logoutRes = await fetch('/api/oauth/logout', { method: 'POST' });
    const logoutJson = (await logoutRes.json().catch(() => null)) as {
      transport?: TransportStatus;
    } | null;
    if (accountProfile) {
      accountProfile = {
        ...accountProfile,
        hasFutuOAuth: false,
        futuExpiresAtMs: null,
        futuScope: null,
      };
    }
    const nextTransport: TransportStatus = logoutJson?.transport ?? {
      ...(latestTransport ?? {
        mode: 'unauthorized' as const,
        oauthAuthorized: false,
        oauthScope: '',
        oauthExpiresAtMs: null,
        wsState: 'disconnected' as const,
        wsSubscribed: [],
        wsLastPushMs: null,
        wsError: null,
      }),
      mode: 'unauthorized',
      oauthAuthorized: false,
      wsState: 'disconnected',
    };
    renderTransportStatus(nextTransport, liveTradingDate);
    syncAuxiliaryFutuSpxWs();
    return;
  }
  oauthFastBtn.disabled = true;
  try {
    const res = await fetch('/api/oauth/start', { method: 'POST' });
    const data = (await res.json()) as {
      ok: boolean;
      authUrl?: string;
      error?: string;
    };
    if (data.ok && data.authUrl) {
      const popup = window.open(data.authUrl, '_blank');
      if (!popup) {
        window.location.href = data.authUrl;
      }
    } else {
      window.alert(`发起授权失败: ${data.error ?? '未知错误'}`);
    }
  } finally {
    oauthFastBtn.disabled = false;
  }
});

let oauthSyncInFlight = false;
async function completeFutuOAuthSync(): Promise<void> {
  if (oauthSyncInFlight) return;
  straddleBgRecordDisabledForSession = false;
  oauthSyncInFlight = true;
  try {
    await refreshAccountProfileFromServer();
    if (!hasEffectiveFutuOAuth()) return;
    if (isWorkerRuntime && activeProvider === 'futu') {
      futuBrowserWsClient.setMode('full');
      futuBrowserWsClient.start();
    } else {
      syncAuxiliaryFutuSpxWs();
    }
    const refreshRes = await fetch(
      `/api/refresh?symbol=${encodeURIComponent(activeSymbol)}&provider=futu&auto=1`,
      { method: 'POST' },
    );
    if (refreshRes.ok) {
      const snap = (await refreshRes.json()) as DashboardSnapshot;
      if (activeProvider === 'futu') {
        futuBrowserWsClient.setMarketPhase(snap.live.marketPhase);
        renderTransportStatus(snap.transport, snap.live.liveTradingDate);
        panel.applySnapshot(snap);
      }
      void fetchStorageStats();
    }
    attemptedAutoStraddleKeys.clear();
    panel.triggerStraddleViewportGapCheck(true);
  } finally {
    oauthSyncInFlight = false;
  }
}

window.addEventListener('message', async (ev) => {
  if (ev.origin !== window.location.origin) return;
  const payload = ev.data as
    | { type?: string; code?: string; state?: string }
    | string
    | null;
  if (payload === 'futu-oauth-ok' || (payload && typeof payload === 'object' && payload.type === 'futu-oauth-done')) {
    await completeFutuOAuthSync();
    return;
  }
  if (
    payload &&
    typeof payload === 'object' &&
    payload.type === 'futu-oauth-code' &&
    payload.code &&
    payload.state
  ) {
    try {
      const res = await fetch('/api/oauth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: payload.code, state: payload.state }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      await completeFutuOAuthSync();
    } catch (err) {
      window.alert(`富途授权失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

function initHeatmapControls(): void {
  try {
    const rawOpts = localStorage.getItem(STORAGE_KEY_HEATMAP_OPTS);
    if (rawOpts) {
      const p = JSON.parse(rawOpts) as Partial<HeatmapOverlayOptions>;
      if (typeof p.enabled === 'boolean') heatmapOpts.enabled = p.enabled;
      if (p.dte === '0' || p.dte === '1' || p.dte === '2' || p.dte === '012' || p.dte === 'all') {
        heatmapOpts.dte = p.dte;
      }
      if (p.sign === 'all' || p.sign === 'pos' || p.sign === 'neg') heatmapOpts.sign = p.sign;
      if (p.topPerSide === 5 || p.topPerSide === 10 || p.topPerSide === 20) {
        heatmapOpts.topPerSide = p.topPerSide;
      }
      if (typeof p.opacity === 'number' && p.opacity >= 0.1 && p.opacity <= 1) {
        heatmapOpts.opacity = p.opacity;
      }
    }
    const rawPoll = localStorage.getItem(STORAGE_KEY_HEATMAP_POLL);
    if (rawPoll) {
      const p = JSON.parse(rawPoll) as Partial<HeatmapPollSelection>;
      heatmapPollSel = {
        followCurrent: Boolean(p.followCurrent),
        spx: Boolean(p.spx),
        spy: Boolean(p.spy),
        qqq: Boolean(p.qqq),
      };
    }
  } catch {
    // keep defaults
  }

  if (isStockSymbol(activeSymbol)) {
    stockExtrasSaved = {
      heatmap: heatmapOpts.enabled,
      heatmapDte: heatmapOpts.dte,
      straddle: stockExtrasSaved?.straddle ?? false,
    };
    heatmapOpts.enabled = false;
    heatmapOpts.dte = 'all';
  }

  const syncHeatmapOverlayUi = () => {
    toggleHeatmapBtn.classList.toggle('active', heatmapOpts.enabled);
    mobToggleHeatmap.classList.toggle('active', heatmapOpts.enabled);
    const hmPill = mobToggleHeatmap.querySelector('.tv-sheet-pill');
    if (hmPill) hmPill.textContent = heatmapOpts.enabled ? '开' : '关';
    mobNavHeatmap.classList.toggle('has-dot', heatmapOpts.enabled);
    hmOverlayEnable.checked = heatmapOpts.enabled;
    for (const btn of hmDteGroup.querySelectorAll<HTMLButtonElement>('.hm-seg-btn')) {
      btn.classList.toggle('active', btn.dataset.dte === heatmapOpts.dte);
    }
    for (const btn of hmSignGroup.querySelectorAll<HTMLButtonElement>('.hm-seg-btn')) {
      btn.classList.toggle('active', btn.dataset.sign === heatmapOpts.sign);
    }
    for (const btn of hmTopGroup.querySelectorAll<HTMLButtonElement>('.hm-seg-btn')) {
      btn.classList.toggle('active', Number(btn.dataset.top) === heatmapOpts.topPerSide);
    }
    hmOpacitySlider.value = String(Math.round(heatmapOpts.opacity * 100));
    hmOpacityVal.textContent = `${Math.round(heatmapOpts.opacity * 100)}%`;
    panel.setHeatmapConfig(heatmapOpts);
    const onStock = isStockSymbol(activeSymbol);
    hmPoller.configure({ stockLoad: onStock && heatmapOpts.enabled });
    try {
      // While a stock is shown, its transient on/off must not overwrite the saved index preference.
      const persistedEnabled = onStock ? (stockExtrasSaved?.heatmap ?? false) : heatmapOpts.enabled;
      const persistedDte = onStock ? (stockExtrasSaved?.heatmapDte ?? '0') : heatmapOpts.dte;
      localStorage.setItem(
        STORAGE_KEY_HEATMAP_OPTS,
        JSON.stringify({ ...heatmapOpts, enabled: persistedEnabled, dte: persistedDte }),
      );
    } catch {
      // ignore
    }
  };

  heatmapUiSyncHook = syncHeatmapOverlayUi;
  syncHeatmapOverlayUi();

  toggleHeatmapBtn.addEventListener('click', () => {
    heatmapOpts.enabled = !heatmapOpts.enabled;
    syncHeatmapOverlayUi();
  });
  hmOverlayEnable.addEventListener('change', () => {
    heatmapOpts.enabled = hmOverlayEnable.checked;
    syncHeatmapOverlayUi();
  });
  hmDteGroup.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('.hm-seg-btn');
    const next = btn?.dataset.dte as HeatmapDteFilter | undefined;
    if (next && next !== heatmapOpts.dte) {
      heatmapOpts.dte = next;
      syncHeatmapOverlayUi();
    }
  });
  hmSignGroup.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('.hm-seg-btn');
    const next = btn?.dataset.sign as HeatmapOverlayOptions['sign'] | undefined;
    if (next && next !== heatmapOpts.sign) {
      heatmapOpts.sign = next;
      syncHeatmapOverlayUi();
    }
  });
  hmTopGroup.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('.hm-seg-btn');
    const next = Number(btn?.dataset.top);
    if ((next === 5 || next === 10 || next === 20) && next !== heatmapOpts.topPerSide) {
      heatmapOpts.topPerSide = next;
      syncHeatmapOverlayUi();
    }
  });
  hmOpacitySlider.addEventListener('input', () => {
    heatmapOpts.opacity = Math.max(0.1, Math.min(1, Number(hmOpacitySlider.value) / 100));
    syncHeatmapOverlayUi();
  });

  // Live 5m REST Poller checkboxes
  hmPollCurrent.checked = heatmapPollSel.followCurrent;
  hmPollSpx.checked = heatmapPollSel.spx;
  hmPollSpy.checked = heatmapPollSel.spy;
  hmPollQqq.checked = heatmapPollSel.qqq;

  const applyPollSel = () => {
    heatmapPollSel = {
      followCurrent: hmPollCurrent.checked,
      spx: hmPollSpx.checked,
      spy: hmPollSpy.checked,
      qqq: hmPollQqq.checked,
    };
    try {
      localStorage.setItem(STORAGE_KEY_HEATMAP_POLL, JSON.stringify(heatmapPollSel));
    } catch {
      // ignore
    }
    hmPoller.configure({
      selection: heatmapPollSel,
      activeSymbol,
    });
    panel.triggerHeatmapViewportGapCheck(true);
  };
  for (const el of [hmPollCurrent, hmPollSpx, hmPollSpy, hmPollQqq]) {
    el.addEventListener('change', applyPollSel);
  }
  hmPoller.configure({
    selection: heatmapPollSel,
    activeSymbol,
  });

  hmFetchOpeningGexBtn.addEventListener('click', async () => {
    if (!hasEffectiveYhsKey('heatmap')) {
      heatmapPopover.classList.add('hidden');
      yehangshePopover.classList.remove('hidden');
      yehangsheHmKeyInput.focus();
      return;
    }
    const ticker = symbolToHeatmapTicker(activeSymbol) ?? 'SPX';
    const sessionDate = panel.getActiveReferenceDate() ?? etToday;
    hmFetchOpeningGexBtn.disabled = true;
    const origText = hmFetchOpeningGexBtn.textContent;
    hmFetchOpeningGexBtn.textContent = '拉取中...';
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const res = await fetch('/api/heatmap/opening-gex/fetch', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ticker, sessionDate, slot: 'open' }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<OpeningDealerGexFetchResponse> & {
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        hmPollStatusLine.textContent = `1m Dealer GEX 拉取失败: ${data.error ?? `HTTP ${res.status}`}`;
        return;
      }
      if (data.record) {
        panel.ingestOpeningDealerGex(data.record);
      }
      const totalCredits = data.creditsUsed ?? 0;

      if (data.record && data.record.totalGexUsd !== null) {
        const gexM = (data.record.totalGexUsd / 1e6).toFixed(2);
        const tag = data.record.regime === 'POS_GAMMA' ? '+Gamma日' : data.record.regime === 'NEG_GAMMA' ? '-Gamma日' : '中性';
        hmPollStatusLine.textContent = `${ticker} ${sessionDate} ${data.record.snapshotTimeEt ?? '09:31'} ET: ${tag} (${Number(gexM) >= 0 ? '+' : ''}${gexM}M) · ${data.status === 'already-have' ? '已缓存 0u' : `消耗 ${totalCredits}u`}`;
      } else {
        hmPollStatusLine.textContent = `${ticker} ${sessionDate} 1m Dealer GEX: ${data.message ?? data.status ?? '暂无数据'}`;
      }
      if (totalCredits > 0) {
        void fetchHeatmapKeyQuota(true);
      }
    } catch (err) {
      hmPollStatusLine.textContent = `1m Dealer GEX 异常: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      hmFetchOpeningGexBtn.disabled = false;
      hmFetchOpeningGexBtn.textContent = origText;
    }
  });

  hmPollNowBtn.addEventListener('click', () => {
    if (!hasEffectiveYhsKey('heatmap')) {
      heatmapPopover.classList.add('hidden');
      yehangshePopover.classList.remove('hidden');
      yehangsheHmKeyInput.focus();
      return;
    }
    if (isDoCollectorRuntime) {
      void fetch('/api/collector/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'flush' }),
      }).then(() => panel.invalidateHeatmapCache());
      return;
    }
    attemptedAutoHeatmapKeys.clear();
    hmPoller.triggerImmediatePoll();
    panel.triggerHeatmapViewportGapCheck(true);
  });

  // Heatmap DB stats + Manual range backfill
  const etToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  hmBfStart.min = '2026-08-31';
  hmBfEnd.min = '2026-08-31';
  hmBfEnd.max = etToday;
  hmBfStart.value = etToday;
  hmBfEnd.value = etToday;

  const getBackfillTickers = (): HeatmapTicker[] => {
    const out: HeatmapTicker[] = [];
    if (hmBfSpx.checked) out.push('SPX');
    if (hmBfSpy.checked) out.push('SPY');
    if (hmBfQqq.checked) out.push('QQQ');
    return out.length > 0 ? out : ['SPX'];
  };

  let heatmapStatsInFlight = false;
  let heatmapEstInFlight = false;
  let clientBackfillAbort: AbortController | null = null;
  let clientBackfillProgress: string | null = null;

  const refreshBackfillEstimate = async () => {
    const start = hmBfStart.value;
    const end = hmBfEnd.value;
    if (!start || !end || start > end) {
      hmBfEstPill.textContent = '日期无效';
      return;
    }
    if (heatmapEstInFlight) return;
    heatmapEstInFlight = true;
    try {
      const res = await fetch('/api/heatmap/backfill/estimate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tickers: getBackfillTickers(),
          startDate: start,
          endDate: end,
          dteMode: hmBfDte.value === '0dte' ? '0dte' : 'nearest3',
        }),
      });
      if (!res.ok) return;
      const est = (await res.json()) as HeatmapBackfillEstimateResponse;
      hmBfEstPill.textContent =
        est.estimatedCredits === 0
          ? `已完整覆盖 (跳过 ${est.skipExistingCount} 天 · 0 credits)`
          : `跳过 ${est.skipExistingCount} 天 · 约 ${est.totalPagesEstimate} 页 · 预计 ${est.estimatedCredits.toLocaleString()} credits`;
      hmBfEstPill.classList.toggle('warn', est.estimatedCredits > 0);
    } catch {
      hmBfEstPill.textContent = '预估失败';
    } finally {
      heatmapEstInFlight = false;
    }
  };

  for (const el of [hmBfSpx, hmBfSpy, hmBfQqq, hmBfStart, hmBfEnd, hmBfDte]) {
    el.addEventListener('change', () => void refreshBackfillEstimate());
  }

  const fetchHeatmapStats = async () => {
    if (heatmapStatsInFlight) return;
    heatmapStatsInFlight = true;
    try {
      const res = await fetch('/api/heatmap/stats');
      if (!res.ok) return;
      const stats = (await res.json()) as HeatmapStatsResponse;
      const total5m = stats.tickers.reduce((a, t) => a + t.bucket5mCount, 0);
      const total1m = stats.tickers.reduce((a, t) => a + t.bucket1mCount, 0);
      hmDbInfoEl.textContent = `${fmtBytes(stats.dbSizeBytes)} · 5m ${total5m.toLocaleString()} · 1m ${total1m.toLocaleString()}`;
      hmDbTbody.innerHTML = stats.tickers
        .map(
          (t) =>
            `<tr><td><strong>${t.ticker}</strong></td><td>${t.bucket5mCount.toLocaleString()} (${t.dateCount5m}天)</td><td>${t.bucket1mCount.toLocaleString()} (${t.dateCount1m}天)</td><td>${t.minDate && t.maxDate ? `${t.minDate} ~ ${t.maxDate}` : '暂无'}</td></tr>`,
        )
        .join('');

      if (!clientBackfillRunning) {
        const displayProgress = clientBackfillProgress ?? stats.backfillProgress;
        if (displayProgress) {
          hmBfProgress.textContent = displayProgress;
          hmBfProgress.classList.remove('hidden');
        } else {
          hmBfProgress.classList.add('hidden');
        }
        hmBfStartBtn.disabled = stats.backfillRunning;
        hmBfStartBtn.textContent = stats.backfillRunning ? '补录中...' : '确认补录 (扣Credit)';

        if (stats.backfillRunning && heatmapBackfillTimer === null) {
          heatmapBackfillTimer = window.setInterval(() => void fetchHeatmapStats(), 2500);
        } else if (!stats.backfillRunning && heatmapBackfillTimer !== null) {
          window.clearInterval(heatmapBackfillTimer);
          heatmapBackfillTimer = null;
          panel.invalidateHeatmapCache();
          void refreshBackfillEstimate();
          if (hasEffectiveYhsKey('heatmap')) void fetchHeatmapKeyQuota(true);
        }
      }
    } catch (err) {
      console.warn('[heatmap:stats]', err);
    } finally {
      heatmapStatsInFlight = false;
    }
  };
  fetchHeatmapStatsFn = async () => {
    await fetchHeatmapStats();
    await refreshBackfillEstimate();
  };

  hmStatsRefreshBtn.addEventListener('click', () => void fetchHeatmapStatsFn?.());

  hmBfStartBtn.addEventListener('click', () => {
    if (clientBackfillRunning) {
      clientBackfillAbort?.abort();
      hmBfStartBtn.disabled = true;
      clientBackfillProgress = '正在停止补录...';
      hmBfProgress.textContent = clientBackfillProgress;
      return;
    }
    if (!hasEffectiveYhsKey('heatmap')) {
      heatmapPopover.classList.add('hidden');
      yehangshePopover.classList.remove('hidden');
      yehangsheHmKeyInput.focus();
      return;
    }
    const tickers = getBackfillTickers();
    const startDate = hmBfStart.value;
    const endDate = hmBfEnd.value;
    const dteMode = hmBfDte.value === '0dte' ? '0dte' : 'nearest3';
    if (!startDate || !endDate || startDate > endDate) {
      window.alert('请选择有效的起止日期');
      return;
    }
    if (!window.confirm(`确认手动补录 ${tickers.join(', ')} (${startDate} ~ ${endDate}, ${dteMode})?\n预估参考: ${hmBfEstPill.textContent}`)) {
      return;
    }

    const abort = new AbortController();
    clientBackfillRunning = true;
    clientBackfillAbort = abort;
    clientBackfillProgress = '正在规划异步补录任务...';
    hmBfStartBtn.disabled = false;
    hmBfStartBtn.textContent = '停止补录';
    hmBfProgress.classList.remove('hidden');
    hmBfProgress.textContent = clientBackfillProgress;

    void (async () => {
      let totalBuckets = 0;
      let totalCredits = 0;
      let isFirstStep = true;
      try {
        const planRes = await fetch('/api/heatmap/backfill/plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tickers, startDate, endDate, dteMode }),
          signal: abort.signal,
        });
        if (!planRes.ok) {
          const err = (await planRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error ?? `规划任务失败 (HTTP ${planRes.status})`);
        }
        const plan = (await planRes.json()) as HeatmapBackfillPlanResponse;
        if (plan.tasks.length === 0) {
          clientBackfillProgress = `所选区间已完整覆盖 (跳过 ${plan.skipExistingCount} 天 · 0 credits)`;
          return;
        }

        for (let ti = 0; ti < plan.tasks.length; ti++) {
          const task = plan.tasks[ti]!;
          let cursor: string | null = null;
          while (true) {
            if (abort.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            clientBackfillProgress = `${task.ticker} 到期 ${task.expiration} (${ti + 1}/${plan.tasks.length}) · 已写 ${totalBuckets} 桶 · 消耗 ${totalCredits} credits`;
            hmBfProgress.textContent = clientBackfillProgress;

            const bfStepHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
            const stepRes = await fetch('/api/heatmap/backfill/step', {
              method: 'POST',
              headers: bfStepHeaders,
              body: JSON.stringify({
                ...task,
                cursor,
                maxPages: 2,
                isFirstStep,
              }),
              signal: abort.signal,
            });
            isFirstStep = false;
            const stepData = (await stepRes.json().catch(() => ({}))) as Partial<HeatmapBackfillStepResponse>;
            if (!stepRes.ok || stepData.ok === false) {
              throw new Error(stepData.error ?? `补录步骤失败 (HTTP ${stepRes.status})`);
            }
            totalBuckets += stepData.bucketsWritten ?? 0;
            totalCredits += stepData.creditsUsed ?? 0;

            if (stepData.done || !stepData.nextCursor) {
              break;
            }
            cursor = stepData.nextCursor;
            await new Promise<void>((r) => window.setTimeout(r, 120));
          }
          void fetchHeatmapStats();
          await new Promise<void>((r) => window.setTimeout(r, 120));
        }

        clientBackfillProgress = `补录完成：写入 ${totalBuckets} 桶 · 消耗 ${totalCredits} credits`;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          clientBackfillProgress = `已停止补录：已写入 ${totalBuckets} 桶 · 消耗 ${totalCredits} credits`;
        } else {
          clientBackfillProgress = `补录中断：${err instanceof Error ? err.message : String(err)}`;
        }
      } finally {
        clientBackfillRunning = false;
        clientBackfillAbort = null;
        hmBfStartBtn.disabled = false;
        hmBfStartBtn.textContent = '确认补录 (扣Credit)';
        if (clientBackfillProgress) {
          hmBfProgress.textContent = clientBackfillProgress;
          hmBfProgress.classList.remove('hidden');
        }
        panel.invalidateHeatmapCache();
        void fetchHeatmapStats();
        void refreshBackfillEstimate();
        if (hasEffectiveYhsKey('heatmap')) void fetchHeatmapKeyQuota(true);
      }
    })();
  });

  if (heatmapLiveTimer !== null) {
    window.clearInterval(heatmapLiveTimer);
  }
  heatmapLiveTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      panel.refreshHeatmapIfStale(false);
    }
  }, 20_000);
}

function initSmcControls(): void {
  let smcOpts: SmcOptions = loadSmcOptions();
  let smcUi: SmcSettingsPopover | null = null;

  const syncSmcUi = (next: SmcOptions) => {
    smcOpts = next;
    saveSmcOptions(smcOpts);
    toggleSmcBtn.classList.toggle('active', smcOpts.enabled);
    mobToggleSmc.classList.toggle('active', smcOpts.enabled);
    const pill = mobToggleSmc.querySelector('.tv-sheet-pill');
    if (pill) pill.textContent = smcOpts.enabled ? '开' : '关';
    mobSmcVal.textContent = smcOpts.enabled ? '开' : '关';
    smcUi?.syncFromOptions(smcOpts);
    panel.setSmcOptions(smcOpts);
  };

  smcUi = new SmcSettingsPopover(smcPopover, smcOpts, {
    onChange: (next) => syncSmcUi(next),
    onClose: () => {
      smcPopover.classList.add('hidden');
    },
  });

  syncSmcUi(smcOpts);

  toggleSmcBtn.addEventListener('click', () => {
    syncSmcUi({ ...smcOpts, enabled: !smcOpts.enabled });
  });
}

let flowPulseController: FlowPulsePanelController | null = null;

function initFlowPulseControls(): void {
  let fpOpts: FlowPulseUiOptions = loadFlowPulseOptions();
  const tracker = new FlowEventTracker();

  const syncFpUi = (next: FlowPulseUiOptions) => {
    fpOpts = next;
    saveFlowPulseOptions(fpOpts);
    toggleFlowPulseBtn.classList.toggle('active', fpOpts.enabled);
    mobToggleFlowPulse.classList.toggle('active', fpOpts.enabled);
    const pill = mobToggleFlowPulse.querySelector('.tv-sheet-pill');
    if (pill) pill.textContent = fpOpts.enabled ? '开' : '关';
    mobFlowPulseVal.textContent = fpOpts.enabled ? '开' : '关';
    flowPulseController?.setOptions(fpOpts);
    panel.setFlowPulseOptions(fpOpts);
  };

  const ingestResult = (res: ReturnType<typeof calculate_flow_pulse>) => {
    const ev = tracker.ingest(res);
    panel.setFlowPulseMarkers(tracker.getMarkers());
    flowPulseController?.updateState(tracker.getLatest(), tracker.getLogs());
    if (ev && fpOpts.enabled && fpOpts.soundEnabled) {
      playFlowPulseChime(ev.resonanceTier);
    }
    return { result: res, event: ev };
  };

  flowPulseController = new FlowPulsePanelController(flowPulseChip, flowPulsePopover, fpOpts, {
    onOptionsChange: (next) => syncFpUi(next),
    onRunDemoReplay: () => {
      if (!fpOpts.enabled) syncFpUi({ ...fpOpts, enabled: true });
      tracker.reset();
      const steps = runFlowPulseDemoReplay(panel.getDisplayBars());
      for (const s of steps) {
        ingestResult(s.result);
      }
    },
    onClearHistory: () => {
      tracker.reset();
      panel.setFlowPulseMarkers([]);
      flowPulseController?.updateState(null, []);
    },
    onJumpToEvent: (ev) => {
      panel.focusTimestamp(ev.timeSec);
    },
    onClose: () => {
      flowPulsePopover.classList.add('hidden');
    },
  });

  syncFpUi(fpOpts);
  liveFlowPulseHandler = (res: FlowPulseResult) => {
    ingestResult(res);
  };

  toggleFlowPulseBtn.addEventListener('click', () => {
    syncFpUi({ ...fpOpts, enabled: !fpOpts.enabled });
  });

  (window as unknown as { __flowPulse?: unknown }).__flowPulse = {
    ingest: (generations: readonly FlowGeneration[], analytics?: FlowPulseAnalytics) =>
      ingestResult(calculate_flow_pulse(generations, analytics)),
    reset: () => {
      tracker.reset();
      panel.setFlowPulseMarkers([]);
      flowPulseController?.updateState(null, []);
    },
    getState: () => ({
      latest: tracker.getLatest(),
      logs: tracker.getLogs(),
      markers: tracker.getMarkers(),
    }),
  };
}

function initVrvpControls(): void {
  let vrvpOpts: VrvpOptions = loadVrvpOptions();
  let vrvpUi: VrvpSettingsPopover | null = null;

  const syncVrvpUi = (next: VrvpOptions) => {
    vrvpOpts = next;
    saveVrvpOptions(vrvpOpts);
    toggleVrvpBtn.classList.toggle('active', vrvpOpts.enabled);
    mobToggleVrvp.classList.toggle('active', vrvpOpts.enabled);
    const pill = mobToggleVrvp.querySelector('.tv-sheet-pill');
    if (pill) pill.textContent = vrvpOpts.enabled ? '开' : '关';
    mobVrvpVal.textContent = vrvpOpts.enabled ? '开' : '关';
    vrvpUi?.syncFromOptions(vrvpOpts);
    panel.setVrvpOptions(vrvpOpts);
  };

  vrvpUi = new VrvpSettingsPopover(vrvpPopover, vrvpOpts, {
    onChange: (next) => syncVrvpUi(next),
    onClose: () => {
      vrvpPopover.classList.add('hidden');
    },
  });

  syncVrvpUi(vrvpOpts);

  toggleVrvpBtn.addEventListener('click', () => {
    syncVrvpUi({ ...vrvpOpts, enabled: !vrvpOpts.enabled });
  });
}

function initStraddleControls(): void {
  let straddleVisible = false;
  try {
    straddleVisible = localStorage.getItem(STORAGE_KEY_STRADDLE_VISIBLE) === '1';
  } catch {
    straddleVisible = false;
  }
  try {
    straddleAutoFillEnabled = localStorage.getItem(STORAGE_KEY_STRADDLE_AUTOFILL) !== '0';
  } catch {
    straddleAutoFillEnabled = true;
  }

  if (isStockSymbol(activeSymbol)) {
    stockExtrasSaved = {
      heatmap: stockExtrasSaved?.heatmap ?? heatmapOpts.enabled,
      heatmapDte: stockExtrasSaved?.heatmapDte ?? heatmapOpts.dte,
      straddle: straddleVisible,
    };
    straddleVisible = false;
  }

  const syncAutofillUi = (next: boolean) => {
    straddleAutoFillEnabled = next;
    toggleStraddleAutofillBtn.classList.toggle('active', straddleAutoFillEnabled);
    mobToggleStraddleAutofill.classList.toggle('active', straddleAutoFillEnabled);
    const pill = mobToggleStraddleAutofill.querySelector('.tv-sheet-pill');
    if (pill) pill.textContent = straddleAutoFillEnabled ? '开' : '关';
    try {
      localStorage.setItem(STORAGE_KEY_STRADDLE_AUTOFILL, straddleAutoFillEnabled ? '1' : '0');
    } catch {
      // ignore
    }
    if (straddleAutoFillEnabled && panel.isStraddleVisible()) {
      attemptedAutoStraddleKeys.clear();
      panel.triggerStraddleViewportGapCheck(true);
    } else if (!straddleAutoFillEnabled && straddleRetryTimer !== null) {
      window.clearTimeout(straddleRetryTimer);
      straddleRetryTimer = null;
    }
  };

  const syncStraddleUi = (next: boolean) => {
    straddleVisible = next;
    toggleStraddleBtn.classList.toggle('active', straddleVisible);
    mobToggleStraddle.classList.toggle('active', straddleVisible);
    const pill = mobToggleStraddle.querySelector('.tv-sheet-pill');
    if (pill) pill.textContent = straddleVisible ? '开' : '关';
    if (straddleVisible) {
      attemptedAutoStraddleKeys.clear();
    } else if (straddleRetryTimer !== null) {
      window.clearTimeout(straddleRetryTimer);
      straddleRetryTimer = null;
    }
    panel.setStraddleVisible(straddleVisible);
    try {
      const persistedVisible = isStockSymbol(activeSymbol)
        ? (stockExtrasSaved?.straddle ?? false)
        : straddleVisible;
      localStorage.setItem(STORAGE_KEY_STRADDLE_VISIBLE, persistedVisible ? '1' : '0');
    } catch {
      // ignore
    }
  };

  straddleUiSyncHook = syncStraddleUi;
  syncAutofillUi(straddleAutoFillEnabled);
  syncStraddleUi(straddleVisible);

  toggleStraddleBtn.addEventListener('click', () => {
    const next = !straddleVisible;
    if (stockExtrasSaved && isDoCollectorRuntime && isTickerInAccountSpotWatchlist(activeSymbol)) {
      stockExtrasSaved.straddle = next;
    }
    syncStraddleUi(next);
  });
  toggleStraddleAutofillBtn.addEventListener('click', () => {
    syncAutofillUi(!straddleAutoFillEnabled);
  });

  if (straddleLiveTimer !== null) {
    window.clearInterval(straddleLiveTimer);
  }
  const BG_STRADDLE_TICKERS: readonly StraddleTicker[] = ['SPX', 'SPY', 'QQQ'];
  straddleLiveTimer = window.setInterval(() => {
    const nowMs = Date.now();
    if (panel.isStraddleVisible()) {
      panel.triggerStraddleViewportGapCheck(false);
    }

    const doManagesCoreStraddles =
      isDoCollectorRuntime &&
      (collectorStatus?.streamWsState === 'connected' ||
        collectorStatus?.flowWsState === 'connected' ||
        hasEffectiveYhsKey('market'));

    if (!hasEffectiveFutuOAuth() || autoStraddleFillRunning || nowMs < straddleCooldownUntilMs) {
      return;
    }
    const target = panel.getLiveStraddleTarget();
    const currentMinSec = Math.floor(nowMs / 60_000) * 60;
    const shouldBgRecord =
      !doManagesCoreStraddles &&
      !straddleBgRecordDisabledForSession &&
      !straddleBgRecordInFlight &&
      currentMinSec > straddleBgRecordLastMinSec &&
      isUsRegularTradingHoursNow(nowMs);

    if (shouldBgRecord) {
      straddleBgRecordLastMinSec = currentMinSec;
      straddleBgRecordInFlight = true;
      const spots: Partial<Record<StraddleTicker, number>> | undefined = target
        ? { [target.ticker]: target.spot }
        : undefined;
      void fetch('/api/straddle/record-live', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tickers: BG_STRADDLE_TICKERS,
          ...(spots ? { spots } : {}),
        }),
      })
        .then(async (res) => {
          if (res.status === 403) {
            straddleBgRecordDisabledForSession = true;
            return;
          }
          if (res.status === 429) {
            straddleCooldownUntilMs = Date.now() + 60_000;
            return;
          }
          if (!res.ok) {
            if (res.status >= 500) straddleBgRecordLastMinSec = 0;
            return;
          }
          const data = (await res.json().catch(() => null)) as StraddleRecordLiveResponse | null;
          if (data?.ok && Array.isArray(data.points) && data.points.length > 0) {
            for (const pt of data.points) {
              panel.mergeStraddlePoints(pt.ticker, [pt]);
            }
          }
        })
        .catch(() => {
          straddleBgRecordLastMinSec = 0;
        })
        .finally(() => {
          straddleBgRecordInFlight = false;
        });
    }

    const watchlistSet = new Set(
      (accountProfile?.settings.spotWatchlist ?? DEFAULT_SPOT_WATCHLIST).map((s) =>
        s.trim().toUpperCase(),
      ),
    );
    const coveredByDo =
      doManagesCoreStraddles &&
      target !== null &&
      (BG_STRADDLE_TICKERS.includes(target.ticker) || watchlistSet.has(target.ticker));
    const coveredByBgBatch =
      shouldBgRecord && target !== null && BG_STRADDLE_TICKERS.includes(target.ticker);
    if (!panel.isStraddleVisible() || !target || coveredByDo || coveredByBgBatch) return;

    void fetch(
      `/api/straddle/live?ticker=${encodeURIComponent(target.ticker)}&spot=${encodeURIComponent(String(target.spot))}`,
    )
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json().catch(() => null)) as StraddleLiveResponse | null;
        if (data?.ok && data.point) {
          panel.mergeStraddlePoints(target.ticker, [data.point]);
        }
      })
      .catch(() => {
        // ignore transient live poll failure
      });
  }, 15_000);
}

function initMobileViewportZoomGuard(): void {
  const preventGesture = (ev: Event) => {
    ev.preventDefault();
  };
  document.addEventListener('gesturestart', preventGesture, { passive: false });
  document.addEventListener('gesturechange', preventGesture, { passive: false });
  document.addEventListener('gestureend', preventGesture, { passive: false });

  // Block browser-level pinch zoom outside the chart; inside .chart-stage,
  // CSS `touch-action: none` + gesture* preventDefault let lightweight-charts handle pinch zoom.
  document.addEventListener(
    'touchmove',
    (ev: TouchEvent) => {
      if (ev.touches.length <= 1) return;
      const target = ev.target as HTMLElement | null;
      if (target && target.closest('.chart-stage')) return;
      ev.preventDefault();
    },
    { passive: false },
  );

  // Guard against double-tap-to-zoom on mobile bottom navigation & top toolbar in older WebViews
  let lastChromeTapTs = 0;
  document.addEventListener(
    'touchend',
    (ev: TouchEvent) => {
      if (ev.touches.length > 0 || ev.changedTouches.length !== 1) return;
      const target = ev.target as HTMLElement | null;
      if (!target || !target.closest('.tv-mobile-bottom-bar, .tv-toolbar')) return;
      const now = Date.now();
      if (now - lastChromeTapTs < 300) {
        ev.preventDefault();
        target.closest<HTMLElement>('button')?.click();
      }
      lastChromeTapTs = now;
    },
    { passive: false },
  );
}

function initMobileLifecycleRecovery(): void {
  const initAt = Date.now();
  let lastWakeRecoverAt = initAt;
  const handleWake = (ev?: Event) => {
    if (document.visibilityState !== 'visible') return;
    if (ev?.type === 'pageshow' && !(ev as PageTransitionEvent).persisted && Date.now() - initAt < 3000) {
      return;
    }
    const now = Date.now();
    if (now - lastWakeRecoverAt < 2000) return;
    lastWakeRecoverAt = now;
    if (isDoCollectorRuntime) {
      collectorWsClient?.reconnectIfNeeded();
    }
    if (activeProvider === 'futu') {
      if (isWorkerRuntime || isStockSymbol(activeSymbol)) {
        if (isWorkerRuntime && hasEffectiveFutuOAuth()) {
          futuBrowserWsClient.start();
          futuBrowserWsClient.reconnectIfNeeded();
        }
        void fetchFutuWorkerSnapshot(streamConnectSeq, activeSymbol, false, true);
      } else {
        connectStream(false);
      }
    } else {
      syncAuxiliaryFutuSpxWs();
      if (shouldUseBrowserFutuSpxVolFallback()) {
        futuBrowserWsClient.reconnectIfNeeded();
      }
      void loadYehangsheSnapshot();
    }
    if (panel.isStraddleVisible()) {
      panel.triggerStraddleViewportGapCheck(true, true);
    }
    panel.refreshHeatmapIfStale(false);
  };
  document.addEventListener('visibilitychange', handleWake);
  window.addEventListener('pageshow', handleWake);
  window.addEventListener('online', handleWake);
}

async function hydrateAccountAndCollector(): Promise<void> {
  collectorWsClient = new CollectorWsClient(['ticks', 'heatmap', 'flow', 'straddle', 'status'], {
    onTick: (msg) => {
      if (activeProvider === 'yehangshe') {
        if (msg.source === 'futu' && (msg.symbol === 'US..SPX' || msg.symbol === 'US..NDX')) {
          const volumeOnly = collectorStatus?.streamWsState === 'connected';
          if (volumeOnly && msg.size <= 0) return;
          panel.applyLiveExternalTick({
            symbol: msg.symbol,
            price: msg.price,
            size: msg.size,
            timeMs: msg.timeMs,
            volumeOnly,
          });
          return;
        }
        panel.applyLiveExternalTick({
          symbol: msg.symbol,
          price: msg.price,
          size: msg.size,
          timeMs: msg.timeMs,
        });
      } else if (futuBrowserWsState !== 'connected') {
        panel.applyLiveExternalTick({
          symbol: msg.symbol,
          price: msg.price,
          size: msg.size,
          timeMs: msg.timeMs,
        });
      }
    },
    onHeatmap: (msg) => {
      if (Array.isArray(msg.buckets) && msg.buckets.length > 0) {
        panel.ingestLiveHeatmapBuckets(msg.ticker as HeatmapTicker, msg.buckets);
      } else {
        panel.invalidateHeatmapCache(msg.ticker as HeatmapTicker);
      }
      if (!heatmapPopover.classList.contains('hidden')) {
        void fetchHeatmapStatsFn?.();
      }
    },
    onOpeningGex: (msg) => {
      if (msg.record) {
        panel.ingestOpeningDealerGex(msg.record);
      }
    },
    onConnectionChange: (state) => {
      if (state === 'connected') {
        if (collectorWsHasConnectedOnce) {
          panel.refreshHeatmapIfStale(true);
        }
        collectorWsHasConnectedOnce = true;
      }
    },
    onStraddle: (msg) => {
      if (!Array.isArray(msg.points) || msg.points.length === 0) return;
      const byTicker = new Map<StraddleTicker, AtmStraddlePoint[]>();
      for (const pt of msg.points) {
        if (!pt || !pt.ticker) continue;
        let list = byTicker.get(pt.ticker);
        if (!list) {
          list = [];
          byTicker.set(pt.ticker, list);
        }
        list.push(pt);
      }
      for (const [tk, pts] of byTicker.entries()) {
        panel.mergeStraddlePoints(tk, pts);
      }
    },
    onFlowPulse: (msg) => {
      liveFlowPulseHandler?.(msg.result);
    },
    onStatus: (st) => {
      const prevDo = isDoCollectorRuntime;
      isDoCollectorRuntime = st.runtime === 'worker-do';
      renderCollectorStatusSummary(st);
      if (isDoCollectorRuntime && !prevDo) {
        hmPoller.configure({
          serverManaged: true,
          hasServerKey: hasEffectiveYhsKey('heatmap'),
        });
      }
      if (typeof st.lastHeatmapAtMs === 'number' && st.lastHeatmapAtMs > 0) {
        if (
          lastSeenCollectorHeatmapAtMs !== null &&
          st.lastHeatmapAtMs > lastSeenCollectorHeatmapAtMs
        ) {
          panel.refreshHeatmapIfStale(false);
        }
        lastSeenCollectorHeatmapAtMs = st.lastHeatmapAtMs;
      }
    },
  });

  try {
    const [meRes, stRes] = await Promise.all([
      fetch('/api/account/me'),
      fetch('/api/collector/status'),
    ]);
    if (meRes.ok) {
      const me = (await meRes.json()) as AccountProfileResponse;
      if (me.ok) {
        accountProfile = me;
        accountUsernameBadge.textContent = me.username;
        accSpotWatchlistInput.value = me.settings.spotWatchlist.join(',');
        accHmWatchlistInput.value = me.settings.heatmapWatchlist.join(',');
        const mergeStocks = (
          window as unknown as { __mergeAccountWatchlistStocks?: (wl: string[]) => void }
        ).__mergeAccountWatchlistStocks;
        mergeStocks?.(me.settings.spotWatchlist);
        if (me.hasYehangsheHeatmapKey || me.hasYehangsheKey) {
          yhsHmStatusLine.textContent = me.hasYehangsheHeatmapKey
            ? `状态：账号已保存独立 Heatmap Key (${me.yehangsheHeatmapKeyHint ?? '已配置'})`
            : `状态：账号默认复用行情 Key (${me.yehangsheKeyHint ?? '已配置'})`;
        }
      }
    }
    if (stRes.ok) {
      const st = (await stRes.json()) as CollectorStatusResponse;
      if (st.ok) {
        isDoCollectorRuntime = st.runtime === 'worker-do';
        isWorkerRuntime = st.runtime === 'worker-do';
        renderCollectorStatusSummary(st);
      }
    }
  } catch {
    // non-fatal during cold startup
  }

  hmPoller.configure({
    serverManaged: isDoCollectorRuntime,
    hasServerKey: hasEffectiveYhsKey('heatmap'),
  });

  if (isDoCollectorRuntime) {
    collectorWsClient.start();
  }
  enforceStockExtrasPolicy();
  renderYehangsheConnectionStatus();
  syncAuxiliaryFutuSpxWs();
  syncTopCreditBtn();
  if (hasEffectiveYhsKey('market')) {
    void fetchYehangsheQuota(true);
  }
  if (hasEffectiveYhsKey('heatmap')) {
    void fetchHeatmapKeyQuota(true);
  }
}

async function bootstrapDashboard(): Promise<void> {
  initMobileViewportZoomGuard();
  initMobileLifecycleRecovery();
  initToolbarControls();
  initKeyLevels();
  initStoragePanel();
  initHeatmapControls();
  initStraddleControls();
  initSmcControls();
  initVrvpControls();
  initFlowPulseControls();
  await hydrateAccountAndCollector();
  enforceStockExtrasPolicy();
  const applyInitProvider = (window as unknown as { __applyInitialProvider?: () => void })
    .__applyInitialProvider;
  if (applyInitProvider) {
    applyInitProvider();
  } else {
    connectStream();
  }
}

void bootstrapDashboard();
