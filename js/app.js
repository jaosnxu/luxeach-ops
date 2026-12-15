(function () {
  "use strict";

  const STATE = {
    account: null,       // { email, label, role, defaultDept }
    dekKey: null,        // CryptoKey (AES-256-GCM)
    dekB64: "",
    cloudCfg: null,      // { gistId, token, fileName }
    ledger: null,
    activeDeskTab: "overview",
    activeMobTab: "cockpit",
    localApiAvailable: false,
    sim: { myDailyOrders: 25, sgDailyOrders: 10, boxerSharePct: 40, creatorSharePct: 60, adSharePct: 25 }
  };

  const SESSION_KEY = "luxeach_ops_session_v1";
  const CACHE_LEDGER_KEY = "luxeach_ops_cached_enc_v1";

  /* ======================== CRYPTO & CLOUD SYNC ENGINE ======================== */
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }
  function bytesToB64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = "";
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin);
  }

  async function deriveKek(password, saltB64, iterations) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: b64ToBytes(saltB64), iterations: iterations || 150000, hash: "SHA-256" },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
  }

  async function unlockWithPassword(email, password) {
    const vault = window.LUXEACH_VAULT;
    if (!vault) throw new Error("加密账本未加载");
    const env = vault.envelopes.find((e) => e.email === email);
    if (!env) throw new Error("未找到该席位");

    const kek = await deriveKek(password, env.salt, vault.kdf.iterations);
    const rawDekBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(env.iv) },
      kek,
      b64ToBytes(env.wrappedDek)
    );
    const dekB64 = bytesToB64(rawDekBuf);
    const dekKey = await crypto.subtle.importKey("raw", rawDekBuf, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);

    const bundlePlain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(vault.payload.iv) },
      dekKey,
      b64ToBytes(vault.payload.ct)
    );
    const bundle = JSON.parse(new TextDecoder().decode(bundlePlain));
    return {
      account: { email: env.email, label: env.label, role: env.role, defaultDept: env.defaultDept },
      dekKey,
      dekB64,
      cloudCfg: bundle.cloud,
      seedLedger: bundle.seedLedger
    };
  }

  async function restoreFromSavedSession(saved) {
    const vault = window.LUXEACH_VAULT;
    const rawDek = b64ToBytes(saved.dekB64);
    const dekKey = await crypto.subtle.importKey("raw", rawDek, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    const bundlePlain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(vault.payload.iv) },
      dekKey,
      b64ToBytes(vault.payload.ct)
    );
    const bundle = JSON.parse(new TextDecoder().decode(bundlePlain));
    return {
      account: saved.account,
      dekKey,
      dekB64: saved.dekB64,
      cloudCfg: bundle.cloud,
      seedLedger: bundle.seedLedger
    };
  }

  async function encryptJsonWithDek(obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(obj));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, STATE.dekKey, plain);
    return { iv: bytesToB64(iv), ct: bytesToB64(ct) };
  }

  async function decryptJsonWithDek(encObj) {
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(encObj.iv) },
      STATE.dekKey,
      b64ToBytes(encObj.ct)
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }

  async function checkLocalApi() {
    if (location.hostname !== "127.0.0.1" && location.hostname !== "localhost") return false;
    try {
      const r = await fetch("/api/health", { cache: "no-store" });
      if (!r.ok) return false;
      const j = await r.json();
      return Boolean(j && j.ok);
    } catch (_) {
      return false;
    }
  }

  async function pullLatestLedger(fallbackSeed) {
    STATE.localApiAvailable = await checkLocalApi();
    let bestLedger = fallbackSeed;
    let sourceLabel = "内置封板底账";

    // 1. Try local Mac disk ledger if running via 启动本机完整运营系统.command
    if (STATE.localApiAvailable) {
      try {
        const lr = await fetch("/api/local-ledger", { cache: "no-store" });
        if (lr.ok) {
          const lj = await lr.json();
          if (lj.ok && lj.ledger) {
            bestLedger = lj.ledger;
            sourceLabel = "本机硬盘真账本";
          }
        }
      } catch (_) {}
    }

    // 2. Try encrypted Cloud Gist ledger
    if (STATE.cloudCfg && STATE.cloudCfg.gistId && STATE.cloudCfg.token) {
      try {
        const cr = await fetch("https://api.github.com/gists/" + STATE.cloudCfg.gistId, {
          headers: {
            Authorization: "Bearer " + STATE.cloudCfg.token,
            Accept: "application/vnd.github+json"
          },
          cache: "no-store"
        });
        if (cr.ok) {
          const gist = await cr.json();
          const fileObj = gist.files && gist.files[STATE.cloudCfg.fileName];
          if (fileObj && fileObj.content) {
            const parsed = JSON.parse(fileObj.content);
            const cloudLedger = await decryptJsonWithDek(parsed);
            const localTime = (bestLedger.meta && bestLedger.meta.updatedAt) || "";
            const cloudTime = (cloudLedger.meta && cloudLedger.meta.updatedAt) || "";
            if (cloudTime >= localTime) {
              bestLedger = cloudLedger;
              sourceLabel = STATE.localApiAvailable ? "本机 + 云端加密账本已对齐" : "云端加密真账本实时同步";
            }
          }
        }
      } catch (_) {
        // Fallback to local encrypted cache if offline
        const cachedRaw = localStorage.getItem(CACHE_LEDGER_KEY);
        if (cachedRaw) {
          try {
            const cachedEnc = JSON.parse(cachedRaw);
            bestLedger = await decryptJsonWithDek(cachedEnc);
            sourceLabel = "离线加密缓存账本";
          } catch (_e) {}
        }
      }
    }

    updateSyncBadge(sourceLabel);
    return bestLedger;
  }

  async function saveLedger(actionDesc, deptName) {
    const now = formatNow();
    STATE.ledger.meta.updatedAt = now;
    STATE.ledger.meta.updatedBy = STATE.account.label;

    if (actionDesc) {
      STATE.ledger.auditLogs.unshift({
        time: now,
        actor: STATE.account.label,
        seat: STATE.account.email,
        dept: deptName || "总控台",
        action: actionDesc
      });
    }

    renderAll();
    updateSyncBadge("正在同步云端真账本...");

    // Save encrypted local browser cache
    try {
      const encLocal = await encryptJsonWithDek(STATE.ledger);
      localStorage.setItem(CACHE_LEDGER_KEY, JSON.stringify(encLocal));
    } catch (_) {}

    // Save to local Mac server if available
    if (STATE.localApiAvailable) {
      try {
        await fetch("/api/local-ledger", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ledger: STATE.ledger })
        });
      } catch (_) {}
    }

    // Save encrypted payload to private Cloud Gist
    let cloudSaved = false;
    if (STATE.cloudCfg && STATE.cloudCfg.gistId && STATE.cloudCfg.token) {
      try {
        const encCloud = await encryptJsonWithDek(STATE.ledger);
        const payload = {
          schema: "luxeach-ops-cloud-v1",
          updatedAt: now,
          iv: encCloud.iv,
          ct: encCloud.ct
        };
        const res = await fetch("https://api.github.com/gists/" + STATE.cloudCfg.gistId, {
          method: "PATCH",
          headers: {
            Authorization: "Bearer " + STATE.cloudCfg.token,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            files: {
              [STATE.cloudCfg.fileName]: { content: JSON.stringify(payload, null, 2) }
            }
          })
        });
        cloudSaved = res.ok;
      } catch (_) {}
    }

    updateSyncBadge(cloudSaved ? "云端真账本已同步 · " + now.slice(11) : (STATE.localApiAvailable ? "本机真账本已保存 · " + now.slice(11) : "已加密保存至本地 · " + now.slice(11)));
    showToast("已写入真账本并留痕：" + (actionDesc || "数据已更新"));
  }

  /* ======================== HELPERS & CALCULATIONS ======================== */
  function formatNow() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtCny(n) {
    const num = Number(n || 0);
    const sign = num < 0 ? "-" : "";
    return sign + "¥" + Math.abs(num).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function showToast(msg) {
    const el = document.getElementById("toast-bar");
    if (!el) return;
    el.textContent = msg;
    el.style.display = "block";
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.style.display = "none"; }, 2800);
  }

  function updateSyncBadge(text) {
    const s1 = document.getElementById("sync-status-sidebar");
    const s2 = document.getElementById("mob-sync-label");
    if (s1) s1.textContent = text;
    if (s2) s2.textContent = text;
  }

  function calcStockDays(item) {
    const total = Number(item.inStock || 0);
    const sales = Number(item.dailySales7d || 0);
    if (total <= 0) return 0;
    if (sales <= 0) return 999; // 备货已入仓尚未开售消耗
    return Math.round((total / sales) * 10) / 10;
  }

  function calcCreatorOverdueDays(cr) {
    if (!cr.deliveredDate || cr.videoUrl) return 0;
    const diffMs = Date.now() - new Date(cr.deliveredDate + "T00:00:00").getTime();
    return Math.max(0, Math.floor(diffMs / 86400000));
  }

  function evaluateAdLight(camp) {
    const L = STATE.ledger;
    const fx = camp.market === "SG" ? L.meta.fx.SGD_CNY : L.meta.fx.MYR_CNY;
    // Break-even CPA cap from Dept 4 pricing matrix
    const capLocal = camp.product === "boxers"
      ? (camp.market === "SG" ? 11.35 : 30.60)
      : (camp.market === "SG" ? 5.73 : 14.75);
    const spend = Number(camp.spendLocal || 0);
    const gmv = Number(camp.gmvLocal || 0);
    const orders = Number(camp.orders || 0);
    const roi = spend > 0 ? gmv / spend : 0;
    const cpa = orders > 0 ? spend / orders : spend;

    if (orders === 0 && spend >= capLocal * 1.5) {
      return { light: "red", label: "红灯 · 空烧一刀停", roi, cpa, capLocal, suggestAddLocal: 0, actionText: "烧超1.5倍保本价仍0单，立即关停止损" };
    }
    if (roi >= 5.0 && cpa <= capLocal) {
      const addBudget = Math.round(spend * 0.5);
      return { light: "green", label: "绿灯 · 赚钱加投", roi, cpa, capLocal, suggestAddLocal: addBudget, rechargeCny: Math.round((spend + addBudget) * fx), actionText: `建议明日加投 +${camp.currency} ${addBudget}（需备充值约 ¥${Math.round((spend + addBudget) * fx)}）` };
    }
    if (roi < 3.2) {
      return { light: "red", label: "红灯 · ROI破底关停", roi, cpa, capLocal, suggestAddLocal: 0, actionText: "投产比低于 3.2 保本红线，立即关停计划" };
    }
    return { light: "amber", label: "黄灯 · 观察换前3秒", roi, cpa, capLocal, suggestAddLocal: 0, actionText: "维持原小预算观察24h，交第2部内容组换前3秒开头" };
  }

  function computeCompanySummary() {
    const L = STATE.ledger;
    const fx = L.meta.fx;

    // Store daily totals
    let todayOrders = 0;
    let todayGrossCny = 0;
    let todayNetSalesProfitCny = 0;

    L.storeOps.stores.forEach((st) => {
      const rate = st.currency === "SGD" ? fx.SGD_CNY : fx.MYR_CNY;
      const gmvCny = Number(st.gmvLocalToday || 0) * rate;
      const orders = Number(st.ordersToday || 0);
      todayOrders += orders;
      todayGrossCny += gmvCny;
      if (orders > 0 && gmvCny > 0) {
        // Real deduction: average landed product+V3.0 pack (~¥35.1) + cross-border ship + platform fee + creator comm + 4% return reserve
        const avgProductCost = 35.10 * orders;
        const shipCost = (st.country === "SG" ? 20.0 : 14.0) * orders;
        const platFee = gmvCny * (st.feeRatePct / 100);
        const creatorFee = st.platform === "TikTok Shop" ? gmvCny * 0.15 : 0; // blended organic + 25% creator
        const returnLoss = gmvCny * 0.04;
        todayNetSalesProfitCny += (gmvCny - avgProductCost - shipCost - platFee - creatorFee - returnLoss);
      }
    });

    // Deduct today's ad spend from active campaigns
    let todayAdSpendCny = 0;
    let redAds = 0;
    let greenAds = 0;
    L.marketingGrowth.adCampaigns.forEach((c) => {
      if (c.status !== "stopped") {
        const rate = c.market === "SG" ? fx.SGD_CNY : fx.MYR_CNY;
        todayAdSpendCny += Number(c.spendLocal || 0) * rate;
      }
      const ev = evaluateAdLight(c);
      if (ev.light === "red" && c.status !== "stopped") redAds++;
      if (ev.light === "green") greenAds++;
    });

    const todayTrueNetCny = todayNetSalesProfitCny - todayAdSpendCny;

    // Ledger realized cashflow
    let realizedOutflowCny = 0;
    let lockedBudgetCny = 0;
    let realizedInflowCny = 0;
    L.finance.ledgerEntries.forEach((e) => {
      const amt = Number(e.amountCny || 0);
      if (amt < 0) realizedOutflowCny += Math.abs(amt);
      if (amt > 0) realizedInflowCny += amt;
      if (e.plannedCny) lockedBudgetCny += Number(e.plannedCny);
    });
    const availableCashCny = Number(L.finance.cashReserveBudgetCny || 30000) - realizedOutflowCny + realizedInflowCny;

    // Stock red alerts (< 15 days)
    const stockRedSkus = L.supplyChain.inventory.filter((i) => calcStockDays(i) < 15);
    const pendingApprovals = L.approvals.filter((a) => a.status === "pending");
    const pendingVisuals = L.contentStudio.assets.filter((a) => a.bossDecision === 0);
    const trademarkReds = L.brandPr.trademarks.filter((t) => t.status === "red");
    const overdueCreators = L.creatorHub.creators.filter((c) => calcCreatorOverdueDays(c) >= 7);
    const pendingSampleCreators = L.creatorHub.creators.filter((c) => c.stage === "wait_boss");

    const totalDecideCount = pendingApprovals.length + pendingVisuals.length + pendingSampleCreators.length + redAds;

    return {
      todayOrders,
      todayGrossCny,
      todayAdSpendCny,
      todayTrueNetCny,
      availableCashCny,
      realizedOutflowCny,
      lockedBudgetCny,
      stockRedSkus,
      pendingApprovals,
      pendingVisuals,
      trademarkReds,
      overdueCreators,
      pendingSampleCreators,
      redAds,
      greenAds,
      totalDecideCount
    };
  }

  /* ======================== DESKTOP RENDERERS (9 TABS) ======================== */
  const TAB_TITLES = {
    overview: "老板总驾驶舱（全盘真净利 · 红灯警报 · 一键拍板）",
    workstations: "7 大部门人机工位与全量操作留痕",
    dept1: "第 1 部 · 供应链与集运履约部（源头厂 / V3.0包材 / 15天库存红线）",
    dept2: "第 2 部 · 内容与视觉生产部（4固定数字人 / 4产线 / 老板 1·2·3 审片台）",
    dept3: "第 3 部 · 品牌品宣与官网门面部（luxeach.com 7屏 / 4官方号 / 公关与商标）",
    dept4: "第 4 部 · 四店货架与客服运营部（TikTok+Lazada 新马4店 / 三层定价 / 满200单停券）",
    dept5: "第 5 部 · 达人拓客与建联部（新马分城市无限活水线 / 签收7天自动催片）",
    dept6: "第 6 部 · 营销策划与投流增长部（发薪日作战日历 / A-B赛马 / 保本红绿灯）",
    dept7: "第 7 部 · 数据分析与财务总控室（全扣穿真总账 / 动态沙盘 / 5大深度分析）"
  };

  function updateBadges(sum) {
    const setBadge = (id, text, isRed) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = text;
      el.classList.toggle("alert-red", Boolean(isRed));
    };
    setBadge("badge-approvals", sum.totalDecideCount, sum.totalDecideCount > 0);
    setBadge("badge-seats", STATE.ledger.workstations.length, false);
    setBadge("badge-dept1", sum.stockRedSkus.length + "警报", sum.stockRedSkus.length > 0);
    setBadge("badge-dept2", sum.pendingVisuals.length + "待审", sum.pendingVisuals.length > 0);
    setBadge("badge-dept3", sum.trademarkReds.length > 0 ? "商标红灯" : "正常", sum.trademarkReds.length > 0);
    setBadge("badge-dept4", "4店", false);
    setBadge("badge-dept5", sum.overdueCreators.length > 0 ? sum.overdueCreators.length + "催片" : STATE.ledger.creatorHub.creators.length + "人", sum.overdueCreators.length > 0);
    setBadge("badge-dept6", sum.redAds > 0 ? sum.redAds + "停投" : "红绿灯", sum.redAds > 0);
    const mobDot = document.getElementById("mob-dot-decide");
    if (mobDot) mobDot.textContent = sum.totalDecideCount;
  }

  function renderDesktop() {
    const sum = computeCompanySummary();
    updateBadges(sum);
    const titleEl = document.getElementById("desk-page-title");
    if (titleEl) titleEl.textContent = TAB_TITLES[STATE.activeDeskTab] || "老板总驾驶舱";

    const box = document.getElementById("desk-view-container");
    if (!box) return;

    switch (STATE.activeDeskTab) {
      case "overview": box.innerHTML = renderDeskOverview(sum); break;
      case "workstations": box.innerHTML = renderDeskWorkstations(sum); break;
      case "dept1": box.innerHTML = renderDeskDept1(sum); break;
      case "dept2": box.innerHTML = renderDeskDept2(sum); break;
      case "dept3": box.innerHTML = renderDeskDept3(sum); break;
      case "dept4": box.innerHTML = renderDeskDept4(sum); break;
      case "dept5": box.innerHTML = renderDeskDept5(sum); break;
      case "dept6": box.innerHTML = renderDeskDept6(sum); break;
      case "dept7": box.innerHTML = renderDeskDept7(sum); break;
      default: box.innerHTML = renderDeskOverview(sum);
    }
  }

  function renderDeskOverview(sum) {
    const L = STATE.ledger;
    const pendingAprRows = L.approvals.map((a) => `
      <tr>
        <td><span class="badge ${a.level === "red" ? "badge-red" : "badge-amber"}">${a.level === "red" ? "红灯急办" : "重要节点"}</span></td>
        <td><strong>${esc(a.dept)}</strong><div style="font-size:11.5px;color:var(--ink-muted);">${esc(a.owner)} · ${esc(a.createdAt)}</div></td>
        <td>
          <div style="font-weight:700;">${esc(a.title)}</div>
          <div style="font-size:12px;color:var(--ink-secondary);margin-top:2px;">${esc(a.detail)}</div>
        </td>
        <td class="mono">${a.amountCny > 0 ? "预算 " + fmtCny(a.amountCny) : "零费用放行"}</td>
        <td>
          ${a.status === "pending" ? `
            <div style="display:flex;gap:6px;">
              <button class="btn btn-sm btn-green" data-action="approve-item" data-id="${esc(a.id)}" data-decision="approved">批准执行</button>
              <button class="btn btn-sm" data-action="approve-item" data-id="${esc(a.id)}" data-decision="deferred">暂缓</button>
            </div>
          ` : `<span class="badge ${a.status === "approved" ? "badge-green" : "badge-neutral"}">${a.status === "approved" ? "老板已批准" : "已暂缓"}</span>`}
        </td>
      </tr>
    `).join("");

    return `
      <div class="kpi-grid">
        <div class="kpi-card border-mint">
          <div class="kpi-label"><span>今日四店全扣穿真实净利</span><span class="badge badge-mint">${sum.todayOrders > 0 ? sum.todayOrders + " 单实单" : "0 虚构假账"}</span></div>
          <div class="kpi-value">${fmtCny(sum.todayTrueNetCny)}</div>
          <div class="kpi-note">当日实收 ${fmtCny(sum.todayGrossCny)} · 广告消耗 ${fmtCny(sum.todayAdSpendCny)}（四店提交开店中）</div>
        </div>
        <div class="kpi-card border-ink">
          <div class="kpi-label"><span>启动准备金可用余额</span><span class="badge badge-neutral">真账现金池</span></div>
          <div class="kpi-value">${fmtCny(sum.availableCashCny)}</div>
          <div class="kpi-note">已付国内商标公证 ${fmtCny(sum.realizedOutflowCny)} · 已锁待付预算 ${fmtCny(sum.lockedBudgetCny)}</div>
        </div>
        <div class="kpi-card border-red">
          <div class="kpi-label"><span>集运仓库存 &lt; 15 天红灯数</span><span class="badge ${sum.stockRedSkus.length > 0 ? "badge-red" : "badge-green"}">${sum.stockRedSkus.length > 0 ? "首单待备货" : "库存安全"}</span></div>
          <div class="kpi-value">${sum.stockRedSkus.length} / ${L.supplyChain.inventory.length} 规格</div>
          <div class="kpi-note">白样实装称重 &lt; 440g 验过后发首单入国内集运仓</div>
        </div>
        <div class="kpi-card border-red">
          <div class="kpi-label"><span>待老板一键拍板事项</span><span class="badge ${sum.totalDecideCount > 0 ? "badge-red" : "badge-green"}">${sum.totalDecideCount} 项待批</span></div>
          <div class="kpi-value">${sum.totalDecideCount} 项</div>
          <div class="kpi-note">跨部红灯 ${sum.pendingApprovals.length} 项 · 待审新视觉 ${sum.pendingVisuals.length} 张 · 待批寄样 ${sum.pendingSampleCreators.length} 人</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">老板每日唯一拍板中心（电脑与手机随身掌机实时同步）</h3>
            <div class="panel-desc">所有动钱、发样、换商标代理、新图上架动作全部收拢在此，未获你点头严禁越权执行</div>
          </div>
          <button class="btn btn-sm btn-mint" data-jump="dept2">前往审片台（${sum.pendingVisuals.length} 张待审 1/2/3）</button>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>缓急灯号</th><th>提报部门与工位</th><th>待拍板事项与执行标准</th><th>涉及预算</th><th>老板拍板</th></tr>
            </thead>
            <tbody>${pendingAprRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">全公司 7 大联动部门今日运转全景（点击任意部门直达台账）</h3>
            <div class="panel-desc">从诸暨/中山工厂 → 内容数字人工厂 → 官网品宣 → 新马四店 → 分城市达人 → 赛马投流 → 穿透财务总账</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>部门编号与名称</th><th>核心解决命门</th><th>值守人机席位</th><th>当前关键指标与灯号</th><th>直达操作</th></tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>第 1 部 · 供应链与集运履约</strong></td>
                <td>保真材实料、V3.0包材≤¥9/套、毛重&lt;440g、集运仓不断码</td>
                <td>供应链岗 + 阿万</td>
                <td><span class="badge badge-amber">6家核心厂与刀模已锁 · ${sum.stockRedSkus.length}规格待首单入仓</span></td>
                <td><button class="btn btn-sm" data-jump="dept1">进入供应链台账</button></td>
              </tr>
              <tr>
                <td><strong>第 2 部 · 内容与视觉生产部</strong></td>
                <td>4位固定数字人、官网大片、门店9图、达人二创切片弹药库</td>
                <td>内容主理 + LibTV双锚点</td>
                <td><span class="badge ${sum.pendingVisuals.length > 0 ? "badge-amber" : "badge-green"}">已收录封板 ${L.contentStudio.assets.filter(a=>a.bossDecision===1).length} 组 · 待老板审片 ${sum.pendingVisuals.length} 组</span></td>
                <td><button class="btn btn-sm" data-jump="dept2">进入审片与排产</button></td>
              </tr>
              <tr>
                <td><strong>第 3 部 · 品牌品宣与官网部</strong></td>
                <td>管 luxeach.com 7屏内容、4官方社媒号、pr邮箱与新马25类商标</td>
                <td>品宣专员 + 阿万巡检</td>
                <td><span class="badge ${sum.trademarkReds.length > 0 ? "badge-red" : "badge-green"}">官网V15.4绿锁在线 · 新马商标代理超40h红灯催办</span></td>
                <td><button class="btn btn-sm" data-jump="dept3">进入品宣与官网</button></td>
              </tr>
              <tr>
                <td><strong>第 4 部 · 四店货架与客服部</strong></td>
                <td>管 TikTok新马 + Lazada新马 4店转化率、早鸟满200单停券与好评</td>
                <td>四店运营岗 + 机器人监控</td>
                <td><span class="badge badge-mint">三层定价与保本线已锁 · 本周提交4店审核</span></td>
                <td><button class="btn btn-sm" data-jump="dept4">进入四店货架</button></td>
              </tr>
              <tr>
                <td><strong>第 5 部 · 分城市活水达人部</strong></td>
                <td>新马8城消费网格+泰印2扩展格前找后验、25%高佣、签收7天催片</td>
                <td>OpenClaw机器人 + 达人BD</td>
                <td><span class="badge ${sum.overdueCreators.length > 0 ? "badge-red" : "badge-green"}">10城网格就绪 · 在库达人 ${L.creatorHub.creators.length} 人 · 逾期 ${sum.overdueCreators.length} 人</span></td>
                <td><button class="btn btn-sm" data-jump="dept5">进入城市达人网</button></td>
              </tr>
              <tr>
                <td><strong>第 6 部 · 营销策划与投流部</strong></td>
                <td>新马发薪日/礼袋季活动、前3秒A/B赛马、保本CPA与ROI红绿灯</td>
                <td>投流专员 + OpenClaw账单哨兵</td>
                <td><span class="badge ${sum.redAds > 0 ? "badge-red" : "badge-green"}">绿灯计划 ${sum.greenAds} 条 · 红灯待停 ${sum.redAds} 条</span></td>
                <td><button class="btn btn-sm" data-jump="dept6">进入赛马投流台</button></td>
              </tr>
              <tr>
                <td><strong>第 7 部 · 财务总账与5大分析</strong></td>
                <td>8项成本全扣穿算真净利、动态保本沙盘、5大跨部门深度体检</td>
                <td>Jason（老板） + 阿万总控</td>
                <td><span class="badge badge-green">实盘真账 0 水分 · 支持一键导 Excel 备份</span></td>
                <td><button class="btn btn-sm" data-jump="dept7">进入总账与5大分析</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskWorkstations() {
    const L = STATE.ledger;
    const seatRows = L.workstations.map((w) => `
      <tr>
        <td><span class="mono" style="font-weight:700;">${esc(w.id)}</span></td>
        <td><strong>${esc(w.name)}</strong><div style="font-size:11.5px;color:var(--ink-muted);">${esc(w.role)}</div></td>
        <td><span class="badge ${w.type === "bot" ? "badge-mint" : (w.type === "bot_slot" ? "badge-amber" : "badge-neutral")}">${w.type === "bot" ? "在岗机器人" : (w.type === "bot_slot" ? "通用插卡口" : "人工专员席")}</span></td>
        <td class="mono">${esc(w.account)}</td>
        <td><span class="badge badge-green">${esc(w.status)}</span></td>
        <td>${esc(w.todayDone)}</td>
        <td>
          <button class="btn btn-sm" data-action="dispatch-seat" data-seat="${esc(w.name)}">派发工单指令</button>
        </td>
      </tr>
    `).join("");

    const logRows = L.auditLogs.slice(0, 30).map((log) => `
      <tr>
        <td class="mono" style="white-space:nowrap;font-size:12px;">${esc(log.time)}</td>
        <td><strong>${esc(log.actor)}</strong></td>
        <td><span class="badge badge-neutral">${esc(log.dept)}</span></td>
        <td>${esc(log.action)}</td>
      </tr>
    `).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">全公司人机同台工位编组（人工专员独立账号 + 阿万 + OpenClaw + 通用外部机器人插卡位）</h3>
            <div class="panel-desc">机器人与人工专员共用同一本加密云端真账本；本机可通过 bot_cli.mjs 直接向第 5 部推达人、向第 1 部改库存、向第 6 部推投流账单</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>工位编号</th><th>在岗成员与职责</th><th>工位属性</th><th>登录账号 / 通道标识</th><th>当前状态</th><th>今日已完成实绩</th><th>派活调度</th></tr>
            </thead>
            <tbody>${seatRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">全公司人机操作留痕流水（谁在几点改了哪笔账一目了然）</h3>
            <div class="panel-desc">展示最近 30 条跨端与机器人同步记录</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>发生时间</th><th>执行人 / 机器人</th><th>所属板块</th><th>具体变更内容</th></tr>
            </thead>
            <tbody>${logRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskDept1() {
    const L = STATE.ledger;
    const facRows = L.supplyChain.factories.map((f, idx) => `
      <tr>
        <td><strong>${esc(f.category)}</strong></td>
        <td><div style="font-weight:700;">${esc(f.name)}</div><div style="font-size:11.5px;color:var(--ink-muted);">${esc(f.contact)}</div></td>
        <td style="max-width:340px;">${esc(f.spec)}</td>
        <td class="mono" style="font-weight:700;">${fmtCny(f.unitCostCny)}</td>
        <td>${esc(f.moq)}</td>
        <td>
          <span class="badge ${f.status === "green" ? "badge-green" : (f.status === "red" ? "badge-red" : "badge-amber")}">${esc(f.stage)}</span>
        </td>
        <td>
          <button class="btn btn-sm" data-action="update-factory-stage" data-idx="${idx}">更新进度</button>
        </td>
      </tr>
    `).join("");

    const invRows = L.supplyChain.inventory.map((item, idx) => {
      const days = calcStockDays(item);
      const badgeCls = days < 15 ? "badge-red" : (days > 60 && days < 999 ? "badge-amber" : "badge-green");
      const daysText = days === 0 ? "0 天（待首单入仓）" : (days === 999 ? "现货已备齐待开售" : days + " 天");
      return `
        <tr>
          <td class="mono" style="font-weight:700;">${esc(item.skuCode)}</td>
          <td><strong>${esc(item.product)}</strong><div style="font-size:12px;color:var(--ink-secondary);">${esc(item.variant)}</div></td>
          <td class="mono">${fmtCny(item.unitLandedCny)} / ${item.weightG}g</td>
          <td><input type="number" min="0" class="form-control mono" style="width:86px;padding:5px 8px;" id="inv-stock-${idx}" value="${item.inStock}" /></td>
          <td><input type="number" min="0" class="form-control mono" style="width:86px;padding:5px 8px;" id="inv-transit-${idx}" value="${item.inTransit}" /></td>
          <td><input type="number" min="0" step="0.1" class="form-control mono" style="width:80px;padding:5px 8px;" id="inv-sales-${idx}" value="${item.dailySales7d}" /></td>
          <td><span class="badge ${badgeCls}">${daysText}</span><div style="font-size:11px;color:var(--ink-muted);margin-top:2px;">首单建议备 ${item.targetFirstBatch} 套</div></td>
          <td><button class="btn btn-sm btn-primary" data-action="save-inventory" data-idx="${idx}">保存库存</button></td>
        </tr>
      `;
    }).join("");

    const logiRows = L.supplyChain.logisticsLines.map((line) => `
      <tr>
        <td><strong>${esc(line.zone)}</strong></td>
        <td>${esc(line.carrier)}</td>
        <td class="mono" style="font-weight:700;">${fmtCny(line.feeCny)} / 单</td>
        <td>${esc(line.weightLimit)}</td>
        <td class="mono">${esc(line.etaDays)}</td>
        <td><span class="badge ${line.returnRatePct > line.alertThresholdPct ? "badge-red" : "badge-green"}">当前退损 ${line.returnRatePct}%（警戒线 ${line.alertThresholdPct}%）</span></td>
      </tr>
    `).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">源头成衣厂与温州龙港 V3.0 包材封板底账（严守白样实测前置红线）</h3>
            <div class="panel-desc">全套大货包材死卡 ≤ ¥9.00/套，整套发货毛重严格 &lt; 440g（稳卡新马空运 500g 首重线）</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>品类角色</th><th>源头工厂与对接人</th><th>锁定工艺规格与配色</th><th>出厂实本</th><th>起订与换标门槛</th><th>当前打样/生产节点</th><th>操作</th></tr>
            </thead>
            <tbody>${facRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">国内集运仓分码分色实时库存与 15 天断货报警台</h3>
            <div class="panel-desc">直接修改在仓现货、在途数或近 7 天日均销量点「保存库存」，低于 15 天自动亮红灯催补货</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>单品编码</th><th>商品与尺码配色规格</th><th>成套落地实本/毛重</th><th>在仓现货(套)</th><th>在途备货(套)</th><th>近7日均销</th><th>可卖天数与红绿灯</th><th>实时保存</th></tr>
            </thead>
            <tbody>${invRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">新马跨境直发运费专线与退换损耗监控（东马沙巴/砂拉越独立核算）</h3>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>配送区域专线</th><th>履约方式</th><th>单笔头程+跨境运费</th><th>毛重红线</th><th>签收时效</th><th>退换损耗率监控</th></tr>
            </thead>
            <tbody>${logiRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskDept2() {
    const L = STATE.ledger;
    const dhCards = L.contentStudio.digitalHumans.map((dh) => `
      <div class="asset-card">
        <img class="asset-thumb" src="${esc(dh.thumb)}" alt="${esc(dh.name)}" />
        <div class="asset-info">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="mono" style="font-weight:800;color:var(--mint-dark);">${esc(dh.code)}</span>
            <span class="badge ${dh.status.includes("在役") ? "badge-green" : "badge-amber"}">${esc(dh.status)}</span>
          </div>
          <div class="asset-title">${esc(dh.name)}</div>
          <div class="asset-meta">${esc(dh.persona)}</div>
          <div class="asset-meta"><strong>穿搭色系：</strong>${esc(dh.palette)}</div>
          <div class="asset-meta"><strong>负责产线：</strong>${esc(dh.lines)}</div>
          <div class="mono" style="font-size:11px;color:var(--ink-muted);margin-top:4px;">锁脸节点: ${esc(dh.anchorNode)}</div>
        </div>
      </div>
    `).join("");

    const decisionBadge = (d) => {
      if (d === 1) return `<span class="badge badge-green">1 · 已收录上架</span>`;
      if (d === 2) return `<span class="badge badge-amber">2 · 保留备选</span>`;
      if (d === 3) return `<span class="badge badge-red">3 · 已淘汰重拍</span>`;
      return `<span class="badge badge-red">待老板拍板 1/2/3</span>`;
    };

    const assetCards = L.contentStudio.assets.map((a) => `
      <div class="asset-card">
        <img class="asset-thumb" src="${esc(a.thumb)}" alt="${esc(a.title)}" />
        <div class="asset-info">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
            <span class="badge badge-mint">${esc(a.pipeline)}</span>
            ${decisionBadge(a.bossDecision)}
          </div>
          <div class="asset-title">${esc(a.title)}</div>
          <div class="asset-meta"><strong>投放去向：</strong>${esc(a.channel)}（${esc(a.format)}）</div>
          <div class="asset-meta"><strong>铁律自检：</strong>${esc(a.ruleCheck)}</div>
          <div class="asset-meta" style="color:var(--ink-muted);">${esc(a.notes)}</div>
          <div class="asset-actions">
            <button class="btn btn-sm ${a.bossDecision === 1 ? "btn-green" : ""}" data-action="decide-asset" data-id="${esc(a.id)}" data-val="1">1 收录</button>
            <button class="btn btn-sm ${a.bossDecision === 2 ? "btn-amber" : ""}" data-action="decide-asset" data-id="${esc(a.id)}" data-val="2">2 保留</button>
            <button class="btn btn-sm ${a.bossDecision === 3 ? "btn-red" : ""}" data-action="decide-asset" data-id="${esc(a.id)}" data-val="3">3 重拍</button>
          </div>
        </div>
      </div>
    `).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">官方固定模特数字人矩阵（4 位长期品牌面孔 · LibTV 双锚点锁脸严禁串戏）</h3>
            <div class="panel-desc">贴身内款永久执行清爽浅冷色铁律（太空浅银 / 冰川浅雾蓝 / 浅云白），永久封禁一切历史旧图回流</div>
          </div>
        </div>
        <div class="panel-body">
          <div class="grid-4">${dhCards}</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">四大内容产线排产看板与老板「1收录 / 2保留 / 3删除」单张审片台</h3>
            <div class="panel-desc">覆盖官网大片、四店 9 图商品卡、官方社媒九宫格、达人原片前 3 秒投流二创切片；未获「1 收录」严禁上架</div>
          </div>
        </div>
        <div class="panel-body">
          <form class="inline-form" id="form-add-content">
            <div class="inline-field">
              <label>所属内容产线</label>
              <select name="pipeline">
                <option value="官网内容产线">官网内容产线</option>
                <option value="门店货架产线">门店货架产线</option>
                <option value="品宣社媒产线">品宣社媒产线</option>
                <option value="广告二创产线">广告二创产线</option>
              </select>
            </div>
            <div class="inline-field" style="flex:2;">
              <label>新图文 / 短视频任务名称</label>
              <input name="title" placeholder="例如：船袜04号后跟3波浪硅胶防掉跟微距卡" required />
            </div>
            <div class="inline-field">
              <label>尺寸规格</label>
              <input name="format" placeholder="1:1 静图 或 9:16 15s" value="9:16 · 15s 竖屏" required />
            </div>
            <div class="inline-field">
              <label>目标投放渠道</label>
              <input name="channel" placeholder="TikTok MY 赛马投流" value="TikTok 新马赛马池" required />
            </div>
            <button type="submit" class="btn btn-primary">+ 新增排产送审</button>
          </form>

          <div class="grid-4">${assetCards}</div>
        </div>
      </div>
    `;
  }

  function renderDeskDept3() {
    const L = STATE.ledger;
    const web = L.brandPr.website;

    const screenRows = web.screens.map((s) => `
      <tr>
        <td class="mono" style="font-weight:700;">${esc(s.screen)}</td>
        <td><strong>${esc(s.headline)}</strong></td>
        <td class="mono" style="font-size:12px;">${esc(s.asset)}</td>
        <td>${esc(s.targetAction)}</td>
        <td><span class="badge badge-green">${esc(s.status)}</span></td>
      </tr>
    `).join("");

    const socialRows = L.brandPr.socialAccounts.map((acc, idx) => {
      const pct = acc.weeklyPostsTarget > 0 ? Math.min(100, Math.round((acc.weeklyPostsDone / acc.weeklyPostsTarget) * 100)) : 0;
      return `
        <tr>
          <td><strong class="mono">${esc(acc.handle)}</strong><div style="font-size:11.5px;color:var(--ink-muted);">${esc(acc.platform)}</div></td>
          <td>${esc(acc.contentMix)}</td>
          <td>${esc(acc.cadence)}</td>
          <td style="min-width:160px;">
            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
              <span>本周已发 <strong class="mono">${acc.weeklyPostsDone}/${acc.weeklyPostsTarget}</strong></span>
              <span class="mono">${pct}%</span>
            </div>
            <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
          </td>
          <td class="mono">粉丝 ${acc.followers} · 导流 ${acc.storeClicks} 次</td>
          <td><button class="btn btn-sm" data-action="inc-social-post" data-idx="${idx}">+1 登记已发帖</button></td>
        </tr>
      `;
    }).join("");

    const tmRows = L.brandPr.trademarks.map((tm, idx) => `
      <tr>
        <td><strong>${esc(tm.region)}</strong></td>
        <td class="mono">${esc(tm.regNo)}</td>
        <td>${esc(tm.holder)}</td>
        <td class="mono">${fmtCny(tm.costCny)}</td>
        <td><span class="badge ${tm.status === "green" ? "badge-green" : (tm.status === "red" ? "badge-red" : "badge-amber")}">${esc(tm.stage)}</span></td>
        <td><button class="btn btn-sm" data-action="advance-tm" data-idx="${idx}">更新节点</button></td>
      </tr>
    `).join("");

    const inboxRows = L.brandPr.inboxAndPr.map((ib) => `
      <tr>
        <td class="mono" style="font-weight:700;">${esc(ib.channel)}</td>
        <td>${esc(ib.usage)}</td>
        <td><span class="badge badge-green">${esc(ib.dnsStatus)}</span></td>
        <td class="mono">进行中会话 ${ib.activeThreads} 条 · 超24h未回 ${ib.unreadRedAlert24h} 条</td>
        <td>${esc(ib.note)}</td>
      </tr>
    `).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">品牌门面官网 luxeach.com 内容与四店导流监控（只做大牌身份证背书，绝不搞独立站收单损耗）</h3>
            <div class="panel-desc">${esc(web.version)} · ${esc(web.positioning)}</div>
          </div>
          <a class="btn btn-sm btn-mint" href="https://luxeach.com" target="_blank" rel="noopener">点开核验正式官网</a>
        </div>
        <div class="panel-body">
          <form class="inline-form" id="form-update-web-metrics">
            <div class="inline-field"><label>今日新加坡官网访客</label><input type="number" min="0" name="sg" value="${web.metrics.dailyVisitorsSg}" class="mono" /></div>
            <div class="inline-field"><label>今日马来西亚官网访客</label><input type="number" min="0" name="my" value="${web.metrics.dailyVisitorsMy}" class="mono" /></div>
            <div class="inline-field"><label>平均停留秒数</label><input type="number" min="0" name="stay" value="${web.metrics.avgStaySec}" class="mono" /></div>
            <div class="inline-field"><label>官网点进四家网店次数</label><input type="number" min="0" name="jumps" value="${web.metrics.storeJumpClicks}" class="mono" /></div>
            <div class="inline-field"><label>官网申请达人合作点击</label><input type="number" min="0" name="apply" value="${web.metrics.creatorApplyClicks}" class="mono" /></div>
            <button type="submit" class="btn btn-primary">更新官网导流数据</button>
          </form>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>官网屏序</th><th>核心大标题与工程表达</th><th>当前生效视觉素材</th><th>承担品宣转化任务</th><th>线上状态</th></tr>
            </thead>
            <tbody>${screenRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">官方自媒体矩阵发帖日历与进店导流台（4 大官方阵地）</h3>
            <div class="panel-desc">严格执行 70% 物理实验与晴天氛围 / 20% 真实日常 / 10% 产品零价签配比，托举品牌搜词溢价</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>官方账号</th><th>内容配比定位</th><th>周更排期标准</th><th>本周执行进度</th><th>粉丝与进店点击</th><th>打卡操作</th></tr>
            </thead>
            <tbody>${socialRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">第 25 类商标资质与品牌馆升级进度（国内授权已齐 · 新马直报死卡 ≤ ¥6,000）</h3>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>注册国家/地区</th><th>类别与注册/申请号</th><th>持有人与一级授权结构</th><th>锁定实本/预算</th><th>当前状态与红灯提示</th><th>操作</th></tr>
            </thead>
            <tbody>${tmRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">官方企业邮箱与对外商务公关收发台（24 小时必回监控）</h3></div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead><tr><th>官方邮箱通道</th><th>业务分工</th><th>连通状态</th><th>会话与超时监控</th><th>执行纪律</th></tr></thead>
            <tbody>${inboxRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskDept4() {
    const L = STATE.ledger;
    const storeCards = L.storeOps.stores.map((st, idx) => {
      const ebPct = Math.min(100, Math.round((st.earlyBirdOrdersUsed / st.earlyBirdQuota) * 100));
      const ebStop = st.earlyBirdOrdersUsed >= st.earlyBirdQuota;
      const revPct = Math.min(100, Math.round((st.photoReviewsCount / st.photoReviewsTarget) * 100));
      return `
        <div class="panel" style="margin-bottom:0;">
          <div class="panel-head">
            <div>
              <h3 class="panel-title">${esc(st.name)}</h3>
              <div class="panel-desc">扣点 ${st.feeRatePct}% · 收款：${esc(st.payoutAccount)}</div>
            </div>
            <span class="badge ${ebStop ? "badge-red" : "badge-mint"}">${ebStop ? "满200单 · 立即停早鸟券!" : esc(st.currency) + " 站点"}</span>
          </div>
          <div class="panel-body" style="display:flex;flex-direction:column;gap:10px;">
            <div style="font-size:12.5px;color:var(--ink-secondary);"><strong>当前阶段：</strong>${esc(st.stage)}</div>
            <div class="grid-3" style="gap:8px;background:var(--surface-subtle);padding:10px;border-radius:6px;">
              <div><div style="font-size:11px;color:var(--ink-muted);">今日进店访客</div><div class="mono" style="font-weight:700;font-size:16px;">${st.visitorsToday}</div></div>
              <div><div style="font-size:11px;color:var(--ink-muted);">下单转化率</div><div class="mono" style="font-weight:700;font-size:16px;">${st.convRatePct}%</div></div>
              <div><div style="font-size:11px;color:var(--ink-muted);">今日实付订单 / 营收</div><div class="mono" style="font-weight:700;font-size:16px;">${st.ordersToday}单 · ${st.currency} ${st.gmvLocalToday}</div></div>
            </div>

            <div>
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
                <span>首月破冰早鸟券额度（满 200 单立即停券回调常态价）</span>
                <span class="mono" style="font-weight:700;color:${ebStop ? "var(--red)" : "var(--ink)"};">${st.earlyBirdOrdersUsed} / ${st.earlyBirdQuota} 单</span>
              </div>
              <div class="prog-track"><div class="prog-fill ${ebStop ? "red" : ""}" style="width:${ebPct}%"></div></div>
            </div>

            <div>
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
                <span>冷启动前 30 条带实拍图五星好评沉淀</span>
                <span class="mono" style="font-weight:700;">${st.photoReviewsCount} / ${st.photoReviewsTarget} 条</span>
              </div>
              <div class="prog-track"><div class="prog-fill green" style="width:${revPct}%"></div></div>
            </div>
          </div>
        </div>
      `;
    }).join("");

    const priceRows = L.storeOps.pricingMatrix.map((p) => `
      <tr>
        <td><strong>${esc(p.product)}</strong></td>
        <td><span class="badge badge-neutral">${esc(p.market)}</span></td>
        <td class="mono">${p.currency} ${p.tier1Anchor.toFixed(2)}</td>
        <td class="mono" style="font-weight:700;">${p.currency} ${p.tier2Regular.toFixed(2)}</td>
        <td class="mono" style="color:var(--mint-dark);font-weight:700;">${p.currency} ${p.tier3EarlyBird.toFixed(2)}</td>
        <td class="mono" style="color:var(--red);">${p.currency} ${p.floorPrice.toFixed(2)}</td>
        <td class="mono">货+包 ¥${p.landedCostCny} / 运 ¥${p.shipCostCny}</td>
        <td class="mono" style="color:var(--green);font-weight:700;">Lazada ¥${p.lazadaNetCny} | TT自然 ¥${p.tiktokOrganicNetCny} | 扣25%达人 ¥${p.tiktokCreator25NetCny}</td>
        <td class="mono" style="font-weight:700;">≤ ${p.currency} ${p.maxBreakEvenCpaLocal.toFixed(2)}</td>
      </tr>
    `).join("");

    const storeOpts = L.storeOps.stores.map((s, i) => `<option value="${i}">${esc(s.name)} (${s.currency})</option>`).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">录入四店当日真实经营日报（下店出单后每日填入，二期自动接口直抓）</h3>
            <div class="panel-desc">录入后自动同步更新早鸟 200 单停券进度条、带图好评进度及老板总驾驶舱全扣穿日净利</div>
          </div>
        </div>
        <div class="panel-body">
          <form class="inline-form" id="form-update-store" style="margin-bottom:0;">
            <div class="inline-field" style="flex:1.5;"><label>选择门店</label><select name="storeIdx">${storeOpts}</select></div>
            <div class="inline-field"><label>今日访客数</label><input type="number" min="0" name="visitors" value="0" class="mono" required /></div>
            <div class="inline-field"><label>今日实付单数</label><input type="number" min="0" name="orders" value="0" class="mono" required /></div>
            <div class="inline-field"><label>今日实收金额(当地币)</label><input type="number" min="0" step="0.01" name="gmv" value="0" class="mono" required /></div>
            <div class="inline-field"><label>新增带图五星好评</label><input type="number" min="0" name="reviews" value="0" class="mono" required /></div>
            <button type="submit" class="btn btn-primary">保存门店今日实盘账</button>
          </form>
        </div>
      </div>

      <div class="grid-2" style="margin-bottom:20px;">${storeCards}</div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">双超级主链三层定价、平台扣点、25%达人佣金后净赚与保本广告费上限铁尺表</h3>
            <div class="panel-desc">严禁改动后台第一层原价；靠限时券控制早鸟到手价，严禁击穿退守底线价</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>主力商品</th><th>站点</th><th>第一层原价</th><th>第二层常态价</th><th>第三层首月早鸟</th><th>退守底线</th><th>出厂+跨境运费</th><th>单套实到手净赚(人民币)</th><th>单笔广告保本上限</th></tr>
            </thead>
            <tbody>${priceRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskDept5() {
    const L = STATE.ledger;
    const gridRows = L.creatorHub.cityGrids.map((g) => `
      <tr>
        <td class="mono" style="font-weight:700;">${esc(g.gridId)}</td>
        <td><strong>${esc(g.country)}</strong> · ${esc(g.city)}</td>
        <td>${esc(g.buyingPower)}</td>
        <td class="mono">${fmtCny(g.shipLineCny)} / 单</td>
        <td>${esc(g.targetTags)}</td>
        <td class="mono">首波配额 ${g.targetWave1} 人</td>
        <td class="mono" style="font-weight:700;">初筛 ${g.poolCount} → 合格 ${g.vettedCount} → 已寄 ${g.shippedCount} → 出片 ${g.videosCount}</td>
      </tr>
    `).join("");

    const STAGE_LABELS = {
      pool: { text: "1·初筛待验", cls: "badge-neutral" },
      vetted: { text: "2·已验发邀约", cls: "badge-mint" },
      wait_boss: { text: "3·谈妥待老板批样", cls: "badge-amber" },
      shipped: { text: "4·已寄样运输中", cls: "badge-mint" },
      delivered: { text: "5·已签收7天催片", cls: "badge-amber" },
      published: { text: "6·已交片&拿授权码", cls: "badge-green" }
    };

    const crRows = L.creatorHub.creators.length === 0
      ? `<tr><td colspan="8" style="text-align:center;padding:24px;color:var(--ink-secondary);">当前达人池为 0 虚构名单（遵守老板铁令：确认找人标准后由 OpenClaw 机器人或 BD 专员按上方新马城市网格录入真实候选号，寄样必经老板勾选批准）。</td></tr>`
      : L.creatorHub.creators.map((c, idx) => {
          const overdue = calcCreatorOverdueDays(c);
          const st = STAGE_LABELS[c.stage] || STAGE_LABELS.pool;
          return `
            <tr>
              <td class="mono">${esc(c.gridId)}</td>
              <td><strong>${esc(c.handle)}</strong><div style="font-size:11.5px;color:var(--ink-muted);">粉丝 ${Number(c.followers).toLocaleString()} · ${esc(c.addedBy || "")}</div></td>
              <td>${esc(c.tags)}<div class="mono" style="font-size:11.5px;color:var(--ink-secondary);">尺码: ${esc(c.size)}</div></td>
              <td>
                <span class="badge ${overdue >= 7 ? "badge-red" : st.cls}">${overdue >= 7 ? `红灯 · 签收满 ${overdue} 天未交片!` : st.text}</span>
              </td>
              <td class="mono" style="font-size:12px;">${c.trackingNo ? "单号 " + esc(c.trackingNo) : "未寄出"}${c.deliveredDate ? "<br/>签收 " + esc(c.deliveredDate) : ""}</td>
              <td class="mono" style="font-size:12px;">${c.sparkCode ? "授权码: " + esc(c.sparkCode) : "待交片"}</td>
              <td>
                <div style="display:flex;gap:5px;flex-wrap:wrap;">
                  ${c.stage === "pool" ? `<button class="btn btn-sm" data-action="cr-step" data-idx="${idx}" data-next="wait_boss">验真合格报老板批样</button>` : ""}
                  ${c.stage === "wait_boss" ? `<button class="btn btn-sm btn-green" data-action="cr-step" data-idx="${idx}" data-next="shipped">老板批准寄样</button>` : ""}
                  ${c.stage === "shipped" ? `<button class="btn btn-sm" data-action="cr-step" data-idx="${idx}" data-next="delivered">登记已签收(启7天倒计时)</button>` : ""}
                  ${c.stage === "delivered" ? `<button class="btn btn-sm btn-mint" data-action="cr-step" data-idx="${idx}" data-next="published">登记交片&广告授权码</button>` : ""}
                  ${overdue >= 7 ? `<button class="btn btn-sm btn-red-outline" data-action="copy-chase">复制催片话术</button>` : ""}
                </div>
              </td>
            </tr>
          `;
        }).join("");

    const gridOpts = L.creatorHub.cityGrids.map((g) => `<option value="${esc(g.gridId)}">${esc(g.gridId)} · ${esc(g.city)}</option>`).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">新马分城市消费力活水网格（8 大首战城市格 + 泰国/印尼 2 大预留扩展格）</h3>
            <div class="panel-desc">${esc(L.creatorHub.waveStrategy)}</div>
          </div>
          <button class="btn btn-sm" data-action="copy-invite">复制 pr@luxeach.com 英文25%高佣邀约信</button>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>网格代号</th><th>国家与细分城市圈</th><th>真实购买力定位</th><th>绑定运费线</th><th>精准筛号人设标签</th><th>首波配额</th><th>五步活水实时漏斗</th></tr>
            </thead>
            <tbody>${gridRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">达人五步流水线跟单与签收满 7 天自动标红催片台</h3>
            <div class="panel-desc">每袋寄样标配 Hey Creator 直印折卡 + 3 支试水滴管；所有寄样必须老板点击「老板批准寄样」才放行</div>
          </div>
        </div>
        <div class="panel-body">
          <form class="inline-form" id="form-add-creator">
            <div class="inline-field" style="flex:1.4;"><label>所属城市网格</label><select name="gridId">${gridOpts}</select></div>
            <div class="inline-field"><label>达人账号 @Handle</label><input name="handle" placeholder="@kl_runner_jason" required /></div>
            <div class="inline-field"><label>粉丝数</label><input type="number" min="100" name="followers" value="25000" class="mono" required /></div>
            <div class="inline-field"><label>人设与调性核验</label><input name="tags" placeholder="巴生谷晨跑/体能训练" required /></div>
            <div class="inline-field"><label>男裤/船袜尺码</label><input name="size" value="L码 / EU42-43" required /></div>
            <div class="inline-field"><label>签收日(测7天催片选填)</label><input type="date" name="deliveredDate" /></div>
            <button type="submit" class="btn btn-primary">+ 入初筛池</button>
          </form>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>城市格</th><th>达人账号与粉丝</th><th>人设标签与尺码</th><th>当前节点与7天催片灯号</th><th>物流与签收</th><th>爆款视频授权码</th><th>流转与老板批样</th></tr>
            </thead>
            <tbody>${crRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskDept6() {
    const L = STATE.ledger;
    const calRows = L.marketingGrowth.calendar.map((m) => `
      <tr>
        <td class="mono" style="font-weight:700;">${esc(m.window)}</td>
        <td><strong>${esc(m.name)}</strong></td>
        <td><span class="badge badge-neutral">${esc(m.markets)}</span></td>
        <td>${esc(m.offer)}</td>
        <td>${esc(m.target)}</td>
        <td><span class="badge badge-mint">${esc(m.status)}</span></td>
      </tr>
    `).join("");

    const abRows = L.marketingGrowth.abTests.map((ab) => `
      <tr>
        <td class="mono" style="font-weight:700;">${esc(ab.testId)}</td>
        <td><strong>${esc(ab.product)}</strong></td>
        <td>${esc(ab.groupA)}</td>
        <td>${esc(ab.groupB)}</td>
        <td>${esc(ab.groupC)}</td>
        <td>${esc(ab.metricGoal)}</td>
        <td><span class="badge badge-amber">${esc(ab.winner)}</span></td>
      </tr>
    `).join("");

    const adRows = L.marketingGrowth.adCampaigns.length === 0
      ? `<tr><td colspan="8" style="text-align:center;padding:24px;color:var(--ink-secondary);">当前暂无在投付费广告账单（前期先跑达人 25% 佣金自然出单，筛出高转化达人视频后在上方录入广告账单，系统自动亮红黄绿灯并算充值额）。</td></tr>`
      : L.marketingGrowth.adCampaigns.map((c, idx) => {
          const ev = evaluateAdLight(c);
          const badgeCls = c.status === "stopped" ? "badge-neutral" : (ev.light === "green" ? "badge-green" : (ev.light === "red" ? "badge-red" : "badge-amber"));
          return `
            <tr>
              <td><strong>${esc(c.name)}</strong><div class="mono" style="font-size:11.5px;color:var(--ink-muted);">${esc(c.market)} · ${c.product === "boxers" ? "三零裤PRO" : "200N船袜"} · ${esc(c.abGroup)}</div></td>
              <td class="mono">${c.currency} ${Number(c.spendLocal).toFixed(2)}</td>
              <td class="mono">${c.currency} ${Number(c.gmvLocal).toFixed(2)}</td>
              <td class="mono">${c.orders} 单</td>
              <td class="mono" style="font-weight:700;">ROI ${ev.roi.toFixed(2)}</td>
              <td class="mono">${c.currency} ${ev.cpa.toFixed(2)}<div style="font-size:11px;color:var(--ink-muted);">保本线 ≤ ${c.currency} ${ev.capLocal}</div></td>
              <td>
                <span class="badge ${badgeCls}">${c.status === "stopped" ? "已一刀关停" : ev.label}</span>
                <div style="font-size:11.5px;color:var(--ink-secondary);margin-top:3px;">${esc(ev.actionText)}</div>
              </td>
              <td>
                ${c.status !== "stopped" ? `
                  <div style="display:flex;gap:6px;">
                    ${ev.light === "green" ? `<button class="btn btn-sm btn-green" data-action="scale-ad" data-idx="${idx}">老板拍板加投</button>` : ""}
                    <button class="btn btn-sm btn-red" data-action="stop-ad" data-idx="${idx}">一刀停</button>
                  </div>
                ` : `<span class="mono" style="font-size:12px;color:var(--ink-muted);">已止损冻结</span>`}
              </td>
            </tr>
          `;
        }).join("");

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">广告账单导入与 ROI / 保本单价红绿灯自动指挥台</h3>
            <div class="panel-desc">绿灯：ROI ≥ 5.0 且单笔广告费低于保本线（自动算加投额与需充值人民币）｜黄灯：ROI 3.2–5.0 换前 3 秒开头｜红灯：ROI &lt; 3.2 或超 1.5 倍保本单价 0 单一刀停</div>
          </div>
        </div>
        <div class="panel-body">
          <form class="inline-form" id="form-add-ad" style="margin-bottom:0;">
            <div class="inline-field" style="flex:1.5;"><label>广告计划 / 达人视频名</label><input name="name" placeholder="例如：MY船袜-@adam-2秒瞬吸A组" required /></div>
            <div class="inline-field"><label>投放国家</label><select name="market"><option value="MY">马来西亚 (RM)</option><option value="SG">新加坡 (S$)</option></select></div>
            <div class="inline-field"><label>推广主力款</label><select name="product"><option value="socks">200N 船袜5双装</option><option value="boxers">30-Boxers 男裤3条装</option></select></div>
            <div class="inline-field"><label>赛马组别</label><select name="abGroup"><option value="A组(实验开头)">A组(实验开头)</option><option value="B组(痛点/防掉跟)">B组(痛点/防掉跟)</option><option value="C组(5件礼袋开箱)">C组(5件礼袋开箱)</option></select></div>
            <div class="inline-field"><label>今日消耗(当地币)</label><input type="number" min="0.01" step="0.01" name="spend" placeholder="120" class="mono" required /></div>
            <div class="inline-field"><label>广告成交额(当地币)</label><input type="number" min="0" step="0.01" name="gmv" placeholder="720" class="mono" required /></div>
            <div class="inline-field"><label>成交单数</label><input type="number" min="0" name="orders" placeholder="12" class="mono" required /></div>
            <button type="submit" class="btn btn-primary">导入账单判红绿灯</button>
          </form>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead>
              <tr><th>计划名称与赛马组</th><th>消耗(当地币)</th><th>成交额</th><th>出单数</th><th>投产比(ROI)</th><th>每单广告费 vs 保本线</th><th>红绿灯判决与充值指令</th><th>拍板执行</th></tr>
            </thead>
            <tbody>${adRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">A/B 前 3 秒钩子与组合包赛马试验矩阵</h3></div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead><tr><th>编号</th><th>测试单品</th><th>A 组前 3 秒钩子</th><th>B 组前 3 秒钩子</th><th>C 组前 3 秒 / 组合</th><th>胜负判定标准</th><th>当前胜出组</th></tr></thead>
            <tbody>${abRows}</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">新马发薪日与全年礼袋大促营销作战日历</h3></div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead><tr><th>时间窗口</th><th>营销战役名称</th><th>覆盖站点</th><th>核心机制与组合定价</th><th>业务目标</th><th>状态</th></tr></thead>
            <tbody>${calRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderDeskDept7(sum) {
    const L = STATE.ledger;
    // Dynamic Sandbox Calculation (does not pollute real ledger!)
    const s = STATE.sim;
    const totalSimOrders = Number(s.myDailyOrders) + Number(s.sgDailyOrders);
    const boxerRatio = Number(s.boxerSharePct) / 100;
    const sockRatio = 1 - boxerRatio;
    const crShare = Number(s.creatorSharePct) / 100;
    const adShare = Number(s.adSharePct) / 100;
    const orgShare = Math.max(0, 1 - crShare - adShare);

    // Weighted net profit per order from real locked margins (常态价口径)
    // SG Boxer: Organic ¥108.4, Creator25% ¥61.3, Ad(ROI 5) ¥70.8 | SG Sock: Organic ¥65.2, Creator25% ¥34.3, Ad(ROI 5) ¥40.5
    // MY Boxer: Organic ¥91.3, Creator25% ¥50.5, Ad(ROI 5) ¥55.3 | MY Sock: Organic ¥47.0, Creator25% ¥22.7, Ad(ROI 5) ¥27.5
    const sgUnitNet = boxerRatio * (orgShare * 108.4 + crShare * 61.3 + adShare * 70.8) + sockRatio * (orgShare * 65.2 + crShare * 34.3 + adShare * 40.5);
    const myUnitNet = boxerRatio * (orgShare * 91.3 + crShare * 50.5 + adShare * 55.3) + sockRatio * (orgShare * 47.0 + crShare * 22.7 + adShare * 27.5);
    const sgUnitRev = boxerRatio * (39.90 * 5.4) + sockRatio * (22.90 * 5.4);
    const myUnitRev = boxerRatio * (109 * 1.65) + sockRatio * (59 * 1.65);

    const simDailyRevCny = s.sgDailyOrders * sgUnitRev + s.myDailyOrders * myUnitRev;
    const simDailyReturnReserve = simDailyRevCny * 0.04;
    const simDailyNetCny = (s.sgDailyOrders * sgUnitNet + s.myDailyOrders * myUnitNet) - simDailyReturnReserve;
    const simMonthlyNetCny = simDailyNetCny * 30;
    const simMarginPct = simDailyRevCny > 0 ? ((simDailyNetCny / simDailyRevCny) * 100).toFixed(1) : "0.0";

    const finRows = L.finance.ledgerEntries.map((e) => `
      <tr>
        <td class="mono">${esc(e.date)}</td>
        <td><span class="badge ${e.amountCny < 0 ? "badge-amber" : (e.amountCny > 0 ? "badge-green" : "badge-neutral")}">${esc(e.category)}</span></td>
        <td>${esc(e.storeOrDept)}</td>
        <td><strong>${esc(e.title)}</strong><div style="font-size:11.5px;color:var(--ink-muted);">${esc(e.note)}</div></td>
        <td class="mono" style="font-weight:700;color:${e.amountCny < 0 ? "var(--red)" : (e.amountCny > 0 ? "var(--green)" : "var(--ink-secondary)")};">
          ${e.amountCny !== 0 ? fmtCny(e.amountCny) : "锁预算 " + fmtCny(e.plannedCny || 0)}
        </td>
        <td><span class="badge ${e.status.includes("已") ? "badge-green" : "badge-amber"}">${esc(e.status)}</span></td>
      </tr>
    `).join("");

    const approvedVisuals = L.contentStudio.assets.filter((a) => a.bossDecision === 1).length;
    const totalVisuals = L.contentStudio.assets.length;

    return `
      <div class="kpi-grid">
        <div class="kpi-card border-mint">
          <div class="kpi-label"><span>实盘今日落袋真净利</span><span class="badge badge-mint">8项成本全扣穿</span></div>
          <div class="kpi-value">${fmtCny(sum.todayTrueNetCny)}</div>
          <div class="kpi-note">货款+V3.0包材+跨境运费+平台扣点+25%佣金+寄样+广告+退损全扣净值</div>
        </div>
        <div class="kpi-card border-ink">
          <div class="kpi-label"><span>已发生真实前期投入</span><span class="badge badge-neutral">真账流水</span></div>
          <div class="kpi-value">${fmtCny(sum.realizedOutflowCny)}</div>
          <div class="kpi-note">中国第25类商标过户及重庆渝北独占授权公证</div>
        </div>
        <div class="kpi-card border-ink">
          <div class="kpi-label"><span>已锁上限待批付预算</span><span class="badge badge-amber">未付先锁</span></div>
          <div class="kpi-value">${fmtCny(sum.lockedBudgetCny)}</div>
          <div class="kpi-note">新马25类商标全包(≤¥6,000) + 男裤船袜与龙港白样打样</div>
        </div>
        <div class="kpi-card border-green">
          <div class="kpi-label"><span>启动准备金可用余额</span><span class="badge badge-green">现金流健康</span></div>
          <div class="kpi-value">${fmtCny(sum.availableCashCny)}</div>
          <div class="kpi-note">回款在途 ${fmtCny(L.finance.pendingPayoutCny)}（派安盈/万里汇）</div>
        </div>
      </div>

      <!-- 5大完整经营分析看板 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">全公司 5 大深度经营分析看板（跨 7 部门实时汇总，一眼看清哪里赚钱、哪里漏水）</h3>
            <div class="panel-desc">围绕四店国家盈利、单品毛利结构、内容品宣导流、达人 vs 投流效率、人机工位执行力五维拆解</div>
          </div>
          <button class="btn btn-sm btn-primary" id="btn-export-excel-inner">导出全盘 Excel 账本备份</button>
        </div>
        <div class="panel-body">
          <div class="grid-2">
            <div class="asset-card" style="padding:14px;">
              <div class="asset-title">分析一 · 四店与新马城市盈利底盘对比</div>
              <div class="asset-meta" style="margin-top:6px;">
                • <strong>新加坡站（SG）：</strong>汇率高（1 S$=¥5.40），男裤常态单套真净赚高达 <span class="mono">¥61.3–108.4</span>，船袜单套净赚 <span class="mono">¥34.3–65.2</span>；TikTok盘子精、Lazada搜索复购盘大（对标5.4万件销量盘），严控初期盲目压货。<br/>
                • <strong>马来西亚站（MY）：</strong>吉隆坡巴生谷 + 新山赚新币人群是冲日均 100 单的主力粮仓；东马沙巴/砂拉越运费高出西马 <span class="mono">¥10.5/单</span>，系统已单独隔离东马运费线防隐形吃利润。
              </div>
            </div>
            <div class="asset-card" style="padding:14px;">
              <div class="asset-title">分析二 · 单品成本拆解与尺码备货配比分析</div>
              <div class="asset-meta" style="margin-top:6px;">
                • <strong>200N 船袜 5 双礼袋装（引流破冰尖刀）：</strong>裸袜 ¥19.55 + V3.0五件包材 ¥9.00 = 落地 <span class="mono">¥28.55/套</span>（毛重 310g 稳卡首重），合并均码 <span class="mono">EU 40–45</span> 零断码风险，攒评最快。<br/>
                • <strong>30-Boxers PRO 3 条礼袋装（高利现金牛）：</strong>落地硬成本 <span class="mono">¥45.00/套</span>（毛重 &lt;440g），主力码锁定 <span class="mono">L / XL（对应原厂 XL / 2XL）</span> 占首单备货 62%，防小码积压。
              </div>
            </div>
            <div class="asset-card" style="padding:14px;">
              <div class="asset-title">分析三 · 内容视觉过审率与官网品宣溢价贡献</div>
              <div class="asset-meta" style="margin-top:6px;">
                • <strong>内容弹药合格率：</strong>当前在库视觉组共 <span class="mono">${totalVisuals}</span> 组，已获老板「1 收录」封板 <span class="mono">${approvedVisuals}</span> 组（待审 <span class="mono">${sum.pendingVisuals.length}</span> 组）。<br/>
                • <strong>官网门面导流效率：</strong><span class="mono">luxeach.com</span> 今日访客 <span class="mono">${L.brandPr.website.metrics.dailyVisitorsSg + L.brandPr.website.metrics.dailyVisitorsMy}</span> 人，跳往四店点击 <span class="mono">${L.brandPr.website.metrics.storeJumpClicks}</span> 次；零平台佣金托举高客单信任。
              </div>
            </div>
            <div class="asset-card" style="padding:14px;">
              <div class="asset-title">分析四 &amp; 五 · 达人25%纯佣 vs 付费投流对比 &amp; 人机工位效率</div>
              <div class="asset-meta" style="margin-top:6px;">
                • <strong>冷启动利润铁尺：</strong>马来船袜常态价 RM 59 下，达人 25% 纯佣成交净赚 <span class="mono">¥22.7/单</span>；自投广告只要单笔获客费压在 <span class="mono">RM 14.75</span> 以内（ROI ≥ 4.0–5.0），每单净利即追平并反超纯佣带货！<br/>
                • <strong>人机工位留痕：</strong>当前 10 个工位（含阿万 + OpenClaw 机器人）累计记录 <span class="mono">${L.auditLogs.length}</span> 条实盘留痕操作，待处理红黄灯 <span class="mono">${sum.totalDecideCount}</span> 项。
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 动态盈亏保本推演沙盘 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">全扣穿盈利保本动态推演沙盘（测算不同日单量下你兜里每天真剩多少钱 · 不污染实盘账本）</h3>
            <div class="panel-desc">已自动扣穿：成衣采购 + V3.0包材(¥9) + 国内头程与新马空运 + 平台扣点 + 25%达人佣金 + 广告费(按ROI=5) + 4%退换损耗</div>
          </div>
        </div>
        <div class="panel-body">
          <div class="inline-form" id="sim-controls">
            <div class="inline-field"><label>马来西亚日单量 (单/天)</label><input type="number" min="0" max="2000" data-sim="myDailyOrders" value="${s.myDailyOrders}" class="mono" /></div>
            <div class="inline-field"><label>新加坡日单量 (单/天)</label><input type="number" min="0" max="2000" data-sim="sgDailyOrders" value="${s.sgDailyOrders}" class="mono" /></div>
            <div class="inline-field"><label>男裤礼袋单量占比 (%)</label><input type="number" min="0" max="100" data-sim="boxerSharePct" value="${s.boxerSharePct}" class="mono" /></div>
            <div class="inline-field"><label>25%达人带货单占比 (%)</label><input type="number" min="0" max="100" data-sim="creatorSharePct" value="${s.creatorSharePct}" class="mono" /></div>
            <div class="inline-field"><label>付费广告单占比 (%)</label><input type="number" min="0" max="100" data-sim="adSharePct" value="${s.adSharePct}" class="mono" /></div>
          </div>
          <div class="grid-4">
            <div class="kpi-card"><div class="kpi-label">推演日总单量</div><div class="kpi-value">${totalSimOrders} 单/天</div><div class="kpi-note">自然流占比 ${Math.round(orgShare * 100)}%</div></div>
            <div class="kpi-card"><div class="kpi-label">推演日总成交额</div><div class="kpi-value">${fmtCny(simDailyRevCny)}</div><div class="kpi-note">已预扣 4% 退换损耗 ${fmtCny(simDailyReturnReserve)}</div></div>
            <div class="kpi-card border-green"><div class="kpi-label">推演每日落袋真净赚</div><div class="kpi-value" style="color:var(--green);">${fmtCny(simDailyNetCny)}</div><div class="kpi-note">全扣穿净利率 ${simMarginPct}%</div></div>
            <div class="kpi-card border-mint"><div class="kpi-label">推演每月(30天)落袋净赚</div><div class="kpi-value">${fmtCny(simMonthlyNetCny)}</div><div class="kpi-note">常态价口径实算</div></div>
          </div>
        </div>
      </div>

      <!-- 真实财务收支流水台账 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">全盘真实财务与现金流总账明细（每一笔打样、包材、商标、货款与平台回款实记）</h3>
          </div>
        </div>
        <div class="panel-body">
          <form class="inline-form" id="form-add-finance">
            <div class="inline-field"><label>发生日期</label><input type="date" name="date" value="2026-12-15" required /></div>
            <div class="inline-field"><label>款项科目</label>
              <select name="category">
                <option value="打样与货款支出">打样与货款支出</option>
                <option value="V3.0包材采购">V3.0包材采购</option>
                <option value="商标与资质费用">商标与资质费用</option>
                <option value="达人寄样与空运费">达人寄样与空运费</option>
                <option value="广告账户充值">广告账户充值</option>
                <option value="平台结算回款(+)">平台结算回款(+)</option>
              </select>
            </div>
            <div class="inline-field"><label>归属部门/门店</label><input name="dept" value="第1部 · 供应链" required /></div>
            <div class="inline-field" style="flex:2;"><label>摘要明细</label><input name="title" placeholder="例如：诸暨阅物船袜拍样+顺丰运费" required /></div>
            <div class="inline-field"><label>实收支人民币(支出填负数)</label><input type="number" step="0.01" name="amount" placeholder="-168.00" class="mono" required /></div>
            <button type="submit" class="btn btn-primary">+ 记入真账本</button>
          </form>
        </div>
        <div class="table-wrap">
          <table class="ops-table">
            <thead><tr><th>日期</th><th>费用/回款科目</th><th>归属部门或门店</th><th>明细说明</th><th>人民币金额</th><th>结算状态</th></tr></thead>
            <tbody>${finRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  /* ======================== MOBILE BOSS POCKET CONSOLE RENDERERS ======================== */
  function renderMobile() {
    const sum = computeCompanySummary();
    updateBadges(sum);
    const box = document.getElementById("mob-view-container");
    if (!box) return;

    if (STATE.activeMobTab === "cockpit") {
      box.innerHTML = `
        <div class="mob-hero-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:12.5px;font-weight:700;color:var(--ink-secondary);">今日四店全扣穿真实净利</span>
            <span class="badge badge-mint">${sum.todayOrders > 0 ? sum.todayOrders + " 单" : "冷启动 0 虚构账"}</span>
          </div>
          <div class="mob-hero-num">${fmtCny(sum.todayTrueNetCny)}</div>
          <div style="font-size:12px;color:var(--ink-muted);">实收 ${fmtCny(sum.todayGrossCny)} · 广告实花 ${fmtCny(sum.todayAdSpendCny)}</div>
          <div class="mob-btn-row">
            <button class="btn btn-mint" data-mobjump="decide">待我拍板 (${sum.totalDecideCount})</button>
            <button class="btn" id="btn-mob-refresh">刷新云端账</button>
          </div>
        </div>

        <div class="mob-kpi-2col">
          <div class="mob-mini-card">
            <div style="font-size:12px;color:var(--ink-secondary);">启动准备金可用余额</div>
            <div class="mob-mini-val">${fmtCny(sum.availableCashCny)}</div>
            <div style="font-size:11px;color:var(--ink-muted);margin-top:2px;">已付商标 ${fmtCny(sum.realizedOutflowCny)}</div>
          </div>
          <div class="mob-mini-card">
            <div style="font-size:12px;color:var(--ink-secondary);">红灯急办与断货预警</div>
            <div class="mob-mini-val" style="color:var(--red);">${sum.trademarkReds.length + sum.stockRedSkus.length} 项</div>
            <div style="font-size:11px;color:var(--ink-muted);margin-top:2px;">新马商标40h超时 + 首单待备货</div>
          </div>
        </div>

        <div class="mob-card">
          <div class="mob-card-title"><span>官网与四店今日总览</span><span class="badge badge-green">luxeach.com 绿锁在线</span></div>
          <div style="font-size:12.5px;color:var(--ink-secondary);line-height:1.65;">
            • <strong>品牌门面官网：</strong>V15.4 双端正常在线（不做独立站收款，零月租给四店背书），跳往网店点击 <span class="mono">${STATE.ledger.brandPr.website.metrics.storeJumpClicks}</span> 次。<br/>
            • <strong>新马四家门店：</strong>TikTok SG/MY + Lazada SG/MY 三层定价与满 200 单停早鸟券已焊死，本周提交入驻审核。<br/>
            • <strong>人机工位值守：</strong>阿万 + OpenClaw 机器人 + 6 部门专员席实时同步中。
          </div>
        </div>
      `;
      const rBtn = document.getElementById("btn-mob-refresh");
      if (rBtn) rBtn.onclick = handleManualPull;
      return;
    }

    if (STATE.activeMobTab === "decide") {
      const aprCards = STATE.ledger.approvals.map((a) => `
        <div class="mob-card">
          <div class="mob-card-title">
            <span class="badge ${a.level === "red" ? "badge-red" : "badge-amber"}">${esc(a.dept)}</span>
            <span class="mono" style="font-size:12px;">${a.amountCny > 0 ? fmtCny(a.amountCny) : "零费用"}</span>
          </div>
          <div style="font-weight:700;font-size:14px;margin-bottom:4px;">${esc(a.title)}</div>
          <div style="font-size:12.5px;color:var(--ink-secondary);">${esc(a.detail)}</div>
          ${a.status === "pending" ? `
            <div class="mob-btn-row">
              <button class="btn btn-green" data-action="approve-item" data-id="${esc(a.id)}" data-decision="approved">批准执行</button>
              <button class="btn" data-action="approve-item" data-id="${esc(a.id)}" data-decision="deferred">暂缓</button>
            </div>
          ` : `<div style="margin-top:10px;"><span class="badge badge-green">${a.status === "approved" ? "已批准执行" : "已暂缓"}</span></div>`}
        </div>
      `).join("");

      const visCards = STATE.ledger.contentStudio.assets.filter((a) => a.bossDecision === 0).map((a) => `
        <div class="mob-card">
          <div class="mob-card-title"><span class="badge badge-mint">第2部审片 · ${esc(a.pipeline)}</span><span class="mono" style="font-size:11px;">${esc(a.format)}</span></div>
          <img src="${esc(a.thumb)}" alt="${esc(a.title)}" style="width:100%;height:168px;object-fit:cover;border-radius:8px;margin-bottom:8px;" />
          <div style="font-weight:700;font-size:13.5px;">${esc(a.title)}</div>
          <div style="font-size:12px;color:var(--ink-secondary);margin-top:3px;">${esc(a.ruleCheck)}</div>
          <div class="mob-btn-row">
            <button class="btn btn-green" data-action="decide-asset" data-id="${esc(a.id)}" data-val="1">1 收录</button>
            <button class="btn btn-amber" data-action="decide-asset" data-id="${esc(a.id)}" data-val="2">2 保留</button>
            <button class="btn btn-red" data-action="decide-asset" data-id="${esc(a.id)}" data-val="3">3 重拍</button>
          </div>
        </div>
      `).join("");

      box.innerHTML = `
        <div style="font-size:13px;font-weight:700;color:var(--ink-secondary);padding:2px 2px 0;">待你拍板事项与新图单张审片（手指一点即同步全公司）</div>
        ${aprCards}
        ${visCards || `<div class="mob-card" style="text-align:center;color:var(--green);font-weight:700;">当前待审新视觉已全部批完</div>`}
      `;
      return;
    }

    if (STATE.activeMobTab === "stores") {
      const stCards = STATE.ledger.storeOps.stores.map((st) => `
        <div class="mob-card">
          <div class="mob-card-title"><span>${esc(st.name)}</span><span class="badge badge-mint">${st.ordersToday} 单</span></div>
          <div style="font-size:12px;color:var(--ink-secondary);margin-bottom:8px;">${esc(st.stage)}</div>
          <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
            <span>早鸟满200单停券进度</span><span class="mono">${st.earlyBirdOrdersUsed}/${st.earlyBirdQuota}</span>
          </div>
          <div class="prog-track" style="margin-bottom:8px;"><div class="prog-fill" style="width:${Math.min(100, Math.round(st.earlyBirdOrdersUsed / st.earlyBirdQuota * 100))}%"></div></div>
          <div style="display:flex;justify-content:space-between;font-size:12px;">
            <span>前30条带图好评</span><span class="mono">${st.photoReviewsCount}/${st.photoReviewsTarget}</span>
          </div>
        </div>
      `).join("");

      const invCards = STATE.ledger.supplyChain.inventory.map((i) => {
        const d = calcStockDays(i);
        return `
          <div class="mob-card">
            <div class="mob-card-title"><span class="mono">${esc(i.skuCode)}</span><span class="badge ${d < 15 ? "badge-red" : "badge-green"}">${d === 0 ? "0天·待备货" : d + "天"}</span></div>
            <div style="font-size:13px;font-weight:600;">${esc(i.product)}</div>
            <div style="font-size:12px;color:var(--ink-secondary);">${esc(i.variant)} · 在仓 <strong class="mono">${i.inStock}</strong> 套（首单目标 ${i.targetFirstBatch} 套）</div>
          </div>
        `;
      }).join("");

      box.innerHTML = `${stCards}${invCards}`;
      return;
    }

    if (STATE.activeMobTab === "growth") {
      const adCards = STATE.ledger.marketingGrowth.adCampaigns.map((c, idx) => {
        const ev = evaluateAdLight(c);
        return `
          <div class="mob-card">
            <div class="mob-card-title"><span>${esc(c.name)}</span><span class="badge ${c.status === "stopped" ? "badge-neutral" : (ev.light === "green" ? "badge-green" : (ev.light === "red" ? "badge-red" : "badge-amber"))}">${c.status === "stopped" ? "已关停" : ev.label}</span></div>
            <div class="mono" style="font-size:12.5px;">消耗 ${c.currency} ${c.spendLocal} → 成交 ${c.currency} ${c.gmvLocal} (${c.orders}单 · ROI ${ev.roi.toFixed(2)})</div>
            <div style="font-size:12px;color:var(--ink-secondary);margin-top:4px;">${esc(ev.actionText)}</div>
            ${c.status !== "stopped" ? `
              <div class="mob-btn-row">
                ${ev.light === "green" ? `<button class="btn btn-green" data-action="scale-ad" data-idx="${idx}">准予加投</button>` : ""}
                <button class="btn btn-red" data-action="stop-ad" data-idx="${idx}">一刀停投</button>
              </div>
            ` : ""}
          </div>
        `;
      }).join("");

      const gridList = STATE.ledger.creatorHub.cityGrids.slice(0, 8).map((g) => `
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);font-size:12.5px;">
          <span><strong>${esc(g.gridId)}</strong> · ${esc(g.city.split("（")[0])}</span>
          <span class="mono">初筛${g.poolCount} / 已寄${g.shippedCount} / 出片${g.videosCount}</span>
        </div>
      `).join("");

      box.innerHTML = `
        <div class="mob-card">
          <div class="mob-card-title"><span>投流 ROI 红绿灯掌上开关</span><span class="badge badge-mint">保本铁尺已锁</span></div>
          ${adCards || `<div style="font-size:12.5px;color:var(--ink-secondary);">当前暂无在投广告（前期达人 25% 纯佣先行，出爆款视频后在此一键掌控加钱或一刀停）。</div>`}
        </div>
        <div class="mob-card">
          <div class="mob-card-title"><span>新马 8 城达人活水拓客进度</span><span class="mono" style="font-size:12px;">共 ${STATE.ledger.creatorHub.creators.length} 人</span></div>
          ${gridList}
        </div>
      `;
      return;
    }

    // depts tab
    const seatItems = STATE.ledger.workstations.map((w) => `
      <div style="padding:8px 0;border-bottom:1px solid var(--border);font-size:12.5px;">
        <div style="display:flex;justify-content:space-between;"><strong>${esc(w.name)}</strong><span class="badge badge-green">${esc(w.status)}</span></div>
        <div style="color:var(--ink-secondary);margin-top:2px;">${esc(w.todayDone)}</div>
      </div>
    `).join("");

    const logItems = STATE.ledger.auditLogs.slice(0, 8).map((l) => `
      <div style="padding:7px 0;border-bottom:1px solid var(--border);font-size:12px;">
        <div class="mono" style="color:var(--ink-muted);font-size:11px;">${esc(l.time)} · ${esc(l.actor)}</div>
        <div>${esc(l.action)}</div>
      </div>
    `).join("");

    box.innerHTML = `
      <div class="mob-card">
        <div class="mob-card-title"><span>7 大部门人机工位实时状态</span></div>
        ${seatItems}
      </div>
      <div class="mob-card">
        <div class="mob-card-title"><span>最新真账本操作留痕</span></div>
        ${logItems}
      </div>
    `;
  }

  function renderAll() {
    if (!STATE.ledger) return;
    renderDesktop();
    renderMobile();
  }

  /* ======================== EVENT DELEGATION & ACTIONS ======================== */
  function exportFullExcelCsv() {
    const L = STATE.ledger;
    const rows = [];
    const pushRow = (arr) => rows.push(arr.map((v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`).join(","));

    pushRow(["LUX EACH 全公司7大部门运营真账本全量备份", "导出时间", formatNow(), "导出工位", STATE.account.label]);
    pushRow([]);
    pushRow(["【一、老板待拍板与红绿灯总表】"]);
    pushRow(["编号", "部门", "级别", "事项", "预算(元)", "状态"]);
    L.approvals.forEach((a) => pushRow([a.id, a.dept, a.level, a.title, a.amountCny, a.status]));

    pushRow([]);
    pushRow(["【二、第1部 · 源头厂与V3.0包材底账】"]);
    pushRow(["品类", "工厂名称", "对接方式", "锁定工艺规格", "单套/单件实本(元)", "阶段"]);
    L.supplyChain.factories.forEach((f) => pushRow([f.category, f.name, f.contact, f.spec, f.unitCostCny, f.stage]));

    pushRow([]);
    pushRow(["【三、第1部 · 集运仓分码分色库存表】"]);
    pushRow(["编码", "商品", "规格尺码", "在仓现货", "在途备货", "近7日均销", "可卖天数"]);
    L.supplyChain.inventory.forEach((i) => pushRow([i.skuCode, i.product, i.variant, i.inStock, i.inTransit, i.dailySales7d, calcStockDays(i)]));

    pushRow([]);
    pushRow(["【四、第2部 · 内容视觉与1/2/3审片台账】"]);
    pushRow(["编号", "产线", "标题", "渠道", "老板审定(1收录/2保留/3重拍/0待审)"]);
    L.contentStudio.assets.forEach((a) => pushRow([a.id, a.pipeline, a.title, a.channel, a.bossDecision]));

    pushRow([]);
    pushRow(["【五、第3部 · 官网与第25类商标进度】"]);
    pushRow(["地区", "注册/申请项", "持有人", "金额(元)", "当前阶段"]);
    L.brandPr.trademarks.forEach((t) => pushRow([t.region, t.regNo, t.holder, t.costCny, t.stage]));

    pushRow([]);
    pushRow(["【六、第4部 · 新马四店三层定价与利润底账】"]);
    pushRow(["商品", "市场", "原价", "常态价", "早鸟价", "底线价", "扣25%达人佣金后净赚(元)", "单笔广告保本上限"]);
    L.storeOps.pricingMatrix.forEach((p) => pushRow([p.product, p.market, p.tier1Anchor, p.tier2Regular, p.tier3EarlyBird, p.floorPrice, p.tiktokCreator25NetCny, p.maxBreakEvenCpaLocal]));

    pushRow([]);
    pushRow(["【七、第5部 · 新马分城市达人流水线】"]);
    pushRow(["城市格", "达人账号", "粉丝数", "标签", "尺码", "当前阶段", "单号", "广告授权码"]);
    L.creatorHub.creators.forEach((c) => pushRow([c.gridId, c.handle, c.followers, c.tags, c.size, c.stage, c.trackingNo, c.sparkCode]));

    pushRow([]);
    pushRow(["【八、第7部 · 全盘真实财务收支流水】"]);
    pushRow(["日期", "科目", "部门/门店", "摘要", "实收支(元)", "预算锁额(元)", "状态"]);
    L.finance.ledgerEntries.forEach((e) => pushRow([e.date, e.category, e.storeOrDept, e.title, e.amountCny, e.plannedCny || 0, e.status]));

    const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `LUXEACH_全公司7部门运营真账本_${formatNow().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("已导出全盘 Excel 兼容账本 (.csv) 至本机电脑");
  }

  async function handleManualPull() {
    updateSyncBadge("正在拉取云端最新加密账本...");
    STATE.ledger = await pullLatestLedger(STATE.ledger);
    renderAll();
    showToast("已拉取云端最新真账本");
  }

  function bindGlobalEvents() {
    // Sidebar nav
    document.querySelectorAll(".nav-item[data-tab]").forEach((li) => {
      li.addEventListener("click", () => {
        document.querySelectorAll(".nav-item[data-tab]").forEach((n) => n.classList.remove("active"));
        li.classList.add("active");
        STATE.activeDeskTab = li.dataset.tab;
        renderDesktop();
      });
    });

    // Mobile bottom tabs
    document.querySelectorAll(".mob-tab[data-mobtab]").forEach((t) => {
      t.addEventListener("click", () => {
        document.querySelectorAll(".mob-tab[data-mobtab]").forEach((x) => x.classList.remove("active"));
        t.classList.add("active");
        STATE.activeMobTab = t.dataset.mobtab;
        renderMobile();
      });
    });

    // View mode switchers
    document.getElementById("btn-switch-mobile").addEventListener("click", () => {
      document.body.setAttribute("data-view", "mobile");
    });
    document.getElementById("btn-back-desktop").addEventListener("click", () => {
      document.body.setAttribute("data-view", "desktop");
    });

    // Logout
    const doLogout = () => {
      localStorage.removeItem(SESSION_KEY);
      document.body.classList.remove("authenticated");
      STATE.dekKey = null;
      STATE.ledger = null;
      document.getElementById("login-pass").value = "";
    };
    document.getElementById("btn-logout").addEventListener("click", doLogout);
    document.getElementById("btn-mob-logout").addEventListener("click", doLogout);

    document.getElementById("btn-pull-cloud").addEventListener("click", handleManualPull);
    document.getElementById("btn-export-excel").addEventListener("click", exportFullExcelCsv);

    // Delegated clicks inside views
    document.getElementById("app-root").addEventListener("click", async (ev) => {
      const jumpBtn = ev.target.closest("[data-jump]");
      if (jumpBtn) {
        const targetTab = jumpBtn.dataset.jump;
        STATE.activeDeskTab = targetTab;
        document.querySelectorAll(".nav-item[data-tab]").forEach((n) => n.classList.toggle("active", n.dataset.tab === targetTab));
        renderDesktop();
        return;
      }

      const mobJump = ev.target.closest("[data-mobjump]");
      if (mobJump) {
        const mt = mobJump.dataset.mobjump;
        STATE.activeMobTab = mt;
        document.querySelectorAll(".mob-tab[data-mobtab]").forEach((x) => x.classList.toggle("active", x.dataset.mobtab === mt));
        renderMobile();
        return;
      }

      if (ev.target.id === "btn-export-excel-inner") {
        exportFullExcelCsv();
        return;
      }

      const btn = ev.target.closest("[data-action]");
      if (!btn) return;
      const act = btn.dataset.action;

      if (act === "approve-item") {
        const item = STATE.ledger.approvals.find((a) => a.id === btn.dataset.id);
        if (!item) return;
        item.status = btn.dataset.decision;
        await saveLedger(`${item.status === "approved" ? "批准执行" : "暂缓"}事项：「${item.title}」`, "老板拍板中心");
      }

      if (act === "decide-asset") {
        const asset = STATE.ledger.contentStudio.assets.find((a) => a.id === btn.dataset.id);
        if (!asset) return;
        const val = Number(btn.dataset.val);
        asset.bossDecision = val;
        const word = val === 1 ? "1 收录上架" : (val === 2 ? "2 保留备选" : "3 淘汰重拍");
        await saveLedger(`审片裁决 [${word}]：「${asset.title}」`, "第2部 · 内容部");
      }

      if (act === "save-inventory") {
        const idx = Number(btn.dataset.idx);
        const item = STATE.ledger.supplyChain.inventory[idx];
        if (!item) return;
        item.inStock = Number(document.getElementById("inv-stock-" + idx).value || 0);
        item.inTransit = Number(document.getElementById("inv-transit-" + idx).value || 0);
        item.dailySales7d = Number(document.getElementById("inv-sales-" + idx).value || 0);
        await saveLedger(`更新集运仓库存 [${item.skuCode}]：在仓 ${item.inStock} 套 / 在途 ${item.inTransit} 套 / 日均销 ${item.dailySales7d}`, "第1部 · 供应链");
      }

      if (act === "update-factory-stage") {
        const idx = Number(btn.dataset.idx);
        const fac = STATE.ledger.supplyChain.factories[idx];
        const nextStage = prompt("输入该供应商最新打样/生产进度：", fac.stage);
        if (nextStage && nextStage.trim()) {
          fac.stage = nextStage.trim();
          fac.status = nextStage.includes("完成") || nextStage.includes("PASS") || nextStage.includes("到仓") ? "green" : "amber";
          await saveLedger(`更新供应商 [${fac.name}] 进度为：${fac.stage}`, "第1部 · 供应链");
        }
      }

      if (act === "inc-social-post") {
        const idx = Number(btn.dataset.idx);
        const acc = STATE.ledger.brandPr.socialAccounts[idx];
        acc.weeklyPostsDone = Number(acc.weeklyPostsDone || 0) + 1;
        await saveLedger(`登记官方社媒 [${acc.handle}] 新发帖 1 条（本周已发 ${acc.weeklyPostsDone}/${acc.weeklyPostsTarget}）`, "第3部 · 品宣部");
      }

      if (act === "advance-tm") {
        const idx = Number(btn.dataset.idx);
        const tm = STATE.ledger.brandPr.trademarks[idx];
        const next = prompt("更新商标办理阶段说明：", tm.stage);
        if (next && next.trim()) {
          tm.stage = next.trim();
          tm.status = next.includes("红灯") ? "red" : (next.includes("回执") || next.includes("归档") ? "green" : "amber");
          await saveLedger(`更新 [${tm.region}] 第25类商标进度：${tm.stage}`, "第3部 · 品宣部");
        }
      }

      if (act === "dispatch-seat") {
        const seatName = btn.dataset.seat;
        const taskNote = prompt(`向工位【${seatName}】下达新任务或备注：`);
        if (taskNote && taskNote.trim()) {
          const seat = STATE.ledger.workstations.find((w) => w.name === seatName);
          if (seat) {
            seat.todayDone = "待办指令：" + taskNote.trim();
            seat.lastActive = "刚刚";
          }
          await saveLedger(`向工位 [${seatName}] 派发指令：${taskNote.trim()}`, "人机调度台");
        }
      }

      if (act === "copy-invite") {
        const tpl = "Hi Creator,\n\nGreetings from LUX EACH° (https://luxeach.com) — we engineer 0° invisible comfort essentials for 35°C equatorial life in Singapore & Malaysia.\n\nWe loved your recent content and would love to gift you our 5-Piece 30-Series Daily Gift Set (with a 2-second droplet breathability test kit) + 25% TikTok Shop commission.\n\nReply with your size (M–2XL / Shoe EU 40–45) & delivery address so our PR team (pr@luxeach.com) can ship yours out!\n\nWarmly,\nLUX EACH° PR Lab";
        navigator.clipboard?.writeText(tpl);
        showToast("已复制 pr@luxeach.com 英文 25% 高佣标准邀约信");
      }

      if (act === "copy-chase") {
        const chase = "Hi! Just checking in from LUX EACH° PR Lab — tracking shows your 30-Series 5-Piece Gift Set arrived 7 days ago. Hope you loved the 35°C comfort & 2-second droplet test! Let us know when your video & Spark Ads code are ready so we can boost traffic to your clip.";
        navigator.clipboard?.writeText(chase);
        showToast("已复制 7 天逾期温和催片 + 索取广告授权码英文话术");
      }

      if (act === "cr-step") {
        const idx = Number(btn.dataset.idx);
        const cr = STATE.ledger.creatorHub.creators[idx];
        const next = btn.dataset.next;
        const grid = STATE.ledger.creatorHub.cityGrids.find((g) => g.gridId === cr.gridId);
        if (next === "wait_boss") {
          cr.stage = "wait_boss";
          if (grid) grid.vettedCount = (grid.vettedCount || 0) + 1;
          await saveLedger(`达人 [${cr.handle}] 验真通过，提报老板批准寄样`, "第5部 · 达人部");
        } else if (next === "shipped") {
          const trk = prompt("老板已批准寄样！请输入顺丰/跨境寄样单号（可先填待揽收）：", "SF" + Date.now().toString().slice(-8));
          if (trk === null) return;
          cr.stage = "shipped";
          cr.trackingNo = trk.trim() || "待填单号";
          if (grid) grid.shippedCount = (grid.shippedCount || 0) + 1;
          await saveLedger(`老板批准向 [${cr.gridId}] 达人 ${cr.handle} 寄出样品（单号 ${cr.trackingNo}）`, "第5部 · 达人部");
        } else if (next === "delivered") {
          cr.stage = "delivered";
          cr.deliveredDate = formatNow().slice(0, 10);
          await saveLedger(`达人 [${cr.handle}] 样品已签收（${cr.deliveredDate}），启动 7 天交片倒计时`, "第5部 · 达人部");
        } else if (next === "published") {
          const code = prompt("请输入达人交片后的 Spark Ads 广告授权码：", "SPARK-" + Math.random().toString(36).slice(2, 8).toUpperCase());
          if (code === null) return;
          cr.stage = "published";
          cr.videoUrl = "已归档原片";
          cr.sparkCode = code.trim() || "已授权";
          if (grid) grid.videosCount = (grid.videosCount || 0) + 1;
          await saveLedger(`收回达人 [${cr.handle}] 挂车视频与广告授权码 (${cr.sparkCode})，已移交第6部赛马投流`, "第5部 · 达人部");
        }
      }

      if (act === "stop-ad") {
        const idx = Number(btn.dataset.idx);
        const c = STATE.ledger.marketingGrowth.adCampaigns[idx];
        c.status = "stopped";
        await saveLedger(`红灯止损一刀停投广告计划：「${c.name}」`, "第6部 · 投流部");
      }

      if (act === "scale-ad") {
        const idx = Number(btn.dataset.idx);
        const c = STATE.ledger.marketingGrowth.adCampaigns[idx];
        const evObj = evaluateAdLight(c);
        c.scaledNote = "已批加投 +" + c.currency + " " + evObj.suggestAddLocal;
        await saveLedger(`老板拍板绿灯计划「${c.name}」加投 +${c.currency} ${evObj.suggestAddLocal}（ROI ${evObj.roi.toFixed(2)}）`, "第6部 · 投流部");
      }
    });

    // Delegated form submissions & sim inputs
    document.getElementById("app-root").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const form = ev.target;

      if (form.id === "form-add-content") {
        const fd = new FormData(form);
        const item = {
          id: "CNT-" + Date.now().toString().slice(-4),
          pipeline: fd.get("pipeline"),
          title: fd.get("title"),
          format: fd.get("format"),
          channel: fd.get("channel"),
          thumb: "assets/pkg_45deg.jpg",
          ruleCheck: "浅冷色铁律 · 单行无框主标 · 零历史旧图",
          bossDecision: 0,
          ctrPct: null,
          notes: "新排产送审：待老板裁决 1收录 / 2保留 / 3重拍"
        };
        STATE.ledger.contentStudio.assets.unshift(item);
        form.reset();
        await saveLedger(`新增内容排产送审任务：「${item.title}」`, "第2部 · 内容部");
      }

      if (form.id === "form-update-web-metrics") {
        const fd = new FormData(form);
        const m = STATE.ledger.brandPr.website.metrics;
        m.dailyVisitorsSg = Number(fd.get("sg") || 0);
        m.dailyVisitorsMy = Number(fd.get("my") || 0);
        m.avgStaySec = Number(fd.get("stay") || 0);
        m.storeJumpClicks = Number(fd.get("jumps") || 0);
        m.creatorApplyClicks = Number(fd.get("apply") || 0);
        await saveLedger(`更新官网 luxeach.com 导流数据：新马访客 ${m.dailyVisitorsSg + m.dailyVisitorsMy} 人，进店点击 ${m.storeJumpClicks} 次`, "第3部 · 品宣部");
      }

      if (form.id === "form-update-store") {
        const fd = new FormData(form);
        const st = STATE.ledger.storeOps.stores[Number(fd.get("storeIdx"))];
        const v = Number(fd.get("visitors") || 0);
        const o = Number(fd.get("orders") || 0);
        const g = Number(fd.get("gmv") || 0);
        const r = Number(fd.get("reviews") || 0);
        st.visitorsToday = v;
        st.ordersToday = o;
        st.gmvLocalToday = g;
        st.convRatePct = v > 0 ? Math.round((o / v) * 1000) / 10 : 0;
        st.earlyBirdOrdersUsed = Number(st.earlyBirdOrdersUsed || 0) + o;
        st.photoReviewsCount = Number(st.photoReviewsCount || 0) + r;
        await saveLedger(`录入 [${st.name}] 当日经营实账：访客 ${v}，成交 ${o} 单 (${st.currency} ${g})`, "第4部 · 四店部");
      }

      if (form.id === "form-add-creator") {
        const fd = new FormData(form);
        const gridId = fd.get("gridId");
        const deliv = fd.get("deliveredDate");
        const cr = {
          id: "CR-" + Date.now().toString().slice(-4),
          gridId,
          handle: fd.get("handle"),
          followers: Number(fd.get("followers") || 10000),
          tags: fd.get("tags"),
          size: fd.get("size"),
          stage: deliv ? "delivered" : "pool",
          trackingNo: deliv ? "SF-TEST7D" : "",
          deliveredDate: deliv || "",
          videoUrl: "",
          sparkCode: "",
          addedBy: STATE.account.label
        };
        STATE.ledger.creatorHub.creators.unshift(cr);
        const g = STATE.ledger.creatorHub.cityGrids.find((x) => x.gridId === gridId);
        if (g) {
          g.poolCount = (g.poolCount || 0) + 1;
          if (deliv) g.shippedCount = (g.shippedCount || 0) + 1;
        }
        form.reset();
        await saveLedger(`按城市网格 [${gridId}] 录入候选达人 ${cr.handle}（粉丝 ${cr.followers}）`, "第5部 · 达人部");
      }

      if (form.id === "form-add-ad") {
        const fd = new FormData(form);
        const market = fd.get("market");
        const camp = {
          id: "AD-" + Date.now().toString().slice(-4),
          name: fd.get("name"),
          market,
          currency: market === "SG" ? "S$" : "RM",
          product: fd.get("product"),
          abGroup: fd.get("abGroup"),
          spendLocal: Number(fd.get("spend") || 0),
          gmvLocal: Number(fd.get("gmv") || 0),
          orders: Number(fd.get("orders") || 0),
          status: "active"
        };
        const evRes = evaluateAdLight(camp);
        STATE.ledger.marketingGrowth.adCampaigns.unshift(camp);
        form.reset();
        await saveLedger(`导入广告账单「${camp.name}」：消耗 ${camp.currency}${camp.spendLocal} / 成交 ${camp.currency}${camp.gmvLocal} → 判定 [${evRes.label}]`, "第6部 · 投流部");
      }

      if (form.id === "form-add-finance") {
        const fd = new FormData(form);
        const entry = {
          id: "FIN-" + Date.now().toString().slice(-4),
          date: fd.get("date"),
          type: "real_entry",
          category: fd.get("category"),
          storeOrDept: fd.get("dept"),
          title: fd.get("title"),
          amountCny: Number(fd.get("amount") || 0),
          ordersCount: 0,
          status: "已实记入账",
          note: "由 " + STATE.account.label + " 登记入云端真账本"
        };
        STATE.ledger.finance.ledgerEntries.unshift(entry);
        form.reset();
        await saveLedger(`记入真实财务流水 [${entry.category}] ${entry.title}：${fmtCny(entry.amountCny)}`, "第7部 · 财务室");
      }
    });

    document.getElementById("app-root").addEventListener("input", (ev) => {
      const simKey = ev.target.dataset && ev.target.dataset.sim;
      if (simKey) {
        STATE.sim[simKey] = Number(ev.target.value || 0);
        renderDesktop();
      }
    });
  }

  /* ======================== INITIALIZATION & LOGIN FLOW ======================== */
  function detectPreferredView() {
    const params = new URLSearchParams(location.search);
    if (params.get("view") === "mobile") return "mobile";
    if (params.get("view") === "desktop") return "desktop";
    return window.innerWidth <= 860 ? "mobile" : "desktop";
  }

  async function enterAuthenticatedApp(unlocked, remember) {
    STATE.account = unlocked.account;
    STATE.dekKey = unlocked.dekKey;
    STATE.dekB64 = unlocked.dekB64;
    STATE.cloudCfg = unlocked.cloudCfg;

    if (remember) {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ account: STATE.account, dekB64: STATE.dekB64 }));
    }

    document.getElementById("current-user-label").textContent = STATE.account.label;
    document.body.setAttribute("data-view", detectPreferredView());
    document.body.classList.add("authenticated");

    STATE.activeDeskTab = STATE.account.defaultDept || "overview";
    document.querySelectorAll(".nav-item[data-tab]").forEach((n) => n.classList.toggle("active", n.dataset.tab === STATE.activeDeskTab));

    STATE.ledger = unlocked.seedLedger;
    renderAll();

    // Pull freshest cloud/local ledger
    STATE.ledger = await pullLatestLedger(unlocked.seedLedger);
    renderAll();
  }

  async function init() {
    const selectEl = document.getElementById("login-email");
    if (window.LUXEACH_VAULT && window.LUXEACH_VAULT.envelopes) {
      selectEl.innerHTML = window.LUXEACH_VAULT.envelopes
        .map((e) => `<option value="${esc(e.email)}">${esc(e.label)} (${esc(e.email)})</option>`)
        .join("");
    }

    bindGlobalEvents();

    // Auto-restore remembered unlocked session on this device
    const savedRaw = localStorage.getItem(SESSION_KEY);
    if (savedRaw) {
      try {
        const saved = JSON.parse(savedRaw);
        const restored = await restoreFromSavedSession(saved);
        await enterAuthenticatedApp(restored, false);
      } catch (_) {
        localStorage.removeItem(SESSION_KEY);
      }
    }

    document.getElementById("login-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const errBox = document.getElementById("auth-error");
      const btn = document.getElementById("login-btn");
      errBox.style.display = "none";
      btn.disabled = true;
      btn.textContent = "正在校验密码锁并解密云端真账本...";

      try {
        const email = selectEl.value;
        const pass = document.getElementById("login-pass").value;
        const remember = document.getElementById("login-remember").checked;
        const unlocked = await unlockWithPassword(email, pass);
        await enterAuthenticatedApp(unlocked, remember);
      } catch (_err) {
        errBox.style.display = "block";
      } finally {
        btn.disabled = false;
        btn.textContent = "解锁并接入云端真账本";
      }
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
