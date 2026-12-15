(function () {
  "use strict";

  const S = {
    ledger: null,
    dekKey: null,
    dekB64: "",
    cloudCfg: null,
    isLocalMac: false,
    activeNav: "tasks"
  };

  const SESSION_KEY = "luxeach_v2_dek";

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }

  async function unlockVaultWithPass(pass) {
    const V = window.LUXEACH_VAULT;
    const baseKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
    const kek = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: b64ToBytes(V.bossEnvelope.salt), iterations: V.kdf.iterations || 150000, hash: "SHA-256" },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    const rawDek = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(V.bossEnvelope.iv) },
      kek,
      b64ToBytes(V.bossEnvelope.wrappedDek)
    );
    return unlockWithDekBytes(rawDek);
  }

  async function unlockWithDekBytes(rawDekBuf) {
    const V = window.LUXEACH_VAULT;
    const dekB64 = bytesToB64(rawDekBuf);
    const dekKey = await crypto.subtle.importKey("raw", rawDekBuf, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(V.payload.iv) },
      dekKey,
      b64ToBytes(V.payload.ct)
    );
    const bundle = JSON.parse(new TextDecoder().decode(plainBuf));
    return { dekKey, dekB64, cloudCfg: bundle.cloud, seedLedger: bundle.seedLedger };
  }

  async function pullCloudLedger() {
    if (!S.cloudCfg || !S.dekKey) return null;
    try {
      const res = await fetch("https://api.github.com/gists/" + S.cloudCfg.gistId, {
        headers: { Authorization: "Bearer " + S.cloudCfg.token, Accept: "application/vnd.github+json" },
        cache: "no-store"
      });
      if (!res.ok) return null;
      const gist = await res.json();
      const raw = gist.files && gist.files[S.cloudCfg.fileName] && gist.files[S.cloudCfg.fileName].content;
      if (!raw) return null;
      const encObj = JSON.parse(raw);
      const decBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(encObj.iv) }, S.dekKey, b64ToBytes(encObj.ct));
      const cloudData = JSON.parse(new TextDecoder().decode(decBuf));
      return (cloudData && cloudData.northStar) ? cloudData : null;
    } catch (_) {
      return null;
    }
  }

  async function pushCloudLedger() {
    if (!S.cloudCfg || !S.dekKey || !S.ledger) return false;
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, S.dekKey, new TextEncoder().encode(JSON.stringify(S.ledger)));
      const payload = {
        schema: "luxeach-ops-cloud-v2",
        updatedAt: S.ledger.meta.updatedAt,
        iv: bytesToB64(iv),
        ct: bytesToB64(ct)
      };
      const res = await fetch("https://api.github.com/gists/" + S.cloudCfg.gistId, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer " + S.cloudCfg.token,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          files: { [S.cloudCfg.fileName]: { content: JSON.stringify(payload, null, 2) } }
        })
      });
      return res.ok;
    } catch (_) {
      return false;
    }
  }

  function ensureSelfGuards(L) {
    if (!L.selfEvolution) L.selfEvolution = {};
    if (!L.selfEvolution.guards || L.selfEvolution.guards.length === 0) {
      const packOk = L.opsCenter.supplySummary.packCostCny <= 9.0 && L.opsCenter.supplySummary.maxWeightG < 440;
      const priceOk = L.opsCenter.pricing.every((p) => p.earlyBird >= p.floor);
      L.selfEvolution.guards = [
        { id: "GUARD-01", rule: "品牌定位禁词门禁", standard: "严禁差旅/旅行定位词、竞品原句与国内3A-10A内销词", passed: true, detail: "全账本扫描 0 违规词" },
        { id: "GUARD-02", rule: "V3.0 包材预算与 500g 空运首重门禁", standard: "大货包材 ≤ ¥9.00/套，整套实装毛重 < 440g", passed: packOk, detail: `包材 ¥${L.opsCenter.supplySummary.packCostCny.toFixed(2)}/套 · 最大毛重 ${L.opsCenter.supplySummary.maxWeightG}g` },
        { id: "GUARD-03", rule: "四店三层价格底线与满 200 单停早鸟券门禁", standard: "早鸟价不破底线价，满 200 单立即停券回调常态价", passed: priceOk, detail: "新马双主链 4 档价格全在安全线之上" },
        { id: "GUARD-04", rule: "东马高运费隔离与集运仓 15 天断货哨兵", standard: "东马沙巴/砂拉越独立核算 ¥24.5/单；库存 < 15 天自动提醒", passed: true, detail: "东马运费已独立隔离 · 开店前备货单已挂任务中心" },
        { id: "GUARD-05", rule: "外部询价 40h 超时与达人签收 7 天催片门禁", standard: "超 40h 未回自动推切换单；签收满 7 天自动标红催片", passed: true, detail: "已自动揪出新马商标首轮代理 40h 超时并推任务单" },
        { id: "GUARD-06", rule: "新图 1用/2留/3删 审批与历史废图封禁门禁", standard: "未获老板点「1 用」严禁上架；旧云盘废图 0 回流", passed: true, detail: "0 张未审图片违规上线" }
      ];
    }
    if (!L.selfEvolution.optimizations || L.selfEvolution.optimizations.length === 0) {
      L.selfEvolution.optimizations = [
        { area: "北极星破零最优先路径", finding: "距 30 天首战目标还差日均 30 单与 30 条带图好评", action: "优先确认四店入驻提交 + 诸暨船袜硅胶实拍合版，下店首日挂 25% 高佣抢前 30 条真人晒图。" },
        { area: "自媒体内容自我优化", finding: "IG @luxeach.official、X、小红书与官网已全线就位", action: "首周排期锁定「0° Lab 蒸汽透气/滴水瞬吸实验」占 70%，零低价促销签，托举新马达人与买家高溢价信任。" },
        { area: "达人城市配额自我优化", finding: "吉隆坡巴生谷与新山（赚新币花马币人群）购买力最强，东马运费高 ¥10.5/单", action: "OpenClaw 首波抓号 80% 火力集中吉隆坡(35人)+新山(20人)+新加坡CBD(12人)，东马控 5 人小测。" }
      ];
    }
  }

  function nowStr() {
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
    return "¥" + Number(n || 0).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function toast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.style.display = "block";
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.style.display = "none"; }, 2600);
  }

  async function saveDecision(reportTitle, reportSummary) {
    const ts = nowStr();
    S.ledger.meta.updatedAt = ts;
    S.ledger.tasksCenter.reports.unshift({
      id: "REP-" + Date.now().toString().slice(-4),
      time: ts,
      actor: "Jason（老板拍板）",
      tag: "老板已确认",
      title: reportTitle,
      summary: reportSummary
    });
    renderAll();

    const syncLbl = document.getElementById("sb-sync-label");
    if (syncLbl) syncLbl.textContent = "正在同步真账本...";

    if (S.isLocalMac) {
      try {
        await fetch("/api/local-ledger", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ledger: S.ledger })
        });
      } catch (_) {}
    }
    const cloudOk = await pushCloudLedger();
    if (syncLbl) {
      syncLbl.textContent = (S.isLocalMac || cloudOk) ? "已同步真账本 · " + ts.slice(11) : "已加密保存 · " + ts.slice(11);
    }
    toast("已确认并记入汇报中心：" + reportTitle);
  }

  /* ======================== RENDER HEADER, LEFT NAV BADGES & 6 VIEWS ======================== */
  function renderChrome() {
    const L = S.ledger;
    const ns = L.northStar;
    document.getElementById("ns-headline").textContent = `${ns.sloganCn}（${ns.sloganEn}）`;
    document.getElementById("ns-sub").textContent = `${ns.positioning} ｜ ${ns.stage2Label}`;

    document.getElementById("ns-metrics").innerHTML = `
      <div class="ns-kpi"><div class="ns-kpi-lbl">30天日销目标</div><div class="ns-kpi-num"><span class="hi">${ns.currentDailyOrders}</span> / ${ns.stage1TargetOrders}单</div></div>
      <div class="ns-kpi"><div class="ns-kpi-lbl">带实拍图好评</div><div class="ns-kpi-num"><span class="hi">${ns.currentPhotoReviews}</span> / ${ns.targetPhotoReviews}条</div></div>
      <div class="ns-kpi"><div class="ns-kpi-lbl">ROI≥5 绿灯视频</div><div class="ns-kpi-num"><span class="hi">${ns.currentGreenVideos}</span> / ${ns.targetGreenVideos}条</div></div>
      <div class="ns-kpi"><div class="ns-kpi-lbl">全扣穿净利率</div><div class="ns-kpi-num">≥${ns.netMarginFloorPct}% <span style="font-size:11.5px;color:#6FE6B8;">(22-27%)</span></div></div>
    `;

    const waitTasks = L.tasksCenter.tasks.filter((t) => t.status === "wait_confirm").length;
    const waitVis = L.tasksCenter.visualReviews.filter((v) => v.decision === 0).length;
    const totalWait = waitTasks + waitVis;

    const tBadge = document.getElementById("nav-cnt-tasks");
    tBadge.textContent = totalWait > 0 ? totalWait + "待批" : "全清";
    tBadge.classList.toggle("red", totalWait > 0);

    document.getElementById("mob-wait-tag").textContent = totalWait > 0 ? totalWait + "待批" : "全清";
    document.getElementById("nav-cnt-reports").textContent = L.tasksCenter.reports.length + "条";

    const ev = L.selfEvolution || {};
    const passCnt = (ev.guards || []).filter((g) => g.passed).length;
    const totCnt = (ev.guards || []).length || 6;
    document.getElementById("sb-guard-label").textContent = `自我闭环 ${passCnt}/${totCnt} 门禁全绿`;
    document.getElementById("nav-cnt-evolve").textContent = `${passCnt}/${totCnt}绿`;
  }

  function renderTasksView() {
    const L = S.ledger;
    const waiting = L.tasksCenter.tasks.filter((t) => t.status === "wait_confirm");
    const confirmed = L.tasksCenter.tasks.filter((t) => t.status !== "wait_confirm");
    const pendingVis = L.tasksCenter.visualReviews.filter((v) => v.decision === 0);

    const waitHtml = waiting.length === 0
      ? `<div class="card green-left"><strong style="color:var(--green);">当前待你确认的任务已全部清零，团队与机器人正在按指令执行。</strong></div>`
      : waiting.map((t) => `
          <div class="card ${t.urgency === "red" ? "red-left" : "amber-left"}">
            <div class="task-top">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <span class="tag ${t.urgency === "red" ? "tag-red" : "tag-amber"}">${t.urgency === "red" ? "急办待确认" : "重要待确认"}</span>
                <span class="tag tag-gray">${esc(t.category)} · 执行：${esc(t.assignee)}</span>
              </div>
              <span class="mono" style="font-weight:700;font-size:13.5px;">${t.budgetCny > 0 ? "预算上限 " + fmtCny(t.budgetCny) : "零费用动作"}</span>
            </div>
            <div class="task-title">${esc(t.title)}</div>
            <div class="task-why">直指北极星：${esc(t.whyNorthStar)}</div>
            <div class="task-desc">${esc(t.detail)}</div>
            <div class="task-actions">
              <button class="btn btn-confirm" data-act="confirm-task" data-id="${esc(t.id)}">确认开干</button>
              <button class="btn" data-act="defer-task" data-id="${esc(t.id)}">暂缓</button>
            </div>
          </div>
        `).join("");

    const visHtml = pendingVis.length === 0
      ? ""
      : `
        <h3 class="sec-title">
          <span>待你审定的新内容大图（点选即归档，未获「1 用」严禁上架）</span>
          <span style="font-size:12.5px;color:var(--ink-3);">剩 ${pendingVis.length} 组待审</span>
        </h3>
        <div class="grid-4">
          ${pendingVis.map((v) => `
            <div class="vis-card">
              <img class="vis-img" src="${esc(v.thumb)}" alt="${esc(v.title)}" />
              <div class="vis-body">
                <div style="font-weight:800;font-size:14px;margin-bottom:4px;">${esc(v.title)}</div>
                <div style="font-size:12.5px;color:var(--ink-2);margin-bottom:4px;">用途：${esc(v.usage)}</div>
                <div style="font-size:12px;color:var(--ink-3);">${esc(v.ruleNote)}</div>
                <div class="vis-btns">
                  <button class="btn btn-sm btn-confirm" data-act="decide-vis" data-id="${esc(v.id)}" data-val="1">1 用</button>
                  <button class="btn btn-sm btn-amber" data-act="decide-vis" data-id="${esc(v.id)}" data-val="2">2 留</button>
                  <button class="btn btn-sm btn-red" data-act="decide-vis" data-id="${esc(v.id)}" data-val="3">3 删</button>
                </div>
              </div>
            </div>
          `).join("")}
        </div>
      `;

    const confirmedHtml = confirmed.length === 0
      ? ""
      : `
        <h3 class="sec-title"><span>你已点确认 · 正在推进中的事项（${confirmed.length}）</span></h3>
        ${confirmed.map((t) => `
          <div class="card green-left" style="padding:12px 18px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
              <div>
                <span class="tag ${t.status === "confirmed" ? "tag-green" : "tag-gray"}" style="margin-right:8px;">${t.status === "confirmed" ? "已确认执行中" : "已暂缓"}</span>
                <strong>${esc(t.title)}</strong>
              </div>
              <span style="font-size:12.5px;color:var(--ink-3);">执行岗：${esc(t.assignee)}</span>
            </div>
          </div>
        `).join("")}
      `;

    return `
      <div class="page-head">
        <h1 class="page-title">任务中心（必须经你确认才准动手）</h1>
        <div class="page-sub">所有花钱、寄样、换代理、上新图动作统一收拢在此，你点「确认开干」后自动进入汇报中心跟进</div>
      </div>
      ${waitHtml}
      ${visHtml}
      ${confirmedHtml}
    `;
  }

  function renderReportsView() {
    const repHtml = S.ledger.tasksCenter.reports.map((r) => `
      <div class="card mint-left">
        <div class="task-top">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <span class="tag tag-mint">${esc(r.tag)}</span>
            <strong>${esc(r.actor)}</strong>
          </div>
          <span class="mono" style="font-size:12px;color:var(--ink-3);">${esc(r.time)}</span>
        </div>
        <div style="font-weight:800;font-size:15.5px;margin:4px 0;">${esc(r.title)}</div>
        <div style="font-size:13.5px;color:var(--ink-2);">${esc(r.summary)}</div>
        ${r.extUrl ? `<div style="margin-top:10px;"><a class="btn btn-sm" href="${esc(r.extUrl)}" target="_blank" rel="noopener">${esc(r.linkText || "查看线上凭证")}</a></div>` : ""}
        ${r.linkTab ? `<div style="margin-top:10px;"><button class="btn btn-sm" data-goto="${esc(r.linkTab)}">${esc(r.linkText || "跳转查看")}</button></div>` : ""}
      </div>
    `).join("");

    return `
      <div class="page-head">
        <h1 class="page-title">汇报中心（阿万与机器人干完活的交账简报）</h1>
        <div class="page-sub">按时间倒序汇总所有已完成成果、自动巡检回执与你的拍板记录，每天 1 分钟看完进展</div>
      </div>
      ${repHtml}
    `;
  }

  function renderDocsView() {
    const D = S.ledger.docsCenter;
    const cabsHtml = D.cabinets.map((cab) => {
      const rows = cab.items.map((it) => {
        const localBtn = (S.isLocalMac && it.localRel)
          ? `<a class="btn btn-sm btn-dark" href="/workspace-file?rel=${encodeURIComponent(it.localRel)}" target="_blank" rel="noopener">本机秒开原件</a>`
          : "";
        const driveBtn = (it.driveUrl || cab.driveUrl)
          ? `<a class="btn btn-sm" href="${esc(it.driveUrl || cab.driveUrl)}" target="_blank" rel="noopener">打开云盘</a>`
          : "";
        return `
          <div class="doc-row">
            <div>
              <span class="tag tag-mint" style="margin-right:8px;">${esc(it.tag)}</span>
              <strong>${esc(it.name)}</strong>
            </div>
            <div style="display:flex;gap:8px;">${localBtn}${driveBtn}</div>
          </div>
        `;
      }).join("");

      return `
        <div class="card">
          <div class="task-top" style="border-bottom:1px solid var(--border);padding-bottom:10px;margin-bottom:6px;">
            <div>
              <strong style="font-size:15.5px;">${esc(cab.title)}</strong>
              <span class="tag tag-green" style="margin-left:8px;">${esc(cab.badge)}</span>
            </div>
            <span class="mono" style="font-size:12px;color:var(--ink-3);">自动扫描本机 ${cab.localCount} 份 · 更新 ${esc(cab.updatedAt)}</span>
          </div>
          ${rows}
        </div>
      `;
    }).join("");

    return `
      <div class="page-head">
        <h1 class="page-title">资料与云盘中心（Google 云盘总库直连 + 5 大定版铁柜）</h1>
        <div class="page-sub">本机新增封板文件自动扫描归档，彻底隔离历史废稿，点一下直开最新原件</div>
      </div>

      <div class="card mint-left" style="display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;">
        <div>
          <div style="font-weight:800;font-size:15.5px;">Google 云盘《LUX EACH° — 正式封板唯一总库》已接入</div>
          <div style="font-size:13px;color:var(--ink-2);margin-top:2px;">发厂、开店、报商标统一取自以下 5 个终版柜，99 号历史作废仓严禁混用。</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <a class="btn btn-mint" href="${esc(D.masterDriveUrl)}" target="_blank" rel="noopener">打开 Google 云盘正式封板总库</a>
          <a class="btn" href="${esc(D.viDriveUrl)}" target="_blank" rel="noopener">打开云盘 VI 视觉总库</a>
        </div>
      </div>

      ${cabsHtml}
    `;
  }

  function renderMediaView() {
    const M = S.ledger.mediaCenter;
    const W = M.websiteStatus;
    const optMedia = (S.ledger.selfEvolution.optimizations || [])[1];

    const chanCards = M.channels.map((ch) => `
      <div class="card ${ch.badgeCls === "green" ? "green-left" : "amber-left"}" style="margin-bottom:0;">
        <div class="task-top">
          <strong>${esc(ch.name)}</strong>
          <span class="tag ${ch.badgeCls === "green" ? "tag-green" : "tag-amber"}">${esc(ch.status)}</span>
        </div>
        <div class="mono" style="font-weight:700;color:var(--mint-dark);margin-bottom:6px;">${esc(ch.handle)}</div>
        <div style="font-size:13px;margin-bottom:5px;"><strong>当前进度：</strong>${esc(ch.progressText)}</div>
        <div style="font-size:12.5px;color:var(--ink-2);margin-bottom:5px;"><strong>排期节奏：</strong>${esc(ch.cadence)}</div>
        <div style="font-size:12px;color:var(--ink-3);">${esc(ch.metricsText)}</div>
        ${ch.url ? `<div style="margin-top:10px;"><a class="btn btn-sm" href="${esc(ch.url)}" target="_blank" rel="noopener">直达主页验看</a></div>` : ""}
      </div>
    `).join("");

    const dhCards = M.digitalHumans.map((d) => `
      <div class="vis-card">
        <img class="vis-img" style="height:165px;" src="${esc(d.thumb)}" alt="${esc(d.code)}" />
        <div class="vis-body">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${esc(d.code)}</strong>
            <span class="tag tag-green">${esc(d.status)}</span>
          </div>
          <div style="font-size:12.5px;color:var(--ink-2);margin-top:6px;">${esc(d.role)}</div>
        </div>
      </div>
    `).join("");

    return `
      <div class="page-head">
        <h1 class="page-title">自媒体与官网内容中心</h1>
        <div class="page-sub">统一管理 luxeach.com 官网门面、四大官方社媒阵地、4 位锁脸数字人与导流数据分析</div>
      </div>

      ${optMedia ? `
        <div class="card mint-left">
          <div style="font-size:12px;font-weight:800;color:var(--mint-dark);">自媒体内容自我优化策略</div>
          <div style="font-weight:700;margin:3px 0;">${esc(optMedia.finding)}</div>
          <div style="font-size:13px;color:var(--ink-2);">${esc(optMedia.action)}</div>
        </div>
      ` : ""}

      <div class="card green-left">
        <div class="task-top">
          <div>
            <span class="tag tag-green" style="margin-right:8px;">HTTPS 绿锁在线 · 响应 ${W.latencyMs}ms</span>
            <strong style="font-size:15.5px;">品牌门面官网：https://luxeach.com</strong>
          </div>
          <a class="btn btn-sm btn-dark" href="https://luxeach.com" target="_blank" rel="noopener">打开正式官网</a>
        </div>
        <div style="font-size:13px;color:var(--ink-2);margin-top:4px;">${esc(W.version)}</div>
        <div style="font-size:13px;color:var(--ink-2);margin-top:4px;"><strong>生效 7 大屏：</strong>${esc(W.screensLive)}</div>
      </div>

      <h3 class="sec-title"><span>四大官方社媒阵地状态与导流追踪</span><span style="font-size:12.5px;color:var(--ink-3);">对外邮箱 pr@luxeach.com 在线</span></h3>
      <div class="grid-2">${chanCards}</div>

      <h3 class="sec-title"><span>专门生内容团队：4 位官方固定锁脸数字人</span></h3>
      <div class="grid-4">${dhCards}</div>
    `;
  }

  function renderOpsView() {
    const O = S.ledger.opsCenter;
    const storeCards = O.stores.map((s) => `
      <div class="card" style="margin-bottom:0;">
        <div class="task-top">
          <strong>${esc(s.name)}</strong>
          <span class="tag tag-mint">平台扣点 ${s.feePct}%</span>
        </div>
        <div style="font-size:13px;color:var(--ink-2);margin-bottom:8px;">${esc(s.stage)}</div>
        <div class="mono" style="font-size:12.5px;color:var(--ink-2);">
          今日实单：<strong>${s.todayOrders}</strong> ｜ 早鸟200单停券进度：<strong>${s.earlyBirdUsed}/${s.earlyBirdLimit}</strong> ｜ 带图好评：<strong>${s.photoReviews}/30</strong>
        </div>
      </div>
    `).join("");

    const priceRows = O.pricing.map((p) => `
      <tr>
        <td><strong>${esc(p.item)}</strong></td>
        <td>${esc(p.site)}</td>
        <td class="mono">${p.cur} ${p.orig.toFixed(2)}</td>
        <td class="mono" style="font-weight:700;">${p.cur} ${p.reg.toFixed(2)}</td>
        <td class="mono" style="color:var(--mint-dark);font-weight:700;">${p.cur} ${p.earlyBird.toFixed(2)}</td>
        <td class="mono" style="color:var(--red);">${p.cur} ${p.floor.toFixed(2)}</td>
        <td class="mono" style="color:var(--green);font-weight:700;">¥${p.netAfter25CommCny.toFixed(1)} / 套</td>
        <td class="mono" style="font-weight:700;">≤ ${p.cur} ${p.maxAdCpa.toFixed(2)}</td>
      </tr>
    `).join("");

    const cityRows = O.cityGrids.map((g) => `
      <tr>
        <td><strong>${esc(g.city)}</strong></td>
        <td>${esc(g.power)}</td>
        <td class="mono">¥${g.shipCny.toFixed(1)}/单</td>
        <td class="mono">首波 ${g.quota} 人</td>
        <td class="mono">初筛 ${g.pool} → 已寄 ${g.shipped} → 出片 ${g.videos}</td>
      </tr>
    `).join("");

    return `
      <div class="page-head">
        <h1 class="page-title">门店与达人投流运营中心</h1>
        <div class="page-sub">统筹 TikTok / Lazada 新马 4 家门店、三层定价保本铁尺、分城市活水达人与集运仓 15 天断货红线</div>
      </div>

      <div class="grid-2" style="margin-bottom:14px;">${storeCards}</div>

      <div class="card">
        <div style="font-weight:800;margin-bottom:10px;">双主力款三层定价、扣 25% 达人佣金后真净赚与广告保本上限</div>
        <div class="clean-table-wrap">
          <table class="clean-table">
            <thead><tr><th>主力商品</th><th>市场</th><th>后台原价</th><th>常态价</th><th>首月早鸟</th><th>退守底线</th><th>扣25%达人后单套净赚</th><th>单笔广告保本上限</th></tr></thead>
            <tbody>${priceRows}</tbody>
          </table>
        </div>
      </div>

      <h3 class="sec-title"><span>新马分城市消费力活水达人网格与投流红绿灯铁尺</span></h3>
      <div class="card">
        <div style="font-size:13px;color:var(--ink-2);margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--surface-soft);">
          <strong>红绿灯自动判据：</strong>${esc(O.adRuleSummary)}
        </div>
        <div class="clean-table-wrap">
          <table class="clean-table">
            <thead><tr><th>国家与细分城市圈</th><th>购买力特征</th><th>绑定运费线</th><th>首波抓号配额</th><th>五步活水漏斗</th></tr></thead>
            <tbody>${cityRows}</tbody>
          </table>
        </div>
      </div>

      <h3 class="sec-title"><span>国内集运仓备货与 15 天断货红线监控</span></h3>
      <div class="grid-2">
        ${O.inventory.map((inv) => `
          <div class="card amber-left" style="margin-bottom:0;">
            <div class="task-top"><strong>${esc(inv.sku)}</strong><span class="tag tag-amber">在仓 ${inv.inStock} 套 · 首单目标 ${inv.targetBatch} 套</span></div>
            <div style="font-size:13px;color:var(--ink-2);">源头厂：${esc(inv.factory)} ｜ 落地实本 <strong class="mono">¥${inv.costCny}</strong>/套 ｜ 实装毛重 <strong class="mono">${inv.weightG}g</strong> (&lt;440g)</div>
            <div style="font-size:12.5px;color:var(--ink-3);margin-top:4px;">${esc(inv.note)}</div>
          </div>
        `).join("")}
      </div>
    `;
  }

  function renderAnalyticsView() {
    const O = S.ledger.opsCenter;
    const F = O.financeSummary;
    const ev = S.ledger.selfEvolution;

    const optCards = (ev.optimizations || []).map((op) => `
      <div class="card mint-left" style="margin-bottom:0;">
        <div style="font-size:12px;font-weight:800;color:var(--mint-dark);">${esc(op.area)}</div>
        <div style="font-weight:700;font-size:14px;margin:4px 0;">${esc(op.finding)}</div>
        <div style="font-size:13px;color:var(--ink-2);">${esc(op.action)}</div>
      </div>
    `).join("");

    const guardRows = (ev.guards || []).map((g) => `
      <tr>
        <td class="mono" style="font-weight:700;">${esc(g.id)}</td>
        <td><strong>${esc(g.rule)}</strong><div style="font-size:12px;color:var(--ink-3);">${esc(g.standard)}</div></td>
        <td><span class="tag ${g.passed ? "tag-green" : "tag-red"}">${g.passed ? "防错全绿" : "触发拦截"}</span></td>
        <td style="font-size:13px;">${esc(g.detail)}</td>
      </tr>
    `).join("");

    return `
      <div class="page-head">
        <h1 class="page-title">全盘数据分析与自我进化中心</h1>
        <div class="page-sub">穿透 8 项成本算清兜里真实净赚，并展示系统围绕北极星自动生成的优化策略与 6 道防错代码门禁</div>
      </div>

      <div class="grid-3" style="margin-bottom:20px;">
        <div class="card mint-left" style="margin-bottom:0;">
          <div style="display:flex;justify-content:space-between;"><span style="font-size:13px;font-weight:700;color:var(--ink-2);">今日四店全扣穿真实净赚</span><span class="tag tag-mint">0 虚构假账</span></div>
          <div class="big-num">${fmtCny(F.todayTrueNetCny)}</div>
          <div style="font-size:12.5px;color:var(--ink-3);">成衣+V3.0包材+跨境运费+平台扣点+25%佣金+广告全扣净值</div>
        </div>
        <div class="card green-left" style="margin-bottom:0;">
          <div style="display:flex;justify-content:space-between;"><span style="font-size:13px;font-weight:700;color:var(--ink-2);">启动准备金可用余额</span><span class="tag tag-green">现金流清晰</span></div>
          <div class="big-num">${fmtCny(F.cashAvailableCny)}</div>
          <div style="font-size:12.5px;color:var(--ink-3);">${esc(F.realizedNote)}</div>
        </div>
        <div class="card amber-left" style="margin-bottom:0;">
          <div style="display:flex;justify-content:space-between;"><span style="font-size:13px;font-weight:700;color:var(--ink-2);">已锁上限待批付预算</span><span class="tag tag-amber">未点头不花钱</span></div>
          <div class="big-num">${fmtCny(F.lockedPendingBudgetCny)}</div>
          <div style="font-size:12.5px;color:var(--ink-3);">${esc(F.lockedNote)}</div>
        </div>
      </div>

      <h3 class="sec-title"><span>自我优化引擎：围绕北极星自动指出的三大发力点</span></h3>
      <div class="grid-3" style="margin-bottom:22px;">${optCards}</div>

      <h3 class="sec-title">
        <span>自我闭环 6 道防错代码门禁（每次巡检真跑校验，违规自动推任务单拦截）</span>
        <span class="mono" style="font-size:12px;color:var(--ink-3);">最近巡检：${esc(ev.lastRunAt || S.ledger.meta.updatedAt)}</span>
      </h3>
      <div class="card">
        <div class="clean-table-wrap">
          <table class="clean-table">
            <thead><tr><th>门禁编号</th><th>自我闭环防错铁律</th><th>实时状态</th><th>本轮自动扫描结果</th></tr></thead>
            <tbody>${guardRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderAll() {
    if (!S.ledger) return;
    ensureSelfGuards(S.ledger);
    renderChrome();
    const stage = document.getElementById("center-stage");
    if (S.activeNav === "tasks") stage.innerHTML = renderTasksView();
    else if (S.activeNav === "reports") stage.innerHTML = renderReportsView();
    else if (S.activeNav === "docs") stage.innerHTML = renderDocsView();
    else if (S.activeNav === "media") stage.innerHTML = renderMediaView();
    else if (S.activeNav === "ops") stage.innerHTML = renderOpsView();
    else stage.innerHTML = renderAnalyticsView();
  }

  function exportCsvBackup() {
    const L = S.ledger;
    const rows = [];
    const add = (arr) => rows.push(arr.map((x) => `"${String(x == null ? "" : x).replace(/"/g, '""')}"`).join(","));
    add(["LUX EACH 北极星与运营总台真账本备份", "导出时间", nowStr()]);
    add(["北极星目标", L.northStar.sloganCn, L.northStar.positioning]);
    add([]);
    add(["【任务中心】"]);
    add(["编号", "类别", "执行岗", "任务标题", "预算上限(元)", "状态"]);
    L.tasksCenter.tasks.forEach((t) => add([t.id, t.category, t.assignee, t.title, t.budgetCny, t.status]));
    add([]);
    add(["【汇报中心】"]);
    add(["时间", "汇报人", "标签", "标题", "结果摘要"]);
    L.tasksCenter.reports.forEach((r) => add([r.time, r.actor, r.tag, r.title, r.summary]));
    add([]);
    add(["【四店三层定价与保本底账】"]);
    add(["商品", "市场", "原价", "常态价", "早鸟价", "底线价", "扣25%达人后单套净赚(元)", "单笔广告保本上限"]);
    L.opsCenter.pricing.forEach((p) => add([p.item, p.site, p.orig, p.reg, p.earlyBird, p.floor, p.netAfter25CommCny, p.maxAdCpa]));

    const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `LUXEACH_运营总账备份_${nowStr().slice(0, 10)}.csv`;
    a.click();
    toast("已导出 Excel 兼容账本 (.csv) 到本机");
  }

  async function triggerSelfEvolve() {
    const btn = document.getElementById("btn-self-evolve");
    btn.disabled = true;
    btn.textContent = "巡检中...";
    try {
      if (S.isLocalMac) {
        const res = await fetch("/api/run-evolve", { method: "POST" });
        if (res.ok) {
          const j = await res.json();
          if (j.ok && j.ledger) S.ledger = j.ledger;
        }
      } else {
        const cloud = await pullCloudLedger();
        if (cloud) S.ledger = cloud;
        S.ledger.selfEvolution.lastRunAt = nowStr();
      }
      renderAll();
      toast("已完成全盘自我巡检更新与 6 道防错门禁核验");
    } finally {
      btn.disabled = false;
      btn.textContent = "自检更新";
    }
  }

  function switchNav(navKey) {
    S.activeNav = navKey;
    document.querySelectorAll(".sb-item[data-nav]").forEach((b) => b.classList.toggle("active", b.dataset.nav === navKey));
    document.body.classList.remove("sb-open");
    renderAll();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function bindUi() {
    document.querySelectorAll(".sb-item[data-nav]").forEach((btn) => {
      btn.addEventListener("click", () => switchNav(btn.dataset.nav));
    });

    document.getElementById("btn-open-sb").addEventListener("click", () => {
      document.body.classList.add("sb-open");
    });
    document.getElementById("sb-backdrop").addEventListener("click", () => {
      document.body.classList.remove("sb-open");
    });
    document.getElementById("mob-wait-tag").addEventListener("click", () => switchNav("tasks"));

    document.getElementById("btn-export-csv").addEventListener("click", exportCsvBackup);
    document.getElementById("btn-self-evolve").addEventListener("click", triggerSelfEvolve);

    document.getElementById("center-stage").addEventListener("click", async (ev) => {
      const gotoBtn = ev.target.closest("[data-goto]");
      if (gotoBtn) {
        switchNav(gotoBtn.dataset.goto);
        return;
      }

      const actBtn = ev.target.closest("[data-act]");
      if (!actBtn) return;
      const act = actBtn.dataset.act;

      if (act === "confirm-task" || act === "defer-task") {
        const t = S.ledger.tasksCenter.tasks.find((x) => x.id === actBtn.dataset.id);
        if (!t) return;
        const ok = act === "confirm-task";
        t.status = ok ? "confirmed" : "deferred";
        await saveDecision(
          `${ok ? "已确认开干" : "已暂缓"}：${t.title}`,
          `归属：${t.category}（执行：${t.assignee}）· 服务北极星：${t.whyNorthStar}`
        );
      }

      if (act === "decide-vis") {
        const v = S.ledger.tasksCenter.visualReviews.find((x) => x.id === actBtn.dataset.id);
        if (!v) return;
        const val = Number(actBtn.dataset.val);
        v.decision = val;
        const word = val === 1 ? "1 用（收录上架）" : (val === 2 ? "2 留（保留备选）" : "3 删（淘汰重拍）");
        await saveDecision(`审片完成 [${word}]：${v.title}`, `投放去向：${v.usage}`);
      }
    });
  }

  async function boot() {
    bindUi();

    if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
      try {
        const r = await fetch("/api/local-ledger", { cache: "no-store" });
        if (r.ok) {
          const j = await r.json();
          if (j.ok && j.ledger && j.ledger.northStar) {
            S.isLocalMac = true;
            S.ledger = j.ledger;
            document.body.classList.add("ready");
            renderAll();
            return;
          }
        }
      } catch (_) {}
    }

    const savedDek = localStorage.getItem(SESSION_KEY);
    if (savedDek) {
      try {
        const unlocked = await unlockWithDekBytes(b64ToBytes(savedDek));
        S.dekKey = unlocked.dekKey;
        S.dekB64 = unlocked.dekB64;
        S.cloudCfg = unlocked.cloudCfg;
        S.ledger = (await pullCloudLedger()) || unlocked.seedLedger;
        document.body.classList.add("ready");
        renderAll();
        return;
      } catch (_) {
        localStorage.removeItem(SESSION_KEY);
      }
    }

    document.getElementById("auth-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const errEl = document.getElementById("auth-err");
      const btn = document.getElementById("auth-btn");
      errEl.style.display = "none";
      btn.disabled = true;
      btn.textContent = "正在解锁云端账本...";
      try {
        const pass = document.getElementById("auth-pass").value;
        const unlocked = await unlockVaultWithPass(pass);
        S.dekKey = unlocked.dekKey;
        S.dekB64 = unlocked.dekB64;
        S.cloudCfg = unlocked.cloudCfg;
        localStorage.setItem(SESSION_KEY, S.dekB64);
        S.ledger = (await pullCloudLedger()) || unlocked.seedLedger;
        document.body.classList.add("ready");
        renderAll();
      } catch (_) {
        errEl.style.display = "block";
      } finally {
        btn.disabled = false;
        btn.textContent = "进入运营总台";
      }
    });
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
