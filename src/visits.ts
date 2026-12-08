import { VISIT_ACTIONS } from '../shared/types.ts';
import type { VisitStatsResponse } from '../shared/types.ts';
import { installApiAuthFetchInterceptor } from './apiAuth.ts';

installApiAuthFetchInterceptor();

const ANONYMOUS_USER_FILTER = '__anonymous__';

const ACTION_LABELS: Record<string, string> = {
  visit_site: '访问网站',
  visit_visits: '查看访客统计',
  visit_skewbot: '访问 Skewbot',
  visit_hiro: '访问 HIRO',
  visit_health: '查看系统健康',
  auth_password_attempt: '尝试登录',
  auth_password_success: '登录成功',
  auth_password_fail: '登录失败',
  auth_logout: '退出登录',
  account_password_change: '修改账号密码',
  collector_control: '控制采集器 DO',
  futu_auth_start: '授权 Futu',
  futu_auth_success: '授权 Futu 成功',
  yehangshe_market_key_save: '夜航社行情 Key 保存',
  yehangshe_heatmap_key_save: '夜航社 Heatmap Key 保存',
  refresh_ticker: '刷新 Ticker',
  update_levels: '更新点位',
  manual_backfill_db: '手动补录数据库',
};

const regionNames =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['zh-CN'], { type: 'region' })
    : null;

function formatCountryName(code: string): string {
  const up = code.toUpperCase();
  if (up === 'XX') return '未知地区';
  if (up === 'T1') return 'Tor 出口';
  if (regionNames) {
    try {
      const name = regionNames.of(up);
      if (name && name !== up) return name;
    } catch {
      // ignore invalid region code
    }
  }
  return up;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatUserBadge(username: string): string {
  if (!username) {
    return '<span class="v-actor-badge anon">未登录 / 历史匿名</span>';
  }
  return `<span class="v-actor-badge">${escapeHtml(username)}</span>`;
}

function summarizeUa(ua: string): string {
  if (!ua || ua === 'unknown') return 'Unknown';
  const low = ua.toLowerCase();

  let browser = 'Other';
  if (low.includes('edg/')) browser = 'Edge';
  else if (low.includes('opr/') || low.includes('opera')) browser = 'Opera';
  else if (low.includes('firefox/') || low.includes('fxios/')) browser = 'Firefox';
  else if (low.includes('chrome/') || low.includes('crios/')) browser = 'Chrome';
  else if (low.includes('safari/')) browser = 'Safari';
  else if (low.includes('curl/')) browser = 'curl';
  else if (low.includes('python')) browser = 'Python';
  else if (low.includes('bot') || low.includes('spider') || low.includes('crawler')) browser = 'Bot';

  let os = '';
  if (low.includes('iphone') || low.includes('ipad') || low.includes('ios')) os = 'iOS';
  else if (low.includes('android')) os = 'Android';
  else if (low.includes('mac os x') || low.includes('macintosh')) os = 'macOS';
  else if (low.includes('windows')) os = 'Windows';
  else if (low.includes('linux')) os = 'Linux';

  return os ? `${browser} · ${os}` : browser;
}

function formatTs(tsMs: number | null, tzOffsetMin: number): string {
  if (tsMs === null || !Number.isFinite(tsMs)) return '--';
  const shifted = new Date(tsMs + tzOffsetMin * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

function formatHour(hourTs: number, tzOffsetMin: number): string {
  const shifted = new Date(hourTs + tzOffsetMin * 60_000);
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  return `${m}-${d} ${hh}:00`;
}

function renderBarChart(
  container: HTMLElement,
  points: Array<{ label: string; visitors: number; actions: number }>,
): void {
  if (points.length === 0) {
    container.innerHTML = '<div class="v-chart-empty">暂无数据</div>';
    return;
  }

  // Chronological order (left = oldest, right = newest)
  const ordered = [...points].reverse().slice(-48);
  const width = 620;
  const height = 136;
  const padLeft = 32;
  const padRight = 8;
  const padTop = 14;
  const padBottom = 22;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const maxActions = Math.max(1, ...ordered.map((p) => p.actions));
  const step = chartW / ordered.length;
  const barW = Math.max(2, Math.min(18, step * 0.68));

  const bars: string[] = [];
  const xLabels: string[] = [];
  const labelInterval = Math.max(1, Math.ceil(ordered.length / 6));

  ordered.forEach((p, idx) => {
    const cx = padLeft + idx * step + step / 2;
    const hAct = (p.actions / maxActions) * chartH;
    const hVis = (p.visitors / maxActions) * chartH;
    const yAct = padTop + chartH - hAct;
    const yVis = padTop + chartH - hVis;
    const tip = `${p.label} | 独立访客: ${p.visitors} 人 | 总动作: ${p.actions}`;
    bars.push(
      `<g>
        <title>${escapeHtml(tip)}</title>
        <rect x="${(cx - barW / 2).toFixed(1)}" y="${yAct.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hAct).toFixed(1)}" rx="2" fill="rgba(41,98,255,0.28)" />
        <rect x="${(cx - barW / 2).toFixed(1)}" y="${yVis.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hVis).toFixed(1)}" rx="2" fill="#089981" />
      </g>`,
    );
    if (idx % labelInterval === 0 || idx === ordered.length - 1) {
      xLabels.push(
        `<text x="${cx.toFixed(1)}" y="${height - 5}" text-anchor="middle" font-size="9.5" fill="#6a6d78">${escapeHtml(p.label)}</text>`,
      );
    }
  });

  const grid = `
    <line x1="${padLeft}" y1="${padTop}" x2="${width - padRight}" y2="${padTop}" stroke="#e4e7ef" stroke-dasharray="2 3" />
    <line x1="${padLeft}" y1="${padTop + chartH / 2}" x2="${width - padRight}" y2="${padTop + chartH / 2}" stroke="#e4e7ef" stroke-dasharray="2 3" />
    <line x1="${padLeft}" y1="${padTop + chartH}" x2="${width - padRight}" y2="${padTop + chartH}" stroke="#d6dae6" />
    <text x="${padLeft - 4}" y="${padTop + 4}" text-anchor="end" font-size="9.5" fill="#6a6d78">${maxActions}</text>
    <text x="${padLeft - 4}" y="${padTop + chartH + 3}" text-anchor="end" font-size="9.5" fill="#6a6d78">0</text>
  `;

  const legend = `
    <rect x="${width - 156}" y="2" width="8" height="8" rx="2" fill="#089981" />
    <text x="${width - 144}" y="9.5" font-size="9.5" fill="#6a6d78">独立访客(人)</text>
    <rect x="${width - 78}" y="2" width="8" height="8" rx="2" fill="rgba(41,98,255,0.35)" />
    <text x="${width - 66}" y="9.5" font-size="9.5" fill="#6a6d78">总动作</text>
  `;

  container.innerHTML = `<svg class="v-chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">${grid}${legend}${bars.join('')}${xLabels.join('')}</svg>`;
}

const rangeSeg = document.getElementById('range-seg') as HTMLElement;
const tzSelect = document.getElementById('tz-select') as HTMLSelectElement;
const userFilterEl = document.getElementById('user-filter') as HTMLSelectElement;
const actionFilterEl = document.getElementById('action-filter') as HTMLSelectElement;
const countryFilterEl = document.getElementById('country-filter') as HTMLSelectElement;
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;
const logoutBtn = document.getElementById('logout-btn') as HTMLButtonElement;
const viewerPill = document.getElementById('v-viewer-pill') as HTMLElement;
const errorEl = document.getElementById('v-error') as HTMLElement;

const kpiVisitors = document.getElementById('kpi-visitors') as HTMLElement;
const kpiVisitorsSub = document.getElementById('kpi-visitors-sub') as HTMLElement;
const kpiSiteVisits = document.getElementById('kpi-site-visits') as HTMLElement;
const kpiSiteVisitors = document.getElementById('kpi-site-visitors') as HTMLElement;
const kpiActions = document.getElementById('kpi-actions') as HTMLElement;
const kpiBackend = document.getElementById('kpi-backend') as HTMLElement;
const kpiCountries = document.getElementById('kpi-countries') as HTMLElement;
const kpiAgents = document.getElementById('kpi-agents') as HTMLElement;
const kpiLastTs = document.getElementById('kpi-last-ts') as HTMLElement;
const kpiFirstTs = document.getElementById('kpi-first-ts') as HTMLElement;

const hourlyMeta = document.getElementById('hourly-meta') as HTMLElement;
const dailyMeta = document.getElementById('daily-meta') as HTMLElement;
const userMeta = document.getElementById('user-meta') as HTMLElement;
const userActionMeta = document.getElementById('user-action-meta') as HTMLElement;
const agentMeta = document.getElementById('agent-meta') as HTMLElement;

const hourlyChart = document.getElementById('hourly-chart') as HTMLElement;
const dailyChart = document.getElementById('daily-chart') as HTMLElement;

const hourlyTbody = document.getElementById('hourly-tbody') as HTMLElement;
const dailyTbody = document.getElementById('daily-tbody') as HTMLElement;
const userTbody = document.getElementById('user-tbody') as HTMLElement;
const userActionTbody = document.getElementById('user-action-tbody') as HTMLElement;
const actionTbody = document.getElementById('action-tbody') as HTMLElement;
const countryTbody = document.getElementById('country-tbody') as HTMLElement;
const agentTbody = document.getElementById('agent-tbody') as HTMLElement;

let selectedDays = 7;
let selectedUser = '';
let selectedAction = '';
let selectedCountry = '';

for (const act of VISIT_ACTIONS) {
  const opt = document.createElement('option');
  opt.value = act;
  opt.textContent = `${act} (${ACTION_LABELS[act] ?? act})`;
  actionFilterEl.appendChild(opt);
}

function renderStats(data: VisitStatsResponse): void {
  const tz = data.tzOffsetMin;
  if (data.viewerUsername) {
    viewerPill.textContent = `当前账号: ${data.viewerUsername}`;
    viewerPill.classList.remove('hidden');
  } else {
    viewerPill.classList.add('hidden');
  }

  kpiVisitors.textContent = data.overview.uniqueVisitors.toLocaleString();
  kpiVisitorsSub.textContent = `已识别账号: ${data.overview.usersCount.toLocaleString()} 个 · 按 <IP, UA> 去重`;
  kpiSiteVisits.textContent = data.overview.siteVisits.toLocaleString();
  kpiSiteVisitors.textContent = `独立访问人: ${data.overview.siteVisitVisitors.toLocaleString()}`;
  kpiActions.textContent = data.overview.totalActions.toLocaleString();
  kpiBackend.textContent = `存储: ${data.backendName}`;
  kpiCountries.textContent = data.overview.countriesCount.toLocaleString();
  kpiAgents.textContent = data.overview.agentsCount.toLocaleString();
  kpiLastTs.textContent = formatTs(data.overview.lastTs, tz);
  kpiFirstTs.textContent = `最早: ${formatTs(data.overview.firstTs, tz)}`;

  // Hourly
  hourlyMeta.textContent = `共 ${data.hourly.length} 个活跃小时`;
  renderBarChart(
    hourlyChart,
    data.hourly.map((h) => ({
      label: formatHour(h.hourTs, tz),
      visitors: h.uniqueVisitors,
      actions: h.totalActions,
    })),
  );
  hourlyTbody.innerHTML =
    data.hourly.length === 0
      ? '<tr><td colspan="4" class="v-empty-row">暂无小时记录</td></tr>'
      : data.hourly
          .map(
            (h) => `<tr>
              <td>${escapeHtml(formatHour(h.hourTs, tz))}</td>
              <td class="num"><strong>${h.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${h.siteVisits.toLocaleString()}</td>
              <td class="num">${h.totalActions.toLocaleString()}</td>
            </tr>`,
          )
          .join('');

  // Daily
  dailyMeta.textContent = `共 ${data.daily.length} 天`;
  renderBarChart(
    dailyChart,
    data.daily.map((d) => ({
      label: d.day.slice(5),
      visitors: d.uniqueVisitors,
      actions: d.totalActions,
    })),
  );
  dailyTbody.innerHTML =
    data.daily.length === 0
      ? '<tr><td colspan="4" class="v-empty-row">暂无按天记录</td></tr>'
      : data.daily
          .map(
            (d) => `<tr>
              <td>${escapeHtml(d.day)}</td>
              <td class="num"><strong>${d.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${d.siteVisits.toLocaleString()}</td>
              <td class="num">${d.totalActions.toLocaleString()}</td>
            </tr>`,
          )
          .join('');

  // Users (actors)
  const existingUserValues = new Set(Array.from(userFilterEl.options).map((o) => o.value));
  for (const u of data.byUser) {
    if (!u.username || existingUserValues.has(u.username)) continue;
    const opt = document.createElement('option');
    opt.value = u.username;
    opt.textContent = u.username;
    userFilterEl.appendChild(opt);
    existingUserValues.add(u.username);
  }
  const byUser = data.byUser ?? [];
  userMeta.textContent = `共 ${byUser.length} 个操作身份 · 点击行可筛选`;
  const maxUserCnt = Math.max(1, ...byUser.map((u) => u.totalActions));
  userTbody.innerHTML =
    byUser.length === 0
      ? '<tr><td colspan="6" class="v-empty-row">暂无操作人记录</td></tr>'
      : byUser
          .map((u) => {
            const filterKey = u.username || ANONYMOUS_USER_FILTER;
            const pct = Math.round((u.totalActions / maxUserCnt) * 100);
            const activeCls = selectedUser === filterKey ? ' selected' : '';
            return `<tr class="clickable${activeCls}" data-filter-user="${escapeHtml(filterKey)}">
              <td>${formatUserBadge(u.username)}</td>
              <td class="num"><strong>${u.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${u.siteVisits.toLocaleString()}</td>
              <td class="num">${u.totalActions.toLocaleString()}</td>
              <td class="v-bar-cell"><div class="v-bar-track"><div class="v-bar-fill" style="width:${pct}%"></div></div></td>
              <td>${escapeHtml(formatTs(u.lastTs, tz))}</td>
            </tr>`;
          })
          .join('');

  // User × Action breakdown
  const byUserAction = data.byUserAction ?? [];
  userActionMeta.textContent = `最近 ${byUserAction.length} 条组合 · 点击行可筛选`;
  userActionTbody.innerHTML =
    byUserAction.length === 0
      ? '<tr><td colspan="5" class="v-empty-row">暂无操作明细</td></tr>'
      : byUserAction
          .map((ua) => {
            const filterKey = ua.username || ANONYMOUS_USER_FILTER;
            const activeCls = selectedUser === filterKey ? ' selected' : '';
            const zh = ACTION_LABELS[ua.action] ?? ua.action;
            return `<tr class="clickable${activeCls}" data-filter-user="${escapeHtml(filterKey)}">
              <td>${escapeHtml(formatTs(ua.lastTs, tz))}</td>
              <td>${formatUserBadge(ua.username)}</td>
              <td><span class="v-action-code">${escapeHtml(ua.action)}</span><span class="v-action-zh">${escapeHtml(zh)}</span></td>
              <td class="num"><strong>${ua.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${ua.totalActions.toLocaleString()}</td>
            </tr>`;
          })
          .join('');

  // Actions
  const maxActionCnt = Math.max(1, ...data.byAction.map((a) => a.totalActions));
  actionTbody.innerHTML =
    data.byAction.length === 0
      ? '<tr><td colspan="5" class="v-empty-row">暂无动作记录</td></tr>'
      : data.byAction
          .map((a) => {
            const pct = Math.round((a.totalActions / maxActionCnt) * 100);
            const activeCls = selectedAction === a.action ? ' selected' : '';
            const zh = ACTION_LABELS[a.action] ?? '';
            return `<tr class="clickable${activeCls}" data-filter-action="${escapeHtml(a.action)}">
              <td><span class="v-action-code">${escapeHtml(a.action)}</span>${zh ? `<span class="v-action-zh">${escapeHtml(zh)}</span>` : ''}</td>
              <td class="num"><strong>${a.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${a.totalActions.toLocaleString()}</td>
              <td class="v-bar-cell"><div class="v-bar-track"><div class="v-bar-fill" style="width:${pct}%"></div></div></td>
              <td>${escapeHtml(formatTs(a.lastTs, tz))}</td>
            </tr>`;
          })
          .join('');

  // Countries
  const existingCountryValues = new Set(Array.from(countryFilterEl.options).map((o) => o.value));
  for (const c of data.byCountry) {
    if (!existingCountryValues.has(c.country)) {
      const opt = document.createElement('option');
      opt.value = c.country;
      opt.textContent = `${c.country} · ${formatCountryName(c.country)}`;
      countryFilterEl.appendChild(opt);
      existingCountryValues.add(c.country);
    }
  }
  const maxCountryVis = Math.max(1, ...data.byCountry.map((c) => c.uniqueVisitors));
  countryTbody.innerHTML =
    data.byCountry.length === 0
      ? '<tr><td colspan="5" class="v-empty-row">暂无国家/地区记录</td></tr>'
      : data.byCountry
          .map((c) => {
            const pct = Math.round((c.uniqueVisitors / maxCountryVis) * 100);
            const activeCls = selectedCountry === c.country ? ' selected' : '';
            return `<tr class="clickable${activeCls}" data-filter-country="${escapeHtml(c.country)}">
              <td><span class="v-country-code">${escapeHtml(c.country)}</span>${escapeHtml(formatCountryName(c.country))}</td>
              <td class="num"><strong>${c.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${c.siteVisits.toLocaleString()}</td>
              <td class="num">${c.totalActions.toLocaleString()}</td>
              <td class="v-bar-cell"><div class="v-bar-track"><div class="v-bar-fill green" style="width:${pct}%"></div></div></td>
            </tr>`;
          })
          .join('');

  // Agents
  agentMeta.textContent = `显示前 ${data.byAgent.length} 个 User-Agent`;
  agentTbody.innerHTML =
    data.byAgent.length === 0
      ? '<tr><td colspan="6" class="v-empty-row">暂无 User-Agent 记录</td></tr>'
      : data.byAgent
          .map(
            (a) => `<tr>
              <td><span class="v-ua-badge">${escapeHtml(summarizeUa(a.ua))}</span></td>
              <td><div class="v-ua-raw" title="${escapeHtml(a.ua)}">${escapeHtml(a.ua)}</div></td>
              <td class="num"><strong>${a.uniqueVisitors.toLocaleString()}</strong></td>
              <td class="num">${a.siteVisits.toLocaleString()}</td>
              <td class="num">${a.totalActions.toLocaleString()}</td>
              <td>${escapeHtml(formatTs(a.lastTs, tz))}</td>
            </tr>`,
          )
          .join('');
}

async function loadStats(): Promise<void> {
  refreshBtn.disabled = true;
  errorEl.classList.add('hidden');
  try {
    const params = new URLSearchParams();
    params.set('days', String(selectedDays));
    params.set('tzOffsetMin', tzSelect.value);
    if (selectedUser) params.set('user', selectedUser);
    if (selectedAction) params.set('action', selectedAction);
    if (selectedCountry) params.set('country', selectedCountry);

    const res = await fetch(`/api/visits/stats?${params.toString()}`, {
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      window.location.reload();
      return;
    }
    const data = (await res.json()) as VisitStatsResponse & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    renderStats(data);
  } catch (err) {
    errorEl.textContent = `加载访客统计失败: ${err instanceof Error ? err.message : String(err)}`;
    errorEl.classList.remove('hidden');
  } finally {
    refreshBtn.disabled = false;
  }
}

function toggleUserFilter(userKey: string): void {
  selectedUser = selectedUser === userKey ? '' : userKey;
  userFilterEl.value = selectedUser;
  void loadStats();
}

rangeSeg.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-days]');
  if (!btn) return;
  selectedDays = Number(btn.dataset.days ?? 7);
  for (const b of rangeSeg.querySelectorAll('button')) {
    b.classList.toggle('active', b === btn);
  }
  void loadStats();
});

tzSelect.addEventListener('change', () => void loadStats());

userFilterEl.addEventListener('change', () => {
  selectedUser = userFilterEl.value;
  void loadStats();
});

actionFilterEl.addEventListener('change', () => {
  selectedAction = actionFilterEl.value;
  void loadStats();
});

countryFilterEl.addEventListener('change', () => {
  selectedCountry = countryFilterEl.value;
  void loadStats();
});

userTbody.addEventListener('click', (ev) => {
  const row = (ev.target as HTMLElement).closest<HTMLElement>('tr[data-filter-user]');
  if (!row) return;
  toggleUserFilter(row.dataset.filterUser ?? '');
});

userActionTbody.addEventListener('click', (ev) => {
  const row = (ev.target as HTMLElement).closest<HTMLElement>('tr[data-filter-user]');
  if (!row) return;
  toggleUserFilter(row.dataset.filterUser ?? '');
});

actionTbody.addEventListener('click', (ev) => {
  const row = (ev.target as HTMLElement).closest<HTMLElement>('tr[data-filter-action]');
  if (!row) return;
  const act = row.dataset.filterAction ?? '';
  selectedAction = selectedAction === act ? '' : act;
  actionFilterEl.value = selectedAction;
  void loadStats();
});

countryTbody.addEventListener('click', (ev) => {
  const row = (ev.target as HTMLElement).closest<HTMLElement>('tr[data-filter-country]');
  if (!row) return;
  const c = row.dataset.filterCountry ?? '';
  selectedCountry = selectedCountry === c ? '' : c;
  countryFilterEl.value = selectedCountry;
  void loadStats();
});

refreshBtn.addEventListener('click', () => void loadStats());

logoutBtn.addEventListener('click', async () => {
  logoutBtn.disabled = true;
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } finally {
    window.location.reload();
  }
});

void loadStats();
