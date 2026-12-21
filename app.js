/* ==========================================================================
   A股赛道双龙榜（中军 × 小盘对照）· 核心前端逻辑 (零构建原生 JS)
   - 顶部海外隔夜风向条（≥+4% 自动火焰发光并置顶对应 A 股赛道卡片）
   - 顶部 9:25 竞价抢跑条（高开 +1.5%～+5.5% 且放量前 5 名，自动过滤一字板与 >7%）
   - 3 种人话共振状态自动判定（🟢真主升共振 / 🟡小票独舞 / ⚪休整潜伏）
   - 右栏小盘先锋强制二选一成色徽章（🏅业绩支撑 / 🔥纯情绪博弈，支持点击快切）
   - 页面内自由增删赛道与中军/小盘池 + 排序切换（今日涨幅 / 缩量休整天数）
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    THEME: 'ashare_sector_dragons_theme',
    SECTORS: 'ashare_sector_dragons_custom_sectors_v1',
  };

  const OVERSEAS_GLOW_THRESHOLD = 4.0;
  const $ = (id) => document.getElementById(id);

  const state = {
    baseData: null,
    sectorsConfig: null, // 若用户自定义过则优先使用 localStorage 持久化配置
    liveAQuotes: new Map(),  // code -> { name, price, open_pct, pct, mv_yi, vol_ratio }
    liveUSQuotes: new Map(), // symbol -> { price, pct }

    sortMode: 'pct',        // 'pct' | 'rest'
    statusFilter: 'all',    // 'all' | 'resonance' | 'solo' | 'rest'
    showFilteredPits: false,

    // 弹窗编辑草稿
    draftSector: null,
    isNewSector: false,

    autoRefresh: true,
    countdown: 45,
    timerId: null,
    isRefreshing: false,
    toastTimer: null,
  };

  /* ==================== 工具函数 ==================== */
  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* ignore */ }
    return fallback;
  }

  function saveJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (e) { /* ignore */ }
  }

  function normalizeCode(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (/^(SH|SZ|BJ)\d{6}$/.test(s)) return s;
    const m = s.match(/(\d{6})/);
    if (!m) return '';
    const d = m[1];
    if (d.startsWith('60') || d.startsWith('68')) return `SH${d}`;
    if (d.startsWith('00') || d.startsWith('30')) return `SZ${d}`;
    return `BJ${d}`;
  }

  function fmtPct(v) {
    if (v == null || !Number.isFinite(Number(v))) return '--';
    const n = Number(v);
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
  }

  function pctCls(v) {
    if (v == null || !Number.isFinite(Number(v))) return 'text-muted';
    const n = Number(v);
    return n > 0 ? 'text-up' : n < 0 ? 'text-down' : 'text-muted';
  }

  function isLimitUp(code, pct) {
    if (pct == null) return false;
    const th = code.startsWith('BJ') ? 29.5 : (code.startsWith('SZ30') || code.startsWith('SH68')) ? 19.6 : 9.8;
    return pct >= th;
  }

  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('is-show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('is-show'), 2300);
  }

  function updatePhaseBadge() {
    const el = $('phaseBadge');
    if (!el) return;
    const now = new Date();
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    });
    const p = {};
    fmt.formatToParts(now).forEach((x) => { p[x.type] = x.value; });
    const h = p.hour === '24' ? 0 : Number(p.hour);
    const m = Number(p.minute);
    const hm = h * 100 + m;
    const isWeekend = p.weekday === 'Sat' || p.weekday === 'Sun';

    el.classList.remove('is-prime');
    if (isWeekend) {
      el.textContent = '周末复盘对照';
    } else if (hm >= 915 && hm <= 935) {
      el.textContent = '★ 盘前竞价黄金窗 (09:15-09:35)';
      el.classList.add('is-prime');
    } else if (hm > 935 && hm <= 1100) {
      el.textContent = '★ 早盘中军验真窗 (09:35-11:00)';
      el.classList.add('is-prime');
    } else if ((hm > 1100 && hm <= 1130) || (hm >= 1300 && hm <= 1500)) {
      el.textContent = '盘中实时共振监测';
    } else {
      el.textContent = '盘后赛道复盘';
    }
  }

  /* ==================== 主题联动 ==================== */
  function applyTheme(theme, persist = true) {
    document.documentElement.setAttribute('data-theme', theme);
    if (persist) {
      try { localStorage.setItem(STORAGE_KEYS.THEME, theme); } catch (e) { /* ignore */ }
    }
  }

  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'ASHARE_HUB_THEME' && (e.data.theme === 'dark' || e.data.theme === 'light')) {
      applyTheme(e.data.theme, true);
    }
  });

  /* ==================== 腾讯财经直连（A 股 + 海外美股） ==================== */
  function fetchGtimgSymbols(symbols, isUS = false, timeoutMs = 6000) {
    return new Promise((resolve) => {
      if (!symbols.length) { resolve(0); return; }
      const qSyms = isUS ? symbols : symbols.map((c) => c.toLowerCase());
      const script = document.createElement('script');
      script.async = true;
      script.charset = 'gbk';
      script.referrerPolicy = 'no-referrer';
      let settled = false;

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (script.parentNode) script.parentNode.removeChild(script);
        let cnt = 0;
        if (ok) {
          qSyms.forEach((sym, idx) => {
            const raw = window[`v_${sym}`];
            if (typeof raw !== 'string' || !raw.includes('~')) return;
            const parts = raw.split('~');
            const toN = (v) => (v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
            if (isUS) {
              if (parts.length >= 35) {
                const price = toN(parts[3]);
                const pct = toN(parts[32]);
                if (price != null && price > 0) {
                  state.liveUSQuotes.set(symbols[idx], { price, pct });
                  cnt++;
                }
              }
            } else if (parts.length >= 46) {
              const price = toN(parts[3]);
              const preClose = toN(parts[4]);
              const openP = toN(parts[5]);
              const pct = toN(parts[32]);
              const mvYi = toN(parts[45]);
              const volRatio = parts.length > 49 ? toN(parts[49]) : null;
              const openPct = openP && preClose && preClose > 0
                ? Math.round(((openP - preClose) / preClose) * 10000) / 100
                : null;
              if (price != null && price > 0) {
                state.liveAQuotes.set(symbols[idx], {
                  name: (parts[1] || '').trim(),
                  price,
                  open_pct: openPct,
                  pct,
                  mv_yi: mvYi != null ? Math.round(mvYi * 10) / 10 : null,
                  vol_ratio: volRatio,
                });
                cnt++;
              }
            }
          });
        }
        resolve(cnt);
      };

      const timer = setTimeout(() => finish(false), timeoutMs);
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      script.src = `https://qt.gtimg.cn/q=${qSyms.join(',')}&_=${Date.now()}`;
      document.head.appendChild(script);
    });
  }

  async function refreshAllLiveQuotes(showFeedback = false) {
    if (state.isRefreshing || !state.baseData) return;
    state.isRefreshing = true;
    const icon = document.querySelector('#liveQuoteBtn .icon-spin-target');
    if (icon) icon.classList.add('is-spinning');

    const sectors = getActiveSectors();
    const aCodes = [];
    sectors.forEach((sec) => {
      sec.anchors.forEach((x) => aCodes.push(x.code));
      sec.vanguards.forEach((x) => aCodes.push(x.code));
    });
    const uniqueA = Array.from(new Set(aCodes));
    const usSyms = (state.baseData.overseas || []).map((o) => o.symbol);

    let aCnt = 0;
    let usCnt = 0;
    try {
      for (let i = 0; i < uniqueA.length; i += 45) {
        aCnt += await fetchGtimgSymbols(uniqueA.slice(i, i + 45), false);
      }
      usCnt = await fetchGtimgSymbols(usSyms, true);

      const st = $('liveQuoteStatus');
      const tStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (aCnt > 0 || usCnt > 0) {
        if (st) st.textContent = `实时同步 A股 ${aCnt} · 海外 ${usCnt} (${tStr})`;
        if (showFeedback) showToast(`已刷新 ${aCnt} 只 A 股与 ${usCnt} 只海外标杆`);
      } else {
        if (st) st.textContent = '使用快照价（离线或休市）';
        if (showFeedback) showToast('暂未连通实时行情，继续展示基线快照');
      }
    } finally {
      state.isRefreshing = false;
      if (icon) setTimeout(() => icon.classList.remove('is-spinning'), 350);
      renderAll();
    }
  }

  /* ==================== 数据融合与共振状态判定 ==================== */
  function getActiveSectors() {
    if (Array.isArray(state.sectorsConfig) && state.sectorsConfig.length > 0) {
      return state.sectorsConfig;
    }
    return (state.baseData && state.baseData.sectors) || [];
  }

  function saveSectorsConfig(nextList) {
    state.sectorsConfig = nextList;
    saveJson(STORAGE_KEYS.SECTORS, nextList);
  }

  function getEvaluatedOverseas() {
    const base = (state.baseData && state.baseData.overseas) || [];
    return base.map((o) => {
      const live = state.liveUSQuotes.get(o.symbol);
      const price = live && live.price != null ? live.price : o.price;
      const pct = live && live.pct != null ? live.pct : o.pct;
      return {
        ...o,
        price,
        pct,
        isHot: pct != null && pct >= OVERSEAS_GLOW_THRESHOLD,
      };
    });
  }

  function hydrateStock(raw) {
    const live = state.liveAQuotes.get(raw.code);
    const price = live && live.price != null ? live.price : raw.price;
    const pct = live && live.pct != null ? live.pct : raw.pct;
    const open_pct = live && live.open_pct != null ? live.open_pct : raw.open_pct;
    const mv_yi = live && live.mv_yi != null ? live.mv_yi : raw.mv_yi;
    const vol_ratio = live && live.vol_ratio != null ? live.vol_ratio : raw.vol_ratio;
    const name = (live && live.name) || raw.name;
    const above_ma = raw.above_ma !== undefined ? raw.above_ma : (pct != null ? pct >= 0 : true);

    return {
      ...raw,
      name,
      price,
      pct,
      open_pct,
      mv_yi,
      vol_ratio,
      above_ma,
      limitUp: isLimitUp(raw.code, pct),
    };
  }

  function getAnchorStateLabel(s) {
    const vr = s.vol_ratio != null ? s.vol_ratio : 1.0;
    const volWord = vr >= 1.3 ? '放量' : vr >= 0.95 ? '温和' : '缩量';
    const maWord = s.above_ma ? '均线上' : '均线下';
    const cls = s.above_ma && (s.pct || 0) >= 0 ? 'is-strong' : (!s.above_ma && (s.pct || 0) < 0 ? 'is-weak' : '');
    return { text: `${volWord}/${maWord}`, cls };
  }

  /**
   * 3 种人话共振状态自动判定（严格对照 PRD 2）：
   * - 🟢 真主升共振：左栏多数中军红盘放量站稳均线 + 右栏小盘先锋领涨或封板
   * - 🟡 小票独舞：右栏小票涨得很凶，但左栏中军下跌或缩量趴着
   * - ⚪ 休整潜伏：左右两栏都在缩量小幅震荡
   */
  function evaluateSector(sec, overseasMap) {
    const anchors = (sec.anchors || []).map(hydrateStock);
    const vanguards = (sec.vanguards || []).map(hydrateStock);
    const all = [...anchors, ...vanguards];

    const avgPct = all.length
      ? Math.round((all.reduce((acc, x) => acc + (Number(x.pct) || 0), 0) / all.length) * 100) / 100
      : 0;
    const anchorAvg = anchors.length
      ? anchors.reduce((acc, x) => acc + (Number(x.pct) || 0), 0) / anchors.length
      : 0;
    const vanAvg = vanguards.length
      ? vanguards.reduce((acc, x) => acc + (Number(x.pct) || 0), 0) / vanguards.length
      : 0;

    const anchorRedCnt = anchors.filter((x) => (x.pct || 0) > 0.3 && x.above_ma).length;
    const anchorMajorityStrong = anchors.length > 0 && anchorRedCnt >= Math.ceil(anchors.length * 0.6) && anchorAvg >= 1.0;
    const anchorWeak = anchors.length === 0 || anchorAvg <= 0.3 || anchorRedCnt < Math.ceil(anchors.length * 0.5);

    const vanHasLeader = vanguards.some((x) => x.limitUp || (x.pct || 0) >= 5.0);
    const vanHot = vanAvg >= 2.5 || vanHasLeader;

    let status = 'rest';
    let statusLabel = '⚪ 休整潜伏中';
    let statusHint = '筹码正在沉淀，可切回【左侧蓄势雷达】挑低吸位';

    if (anchorMajorityStrong && vanHot) {
      status = 'resonance';
      statusLabel = '🟢 真主升共振';
      statusHint = '大资金与游资合力，主线成立';
    } else if (vanHot && anchorWeak) {
      status = 'solo';
      statusLabel = '🟡 小票独舞';
      statusHint = '缺乏大资金认可，慎防一日游';
    }

    const ov = sec.overseas_id ? overseasMap.get(sec.overseas_id) : null;
    const isOverseasGlow = Boolean(ov && ov.isHot);

    // 板块缩量休整天数
    const restDays = sec.rest_days != null
      ? sec.rest_days
      : (status === 'rest' ? 3 : 0);

    return {
      ...sec,
      anchors,
      vanguards,
      avgPct,
      anchorAvg,
      vanAvg,
      status,
      statusLabel,
      statusHint,
      overseas: ov,
      isOverseasGlow,
      restDays,
    };
  }

  /* ==================== 渲染：块 1 海外隔夜风向条 ==================== */
  function renderOverseasBar(overseas) {
    const strip = $('overseasStrip');
    const hotCntEl = $('overseasHotCount');
    if (!strip) return;

    const hotList = overseas.filter((o) => o.isHot);
    if (hotCntEl) {
      hotCntEl.textContent = hotList.length
        ? `🔥 ${hotList.length} 个海外大涨 ≥+4% · 对应赛道已置顶`
        : '海外平稳 · 暂无 ≥+4% 脉冲';
    }

    strip.innerHTML = overseas.map((o) => `
      <div class="ov-card ${o.isHot ? 'is-hot' : ''}" data-focus-sector="${esc(o.sector_id || '')}" title="点击定位对应 A 股赛道卡片">
        <div class="ov-left">
          <span class="ov-label">${esc(o.label)} ${o.isHot ? '🔥' : ''}</span>
          <span class="ov-meta">${esc(o.company)} (${esc(o.ticker)})</span>
        </div>
        <div class="ov-right num">
          <div class="ov-pct ${pctCls(o.pct)}">${fmtPct(o.pct)}</div>
          <div class="ov-price">${o.price != null ? `$${Number(o.price).toFixed(2)}` : '--'}</div>
        </div>
      </div>
    `).join('');
  }

  /* ==================== 渲染：块 2 9:25 竞价抢跑条 ==================== */
  function renderAuctionBar(evaluatedSectors) {
    const listEl = $('auctionList');
    const pitCntEl = $('filteredPitCount');
    const drawerEl = $('filteredPitsDrawer');
    if (!listEl) return;

    const candidates = [];
    const filteredPits = [];
    const seen = new Set();

    evaluatedSectors.forEach((sec) => {
      sec.vanguards.forEach((v) => {
        if (seen.has(v.code)) return;
        seen.add(v.code);
        const op = v.open_pct;
        if (op == null) return;
        const oneWord = isLimitUp(v.code, op);
        if (oneWord || op > 7.0) {
          filteredPits.push({
            ...v,
            sectorName: sec.name,
            reason: oneWord ? '一字板买不到' : `高开 +${op.toFixed(2)}% 易砸盘`,
          });
          return;
        }
        const vr = v.vol_ratio != null ? v.vol_ratio : 1.0;
        if (op >= 1.5 && op <= 5.5 && vr >= 1.2) {
          candidates.push({
            ...v,
            sectorId: sec.id,
            sectorName: sec.name,
            score: op * 1.1 + vr * 1.4 + (v.quality === 'earnings' ? 0.6 : 0),
          });
        }
      });
    });

    candidates.sort((a, b) => b.score - a.score);
    const top5 = candidates.slice(0, 5);

    if (pitCntEl) pitCntEl.textContent = String(filteredPits.length);

    if (drawerEl) {
      drawerEl.hidden = !state.showFilteredPits;
      if (filteredPits.length) {
        drawerEl.innerHTML = `<strong>已自动过滤防坑：</strong>` + filteredPits.map((p) => (
          `<span class="pit-pill">${esc(p.name)}（${esc(p.sectorName)} · ${esc(p.reason)}）</span>`
        )).join('');
      } else {
        drawerEl.innerHTML = '<span>当前无一字板或高开超过 +7% 的低市值先锋。</span>';
      }
    }

    if (!top5.length) {
      listEl.innerHTML = `<div class="auction-empty">当前暂无完全满足「高开 +1.5%～+5.5% 且放量」的低市值先锋（9:25 竞价开盘后将自动锁定前 5 名）。</div>`;
      return;
    }

    listEl.innerHTML = top5.map((v, idx) => `
      <div class="auction-card" data-focus-sector="${esc(v.sectorId)}" title="点击定位到「${esc(v.sectorName)}」赛道卡片">
        <div class="auction-top">
          <div class="auction-name-wrap">
            <span class="rank-num num">${idx + 1}</span>
            <strong>${esc(v.name)}</strong>
            <span class="si-mv num">${v.mv_yi != null ? `${v.mv_yi}亿` : '--'}</span>
          </div>
          <span class="auction-open num">竞价 ${fmtPct(v.open_pct)}</span>
        </div>
        <div class="auction-bottom">
          <span>${esc(v.sectorName)} · 量比 <strong class="num">${v.vol_ratio != null ? v.vol_ratio.toFixed(2) : '--'}</strong></span>
          <span class="num ${pctCls(v.pct)}">现 ${fmtPct(v.pct)}</span>
        </div>
        <div>
          ${v.quality === 'earnings'
            ? `<span class="quality-badge is-earnings">🏅 业绩支撑</span>`
            : `<span class="quality-badge is-sentiment">🔥 纯情绪博弈</span>`}
        </div>
      </div>
    `).join('');
  }

  /* ==================== 渲染：块 3 赛道双龙对照卡片 ==================== */
  function renderSectorCards(evaluatedSectors) {
    const stack = $('sectorsStack');
    if (!stack) return;

    let list = evaluatedSectors.filter((sec) => {
      if (state.statusFilter !== 'all' && sec.status !== state.statusFilter) return false;
      return true;
    });

    list.sort((a, b) => {
      // 1) 海外标杆 ≥+4% 发光置顶（按 PRD：早上不用到处翻新闻找主线）
      if (state.sortMode === 'pct' && a.isOverseasGlow !== b.isOverseasGlow) {
        return a.isOverseasGlow ? -1 : 1;
      }
      if (state.sortMode === 'rest') {
        if (b.restDays !== a.restDays) return b.restDays - a.restDays;
        return a.avgPct - b.avgPct;
      }
      return b.avgPct - a.avgPct;
    });

    if (!list.length) {
      stack.innerHTML = `<div class="auction-empty">当前筛选状态下暂无匹配赛道，可切换为「全部赛道」或点击右上角「+ 新增赛道」。</div>`;
      return;
    }

    stack.innerHTML = list.map((sec) => {
      const stCls = sec.status === 'resonance' ? 'is-resonance' : sec.status === 'solo' ? 'is-solo' : 'is-rest';
      return `
        <article class="sector-card ${sec.isOverseasGlow ? 'is-overseas-glow' : ''}" id="card_${esc(sec.id)}">
          <div class="sector-head">
            <div class="sector-head-left">
              <h2 class="sector-name">${esc(sec.name)}</h2>
              <span class="sector-pct num ${pctCls(sec.avgPct)}">板块 ${fmtPct(sec.avgPct)}</span>
              <span class="resonance-badge ${stCls}">${esc(sec.statusLabel)}</span>
              ${sec.isOverseasGlow
                ? `<span class="overseas-fire-badge">🔥 海外 ${esc(sec.overseas.label)} ${fmtPct(sec.overseas.pct)} · 已置顶</span>`
                : ''}
              <span class="rest-chip num">缩量休整 ${sec.restDays} 天</span>
            </div>
            <div class="sector-head-right">
              <span class="resonance-hint">${esc(sec.statusHint)}</span>
              <button type="button" class="btn-secondary-sm" data-edit-sector="${esc(sec.id)}">+ 编辑池</button>
            </div>
          </div>

          <div class="dual-grid">
            <!-- 左栏：定海神针（中军） -->
            <div class="dual-col">
              <div class="col-header">
                <span>🏛️ 左栏 · 定海神针（中军）</span>
                <span class="num ${pctCls(sec.anchorAvg)}">均涨 ${fmtPct(sec.anchorAvg)}</span>
              </div>
              ${sec.anchors.length ? sec.anchors.map((a) => {
                const maState = getAnchorStateLabel(a);
                return `
                  <div class="stock-item ${a.limitUp ? 'is-limitup' : ''}">
                    <div class="si-left">
                      <a class="si-name" href="https://quote.eastmoney.com/${esc(a.code.toLowerCase())}.html" target="_blank" rel="noopener noreferrer">${esc(a.name)}</a>
                      <span class="si-code num">${esc(a.code.slice(2))}</span>
                      <span class="si-mv num">${a.mv_yi != null ? `${Math.round(a.mv_yi)}亿` : '--'}</span>
                    </div>
                    <div class="si-right">
                      <span class="si-pct num ${pctCls(a.pct)}">${fmtPct(a.pct)}</span>
                      <span class="ma-pill ${maState.cls}">${esc(maState.text)}</span>
                    </div>
                  </div>
                `;
              }).join('') : `<div class="auction-empty">暂无中军标的，点击「+ 编辑池」添加</div>`}
            </div>

            <!-- 右栏：冲锋先锋（30-100亿低市值） -->
            <div class="dual-col">
              <div class="col-header">
                <span>⚡ 右栏 · 冲锋先锋（30–100亿低市值）</span>
                <span class="num ${pctCls(sec.vanAvg)}">均涨 ${fmtPct(sec.vanAvg)}</span>
              </div>
              ${sec.vanguards.length ? sec.vanguards.map((v) => {
                const isEarn = v.quality !== 'sentiment';
                return `
                  <div class="stock-item ${v.limitUp ? 'is-limitup' : ''}">
                    <div class="si-left">
                      <a class="si-name" href="https://quote.eastmoney.com/${esc(v.code.toLowerCase())}.html" target="_blank" rel="noopener noreferrer">${esc(v.name)}</a>
                      <span class="si-code num">${esc(v.code.slice(2))}</span>
                      <span class="si-mv num">${v.mv_yi != null ? `${v.mv_yi}亿` : '--'}</span>
                      ${v.open_pct != null ? `<span class="open-chip num" title="今日9:25开盘竞价涨幅">竞${v.open_pct > 0 ? '+' : ''}${v.open_pct.toFixed(1)}%</span>` : ''}
                    </div>
                    <div class="si-right">
                      ${v.limitUp ? '<span class="limitup-tag">涨停</span>' : ''}
                      <span class="si-pct num ${pctCls(v.pct)}">${fmtPct(v.pct)}</span>
                      <button type="button"
                        class="quality-badge ${isEarn ? 'is-earnings' : 'is-sentiment'}"
                        data-toggle-quality="${esc(sec.id)}|${esc(v.code)}"
                        title="${esc(v.quality_note || '点击一键切换成色徽章')}（点击可切换）">
                        ${isEarn ? '🏅 业绩支撑' : '🔥 纯情绪博弈'}
                      </button>
                    </div>
                  </div>
                `;
              }).join('') : `<div class="auction-empty">暂无低市值先锋，点击「+ 编辑池」添加</div>`}
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  /* ==================== 总渲染 ==================== */
  function renderAll() {
    updatePhaseBadge();
    const overseas = getEvaluatedOverseas();
    const overseasMap = new Map(overseas.map((o) => [o.id, o]));
    const evaluatedSectors = getActiveSectors().map((sec) => evaluateSector(sec, overseasMap));

    renderOverseasBar(overseas);
    renderAuctionBar(evaluatedSectors);
    renderSectorCards(evaluatedSectors);

    const rCnt = evaluatedSectors.filter((s) => s.status === 'resonance').length;
    const sCnt = evaluatedSectors.filter((s) => s.status === 'solo').length;
    const wCnt = evaluatedSectors.filter((s) => s.status === 'rest').length;
    const sumEl = $('resonanceSummary');
    if (sumEl) {
      sumEl.textContent = `🟢 真主升共振 ${rCnt} · 🟡 小票独舞 ${sCnt} · ⚪ 休整潜伏 ${wCnt}`;
    }
  }

  /* ==================== 赛道池编辑弹窗 ==================== */
  function openSectorEditor(sectorId) {
    const overseas = (state.baseData && state.baseData.overseas) || [];
    const sel = $('fSecOverseas');
    sel.innerHTML = `<option value="">（无海外对标）</option>` + overseas.map((o) => (
      `<option value="${esc(o.id)}">${esc(o.label)} · ${esc(o.company)} (${esc(o.ticker)})</option>`
    )).join('');

    if (sectorId) {
      const target = getActiveSectors().find((s) => s.id === sectorId);
      if (!target) return;
      state.isNewSector = false;
      state.draftSector = JSON.parse(JSON.stringify(target));
      $('sectorModalTitle').textContent = `编辑赛道池 · ${target.name}`;
      $('deleteSectorBtn').hidden = false;
    } else {
      state.isNewSector = true;
      state.draftSector = {
        id: `sec_custom_${Date.now()}`,
        name: '',
        subtitle: '',
        overseas_id: '',
        rest_days: 0,
        anchors: [],
        vanguards: [],
      };
      $('sectorModalTitle').textContent = '新增自定义赛道卡片';
      $('deleteSectorBtn').hidden = true;
    }

    $('editSectorId').value = state.draftSector.id;
    $('fSecName').value = state.draftSector.name || '';
    $('fSecSub').value = state.draftSector.subtitle || '';
    $('fSecOverseas').value = state.draftSector.overseas_id || '';
    $('addAnchorCode').value = '';
    $('addVanguardCode').value = '';
    renderEditorLists();
    $('sectorModal').hidden = false;
  }

  function renderEditorLists() {
    const d = state.draftSector;
    if (!d) return;

    $('editorAnchorList').innerHTML = d.anchors.length
      ? d.anchors.map((a, idx) => `
          <div class="editor-item">
            <div class="editor-item-left">
              <strong>${esc(a.name)}</strong>
              <span class="si-code num">${esc(a.code)}</span>
            </div>
            <button type="button" class="del-x" data-del-anchor="${idx}" title="移除">✕</button>
          </div>
        `).join('')
      : '<div class="text-muted" style="font-size:12px;padding:8px;">尚未添加中军</div>';

    $('editorVanguardList').innerHTML = d.vanguards.length
      ? d.vanguards.map((v, idx) => `
          <div class="editor-item">
            <div class="editor-item-left">
              <strong>${esc(v.name)}</strong>
              <span class="si-code num">${esc(v.code)}</span>
            </div>
            <div class="editor-item-right">
              <button type="button" class="quality-badge ${v.quality !== 'sentiment' ? 'is-earnings' : 'is-sentiment'}" data-flip-draft-q="${idx}">
                ${v.quality !== 'sentiment' ? '🏅 业绩支撑' : '🔥 纯情绪'}
              </button>
              <button type="button" class="del-x" data-del-van="${idx}" title="移除">✕</button>
            </div>
          </div>
        `).join('')
      : '<div class="text-muted" style="font-size:12px;padding:8px;">尚未添加低市值先锋</div>';
  }

  async function addStockToDraft(isVanguard) {
    const inputEl = isVanguard ? $('addVanguardCode') : $('addAnchorCode');
    const code = normalizeCode(inputEl.value);
    if (!code) { showToast('请输入有效的 6 位股票代码'); return; }

    const arr = isVanguard ? state.draftSector.vanguards : state.draftSector.anchors;
    if (arr.some((x) => x.code === code)) {
      showToast('该标的已在当前栏位中');
      return;
    }

    await fetchGtimgSymbols([code], false);
    const live = state.liveAQuotes.get(code);
    const name = (live && live.name) || code;

    if (isVanguard) {
      const q = $('addVanguardQuality').value;
      arr.push({
        code,
        name,
        quality: q,
        quality_note: q === 'earnings' ? '手动标记：主业盈利与订单支撑' : '手动标记：短线情绪博弈，严守止损',
        price: live ? live.price : null,
        pct: live ? live.pct : 0,
        open_pct: live ? live.open_pct : 0,
        mv_yi: live ? live.mv_yi : null,
        vol_ratio: live ? live.vol_ratio : 1.0,
      });
    } else {
      arr.push({
        code,
        name,
        price: live ? live.price : null,
        pct: live ? live.pct : 0,
        open_pct: live ? live.open_pct : 0,
        mv_yi: live ? live.mv_yi : null,
        vol_ratio: live ? live.vol_ratio : 1.0,
        above_ma: true,
      });
    }

    inputEl.value = '';
    renderEditorLists();
    showToast(`已加入 ${name} (${code})`);
  }

  /* ==================== 加载与事件绑定 ==================== */
  async function loadBaseData() {
    let payload = null;
    try {
      const resp = await fetch(`./data.json?t=${Date.now()}`, { cache: 'no-store' });
      if (resp.ok) payload = await resp.json();
    } catch (e) { /* fallback */ }
    if (!payload && window.__SECTOR_DRAGONS_FALLBACK__) {
      payload = window.__SECTOR_DRAGONS_FALLBACK__;
    }
    if (!payload) {
      showToast('数据加载失败，请先运行 fetch_dragons.py');
      return;
    }
    state.baseData = payload;
    const savedCustom = loadJson(STORAGE_KEYS.SECTORS, null);
    if (Array.isArray(savedCustom) && savedCustom.length > 0) {
      state.sectorsConfig = savedCustom;
    }
    const metaEl = $('metaGenerated');
    if (metaEl && payload.meta) {
      metaEl.textContent = `快照 ${payload.meta.generated_at || '--'}`;
    }
    renderAll();
    refreshAllLiveQuotes(false);
  }

  function startAutoTimer() {
    if (state.timerId) clearInterval(state.timerId);
    state.timerId = setInterval(() => {
      if (!state.autoRefresh) return;
      state.countdown -= 1;
      if (state.countdown <= 0) {
        state.countdown = 45;
        refreshAllLiveQuotes(false);
      }
      const lbl = $('autoBtnLabel');
      if (lbl) lbl.textContent = `自动同步 · ${state.countdown}s`;
    }, 1000);
  }

  function bindEvents() {
    $('themeBtn').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next, true);
      showToast(next === 'dark' ? '已切换深色终端模式' : '已切换浅色模式');
    });

    $('liveQuoteBtn').addEventListener('click', () => refreshAllLiveQuotes(true));

    $('autoBtn').addEventListener('click', () => {
      state.autoRefresh = !state.autoRefresh;
      $('autoBtn').classList.toggle('is-active', state.autoRefresh);
      $('autoBtnLabel').textContent = state.autoRefresh ? `自动同步 · ${state.countdown}s` : '自动同步已暂停';
    });

    $('toggleFilteredBtn').addEventListener('click', () => {
      state.showFilteredPits = !state.showFilteredPits;
      renderAll();
    });

    $('sortModeGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sort]');
      if (!btn) return;
      state.sortMode = btn.dataset.sort;
      $('sortModeGroup').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderAll();
    });

    $('statusFilterGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-status]');
      if (!btn) return;
      state.statusFilter = btn.dataset.status;
      $('statusFilterGroup').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderAll();
    });

    $('addSectorBtn').addEventListener('click', () => openSectorEditor(null));
    $('addAnchorBtn').addEventListener('click', () => addStockToDraft(false));
    $('addVanguardBtn').addEventListener('click', () => addStockToDraft(true));

    $('saveSectorBtn').addEventListener('click', () => {
      const name = $('fSecName').value.trim();
      if (!name) { showToast('请输入赛道名称'); return; }
      state.draftSector.name = name;
      state.draftSector.subtitle = $('fSecSub').value.trim();
      state.draftSector.overseas_id = $('fSecOverseas').value;

      const list = JSON.parse(JSON.stringify(getActiveSectors()));
      const idx = list.findIndex((x) => x.id === state.draftSector.id);
      if (idx >= 0) list[idx] = state.draftSector;
      else list.unshift(state.draftSector);

      saveSectorsConfig(list);
      $('sectorModal').hidden = true;
      renderAll();
      refreshAllLiveQuotes(false);
      showToast(`已保存赛道「${name}」`);
    });

    $('deleteSectorBtn').addEventListener('click', () => {
      if (!state.draftSector) return;
      const list = getActiveSectors().filter((x) => x.id !== state.draftSector.id);
      saveSectorsConfig(list);
      $('sectorModal').hidden = true;
      renderAll();
      showToast(`已删除赛道「${state.draftSector.name}」`);
    });

    // 全局事件代理
    document.body.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) {
        $(closeBtn.dataset.closeModal).hidden = true;
        return;
      }

      const editBtn = e.target.closest('[data-edit-sector]');
      if (editBtn) {
        openSectorEditor(editBtn.dataset.editSector);
        return;
      }

      const focusEl = e.target.closest('[data-focus-sector]');
      if (focusEl && focusEl.dataset.focusSector) {
        const card = $(`card_${focusEl.dataset.focusSector}`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.remove('is-flash');
          void card.offsetWidth;
          card.classList.add('is-flash');
        }
        return;
      }

      // 快速切换右栏先锋成色徽章
      const qBtn = e.target.closest('[data-toggle-quality]');
      if (qBtn) {
        const [secId, code] = qBtn.dataset.toggleQuality.split('|');
        const list = JSON.parse(JSON.stringify(getActiveSectors()));
        const sec = list.find((x) => x.id === secId);
        if (sec) {
          const van = (sec.vanguards || []).find((v) => v.code === code);
          if (van) {
            van.quality = van.quality === 'sentiment' ? 'earnings' : 'sentiment';
            saveSectorsConfig(list);
            renderAll();
            showToast(`${van.name} 已切换为「${van.quality === 'earnings' ? '🏅 业绩支撑' : '🔥 纯情绪博弈'}」`);
          }
        }
        return;
      }

      // 编辑器内删项 / 切换成色
      const delA = e.target.closest('[data-del-anchor]');
      if (delA && state.draftSector) {
        state.draftSector.anchors.splice(Number(delA.dataset.delAnchor), 1);
        renderEditorLists();
        return;
      }
      const delV = e.target.closest('[data-del-van]');
      if (delV && state.draftSector) {
        state.draftSector.vanguards.splice(Number(delV.dataset.delVan), 1);
        renderEditorLists();
        return;
      }
      const flipQ = e.target.closest('[data-flip-draft-q]');
      if (flipQ && state.draftSector) {
        const v = state.draftSector.vanguards[Number(flipQ.dataset.flipDraftQ)];
        if (v) {
          v.quality = v.quality === 'sentiment' ? 'earnings' : 'sentiment';
          renderEditorLists();
        }
      }
    });

    // 备份导入导出
    $('backupBtn').addEventListener('click', () => { $('backupModal').hidden = false; });

    $('exportJsonBtn').addEventListener('click', () => {
      const payload = {
        exported_at: new Date().toISOString(),
        sectors: getActiveSectors(),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sector-dragons-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('已导出赛道双龙榜配置');
    });

    $('importJsonInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || '{}'));
          if (Array.isArray(parsed.sectors) && parsed.sectors.length) {
            saveSectorsConfig(parsed.sectors);
            $('backupModal').hidden = true;
            renderAll();
            refreshAllLiveQuotes(false);
            showToast(`已恢复 ${parsed.sectors.length} 条赛道配置`);
          } else {
            showToast('文件中未找到有效赛道数据');
          }
        } catch (err) {
          showToast('JSON 格式有误');
        }
      };
      reader.readAsText(file);
    });

    $('resetAllBtn').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.SECTORS);
      state.sectorsConfig = null;
      $('backupModal').hidden = true;
      renderAll();
      showToast('已恢复默认 6 大核心赛道');
    });

    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => { if (e.target === bd) bd.hidden = true; });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-backdrop').forEach((bd) => { bd.hidden = true; });
      }
    });
  }

  bindEvents();
  loadBaseData();
  startAutoTimer();
})();
