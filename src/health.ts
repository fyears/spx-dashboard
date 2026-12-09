import type {
  CollectorStatusResponse,
  HealthD1StreamWatermark,
  HealthOverviewResponse,
  HealthStatusLevel,
} from '../shared/types.ts';
import { installApiAuthFetchInterceptor } from './apiAuth.ts';
import { CollectorWsClient, type CollectorWsConnectionState } from './collectorWs.ts';

installApiAuthFetchInterceptor();

type TzMode = 'et' | 'cn' | 'utc';

const TZ_MAP: Record<TzMode, string> = {
  et: 'America/New_York',
  cn: 'Asia/Shanghai',
  utc: 'UTC',
};

const STATUS_LABELS: Record<HealthStatusLevel, string> = {
  ok: '全部正常',
  warn: '存在告警',
  error: '存在异常',
  idle: '休眠 / 待机',
};

const CHECK_BADGE_LABELS: Record<HealthStatusLevel, string> = {
  ok: '正常',
  warn: '关注',
  error: '异常',
  idle: '休眠',
};

const MARKET_WINDOW_LABELS: Record<HealthOverviewResponse['marketWindow'], string> = {
  RTH: 'RTH 盘中',
  EXTENDED: '盘前 / 盘后',
  OVERNIGHT: '夜盘时段',
  CLOSED: '休市时段',
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '--';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatGexUsd(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '--';
  const abs = Math.abs(val);
  const sign = val >= 0 ? '+' : '-';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function formatEpoch(msOrSec: number | null | undefined, tzMode: TzMode, isSec = false, shortTime = false): string {
  if (msOrSec === null || msOrSec === undefined || !Number.isFinite(msOrSec) || msOrSec <= 0) {
    return '--';
  }
  const ms = isSec ? msOrSec * 1000 : msOrSec;
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TZ_MAP[tzMode],
    ...(shortTime
      ? {}
      : {
          month: '2-digit',
          day: '2-digit',
        }),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  return fmt.format(new Date(ms));
}

function formatPctBar(label: string, used: number, limit: number, displayVal: string): string {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const cls = pct >= 90 ? 'error' : pct >= 75 ? 'warn' : 'ok';
  return `
    <div class="h-progress-wrap">
      <div class="h-kv-row">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(displayVal)} (${pct}%)</strong>
      </div>
      <div class="h-progress-track">
        <div class="h-progress-fill ${cls}" style="width: ${pct}%"></div>
      </div>
    </div>
  `;
}

function wsStateBadge(state: string): string {
  const cls: HealthStatusLevel =
    state === 'connected'
      ? 'ok'
      : state === 'connecting' || state === 'sleeping'
        ? state === 'connecting'
          ? 'warn'
          : 'idle'
        : 'error';
  return `<span class="h-mini-badge ${cls}">${escapeHtml(state)}</span>`;
}

// DOM Elements
const overallPill = document.getElementById('h-overall-pill') as HTMLElement;
const runtimePill = document.getElementById('h-runtime-pill') as HTMLElement;
const windowPill = document.getElementById('h-window-pill') as HTMLElement;
const viewerPill = document.getElementById('h-viewer-pill') as HTMLElement;

const prevDateBtn = document.getElementById('h-prev-date-btn') as HTMLButtonElement;
const nextDateBtn = document.getElementById('h-next-date-btn') as HTMLButtonElement;
const dateSelect = document.getElementById('h-date-select') as HTMLSelectElement;
const dateInput = document.getElementById('h-date-input') as HTMLInputElement;
const latestBtn = document.getElementById('h-latest-btn') as HTMLButtonElement;

const wsDot = document.getElementById('h-ws-dot') as HTMLElement;
const wsText = document.getElementById('h-ws-text') as HTMLElement;
const refreshSelect = document.getElementById('h-refresh-select') as HTMLSelectElement;
const countdownEl = document.getElementById('h-countdown') as HTMLElement;
const tzSelect = document.getElementById('h-tz-select') as HTMLSelectElement;
const refreshBtn = document.getElementById('h-refresh-btn') as HTMLButtonElement;
const logoutBtn = document.getElementById('h-logout-btn') as HTMLButtonElement;

const autoJumpBanner = document.getElementById('h-autojump-banner') as HTMLElement;
const autoJumpText = document.getElementById('h-autojump-text') as HTMLElement;
const bannerLatestBtn = document.getElementById('h-banner-latest-btn') as HTMLButtonElement;
const errorBanner = document.getElementById('h-error') as HTMLElement;

const kpiHealth = document.getElementById('kpi-health') as HTMLElement;
const kpiHealthSub = document.getElementById('kpi-health-sub') as HTMLElement;
const kpiRows = document.getElementById('kpi-rows') as HTMLElement;
const kpiRowsSub = document.getElementById('kpi-rows-sub') as HTMLElement;
const kpiSize = document.getElementById('kpi-size') as HTMLElement;
const kpiSizeSub = document.getElementById('kpi-size-sub') as HTMLElement;
const kpiCredits = document.getElementById('kpi-credits') as HTMLElement;
const kpiCreditsSub = document.getElementById('kpi-credits-sub') as HTMLElement;
const kpiLimits = document.getElementById('kpi-limits') as HTMLElement;
const kpiLimitsSub = document.getElementById('kpi-limits-sub') as HTMLElement;
const kpiReconcile = document.getElementById('kpi-reconcile') as HTMLElement;
const kpiReconcileSub = document.getElementById('kpi-reconcile-sub') as HTMLElement;

const checksMeta = document.getElementById('h-checks-meta') as HTMLElement;
const checksGrid = document.getElementById('h-checks-grid') as HTMLElement;
const pipelineMeta = document.getElementById('h-pipeline-meta') as HTMLElement;
const pipelineStrip = document.getElementById('h-pipeline-strip') as HTMLElement;
const watermarksMeta = document.getElementById('h-watermarks-meta') as HTMLElement;
const watermarksTbody = document.getElementById('h-watermarks-tbody') as HTMLElement;
const quotaMeta = document.getElementById('h-quota-meta') as HTMLElement;
const storageQuotaPanel = document.getElementById('h-storage-quota-panel') as HTMLElement;

const barsDateEl = document.getElementById('h-bars-date') as HTMLElement;
const barsMeta = document.getElementById('h-bars-meta') as HTMLElement;
const barsTbody = document.getElementById('h-bars-tbody') as HTMLElement;

const r2DateEl = document.getElementById('h-r2-date') as HTMLElement;
const r2Meta = document.getElementById('h-r2-meta') as HTMLElement;
const r2Tbody = document.getElementById('h-r2-tbody') as HTMLElement;

const derivedMeta = document.getElementById('h-derived-meta') as HTMLElement;
const derivedPanel = document.getElementById('h-derived-panel') as HTMLElement;

const hmDateEl = document.getElementById('h-hm-date') as HTMLElement;
const hmMeta = document.getElementById('h-hm-meta') as HTMLElement;
const hmTbody = document.getElementById('h-hm-tbody') as HTMLElement;

const trendMeta = document.getElementById('h-trend-meta') as HTMLElement;
const trendChart = document.getElementById('h-trend-chart') as HTMLElement;
const trendPills = document.getElementById('h-trend-pills') as HTMLElement;

// Client State
const urlParams = new URLSearchParams(window.location.search);
const initialDateParam = urlParams.get('date');
const INITIAL_DATE =
  initialDateParam && /^\d{4}-\d{2}-\d{2}$/.test(initialDateParam.trim())
    ? initialDateParam.trim()
    : null;

let selectedDate: string | null = INITIAL_DATE;
let manualDatePinned = INITIAL_DATE !== null;
let tzMode: TzMode = 'et';
let refreshIntervalSec = 15;
let countdownSec = 15;
let lastFullScanAtMs = 0;
let latestData: HealthOverviewResponse | null = null;
let fetchInFlight = false;
let collectorWs: CollectorWsClient | null = null;
let collectorWsState: CollectorWsConnectionState = 'disconnected';
let userAdjustedRefresh = false;

function syncUrlDate(dateStr: string | null, pinned: boolean): void {
  const nextUrl = new URL(window.location.href);
  if (pinned && dateStr) {
    nextUrl.searchParams.set('date', dateStr);
  } else {
    nextUrl.searchParams.delete('date');
  }
  window.history.replaceState(null, '', nextUrl.toString());
}

function updateWsIndicator(): void {
  wsDot.className = `h-ws-dot ${collectorWsState}`;
  if (!latestData || latestData.runtime !== 'worker') {
    wsText.textContent = 'WS N/A';
    return;
  }
  if (latestData.viewMode !== 'live') {
    wsText.textContent = 'WS 历史/休市暂停';
    return;
  }
  wsText.textContent =
    collectorWsState === 'connected'
      ? 'DO WS 实时'
      : collectorWsState === 'connecting'
        ? 'DO WS 连接中'
        : 'DO WS 断开';
}

function ensureLiveCollectorWs(data: HealthOverviewResponse): void {
  const shouldConnect =
    data.runtime === 'worker' &&
    data.collector?.runtime === 'worker-do' &&
    data.viewMode === 'live' &&
    !manualDatePinned;

  if (!shouldConnect) {
    if (collectorWs) {
      collectorWs.stop();
      collectorWs = null;
    }
    collectorWsState = 'disconnected';
    updateWsIndicator();
    return;
  }

  if (!collectorWs) {
    collectorWs = new CollectorWsClient(['status'], {
      onConnectionChange: (st) => {
        collectorWsState = st;
        updateWsIndicator();
      },
      onStatus: (status: CollectorStatusResponse) => {
        if (!latestData) return;
        latestData.collector = status;
        if (latestData.selectedDate === status.dailyStats.date) {
          latestData.dailyHistoryEntry = {
            date: status.dailyStats.date,
            activeSec: status.dailyStats.activeSec,
            estEgressBytes: status.dailyStats.estEgressBytes,
            flowEgressBytes: status.dailyStats.flowEgressBytes ?? 0,
            d1RowsWritten: status.dailyStats.d1RowsWritten,
            r2Puts: status.dailyStats.r2Puts,
            r2BytesWritten: status.dailyStats.r2BytesWritten,
            nbboRowsArchived: status.dailyStats.nbboRowsArchived,
            flowRowsArchived: status.dailyStats.flowRowsArchived,
            tickRowsArchived: status.dailyStats.tickRowsArchived,
            futuBarsWritten: status.dailyStats.futuBarsWritten,
            heatmapCreditsUsed: status.dailyStats.heatmapCreditsUsed,
            r2DroppedEntries: status.dailyStats.r2DroppedEntries ?? 0,
            capTrippedReason: status.dailyStats.capTrippedReason,
            updatedAtMs: Date.now(),
          };
          latestData.credits.doRecordedCredits = status.dailyStats.heatmapCreditsUsed;
        }
        renderKpis(latestData);
        renderPipelineStrip(latestData);
        renderStorageQuotaPanel(latestData);
      },
    });
    collectorWs.start();
  }
  updateWsIndicator();
}

function renderDateControls(data: HealthOverviewResponse): void {
  const availSet = new Set(data.availableDates.map((d) => d.date));
  const options: Array<{ date: string; label: string }> = data.availableDates.map((d) => ({
    date: d.date,
    label: `${d.date} · K:${d.barCount} S:${d.skewbotCount} H:${d.heatmapCount}`,
  }));
  if (!availSet.has(data.selectedDate)) {
    options.unshift({
      date: data.selectedDate,
      label: `${data.selectedDate} (无已记数)`,
    });
  }
  dateSelect.innerHTML = options
    .map(
      (opt) =>
        `<option value="${escapeHtml(opt.date)}"${opt.date === data.selectedDate ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`,
    )
    .join('');

  dateInput.value = data.selectedDate;
  const idx = data.availableDates.findIndex((d) => d.date === data.selectedDate);
  prevDateBtn.disabled = idx === -1 ? data.availableDates.length === 0 : idx >= data.availableDates.length - 1;
  nextDateBtn.disabled = idx <= 0;
  latestBtn.classList.toggle('active', !manualDatePinned);
}

function renderBanners(data: HealthOverviewResponse): void {
  if (data.autoJumped && data.autoJumpReason) {
    autoJumpText.textContent = `ℹ ${data.autoJumpReason}`;
    bannerLatestBtn.classList.add('hidden');
    autoJumpBanner.classList.remove('hidden');
  } else if (manualDatePinned) {
    autoJumpText.textContent = `📅 当前正在查看指定日期 ${data.selectedDate}（已暂停高频实时刷新；可随时切换其他历史日期或恢复自动模式）。`;
    bannerLatestBtn.classList.remove('hidden');
    autoJumpBanner.classList.remove('hidden');
  } else {
    autoJumpBanner.classList.add('hidden');
  }
}

function renderKpis(data: HealthOverviewResponse): void {
  const okCount = data.checks.filter((c) => c.status === 'ok').length;
  kpiHealth.textContent = STATUS_LABELS[data.healthStatus];
  kpiHealth.className = `h-kpi-value ${data.healthStatus}`;
  const modeText =
    data.viewMode === 'live'
      ? '实时盘中模式'
      : data.viewMode === 'after-hours-latest'
        ? '盘后最新有量日'
        : '历史日期回看';
  kpiHealthSub.textContent = `${okCount}/${data.checks.length} 项通过 · ${modeText} (${data.selectedDate})`;

  const dayRows = data.storage.totalD1RowsOnSelectedDate;
  const curRows = data.storage.selectedDateCuratedRows;
  kpiRows.textContent = (dayRows + curRows).toLocaleString();
  const cStats = data.dailyHistoryEntry ?? data.collector?.dailyStats ?? null;
  kpiRowsSub.textContent = cStats
    ? `D1 ${dayRows.toLocaleString()} · Curated ${curRows.toLocaleString()} · NBBO/Flow/Tick ${cStats.nbboRowsArchived.toLocaleString()}/${cStats.flowRowsArchived.toLocaleString()}/${cStats.tickRowsArchived.toLocaleString()}`
    : `D1 ${dayRows.toLocaleString()} 行 · R2 Curated ${curRows.toLocaleString()} 行`;

  const totalD1 = data.storage.totalD1SizeBytes;
  kpiSize.textContent = totalD1 > 0 ? formatBytes(totalD1) : '--';
  const r2SizePart =
    data.storage.selectedDateRawGzBytes !== null
      ? `当日R2碎片 ${formatBytes(data.storage.selectedDateRawGzBytes)}`
      : `累计Curated源 ${formatBytes(data.storage.cumulativeCuratedRawGzBytes)}`;
  kpiSizeSub.textContent = `主库 ${formatBytes(data.storage.dbSizeBytes)} · 热力 ${formatBytes(data.storage.heatmapDbSizeBytes)} · ${r2SizePart}`;

  kpiCredits.textContent =
    data.credits.doRecordedCredits !== null
      ? `${data.credits.doRecordedCredits} (DO) / ~${data.credits.estimatedTotalCredits}`
      : `~${data.credits.estimatedTotalCredits}`;
  const qRem = data.credits.marketQuota?.monthlyRemaining;
  const hmRem = data.credits.separateHeatmapKey ? data.credits.heatmapQuota?.monthlyRemaining : null;
  kpiCreditsSub.textContent =
    qRem !== null && qRem !== undefined
      ? `行情余 ${qRem.toLocaleString()}${hmRem !== null && hmRem !== undefined ? ` · HM余 ${hmRem.toLocaleString()}` : ''}`
      : data.credits.quotaError
        ? `额度查询失败: ${data.credits.quotaError}`
        : '点击「刷新(含R2/额度)」查询余额';

  const ds = data.collector?.dailyStats;
  if (!ds) {
    kpiLimits.textContent = '--';
    kpiLimits.className = 'h-kpi-value';
    kpiLimitsSub.textContent = data.runtime === 'node' ? 'Node 模式无 DO 限额' : 'DO 未连接';
  } else {
    const pcts = [
      (ds.activeSec / Math.max(1, ds.activeSecLimit)) * 100,
      ds.estEgressLimitBytes > 0 ? (ds.estEgressBytes / ds.estEgressLimitBytes) * 100 : 0,
      (ds.d1RowsWritten / Math.max(1, ds.d1RowsLimit)) * 100,
      (ds.r2Puts / Math.max(1, ds.r2PutsLimit)) * 100,
    ];
    const maxPct = Math.round(Math.max(...pcts));
    kpiLimits.textContent = ds.capTrippedReason ? '已熔断' : `${maxPct}% 最高占用`;
    kpiLimits.className = `h-kpi-value ${ds.capTrippedReason ? 'error' : maxPct >= 75 ? 'warn' : 'ok'}`;
    kpiLimitsSub.textContent = `R2 PUT ${ds.r2Puts}/${ds.r2PutsLimit} · D1 ${ds.d1RowsWritten}/${ds.d1RowsLimit} · 丢 ${ds.r2DroppedEntries ?? 0}`;
  }

  if (data.storage.reconcileCheckedAtMs) {
    const matched = data.storage.reconcileMatchedPartitions ?? 0;
    const total = data.storage.reconcileTotalD1Partitions ?? 0;
    const recCheck = data.checks.find((c) => c.id === 'd1_r2_reconcile');
    const recLevel: HealthStatusLevel =
      recCheck?.status ?? (data.storage.reconcileOk ? 'ok' : 'warn');
    kpiReconcile.textContent = `${matched} / ${total} 分区一致`;
    kpiReconcile.className = `h-kpi-value h-kpi-sm ${recLevel}`;
    kpiReconcileSub.textContent = `对账 ${formatEpoch(data.storage.reconcileCheckedAtMs, tzMode)} · 融合 ${formatEpoch(data.storage.compactionLastRunAtMs, tzMode)}`;
  } else {
    kpiReconcile.textContent = '待首次对账';
    kpiReconcile.className = 'h-kpi-value h-kpi-sm';
    kpiReconcileSub.textContent = `生成于 ${formatEpoch(data.generatedAtMs, tzMode)}`;
  }
}

function renderChecks(data: HealthOverviewResponse): void {
  checksMeta.textContent = `采样时间 ${formatEpoch(data.generatedAtMs, tzMode)} · 观察日期 ${data.selectedDate}`;
  checksGrid.innerHTML = data.checks
    .map(
      (chk) => `
      <div class="h-check-item ${chk.status}">
        <div class="h-check-top">
          <span class="h-check-title">${escapeHtml(chk.label)}</span>
          <span class="h-mini-badge ${chk.status}">${CHECK_BADGE_LABELS[chk.status]}</span>
        </div>
        <div class="h-check-summary">${escapeHtml(chk.summary)}</div>
        <div class="h-check-detail">${escapeHtml(chk.detail)}</div>
      </div>
    `,
    )
    .join('');
}

function renderPipelineStrip(data: HealthOverviewResponse): void {
  const c = data.collector;
  pipelineMeta.textContent = c
    ? `DO 模式: ${c.mode} · 时段: ${c.marketWindow} (${c.etTimeHms} ET) · 前端连线: ${c.connectedBrowsers}`
    : 'DO 采集器状态不可用';

  const bufTotal = c
    ? c.buffered.nbbo + c.buffered.flow + c.buffered.ticks + c.buffered.heatmap + c.buffered.skewbot
    : 0;

  const stages = [
    {
      title: '1. YHS /v1/stream',
      badge: c ? wsStateBadge(c.streamWsState) : wsStateBadge('disconnected'),
      rows: [
        ['状态', c?.streamWsDetail || '--'],
        ['SPXW 0DTE 合约', c ? `${c.subscribedContractsCount} 合约 (中 ${c.subscribedCenterStrike ?? '--'})` : '--'],
        ['SPX 现价 / 延迟', c ? `${c.latestSpot ?? '--'} (${c.lastBiTemporalLagMs ?? '--'}ms)` : '--'],
        ['今日 Stream 流量', c ? formatBytes(c.dailyStats.estEgressBytes) : '--'],
      ],
    },
    {
      title: '2. YHS /v1/flow/stream',
      badge: c ? wsStateBadge(c.flowWsState) : wsStateBadge('disconnected'),
      rows: [
        ['状态', c?.flowWsDetail || '--'],
        ['今日 Flow 行数', c ? c.dailyStats.flowRowsArchived.toLocaleString() : '--'],
        ['今日 Flow 流量', c ? formatBytes(c.dailyStats.flowEgressBytes ?? 0) : '--'],
        ['覆盖范围', 'SPX/W/O · VIX/W · SPY · QQQ + 自选'],
      ],
    },
    {
      title: '3. Futu WS + 5m REST',
      badge: c ? wsStateBadge(c.futuWsState) : wsStateBadge('disconnected'),
      rows: [
        ['Futu WS 状态', c?.futuWsDetail || '--'],
        ['REST 同步', c ? `${c.futuRestSyncState} (${c.futuRestSyncDetail})` : '--'],
        ['上次 5m 同步', formatEpoch(c?.lastFutuRestSyncAtMs, tzMode)],
        ['EOD 日线完成', c?.futuEodSyncedDate || '--'],
        ['今日写入 Bars', c ? c.dailyStats.futuBarsWritten.toLocaleString() : '--'],
      ],
    },
    {
      title: '4. DO 内存计算与缓冲',
      badge: c
        ? `<span class="h-mini-badge ${c.mode === 'sleeping' ? 'idle' : 'ok'}">${escapeHtml(c.mode)}</span>`
        : wsStateBadge('idle'),
      rows: [
        ['Skewbot / Heatmap', `${formatEpoch(c?.lastSkewbotAtMs, tzMode, false, true)} / ${formatEpoch(c?.lastHeatmapAtMs, tzMode, false, true)}`],
        ['待刷 R2 缓冲', c ? `${bufTotal} (N:${c.buffered.nbbo} F:${c.buffered.flow} T:${c.buffered.ticks})` : '--'],
        ['待刷 D1 Skewbot', c ? `${c.buffered.d1Skewbot}` : '--'],
        ['最近刷盘 / 唤醒', `${formatEpoch(c?.lastFlushAtMs, tzMode, false, true)} / ${formatEpoch(c?.nextAlarmMs, tzMode, false, true)}`],
      ],
    },
    {
      title: '5. Cron 15m Ground Truth',
      badge: (() => {
        if (!data.storage.r2Configured) return wsStateBadge('idle');
        const recCheck = data.checks.find((c) => c.id === 'd1_r2_reconcile');
        const level: HealthStatusLevel =
          recCheck?.status ?? (data.storage.reconcileOk ? 'ok' : 'warn');
        const text =
          level === 'ok' ? (data.storage.reconcileOk ? '已对齐' : '盘中同步') : level === 'error' ? '异常' : '待收敛';
        return `<span class="h-mini-badge ${level}">${text}</span>`;
      })(),
      rows: [
        ['D1↔R2 对账', `${data.storage.reconcileMatchedPartitions ?? 0}/${data.storage.reconcileTotalD1Partitions ?? 0}`],
        ['最近 Raw 融合', formatEpoch(data.storage.compactionLastRunAtMs, tzMode)],
        ['积压待跑', data.storage.compactionPendingBacklog ? '是 (:00/:15/:30/:45 续跑)' : '否 (已清仓)'],
        ['Manifest 刷新', formatEpoch(data.storage.manifestGeneratedAtMs, tzMode)],
      ],
    },
  ];

  pipelineStrip.innerHTML = stages
    .map(
      (st) => `
      <div class="h-stage-card">
        <div class="h-stage-head">
          <span class="h-stage-title">${escapeHtml(st.title)}</span>
          ${st.badge}
        </div>
        <div class="h-stage-rows">
          ${st.rows
            .map(
              ([k, v]) => `<div class="h-stage-row"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`,
            )
            .join('')}
        </div>
      </div>
    `,
    )
    .join('');
}

function renderWatermarks(data: HealthOverviewResponse): void {
  const matched = data.storage.reconcileMatchedPartitions ?? 0;
  const total = data.storage.reconcileTotalD1Partitions ?? 0;
  watermarksMeta.textContent = data.storage.r2Configured
    ? `10 条确定性流 · 全量对账 ${matched}/${total}`
    : '未挂载 R2';

  const renderRecBadge = (w: HealthD1StreamWatermark) => {
    if (w.d1Partitions === null) return '<span class="h-mini-badge idle">--</span>';
    const hasErr =
      (w.missingInR2 ?? 0) > 0 ||
      (w.missingSha256 ?? 0) > 0 ||
      (w.unfinalizedHistorical ?? 0) > 0;
    const isOk = !hasErr && (w.mismatchedPartitions ?? 0) === 0;
    const cls: HealthStatusLevel = hasErr ? 'error' : isOk ? 'ok' : 'warn';
    return `<span class="h-mini-badge ${cls}">${w.matchedPartitions ?? 0}/${w.d1Partitions} 异${w.mismatchedPartitions ?? 0} 缺${w.missingInR2 ?? 0}</span>`;
  };

  watermarksTbody.innerHTML = data.d1Watermarks
    .map((w) => {
      const spxCell =
        w.selectedDateGzBytes !== null
          ? `${formatBytes(w.selectedDateGzBytes)} · ${w.selectedDateRows ?? '--'}行 ${w.selectedDateFinalized ? '<span class="h-mini-badge ok">终态</span>' : '<span class="h-mini-badge idle">盘中</span>'}`
          : '<span class="h-card-meta">--</span>';
      return `<tr>
        <td><span class="h-code">${escapeHtml(w.stream)}</span></td>
        <td>
          <div>${escapeHtml(formatEpoch(w.watermarkMs, tzMode))}</div>
          <div class="h-card-meta">导 ${escapeHtml(formatEpoch(w.lastExportAtMs, tzMode))}</div>
        </td>
        <td class="num">${w.lastPartitionsWritten}p / ${w.lastRowsWritten.toLocaleString()}行</td>
        <td class="num">${w.deferredCount} 延 ${w.hasResumeCursor ? '<span class="h-mini-badge warn">续页</span>' : ''}</td>
        <td>${renderRecBadge(w)}</td>
        <td>${spxCell}</td>
      </tr>`;
    })
    .join('');
}

function renderStorageQuotaPanel(data: HealthOverviewResponse): void {
  const s = data.storage;
  const c = data.credits;
  const stats = data.collector?.dailyStats ?? null;
  const hist = data.dailyHistoryEntry;

  quotaMeta.textContent = c.marketQuota
    ? `额度检测 ${formatEpoch(c.marketQuota.checkedAtMs, tzMode)}`
    : '点击右上角按钮主动查询 YHS 0-credit 余额';

  const dbSizesHtml = `
    <div class="h-metric-box">
      <div class="h-metric-title">数据库与 R2 存储容量</div>
      <div class="h-kv-row"><span>主库 DB (spx-dashboard-db)</span><strong>${formatBytes(s.dbSizeBytes)}</strong></div>
      <div class="h-kv-row"><span>热力图库 HEATMAP_DB</span><strong>${formatBytes(s.heatmapDbSizeBytes)}</strong></div>
      <div class="h-kv-row"><span>访客库 VISITS_DB</span><strong>${formatBytes(s.visitsDbSizeBytes)}</strong></div>
      <div class="h-kv-row"><span>D1 三库合计</span><strong>${formatBytes(s.totalD1SizeBytes)}</strong></div>
      <div class="h-kv-row"><span>当日 R2 原始分片</span><strong>${s.selectedDateRawShards !== null ? `${s.selectedDateRawShards} 片 / ${formatBytes(s.selectedDateRawGzBytes)}` : '待扫描'}</strong></div>
      <div class="h-kv-row"><span>累计 Curated 分区 / 源Gz</span><strong>${s.cumulativeCuratedPartitions} 分区 (${s.cumulativeCuratedFinalizedPartitions} 终态) / ${formatBytes(s.cumulativeCuratedRawGzBytes)}</strong></div>
    </div>
  `;

  let limitsHtml = '';
  if (stats && data.selectedDate === stats.date) {
    limitsHtml = `
      <div class="h-metric-box">
        <div class="h-metric-title">DO 今日安全水位线 (${escapeHtml(stats.date)})</div>
        ${formatPctBar(`Active 时长 (上限 ${stats.activeSecLimit.toLocaleString()}s)`, stats.activeSec, stats.activeSecLimit, `${Math.round(stats.activeSec)}s`)}
        ${
          stats.estEgressLimitBytes > 0
            ? formatPctBar(`/v1/stream 解压流量 (上限 ${formatBytes(stats.estEgressLimitBytes)})`, stats.estEgressBytes, stats.estEgressLimitBytes, formatBytes(stats.estEgressBytes))
            : `<div class="h-kv-row"><span>/v1/stream 解压流量 (纯观测 · 仅上游 4009 限流)</span><strong>${formatBytes(stats.estEgressBytes)}</strong></div>`
        }
        ${formatPctBar(`D1 写入行数 (上限 ${stats.d1RowsLimit.toLocaleString()})`, stats.d1RowsWritten, stats.d1RowsLimit, stats.d1RowsWritten.toLocaleString())}
        ${formatPctBar(`R2 Class A PUT (上限 ${stats.r2PutsLimit.toLocaleString()})`, stats.r2Puts, stats.r2PutsLimit, stats.r2Puts.toLocaleString())}
        <div class="h-kv-row"><span>/v1/flow/stream 观测流量</span><strong>${formatBytes(stats.flowEgressBytes ?? 0)}</strong></div>
        <div class="h-kv-row"><span>R2 重试溢出丢包</span><strong>${stats.r2DroppedEntries ?? 0}</strong></div>
      </div>
    `;
  } else if (hist) {
    limitsHtml = `
      <div class="h-metric-box">
        <div class="h-metric-title">DO 当日归档快照 (${escapeHtml(hist.date)})</div>
        <div class="h-kv-row"><span>Active 时长</span><strong>${Math.round(hist.activeSec)}s</strong></div>
        <div class="h-kv-row"><span>/v1/stream vs Flow 流量</span><strong>${formatBytes(hist.estEgressBytes)} / ${formatBytes(hist.flowEgressBytes)}</strong></div>
        <div class="h-kv-row"><span>D1 写入 / R2 PUT (体积)</span><strong>${hist.d1RowsWritten.toLocaleString()} / ${hist.r2Puts.toLocaleString()} (${formatBytes(hist.r2BytesWritten)})</strong></div>
        <div class="h-kv-row"><span>NBBO / Flow / Tick 归档</span><strong>${hist.nbboRowsArchived.toLocaleString()} / ${hist.flowRowsArchived.toLocaleString()} / ${hist.tickRowsArchived.toLocaleString()}</strong></div>
        <div class="h-kv-row"><span>DO 记录 HM Credits / 丢包</span><strong>${hist.heatmapCreditsUsed} / ${hist.r2DroppedEntries}</strong></div>
      </div>
    `;
  } else {
    limitsHtml = `
      <div class="h-metric-box">
        <div class="h-metric-title">DO 当日归档快照 (${escapeHtml(data.selectedDate)})</div>
        <div class="h-card-meta">该历史日尚无 DO kv_store DailyStats 快照（可通过右侧 Credit 估算与 D1/R2 实际行数核验）。</div>
      </div>
    `;
  }

  const quotaSection = `
    <div class="h-metric-box">
      <div class="h-metric-title">夜航社 Credit 账单 (${escapeHtml(c.selectedDate)}) &amp; 账户剩余额度</div>
      <div class="h-sub-grid">
        <div>
          <div class="h-kv-row"><span>5m Heatmap 估算 (×1u)</span><strong>${c.estimatedHeatmapCredits} u</strong></div>
          <div class="h-kv-row"><span>开盘 Dealer GEX 估算</span><strong>${c.estimatedOpeningGexCredits} u</strong></div>
          <div class="h-kv-row"><span>收盘 Dealer GEX 估算</span><strong>${c.estimatedClosingGexCredits} u</strong></div>
          <div class="h-kv-row"><span>当日估算合计 / DO实记</span><strong>${c.estimatedTotalCredits} u / ${c.doRecordedCredits ?? '--'} u</strong></div>
        </div>
        <div>
          <div class="h-kv-row"><span>行情 Key 剩余 / 上限</span><strong>${c.marketQuota ? `${c.marketQuota.monthlyRemaining?.toLocaleString() ?? '∞'} / ${c.marketQuota.monthlyLimit?.toLocaleString() ?? '∞'}` : '--'}</strong></div>
          <div class="h-kv-row"><span>Heatmap Key 剩余</span><strong>${c.separateHeatmapKey ? (c.heatmapQuota?.monthlyRemaining?.toLocaleString() ?? '--') : '复用行情 Key'}</strong></div>
          <div class="h-kv-row"><span>限速 RPM / Concurrency</span><strong>${c.marketQuota ? `${c.marketQuota.rpmLimit ?? '--'} / ${c.marketQuota.inFlightMax ?? '--'}` : '--'}</strong></div>
          <div class="h-kv-row"><span>月重置时间</span><strong>${c.marketQuota?.monthlyResetAt ? escapeHtml(c.marketQuota.monthlyResetAt.slice(0, 10)) : '--'}</strong></div>
        </div>
      </div>
      ${c.quotaError ? `<div class="h-card-meta" style="color:var(--err)">${escapeHtml(c.quotaError)}</div>` : ''}
    </div>
  `;

  storageQuotaPanel.innerHTML = `<div class="h-sub-grid">${dbSizesHtml}${limitsHtml}</div>${quotaSection}`;
}

function renderBarsTable(data: HealthOverviewResponse): void {
  barsDateEl.textContent = data.selectedDate;
  const totalBars = data.barsBySymbol.reduce((s, b) => s + b.barCount, 0);
  barsMeta.textContent = `共 ${data.barsBySymbol.length} 标的 · 合计 ${totalBars.toLocaleString()} 根 1m`;

  if (data.barsBySymbol.length === 0) {
    barsTbody.innerHTML = '<tr><td colspan="7" class="h-empty-row">选定日暂无 1m K线记录</td></tr>';
    return;
  }

  barsTbody.innerHTML = data.barsBySymbol
    .map((b) => {
      const sourceChips = Object.entries(b.sources)
        .sort((a, x) => x[1] - a[1])
        .map(([src, n]) => `<span class="h-source-chip">${escapeHtml(src)}: ${n}</span>`)
        .join('');
      return `<tr>
        <td><span class="h-code">${escapeHtml(b.symbol)}</span></td>
        <td class="num"><strong>${b.barCount.toLocaleString()}</strong></td>
        <td class="num">${b.posVolCount.toLocaleString()}</td>
        <td class="num">${b.partialCount > 0 ? `<span class="h-mini-badge warn">${b.partialCount}</span>` : '0'}</td>
        <td>${sourceChips}</td>
        <td>${escapeHtml(formatEpoch(b.firstTimeSec, tzMode, true, true))} ~ ${escapeHtml(formatEpoch(b.lastTimeSec, tzMode, true, true))}</td>
        <td>${escapeHtml(formatEpoch(b.lastUpdatedAtMs, tzMode))}</td>
      </tr>`;
    })
    .join('');
}

function renderR2Table(data: HealthOverviewResponse): void {
  r2DateEl.textContent = data.selectedDate;
  r2Meta.textContent = data.r2ScanIncluded
    ? `实时扫描 R2 Bronze + Curated · 共 ${data.r2Streams.length} 组`
    : '仅含 Curated 索引（点击「刷新(含R2/额度)」扫 Bronze 分片）';

  if (data.r2Streams.length === 0) {
    r2Tbody.innerHTML = '<tr><td colspan="8" class="h-empty-row">选定日暂无 R2 流式对象</td></tr>';
    return;
  }

  r2Tbody.innerHTML = data.r2Streams
    .map((r) => {
      const peak = r.maxShardsInSingleHour;
      const peakHtml =
        peak === null
          ? '<span class="h-card-meta">--</span>'
          : peak > 120
            ? `<span class="h-mini-badge error">${peak}</span>`
            : peak > 40
              ? `<span class="h-mini-badge warn">${peak}</span>`
              : `${peak}`;
      return `<tr>
        <td><span class="h-code">${escapeHtml(r.stream)}</span></td>
        <td><span class="h-code">${escapeHtml(r.ticker)}</span></td>
        <td class="num">${r.rawShards !== null ? r.rawShards.toLocaleString() : '--'}</td>
        <td class="num">${peakHtml}</td>
        <td class="num">${formatBytes(r.rawGzBytes)}</td>
        <td class="num">${r.curatedHours > 0 ? `${r.finalizedHours}/${r.curatedHours}` : '--'}</td>
        <td class="num"><strong>${r.curatedRows > 0 ? r.curatedRows.toLocaleString() : '--'}</strong></td>
        <td>${escapeHtml(formatEpoch(r.lastCompactedAtMs, tzMode))}</td>
      </tr>`;
    })
    .join('');
}

function renderDerivedPanel(data: HealthOverviewResponse): void {
  const sk = data.skewbot;
  const hiro = data.hiro;
  derivedMeta.textContent = `${data.selectedDate} · Skewbot ${sk.totalPoints}p · HIRO ${hiro.totalPoints}p · Straddle ${data.straddle.reduce((a, x) => a + x.count, 0)}m`;

  const skHtml = `
    <div class="h-metric-box">
      <div class="h-metric-title">Skewbot 0DTE 5s 序列 (${escapeHtml(data.selectedDate)})</div>
      <div class="h-kv-row"><span>总点 / Paper / Flow有量</span><strong>${sk.totalPoints} / ${sk.paperPoints} / ${sk.flowPoints}</strong></div>
      <div class="h-kv-row"><span>Liquidity / 15s曲面 / GEX非零</span><strong>${sk.liquidityPoints} / ${sk.curvePoints} / ${sk.gexPoints}</strong></div>
      <div class="h-kv-row"><span>时间跨度</span><strong>${escapeHtml(formatEpoch(sk.firstTimeSec, tzMode, true, true))} ~ ${escapeHtml(formatEpoch(sk.lastTimeSec, tzMode, true, true))}</strong></div>
      <div class="h-kv-row"><span>最大点间距 / &gt;30s断档</span><strong>${sk.maxGapSec ?? '--'}s / ${sk.gapsOver30sCount} 次</strong></div>
    </div>
  `;

  const fmtHiroMillions = (v: number | null) =>
    v === null ? '--' : `${v >= 0 ? '+' : '-'}$${(Math.abs(v) / 1e6).toFixed(1)}M`;
  const hiroSourcesTxt = Object.entries(hiro.sources)
    .map(([src, cnt]) => `${src}: ${cnt}`)
    .join(', ');
  const hiroHtml = `
    <div class="h-metric-box">
      <div class="h-metric-title">HIRO 5s 对冲流 (${escapeHtml(data.selectedDate)})</div>
      <div class="h-kv-row"><span>总点 / 最新 All / 0DTE</span><strong>${hiro.totalPoints.toLocaleString()} / ${fmtHiroMillions(hiro.latestHiroAll)} / ${fmtHiroMillions(hiro.latestHiro0dte)}</strong></div>
      <div class="h-kv-row"><span>数据源分布</span><strong>${escapeHtml(hiroSourcesTxt || '--')}</strong></div>
      <div class="h-kv-row"><span>时间跨度</span><strong>${escapeHtml(formatEpoch(hiro.firstTimeSec, tzMode, true, true))} ~ ${escapeHtml(formatEpoch(hiro.lastTimeSec, tzMode, true, true))}</strong></div>
      <div class="h-kv-row"><span>最大点间距 / &gt;30s断档</span><strong>${hiro.maxGapSec ?? '--'}s / ${hiro.gapsOver30sCount} 次</strong></div>
    </div>
  `;

  const strHtml = `
    <div class="h-metric-box">
      <div class="h-metric-title">ATM Straddle 1m (${data.straddle.length} 源) &amp; Key Levels (${data.keyLevels.length} 标的)</div>
      ${
        data.straddle.length === 0
          ? '<div class="h-card-meta">暂无 ATM Straddle 记录</div>'
          : data.straddle
              .map(
                (s) =>
                  `<div class="h-kv-row"><span>${escapeHtml(s.ticker)} (${escapeHtml(s.source)})</span><strong>${s.count}m (${escapeHtml(formatEpoch(s.lastTimeSec, tzMode, true, true))})</strong></div>`,
              )
              .join('')
      }
      ${data.keyLevels
        .map(
          (k) =>
            `<div class="h-kv-row"><span>Key Levels ${escapeHtml(k.symbol)}</span><strong>${k.count} 条 (${escapeHtml(formatEpoch(k.lastUpdatedAtMs, tzMode))})</strong></div>`,
        )
        .join('')}
    </div>
  `;

  const mapHtml = `
    <div class="h-table-wrap">
      <table class="h-table">
        <thead>
          <tr>
            <th>家族指数</th>
            <th class="num">Basis (ES/NQ)</th>
            <th class="num">Ratio (SPY/QQQ)</th>
            <th>来源 (Basis / Ratio)</th>
            <th>更新时间</th>
          </tr>
        </thead>
        <tbody>
          ${
            data.dailyMappings.length === 0
              ? '<tr><td colspan="5" class="h-empty-row">当日暂无 daily_mappings</td></tr>'
              : data.dailyMappings
                  .map(
                    (m) => `<tr>
                      <td><span class="h-code">${escapeHtml(m.indexSymbol)}</span></td>
                      <td class="num">${m.basis !== null ? m.basis.toFixed(2) : '--'}</td>
                      <td class="num">${m.ratio !== null ? m.ratio.toFixed(6) : '--'}</td>
                      <td>${escapeHtml(m.basisSource)} / ${escapeHtml(m.ratioSource)}</td>
                      <td>${escapeHtml(formatEpoch(m.updatedAtMs, tzMode))}</td>
                    </tr>`,
                  )
                  .join('')
          }
        </tbody>
      </table>
    </div>
  `;

  derivedPanel.innerHTML = `<div class="h-sub-grid">${skHtml}${hiroHtml}</div>${strHtml}${mapHtml}`;
}

function renderHeatmapTable(data: HealthOverviewResponse): void {
  hmDateEl.textContent = data.selectedDate;
  const activeCount = data.heatmapByTicker.filter((h) => h.bucketCount > 0).length;
  const totalRows = data.heatmapByTicker.reduce((s, h) => s + h.rowCount, 0);
  hmMeta.textContent = `${activeCount}/${data.heatmapByTicker.length} 标的 · ${totalRows.toLocaleString()} 分组行`;

  if (data.heatmapByTicker.length === 0) {
    hmTbody.innerHTML = '<tr><td colspan="6" class="h-empty-row">暂无 Heatmap 记录</td></tr>';
    return;
  }

  hmTbody.innerHTML = data.heatmapByTicker
    .map((h) => {
      const openText =
        h.openingGexUsd !== null
          ? `${formatGexUsd(h.openingGexUsd)} <span class="h-card-meta">(${escapeHtml(h.openingGexTimeEt ?? '')} · ${escapeHtml(h.openingGexSource ?? '')})</span>`
          : '<span class="h-card-meta">--</span>';
      const closeText =
        h.closingGexUsd !== null
          ? `${formatGexUsd(h.closingGexUsd)} <span class="h-card-meta">(${escapeHtml(h.closingGexTimeEt ?? '')})</span>`
          : '<span class="h-card-meta">--</span>';
      return `<tr>
        <td><span class="h-code">${escapeHtml(h.ticker)}</span></td>
        <td class="num"><strong>${h.bucketCount}</strong> / ${h.rowCount}</td>
        <td>${openText}</td>
        <td>${closeText}</td>
        <td>${escapeHtml(formatEpoch(h.firstTimeSec, tzMode, true, true))} ~ ${escapeHtml(formatEpoch(h.lastTimeSec, tzMode, true, true))}</td>
        <td>${escapeHtml(formatEpoch(h.lastUpdatedAtMs, tzMode))}</td>
      </tr>`;
    })
    .join('');
}

function renderTrendChart(data: HealthOverviewResponse): void {
  const pts = data.dailyTrend;
  trendMeta.textContent = `最近 ${pts.length} 个活跃日期 · 点击任意柱状或日期按钮立即回看`;

  if (pts.length === 0) {
    trendChart.innerHTML = '<div class="h-card-meta">暂无历史趋势数据</div>';
    trendPills.innerHTML = '';
    return;
  }

  const width = 920;
  const height = 148;
  const padLeft = 48;
  const padRight = 14;
  const padTop = 18;
  const padBottom = 22;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const maxBars = Math.max(1, ...pts.map((p) => Math.max(p.barCount, p.skewbotCount)));
  const step = chartW / pts.length;
  const barW = Math.max(4, Math.min(20, step * 0.34));

  const barsSvg: string[] = [];
  const xLabels: string[] = [];

  pts.forEach((p, idx) => {
    const cx = padLeft + idx * step + step / 2;
    const hBars = (p.barCount / maxBars) * chartH;
    const hSkew = (p.skewbotCount / maxBars) * chartH;
    const yBars = padTop + chartH - hBars;
    const ySkew = padTop + chartH - hSkew;
    const isSel = p.date === data.selectedDate;
    const tip = `${p.date} | 1m K线: ${p.barCount} | Skewbot: ${p.skewbotCount} | Curated流: ${p.curatedRows.toLocaleString()} | Credits: ${p.doRecordedCredits ?? `~${p.estimatedCredits}`}`;
    barsSvg.push(
      `<g class="h-chart-bar-group" data-jump-date="${escapeHtml(p.date)}">
        <title>${escapeHtml(tip)}</title>
        <rect x="${(cx - barW - 1).toFixed(1)}" y="${yBars.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, hBars).toFixed(1)}" rx="2" fill="${isSel ? '#2962ff' : 'rgba(41,98,255,0.45)'}" />
        <rect x="${(cx + 1).toFixed(1)}" y="${ySkew.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, hSkew).toFixed(1)}" rx="2" fill="${isSel ? '#089981' : 'rgba(8,153,129,0.55)'}" />
      </g>`,
    );
    xLabels.push(
      `<text x="${cx.toFixed(1)}" y="${height - 5}" text-anchor="middle" font-size="10" fill="${isSel ? '#2962ff' : '#6a6d78'}" font-weight="${isSel ? '700' : '400'}">${escapeHtml(p.date.slice(5))}</text>`,
    );
  });

  const grid = `
    <line x1="${padLeft}" y1="${padTop}" x2="${width - padRight}" y2="${padTop}" stroke="#e4e7ef" stroke-dasharray="2 3" />
    <line x1="${padLeft}" y1="${padTop + chartH / 2}" x2="${width - padRight}" y2="${padTop + chartH / 2}" stroke="#e4e7ef" stroke-dasharray="2 3" />
    <line x1="${padLeft}" y1="${padTop + chartH}" x2="${width - padRight}" y2="${padTop + chartH}" stroke="#d6dae6" />
    <text x="${padLeft - 6}" y="${padTop + 4}" text-anchor="end" font-size="10" fill="#6a6d78">${maxBars.toLocaleString()}</text>
    <text x="${padLeft - 6}" y="${padTop + chartH + 3}" text-anchor="end" font-size="10" fill="#6a6d78">0</text>
  `;

  const legend = `
    <rect x="${width - 210}" y="2" width="8" height="8" rx="2" fill="#2962ff" />
    <text x="${width - 198}" y="9.5" font-size="10" fill="#6a6d78">核心 1m K线</text>
    <rect x="${width - 118}" y="2" width="8" height="8" rx="2" fill="#089981" />
    <text x="${width - 106}" y="9.5" font-size="10" fill="#6a6d78">Skewbot 点数</text>
  `;

  trendChart.innerHTML = `<svg class="h-chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">${grid}${legend}${barsSvg.join('')}${xLabels.join('')}</svg>`;

  trendChart.querySelectorAll<SVGGElement>('[data-jump-date]').forEach((el) => {
    el.addEventListener('click', () => {
      const target = el.dataset.jumpDate;
      if (target) jumpToDate(target);
    });
  });

  trendPills.innerHTML = [...pts]
    .reverse()
    .map(
      (p) =>
        `<button type="button" class="h-trend-pill${p.date === data.selectedDate ? ' active' : ''}" data-pill-date="${escapeHtml(p.date)}">${escapeHtml(p.date)} (${p.barCount}K / ${p.skewbotCount}S / ~${p.doRecordedCredits ?? p.estimatedCredits}u)</button>`,
    )
    .join('');

  trendPills.querySelectorAll<HTMLButtonElement>('[data-pill-date]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.pillDate;
      if (target) jumpToDate(target);
    });
  });
}

function renderAll(data: HealthOverviewResponse): void {
  overallPill.textContent = STATUS_LABELS[data.healthStatus];
  overallPill.className = `h-status-pill ${data.healthStatus}`;

  runtimePill.textContent = data.runtime === 'worker' ? 'Cloudflare Worker + DO' : 'Node 本地 / VPS';
  windowPill.textContent = `${MARKET_WINDOW_LABELS[data.marketWindow]} · ${data.todayEt} ${data.etTimeHms} ET`;

  if (data.viewerUsername) {
    viewerPill.textContent = `账号: ${data.viewerUsername}`;
    viewerPill.classList.remove('hidden');
  } else {
    viewerPill.classList.add('hidden');
  }

  renderDateControls(data);
  renderBanners(data);
  renderKpis(data);
  renderChecks(data);
  renderPipelineStrip(data);
  renderWatermarks(data);
  renderStorageQuotaPanel(data);
  renderBarsTable(data);
  renderR2Table(data);
  renderDerivedPanel(data);
  renderHeatmapTable(data);
  renderTrendChart(data);
  updateWsIndicator();
}

function resetAutoRefreshPolicy(data: HealthOverviewResponse): void {
  if (!userAdjustedRefresh) {
    if (data.viewMode === 'live') {
      refreshIntervalSec = data.marketWindow === 'RTH' ? 15 : 30;
    } else {
      refreshIntervalSec = 0;
    }
    refreshSelect.value = String(refreshIntervalSec);
  } else if (data.viewMode !== 'live') {
    refreshIntervalSec = 0;
    refreshSelect.value = '0';
  }
  countdownSec = refreshIntervalSec;
  countdownEl.textContent = refreshIntervalSec > 0 ? `${countdownSec}s` : '已暂停';
}

async function loadHealth(opts?: { fullScan?: boolean }): Promise<void> {
  if (fetchInFlight) return;
  fetchInFlight = true;
  refreshBtn.disabled = true;
  refreshBtn.textContent = opts?.fullScan ? '全量扫描中...' : '刷新中...';
  errorBanner.classList.add('hidden');

  try {
    const now = Date.now();
    const wantFull = Boolean(opts?.fullScan) || now - lastFullScanAtMs >= 5 * 60_000;
    const qs = new URLSearchParams();
    if (manualDatePinned && selectedDate) {
      qs.set('date', selectedDate);
    }
    if (wantFull) {
      qs.set('includeR2Scan', '1');
      qs.set('includeQuota', '1');
    }

    const res = await fetch(`/api/health/overview?${qs.toString()}`, {
      credentials: 'same-origin',
    });
    const body = (await res.json()) as HealthOverviewResponse & { error?: string };
    if (!res.ok || !body.ok) {
      throw new Error(body.error || `HTTP ${res.status}`);
    }

    if (wantFull) lastFullScanAtMs = now;
    if (!manualDatePinned) {
      selectedDate = body.selectedDate;
      // Transition cleanly when live session flips into after-hours/closed
      if (body.autoJumped) {
        userAdjustedRefresh = false;
      }
    }
    latestData = body;
    resetAutoRefreshPolicy(body);
    ensureLiveCollectorWs(body);
    renderAll(body);
  } catch (err) {
    errorBanner.textContent = `加载健康监控数据失败: ${err instanceof Error ? err.message : String(err)}`;
    errorBanner.classList.remove('hidden');
  } finally {
    fetchInFlight = false;
    refreshBtn.disabled = false;
    refreshBtn.textContent = '↻ 刷新(含R2/额度)';
  }
}

function jumpToDate(dateStr: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
  manualDatePinned = true;
  selectedDate = dateStr;
  userAdjustedRefresh = false;
  syncUrlDate(dateStr, true);
  void loadHealth({ fullScan: true });
}

function restoreAutoMode(): void {
  manualDatePinned = false;
  selectedDate = null;
  userAdjustedRefresh = false;
  syncUrlDate(null, false);
  void loadHealth({ fullScan: true });
}

// Event Listeners
dateSelect.addEventListener('change', () => {
  if (dateSelect.value) jumpToDate(dateSelect.value);
});

dateInput.addEventListener('change', () => {
  if (dateInput.value) jumpToDate(dateInput.value);
});

prevDateBtn.addEventListener('click', () => {
  if (!latestData) return;
  const idx = latestData.availableDates.findIndex((d) => d.date === latestData!.selectedDate);
  const nextItem =
    idx === -1
      ? latestData.availableDates[0]
      : latestData.availableDates[Math.min(latestData.availableDates.length - 1, idx + 1)];
  if (nextItem) jumpToDate(nextItem.date);
});

nextDateBtn.addEventListener('click', () => {
  if (!latestData) return;
  const idx = latestData.availableDates.findIndex((d) => d.date === latestData!.selectedDate);
  if (idx > 0) {
    jumpToDate(latestData.availableDates[idx - 1]!.date);
  }
});

latestBtn.addEventListener('click', restoreAutoMode);
bannerLatestBtn.addEventListener('click', restoreAutoMode);

refreshSelect.addEventListener('change', () => {
  const sec = Number(refreshSelect.value);
  refreshIntervalSec = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  userAdjustedRefresh = true;
  countdownSec = refreshIntervalSec;
  countdownEl.textContent = refreshIntervalSec > 0 ? `${countdownSec}s` : '已暂停';
});

tzSelect.addEventListener('change', () => {
  const v = tzSelect.value;
  tzMode = v === 'cn' ? 'cn' : v === 'utc' ? 'utc' : 'et';
  if (latestData) renderAll(latestData);
});

refreshBtn.addEventListener('click', () => {
  countdownSec = refreshIntervalSec;
  void loadHealth({ fullScan: true });
});

logoutBtn.addEventListener('click', () => {
  logoutBtn.disabled = true;
  void fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
    .catch(() => undefined)
    .finally(() => {
      window.location.reload();
    });
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && refreshIntervalSec > 0 && !manualDatePinned) {
    countdownSec = refreshIntervalSec;
    void loadHealth({ fullScan: false });
  }
});

window.setInterval(() => {
  if (document.hidden || refreshIntervalSec <= 0 || fetchInFlight) return;
  countdownSec -= 1;
  if (countdownSec <= 0) {
    countdownSec = refreshIntervalSec;
    countdownEl.textContent = `${countdownSec}s`;
    void loadHealth({ fullScan: false });
  } else {
    countdownEl.textContent = `${countdownSec}s`;
  }
}, 1000);

void loadHealth({ fullScan: true });
