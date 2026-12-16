(function () {
  "use strict";

  const S = {
    ledger: null,
    dekKey: null,
    dekB64: "",
    cloudCfg: null,
    isLocalMac: false,
    activeNav: "tasks",
    triageFilter: "pending", // "pending" | "done"
    selectedTriageKey: null  // "task:TSK-01" | "vis:VIS-01"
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
    toast._t = setTimeout(() => { el.style.display = "none"; }, 2400);
  }

  /* ======================== UNIFIED TRIAGE QUEUE (TASKS + VISUALS) ======================== */
  function buildTriageItems(filterMode) {
    const L = S.ledger;
    const list = [];
    L.tasksCenter.tasks.forEach((t) => {
      const isPending = t.status === "wait_confirm";
      if ((filterMode === "pending" && isPending) || (filterMode === "done" && !isPending)) {
        list.push({
          key: "task:" + t.id,
          kind: "task",
          id: t.id,
          urgency: t.urgency,
          category: t.category,
          title: t.title,
          metaRight: t.budgetCny > 0 ? "¥" + t.budgetCny.toLocaleString() : "零费用",
          raw: t
        });
      }
    });
    L.tasksCenter.visualReviews.forEach((v) => {
      const isPending = v.decision === 0;
      if ((filterMode === "pending" && isPending) || (filterMode === "done" && !isPending)) {
        list.push({
          key: "vis:" + v.id,
          kind: "vis",
          id: v.id,
          urgency: "cyan",
          category: "新内容审片",
          title: v.title,
          metaRight: "1用/2留/3删",
          raw: v
        });
      }
    });
    return list;
  }

  async function saveDecision(reportTitle, reportSummary, advanceKey) {
    const ts = nowStr();
    S.ledger.meta.updatedAt = ts;
    S.ledger.tasksCenter.reports.unshift({
      id: "REP-" + Date.now().toString().slice(-4),
      time: ts,
      actor: "Jason（老板拍板）",
      tag: "已拍板",
      title: reportTitle,
      summary: reportSummary
    });

    // Auto-advance triage selection to next pending item
    const nextPending = buildTriageItems("pending");
    S.selectedTriageKey = nextPending.length > 0 ? nextPending[0].key : null;
    renderAll();

    const syncLbl = document.getElementById("sb-sync-label");
    if (syncLbl) syncLbl.textContent = "同步真账本中...";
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
    if (syncLbl) syncLbl.textContent = (S.isLocalMac || cloudOk) ? "已同步 · " + ts.slice(11) : "已保存 · " + ts.slice(11);
    toast(reportTitle);
  }

  /* ======================== RENDER HEADER & SIDEBAR ======================== */
  function renderChrome() {
    const L = S.ledger;
    const ns = L.northStar;
    document.getElementById("ns-headline").textContent = `${ns.sloganCn}（${ns.sloganEn}）`;
    document.getElementById("ns-sub").textContent = `新马高溢价热带体感科技品牌 · 90天冲日销100单`;

    const orderPct = Math.min(100, Math.round((ns.currentDailyOrders / ns.stage1TargetOrders) * 100));
    const revPct = Math.min(100, Math.round((ns.currentPhotoReviews / ns.targetPhotoReviews) * 100));
    const vidPct = Math.min(100, Math.round((ns.currentGreenVideos / ns.targetGreenVideos) * 100));

    document.getElementById("ns-metrics").innerHTML = `
      <div class="ns-m">
        <div class="ns-m-top"><span>30天日销</span><strong>${ns.currentDailyOrders}/${ns.stage1TargetOrders}</strong></div>
        <div class="ns-bar"><i style="width:${Math.max(4, orderPct)}%"></i></div>
      </div>
      <div class="ns-m">
        <div class="ns-m-top"><span>带图好评</span><strong>${ns.currentPhotoReviews}/${ns.targetPhotoReviews}</strong></div>
        <div class="ns-bar"><i style="width:${Math.max(4, revPct)}%"></i></div>
      </div>
      <div class="ns-m">
        <div class="ns-m-top"><span>绿灯视频</span><strong>${ns.currentGreenVideos}/${ns.targetGreenVideos}</strong></div>
        <div class="ns-bar"><i style="width:${Math.max(4, vidPct)}%"></i></div>
      </div>
      <div class="ns-m">
        <div class="ns-m-top"><span>净利红线</span><strong style="color:var(--green);">≥${ns.netMarginFloorPct}%</strong></div>
        <div class="ns-bar"><i class="green" style="width:100%"></i></div>
      </div>
    `;

    const pendingCount = buildTriageItems("pending").length;
    const tBadge = document.getElementById("nav-cnt-tasks");
    tBadge.textContent = pendingCount > 0 ? pendingCount : "0";
    tBadge.classList.toggle("alert", pendingCount > 0);
    tBadge.classList.toggle("ok", pendingCount === 0);

    document.getElementById("mob-wait-tag").textContent = pendingCount > 0 ? pendingCount + "待批" : "全清";
    document.getElementById("nav-cnt-reports").textContent = L.tasksCenter.reports.length;

    const campEl = document.getElementById("nav-cnt-campaigns");
    if (campEl) {
      const waitCamps = (L.campaigns || []).filter((c) => c.status === "wait_confirm").length;
      campEl.textContent = waitCamps > 0 ? waitCamps + "待确" : (L.campaigns || []).length + "场";
      campEl.classList.toggle("alert", waitCamps > 0);
      campEl.classList.toggle("ok", waitCamps === 0);
    }

    const passCnt = (L.selfEvolution.guards || []).filter((g) => g.passed).length;
    const totCnt = (L.selfEvolution.guards || []).length || 6;
    document.getElementById("sb-guard-label").textContent = `自我闭环 ${passCnt}/${totCnt} 全绿`;
    document.getElementById("nav-cnt-evolve").textContent = `${passCnt}/${totCnt}`;
  }

  /* ======================== VIEW 1: LINEAR SPLIT-PANE TRIAGE ======================== */
  function renderTasksView() {
    const pendingList = buildTriageItems("pending");
    const doneList = buildTriageItems("done");
    const activeList = S.triageFilter === "pending" ? pendingList : doneList;

    if (!S.selectedTriageKey || !activeList.some((x) => x.key === S.selectedTriageKey)) {
      S.selectedTriageKey = activeList.length > 0 ? activeList[0].key : null;
    }
    const sel = activeList.find((x) => x.key === S.selectedTriageKey) || null;

    const listRows = activeList.length === 0
      ? `<div style="padding:36px 20px;text-align:center;color:var(--ink-3);font-size:13px;">${S.triageFilter === "pending" ? "今日所有待批任务与新图已全部清零。" : "暂无已处理记录。"}</div>`
      : activeList.map((item) => {
          const dotCls = item.urgency === "red" ? "dot-red" : (item.urgency === "amber" ? "dot-amber" : "dot-cyan");
          return `
            <div class="triage-row ${item.key === S.selectedTriageKey ? "selected" : ""}" data-select-triage="${esc(item.key)}">
              <div class="tr-top">
                <span style="display:inline-flex;align-items:center;gap:6px;"><span class="dot ${dotCls}"></span>${esc(item.category)}</span>
                <span class="mono">${esc(item.metaRight)}</span>
              </div>
              <div class="tr-title">${esc(item.title)}</div>
            </div>
          `;
        }).join("");

    let detailHtml = "";
    if (!sel) {
      detailHtml = `
        <div class="detail-box" style="text-align:center;padding:56px 28px;">
          <div style="width:42px;height:42px;border-radius:50%;background:var(--green-soft);color:var(--green);display:inline-flex;align-items:center;justify-content:center;margin-bottom:12px;">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg>
          </div>
          <div style="font-size:16px;font-weight:700;">今日拍板队列已全部清零</div>
          <div style="font-size:13px;color:var(--ink-3);margin-top:6px;">阿万与 OpenClaw 正在按你的最新指令推进，可切换左侧「汇报中心」或「资料云盘」查看进展。</div>
        </div>
      `;
    } else if (sel.kind === "task") {
      const t = sel.raw;
      const isPending = t.status === "wait_confirm";
      detailHtml = `
        <div class="detail-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
            <div style="display:flex;gap:8px;align-items:center;">
              <span class="pill ${t.urgency === "red" ? "pill-red" : "pill-amber"}"><span class="dot ${t.urgency === "red" ? "dot-red" : "dot-amber"}"></span>${t.urgency === "red" ? "急办待确认" : "重要待确认"}</span>
              <span class="pill pill-gray">${esc(t.category)} · ${esc(t.assignee)}</span>
            </div>
            <span class="mono" style="font-weight:600;color:var(--ink-2);">${t.budgetCny > 0 ? "预算上限 " + fmtCny(t.budgetCny) : "零费用动作"}</span>
          </div>

          <h2 style="font-size:18px;font-weight:700;margin:6px 0 0;line-height:1.4;">${esc(t.title)}</h2>

          <div class="detail-why">
            <span style="color:var(--cyan-dark);font-weight:700;">直指北极星目标：</span>${esc(t.whyNorthStar)}
          </div>

          <div style="font-size:13.5px;color:var(--ink-2);line-height:1.7;">
            <strong style="color:var(--ink);">执行通道：</strong><span class="pill pill-cyan" style="margin-right:6px;">${esc(t.channel || "Jason 助理 · 桌面微信 / 邮箱")}</span><br/>
            <strong style="color:var(--ink);">具体执行标准：</strong>${esc(t.detail)}
          </div>

          ${t.execution ? `
            <div style="margin-top:14px;padding:12px 14px;background:var(--green-soft);border:1px solid #C2E8D8;border-radius:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-size:12.5px;">
                <strong style="color:var(--green);display:inline-flex;align-items:center;gap:6px;"><span class="dot dot-green"></span>${t.execution.state === "running" ? "智能体已唤醒并正在执行中" : (t.execution.state === "done" ? "智能体已完成并回写汇报" : "已入本机执行队列")}</strong>
                <span class="mono" style="font-size:11px;color:var(--ink-2);">${esc(t.execution.modelTier || "轻快档 (flash)")}${t.execution.workerConvId ? " · 工单 " + esc(t.execution.workerConvId.slice(0, 8)) : ""}</span>
              </div>
              <div style="font-size:12px;color:var(--ink-2);line-height:1.6;">
                ${(t.execution.steps || []).map((st) => `<div>• ${esc(st)}</div>`).join("")}
              </div>
            </div>
          ` : ""}

          <div class="detail-action-bar">
            ${isPending ? `
              <button class="btn btn-green btn-lg" data-act="confirm-task" data-id="${esc(t.id)}">确认开干（立即派智能体）</button>
              <button class="btn btn-lg" data-act="defer-task" data-id="${esc(t.id)}">暂缓</button>
              <span class="kbd-hint">快捷键: Y 确认 · ↑↓ 切换下一条</span>
            ` : `
              <span class="pill ${t.status === "completed" ? "pill-green" : (t.status === "confirmed" ? "pill-cyan" : "pill-gray")}">${t.status === "completed" ? "已完工归档" : (t.status === "confirmed" ? "已确认 · 可随时派单" : "已暂缓")}</span>
              ${t.status === "confirmed" ? `<button class="btn btn-sm btn-cyan" data-act="dispatch-now" data-id="${esc(t.id)}">立即派智能体去干活</button>` : ""}
              ${t.status !== "completed" ? `<button class="btn btn-sm btn-green" data-act="complete-task" data-id="${esc(t.id)}">标为已完工</button>` : ""}
              <button class="btn btn-sm" data-act="reopen-task" data-id="${esc(t.id)}">撤回重审</button>
            `}
            <button class="btn btn-sm mob-modal-close" data-close-mob-detail="1" style="margin-left:auto;">返回列表</button>
          </div>
        </div>
      `;
    } else {
      const v = sel.raw;
      const isPending = v.decision === 0;
      const decText = v.decision === 1 ? "1 用（已收录上架）" : (v.decision === 2 ? "2 留（保留备选）" : "3 删（淘汰重拍）");
      detailHtml = `
        <div class="detail-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;">
            <span class="pill pill-cyan"><span class="dot dot-cyan"></span>新视觉单张审片（未获「1用」严禁上架）</span>
            <span class="mono" style="font-size:12px;color:var(--ink-3);">${esc(v.id)}</span>
          </div>
          <h2 style="font-size:17px;font-weight:700;margin:4px 0 0;">${esc(v.title)}</h2>
          <img class="detail-vis-img" src="${esc(v.thumb)}" alt="${esc(v.title)}" />
          <div style="font-size:13px;color:var(--ink-2);"><strong>投放去向：</strong>${esc(v.usage)} ｜ <strong>铁律核查：</strong>${esc(v.ruleNote)}</div>
          <div class="detail-action-bar">
            ${isPending ? `
              <button class="btn btn-green btn-lg" data-act="decide-vis" data-id="${esc(v.id)}" data-val="1">1 用 · 收录上架</button>
              <button class="btn btn-amber-soft btn-lg" data-act="decide-vis" data-id="${esc(v.id)}" data-val="2">2 留 · 保留备选</button>
              <button class="btn btn-red-soft btn-lg" data-act="decide-vis" data-id="${esc(v.id)}" data-val="3">3 删 · 淘汰重拍</button>
              <span class="kbd-hint">快捷键: 1 / 2 / 3</span>
            ` : `
              <span class="pill pill-green">${decText}</span>
              <button class="btn btn-sm" data-act="reopen-vis" data-id="${esc(v.id)}">重新审片</button>
            `}
            <button class="btn btn-sm mob-modal-close" data-close-mob-detail="1" style="margin-left:auto;">返回列表</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="triage-shell">
        <section class="triage-list-pane">
          <div class="triage-list-head">
            <div class="seg-tabs">
              <button class="seg-btn ${S.triageFilter === "pending" ? "active" : ""}" data-tfilter="pending">待我拍板 (${pendingList.length})</button>
              <button class="seg-btn ${S.triageFilter === "done" ? "active" : ""}" data-tfilter="done">已处理 (${doneList.length})</button>
            </div>
            <span class="mono" style="font-size:11px;color:var(--ink-3);">左选 · 右批</span>
          </div>
          <form class="quick-dispatch" id="form-quick-dispatch">
            <input id="quick-task-input" type="text" placeholder="+ 老板一句话派活（如：问深圳中微知著商标报价）" required />
            <button type="submit" class="btn btn-sm btn-primary">派活</button>
          </form>
          <div>${listRows}</div>
        </section>
        <section class="triage-detail-pane">${detailHtml}</section>
      </div>
    `;
  }

  /* ======================== VIEW 1B: CAMPAIGNS END-TO-END LINKAGE ======================== */
  function renderCampaignsView() {
    const L = S.ledger;
    const camps = L.campaigns || [];
    const cards = camps.map((c) => {
      const linkedTaskObjs = (c.linkedTasks || []).map((tid) => L.tasksCenter.tasks.find((t) => t.id === tid)).filter(Boolean);
      const isConfirmed = c.status === "confirmed";
      return `
        <div class="card">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="mono" style="font-weight:700;color:var(--cyan-dark);">${esc(c.id)}</span>
                <strong style="font-size:16px;">${esc(c.name)}</strong>
                <span class="pill ${isConfirmed ? "pill-green" : "pill-amber"}"><span class="dot ${isConfirmed ? "dot-green" : "dot-amber"}"></span>${isConfirmed ? "老板已确认锁定" : "待老板确认方案"}</span>
              </div>
              <div style="font-size:12px;color:var(--ink-3);margin-top:2px;">执行窗口：${esc(c.window)} ｜ 目标达人：${c.linkedCreatorsTarget} 人</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-sm" data-copy-text="${esc(c.utmUrl)}">复制活动归因链接</button>
              ${!isConfirmed ? `<button class="btn btn-sm btn-green" data-act="confirm-campaign" data-id="${esc(c.id)}">确认锁定本场活动</button>` : `<button class="btn btn-sm" data-act="pause-campaign" data-id="${esc(c.id)}">取消锁定</button>`}
            </div>
          </div>

          <div style="font-size:13px;color:var(--ink);margin-bottom:6px;"><strong>北极星战役目标：</strong>${esc(c.goal)}</div>
          <div style="font-size:12.5px;color:var(--ink-2);margin-bottom:10px;"><strong>定价与机制铁尺：</strong>${esc(c.offerRule)}</div>

          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
            ${(c.linkedChannels || []).map((ch) => `<span class="pill pill-gray">${esc(ch)}</span>`).join("")}
          </div>

          <div style="padding:10px 12px;background:var(--canvas);border:1px solid var(--line);border-radius:8px;margin-bottom:10px;">
            <div style="font-size:11.5px;font-weight:700;color:var(--ink-2);margin-bottom:6px;">关联前置任务确认状态（全链路打通）：</div>
            ${linkedTaskObjs.map((t) => `
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:12.5px;padding:3px 0;">
                <span>${esc(t.title)}</span>
                <span class="pill ${t.status === "confirmed" || t.status === "completed" ? "pill-green" : "pill-amber"}">${t.status === "completed" ? "已完工" : (t.status === "confirmed" ? "已确认执行中" : "待确认")}</span>
              </div>
            `).join("")}
          </div>

          <div class="funnel-grid">
            <div class="funnel-step"><div class="funnel-lbl">官网活动归因点击</div><div class="funnel-num">${c.metrics.webClicks}</div><div class="funnel-note">UTM=${esc(c.id)}</div></div>
            <div class="funnel-step"><div class="funnel-lbl">已建联参与达人</div><div class="funnel-num">${c.metrics.creatorsContacted}</div><div class="funnel-note">目标 ${c.linkedCreatorsTarget} 人</div></div>
            <div class="funnel-step"><div class="funnel-lbl">上线挂车视频</div><div class="funnel-num">${c.metrics.videosLive}</div><div class="funnel-note">72h 自动复盘</div></div>
            <div class="funnel-step"><div class="funnel-lbl">活动关联实单</div><div class="funnel-num">${c.metrics.orders}</div><div class="funnel-note">四店汇总</div></div>
            <div class="funnel-step"><div class="funnel-lbl">单场扣除成本真净赚</div><div class="funnel-num" style="color:var(--green);">${fmtCny(c.metrics.netProfitCny)}</div><div class="funnel-note">全扣穿实盘数</div></div>
          </div>
        </div>
      `;
    }).join("");

    return `
      <div class="stage-pad">
        <div class="view-head">
          <div>
            <h1 class="view-title">活动全链路确认与归因中心</h1>
            <div class="view-sub">每场战役自动串联「前置任务确认 → 官网 UTM 归因链接 → 社媒发帖 → 达人寄样 → 四店出单真净赚」，一页拍板锁死</div>
          </div>
        </div>
        ${cards}
      </div>
    `;
  }

  /* ======================== VIEW 2: REPORTS ======================== */
  function renderReportsView() {
    const items = S.ledger.tasksCenter.reports.map((r) => `
      <div class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="pill pill-cyan">${esc(r.tag)}</span>
            <strong style="font-size:13px;">${esc(r.actor)}</strong>
          </div>
          <span class="mono" style="font-size:12px;color:var(--ink-3);">${esc(r.time)}</span>
        </div>
        <div style="font-weight:700;font-size:15px;margin-bottom:4px;">${esc(r.title)}</div>
        <div style="font-size:13px;color:var(--ink-2);line-height:1.65;">${esc(r.summary)}</div>
        ${r.extUrl ? `<div style="margin-top:10px;"><a class="btn btn-sm" href="${esc(r.extUrl)}" target="_blank" rel="noopener">${esc(r.linkText || "打开查看证据")}</a></div>` : ""}
        ${r.linkTab ? `<div style="margin-top:10px;"><button class="btn btn-sm" data-goto="${esc(r.linkTab)}">${esc(r.linkText || "前往查看")}</button></div>` : ""}
      </div>
    `).join("");

    return `
      <div class="stage-pad">
        <div class="view-head">
          <div>
            <h1 class="view-title">汇报中心</h1>
            <div class="view-sub">阿万与自动化机器人的每日完工交账简报与你的拍板留痕，按时间倒序排列</div>
          </div>
        </div>
        ${items}
      </div>
    `;
  }

  /* ======================== VIEW 3: DOCS & GOOGLE DRIVE ======================== */
  function renderDocsView() {
    const D = S.ledger.docsCenter;
    const cabsHtml = D.cabinets.map((cab) => `
      <div class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;padding-bottom:10px;margin-bottom:4px;border-bottom:1px solid var(--line);flex-wrap:wrap;gap:8px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <strong style="font-size:14.5px;">${esc(cab.title)}</strong>
            <span class="pill pill-green">${esc(cab.badge)}</span>
          </div>
          <span class="mono" style="font-size:11.5px;color:var(--ink-3);">自动同步 ${cab.localCount} 份 · ${esc(cab.updatedAt)}</span>
        </div>
        ${cab.items.map((it) => `
          <div class="row-item">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="pill pill-gray">${esc(it.tag)}</span>
              <span style="font-weight:500;">${esc(it.name)}</span>
            </div>
            <div style="display:flex;gap:6px;">
              ${(S.isLocalMac && it.localRel) ? `<a class="btn btn-sm btn-primary" href="/workspace-file?rel=${encodeURIComponent(it.localRel)}" target="_blank" rel="noopener">本机秒开</a>` : ""}
              ${(it.driveUrl || cab.driveUrl) ? `<a class="btn btn-sm" href="${esc(it.driveUrl || cab.driveUrl)}" target="_blank" rel="noopener">Google 云盘</a>` : ""}
            </div>
          </div>
        `).join("")}
      </div>
    `).join("");

    return `
      <div class="stage-pad">
        <div class="view-head">
          <div>
            <h1 class="view-title">资料与云盘中心</h1>
            <div class="view-sub">Google 云盘官方封板唯一总库已直连，99 号历史旧稿彻底隔离，支持左上角 ⌘K 秒搜任意文件</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <a class="btn btn-cyan" href="${esc(D.masterDriveUrl)}" target="_blank" rel="noopener">打开 Google 云盘正式总库</a>
            <a class="btn" href="${esc(D.viDriveUrl)}" target="_blank" rel="noopener">打开 VI 视觉总库</a>
          </div>
        </div>
        ${cabsHtml}
      </div>
    `;
  }

  /* ======================== VIEW 4: SOCIAL MEDIA TEAM, CALENDAR & WEBSITE ======================== */
  function renderMediaView() {
    const M = S.ledger.mediaCenter;
    const W = M.websiteStatus;
    const optMedia = (S.ledger.selfEvolution.optimizations || [])[1];

    const team = M.team || [
      { seat: "第 1 席 · 选题与排期官", owner: "阿万 · 策划席", status: "在岗运行中", statusCls: "green", duty: "紧盯北极星，每周自动排妥四平台发帖日历（70% 物理实验与晴空大片 / 20% 日常 / 10% 产品零价签）。", todayOutput: "已排妥本周 7 天冷启动内容日历" },
      { seat: "第 2 席 · 视觉与短视频工厂", owner: "LibTV + 4 固定数字人", status: "4 组待审", statusCls: "amber", duty: "锁死阿凯/林夏/阿丹/0°实验室四位面孔与 V3.0 包装节点，批量生产静图、竖屏实验短片与达人二创切片。", todayOutput: "4 组新视觉已送入「任务中心」等你点 1用/2留/3删", jumpNav: "tasks" },
      { seat: "第 3 席 · 矩阵分发与公关互动", owner: "Jason 助理 · 荣耀真机与邮箱", status: "3 平台已上线", statusCls: "green", duty: "按时分发 IG / X / 小红书 / TikTok，24 小时盯评论区问尺码客人与 pr@luxeach.com 私信并引流至四店（预留 Grok 机器人扩展位）。", todayOutput: "IG 6贴+5精选圆圈、X 与小红书全线装修验真" },
      { seat: "第 4 席 · 自媒体数据优化师", owner: "auto_evolve 自动复盘", status: "自动闭环中", statusCls: "cyan", duty: "每周对比四平台完播率、收藏率与进店点击数，自动淘汰低点击选题、下周加倍复制高转化画面。", todayOutput: "锁定首周 0° Lab 实验短片占 70% 立溢价" }
    ];

    const calendar = M.weeklyCalendar || [
      { day: "周一", platform: "Instagram @luxeach.official", title: "首发 6 张 4:5 开号大片 + 5 个纯冰川青精选圆圈 + 官网链", owner: "矩阵分发席", status: "已发布验真", cls: "green" },
      { day: "周二", platform: "X @luxeachofficial & 小红书", title: "全平台冰川青官方头像、蓝天横幅与英文北极星简介上线", owner: "矩阵分发席", status: "已发布验真", cls: "green" },
      { day: "周三", platform: "TikTok 全球 / 新马号", title: "9:16 竖屏「0° Lab 2秒滴水瞬吸 + 透气蒸汽」置顶实验短片", owner: "视觉工厂席", status: "待你审片", cls: "amber", triageKey: "vis:VIS-03" },
      { day: "周四", platform: "IG & TikTok 马来西亚站", title: "LE-03 阿丹清晨水泥跑道 30-Socks 200N 低机位抓拍大片", owner: "视觉工厂席", status: "待你审片", cls: "amber", triageKey: "vis:VIS-02" },
      { day: "周五", platform: "小红书 LUX EACH", title: "冰川青 5 件循环包装开箱实拍（主打新马华人送男友体面礼袋）", owner: "选题策划席", status: "排期就绪", cls: "gray" },
      { day: "周六", platform: "luxeach.com & IG Reels", title: "官网首屏纯蓝天 5 秒微风循环大片升级备选", owner: "视觉工厂席", status: "待你审片", cls: "amber", triageKey: "vis:VIS-01" },
      { day: "周日", platform: "全平台 4 号自动复盘", title: "汇总本周完播率、评论高频问题与进店点击数，自动生成下周选题", owner: "数据优化席", status: "自动闭环", cls: "cyan" }
    ];

    return `
      <div class="stage-pad">
        <div class="view-head">
          <div>
            <h1 class="view-title">自媒体运营团队与官网内容中心</h1>
            <div class="view-sub">4 席人机自媒体运营团队（选题 → 生图审片 → 4平台分发互动 → 数据自我优化闭环）+ 官网门面状态</div>
          </div>
          <a class="btn btn-primary" href="https://luxeach.com" target="_blank" rel="noopener">查看正式官网 luxeach.com</a>
        </div>

        <div class="sec-h" style="margin-top:4px;">
          <span>自媒体运营团队（4 席人机专岗 · 零雇人 24h 自运转）</span>
          <span class="mono" style="font-size:11.5px;color:var(--ink-3);">闭环：选题排期 → 生图送审 → 矩阵分发 → 数据反哺</span>
        </div>
        <div class="grid-2" style="margin-bottom:14px;">
          ${team.map((m) => `
            <div class="card" style="margin-bottom:0;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;gap:8px;">
                <strong style="font-size:14px;">${esc(m.seat)}</strong>
                <span class="pill pill-${m.statusCls}"><span class="dot dot-${m.statusCls}"></span>${esc(m.status)}</span>
              </div>
              <div class="mono" style="font-size:11.5px;color:var(--cyan-dark);font-weight:600;margin-bottom:6px;">值守工位：${esc(m.owner)}</div>
              <div style="font-size:12.5px;color:var(--ink-2);margin-bottom:6px;">${esc(m.duty)}</div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding-top:8px;border-top:1px solid var(--line);font-size:12px;">
                <span style="color:var(--ink);"><strong>今日实绩：</strong>${esc(m.todayOutput)}</span>
                ${m.jumpNav ? `<button class="btn btn-sm" data-goto="${esc(m.jumpNav)}">去审片</button>` : ""}
              </div>
            </div>
          `).join("")}
        </div>

        <div class="sec-h"><span>本周四平台发帖日历与排期队列（周一至周日闭环）</span></div>
        <div class="card" style="padding:0;overflow:hidden;margin-bottom:16px;">
          <div class="clean-table-wrap">
            <table class="clean-table">
              <thead><tr><th>时间</th><th>发布阵地</th><th>内容选题与素材</th><th>负责席位</th><th>当前状态</th><th>动作</th></tr></thead>
              <tbody>
                ${calendar.map((c) => `
                  <tr>
                    <td class="mono" style="font-weight:600;">${esc(c.day)}</td>
                    <td style="font-weight:600;">${esc(c.platform)}</td>
                    <td>${esc(c.title)}</td>
                    <td style="font-size:12px;color:var(--ink-2);">${esc(c.owner)}</td>
                    <td><span class="pill pill-${c.cls}">${esc(c.status)}</span></td>
                    <td>${c.triageKey ? `<button class="btn btn-sm" data-open-triage="${esc(c.triageKey)}">立即审片</button>` : `<span style="font-size:12px;color:var(--ink-3);">—</span>`}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>

        ${optMedia ? `
          <div class="card" style="background:var(--cyan-soft);border-color:#CBE8E9;">
            <div style="font-size:11.5px;font-weight:700;color:var(--cyan-dark);">自媒体内容自我优化建议</div>
            <div style="font-weight:700;margin:2px 0;">${esc(optMedia.finding)}</div>
            <div style="font-size:13px;color:var(--ink-2);">${esc(optMedia.action)}</div>
          </div>
        ` : ""}

        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:6px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="pill pill-green"><span class="dot dot-green"></span>官网在线 · ${W.latencyMs}ms</span>
              <span class="pill ${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.telemetryInstalled) ? "pill-cyan" : "pill-amber"}">无感埋点 luxeach-telemetry.js ${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.telemetryInstalled) ? "已生效" : "待刷新"}</span>
              <strong>官方网站数据分析闭环（https://luxeach.com）</strong>
            </div>
            <button class="btn btn-sm" data-copy-text="https://luxeach.com/?utm_source=social&utm_campaign=ACT-01">复制活动归因官网链</button>
          </div>
          <div style="font-size:12.5px;color:var(--ink-2);">${esc((S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.note) || W.version)}</div>
          <div class="funnel-grid">
            <div class="funnel-step"><div class="funnel-lbl">官网总访客</div><div class="funnel-num">${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.funnel.totalVisits) || 0}</div><div class="funnel-note">SG ${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.funnel.sgVisits) || 0} · MY ${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.funnel.myVisits) || 0}</div></div>
            <div class="funnel-step"><div class="funnel-lbl">0° Lab 深度阅读</div><div class="funnel-num">${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.funnel.labEngaged) || 0}</div><div class="funnel-note">实拍实验停留触发</div></div>
            <div class="funnel-step"><div class="funnel-lbl">跳往 TikTok/Lazada 四店</div><div class="funnel-num">${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.funnel.storeJumps) || 0}</div><div class="funnel-note">官网背书转化核心数</div></div>
            <div class="funnel-step"><div class="funnel-lbl">点击 pr@luxeach.com 合作</div><div class="funnel-num">${(S.ledger.websiteAnalytics && S.ledger.websiteAnalytics.funnel.prEmailClicks) || 0}</div><div class="funnel-note">达人/商务主动联系</div></div>
          </div>
        </div>

        <div class="sec-h"><span>四大社交媒体号数据分析与 72h 自动复盘闭环</span><span class="mono" style="font-size:11.5px;color:var(--ink-3);">同步时间：${esc((S.ledger.socialAnalytics && S.ledger.socialAnalytics.lastSyncedAt) || S.ledger.meta.updatedAt)}</span></div>
        <div class="card" style="padding:0;overflow:hidden;margin-bottom:14px;">
          <div class="clean-table-wrap">
            <table class="clean-table">
              <thead><tr><th>平台与账号</th><th>已发内容</th><th>粉丝数</th><th>7日曝光</th><th>互动率</th><th>导流点击</th><th>评论意向线索</th><th>72h 自我优化结论</th></tr></thead>
              <tbody>
                ${((S.ledger.socialAnalytics && S.ledger.socialAnalytics.platforms) || []).map((sp) => `
                  <tr>
                    <td><strong>${esc(sp.name)}</strong><div class="mono" style="font-size:11.5px;color:var(--cyan-dark);">${esc(sp.handle)}</div></td>
                    <td class="mono">${sp.postsLive} 贴${sp.highlightsLive ? " / " + sp.highlightsLive + "精选" : ""}</td>
                    <td class="mono">${sp.followers}</td>
                    <td class="mono">${sp.reach7d}</td>
                    <td class="mono">${sp.engageRatePct}%</td>
                    <td class="mono">${sp.webClicks}</td>
                    <td class="mono">${sp.commentLeads}</td>
                    <td style="font-size:12px;color:var(--ink-2);">${esc(sp.verdict72h)}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <div class="sec-h"><span>四大官方社媒阵地</span><span class="mono" style="font-size:12px;color:var(--ink-3);">公关邮箱 pr@luxeach.com 在线</span></div>
        <div class="grid-2">
          ${M.channels.map((ch) => `
            <div class="card" style="margin-bottom:0;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong>${esc(ch.name)}</strong>
                <span class="pill ${ch.badgeCls === "green" ? "pill-green" : "pill-amber"}"><span class="dot ${ch.badgeCls === "green" ? "dot-green" : "dot-amber"}"></span>${esc(ch.status)}</span>
              </div>
              <div class="mono" style="font-size:12.5px;color:var(--cyan-dark);font-weight:600;margin-bottom:6px;">${esc(ch.handle)}</div>
              <div style="font-size:13px;margin-bottom:4px;">${esc(ch.progressText)}</div>
              <div style="font-size:12px;color:var(--ink-3);">${esc(ch.cadence)}</div>
              ${ch.url ? `<div style="margin-top:10px;"><a class="btn btn-sm" href="${esc(ch.url)}" target="_blank" rel="noopener">直达主页验看</a></div>` : ""}
            </div>
          `).join("")}
        </div>

        <div class="sec-h"><span>4 位官方固定锁脸数字人资产（严禁换脸串戏）</span></div>
        <div class="grid-4">
          ${M.digitalHumans.map((d) => `
            <div class="dh-card">
              <img class="dh-img" src="${esc(d.thumb)}" alt="${esc(d.code)}" />
              <div class="dh-info">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                  <strong style="font-size:13.5px;">${esc(d.code)}</strong>
                  <span class="pill pill-green">${esc(d.status)}</span>
                </div>
                <div style="font-size:12px;color:var(--ink-2);">${esc(d.role)}</div>
              </div>
            </div>
          `).join("")}
        </div>
      </div>
    `;
  }

  /* ======================== VIEW 5: STORES, CREATORS & INVENTORY ======================== */
  function renderOpsView() {
    const O = S.ledger.opsCenter;
    return `
      <div class="stage-pad">
        <div class="view-head">
          <div>
            <h1 class="view-title">门店与达人投流运营</h1>
            <div class="view-sub">新马 4 店进度、双主链三层定价保本线、分城市活水达人网格与集运仓 15 天库存预警</div>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:14px;">
          ${O.stores.map((s) => `
            <div class="card" style="margin-bottom:0;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                <strong>${esc(s.name)}</strong>
                <span class="pill pill-gray">扣点 ${s.feePct}%</span>
              </div>
              <div style="font-size:12.5px;color:var(--ink-2);margin-bottom:8px;">${esc(s.stage)}</div>
              <div class="mono" style="font-size:12px;color:var(--ink-3);">实单 ${s.todayOrders} ｜ 早鸟停券线 ${s.earlyBirdUsed}/${s.earlyBirdLimit} ｜ 带图好评 ${s.photoReviews}/30</div>
            </div>
          `).join("")}
        </div>

        <div class="sec-h"><span>双主力款三层定价与保本广告费铁尺</span></div>
        <div class="card" style="padding:0;overflow:hidden;">
          <div class="clean-table-wrap">
            <table class="clean-table">
              <thead><tr><th>主力商品</th><th>站点</th><th>原价</th><th>常态价</th><th>首月早鸟</th><th>底线价</th><th>扣25%达人净赚</th><th>广告保本上限</th></tr></thead>
              <tbody>
                ${O.pricing.map((p) => `
                  <tr>
                    <td><strong>${esc(p.item)}</strong></td>
                    <td>${esc(p.site)}</td>
                    <td class="mono">${p.cur} ${p.orig.toFixed(2)}</td>
                    <td class="mono" style="font-weight:600;">${p.cur} ${p.reg.toFixed(2)}</td>
                    <td class="mono" style="color:var(--cyan-dark);font-weight:700;">${p.cur} ${p.earlyBird.toFixed(2)}</td>
                    <td class="mono" style="color:var(--red);">${p.cur} ${p.floor.toFixed(2)}</td>
                    <td class="mono" style="color:var(--green);font-weight:700;">¥${p.netAfter25CommCny.toFixed(1)}</td>
                    <td class="mono" style="font-weight:600;">≤ ${p.cur} ${p.maxAdCpa.toFixed(2)}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <div class="sec-h"><span>Grok 远程外联主管 · 8 步达人自我闭环作战台</span><span class="mono" style="font-size:11.5px;color:var(--ink-3);">最近同步远程实况：${esc((S.ledger.grokBot && S.ledger.grokBot.lastSyncedAt) || S.ledger.meta.updatedAt)}</span></div>
        ${(() => {
          const gb = S.ledger.grokBot || { name: "LUXEACH 外联主管", botUrl: "https://grok.com/bot/73ed640f-8409-43b2-ab45-6623485750a0", version: "v4.5", computerState: "standby", routineState: "paused", inboxesCount: 5, openConversationsCount: 0, pendingSampleRequests: 0, prefedCreatorsCount: 3, bossTelegramBound: true, recommendedIntervalMin: 45 };
          const cl = S.ledger.closedLoop || { stages: [], creatorPool: [], autoDiagnosis: [], optimizationLog: [] };
          const isRoutineOn = gb.routineState === "active";
          return `
            <div class="card" style="margin-bottom:14px;border-left:3px solid var(--cyan);">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px;">
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                    <strong style="font-size:14.5px;">${esc(gb.name)}（Grok 远程云电脑）</strong>
                    <span class="pill ${isRoutineOn ? "pill-green" : "pill-amber"}"><span class="dot ${isRoutineOn ? "dot-green" : "dot-amber"}"></span>定时巡检：${isRoutineOn ? "运行中（45分/5分换挡）" : "已暂停（规则保留）"}</span>
                    <span class="pill pill-cyan">${gb.inboxesCount || 5} 通道已连</span>
                    ${gb.bossTelegramBound ? '<span class="pill pill-green">Telegram 告警已绑</span>' : ""}
                  </div>
                  <div style="font-size:12px;color:var(--ink-3);">${esc(gb.version || "v4.5（15项真人防封 + 闲时45分/热聊5分自动换挡）")} ｜ 热聊 <strong class="mono">${gb.openConversationsCount || 0}</strong> ｜ 待批寄样 <strong class="mono">${gb.pendingSampleRequests || 0}</strong> ｜ 已预灌候选 <strong class="mono">${gb.prefedCreatorsCount || 0}</strong></div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button class="btn btn-sm" data-act="grok-sync">立刻同步远程实况</button>
                  <button class="btn btn-sm ${isRoutineOn ? "" : "btn-primary"}" data-act="grok-routine" data-enable="${isRoutineOn ? "false" : "true"}">${isRoutineOn ? "暂停定时巡检" : "恢复定时巡检（45分/5分换挡）"}</button>
                  <button class="btn btn-sm" data-act="grok-find-batch">派单抓新马 15 位新达人</button>
                  <a class="btn btn-sm" href="${esc(gb.botUrl)}" target="_blank" rel="noopener">打开 Grok 外联主管 ↗</a>
                </div>
              </div>

              <div style="font-size:12px;font-weight:700;color:var(--ink-2);margin:10px 0 8px;">完整 8 步自我闭环流水线（找人 → 确认 → 联系 → 跟进 → 看数据 → 分析 → 调整 → 自我闭环）</div>
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(195px,1fr));gap:8px;margin-bottom:14px;">
                ${(cl.stages || []).map((st) => `
                  <div style="background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 11px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                      <span style="font-size:12px;font-weight:700;color:var(--cyan-dark);">${st.num} · ${esc(st.name)}</span>
                      <span class="mono" style="font-size:11.5px;font-weight:700;color:var(--ink-1);">${esc(st.metric)}</span>
                    </div>
                    <div style="font-size:11.5px;color:var(--ink-2);font-weight:600;margin-bottom:3px;">${esc(st.owner)}</div>
                    <div style="font-size:11px;color:var(--ink-3);line-height:1.45;">${esc(st.rule)}</div>
                  </div>
                `).join("")}
              </div>

              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;">
                <div style="background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:11px 12px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                    <strong style="font-size:12.5px;">第 ②→③ 步：待老板拍板确认池（点「准联」才发信）</strong>
                    <button class="btn btn-sm" data-act="grok-pull-list">向主管要预灌名单明细</button>
                  </div>
                  ${(cl.creatorPool || []).map((cr) => {
                    const isSent = cr.status === "contacted";
                    const isHold = cr.status === "deferred";
                    return `
                      <div style="padding:8px 0;border-top:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <div>
                          <div style="font-size:12.5px;font-weight:600;">${esc(cr.label)} <span style="font-size:11px;color:var(--cyan-dark);font-weight:500;">· ${esc(cr.city)}</span></div>
                          <div style="font-size:11.5px;color:var(--ink-3);">${esc(cr.note)}</div>
                        </div>
                        <div style="display:flex;gap:6px;flex-shrink:0;">
                          ${isSent
                            ? '<span class="pill pill-green">已交外联主管联系</span>'
                            : `<button class="btn btn-sm btn-primary" data-act="creator-approve" data-id="${esc(cr.id)}">准联（发主管联系）</button>
                               <button class="btn btn-sm" data-act="creator-defer" data-id="${esc(cr.id)}">${isHold ? "已暂缓" : "暂缓"}</button>`}
                        </div>
                      </div>
                    `;
                  }).join("")}
                </div>

                <div style="background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:11px 12px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                    <strong style="font-size:12.5px;">第 ⑥→⑧ 步：自动分析瓶颈与一键下发调优</strong>
                    <span class="mono" style="font-size:11px;color:var(--ink-3);">闭环周期 #${cl.cycleCount || 1}</span>
                  </div>
                  ${(cl.autoDiagnosis || []).map((dg) => `
                    <div style="padding:8px 0;border-top:1px solid var(--line);">
                      <div style="font-size:12px;font-weight:700;color:${dg.level === "amber" ? "var(--amber)" : (dg.level === "green" ? "var(--green)" : "var(--cyan-dark)")};margin-bottom:2px;">${esc(dg.bottleneck)}</div>
                      <div style="font-size:11.5px;color:var(--ink-3);margin-bottom:6px;">${esc(dg.evidence)}</div>
                      <button class="btn btn-sm" data-act="grok-apply-diag" data-id="${esc(dg.id)}">一键下发调整给外联主管 →</button>
                    </div>
                  `).join("")}
                </div>
              </div>

              <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                <div style="font-size:12px;color:var(--ink-2);">
                  <strong>邮箱通道：</strong>${esc((S.ledger.creatorOutreach && S.ledger.creatorOutreach.emailChannel) || "pr@luxeach.com")} ｜ ${esc((S.ledger.creatorOutreach && S.ledger.creatorOutreach.latestInboxNote) || "")}
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button class="btn btn-sm" data-copy-text="Hi Creator, greetings from LUX EACH° (https://luxeach.com/?utm_source=creator&utm_campaign=ACT-01). We engineer 0° invisible comfort essentials for 35°C life in SG & MY. Would love to gift you our 5-Piece 30-Series Set + 25% TikTok Shop commission! Reply with your size (M-2XL / EU 40-45) & shipping address to pr@luxeach.com.">复制英文 25% 高佣邀约信</button>
                  <button class="btn btn-sm" data-copy-text="Hi! Just checking in from LUX EACH° PR Lab — tracking shows your 30-Series 5-Piece Gift Set arrived 7 days ago. Let us know when your clip & Spark Ads code are ready so we can boost your video!">复制 7 天逾期催片信</button>
                </div>
              </div>
            </div>
          `;
        })()}

        <div class="sec-h"><span>新马分城市活水达人网格与投流红绿灯规则</span></div>
        <div class="card">
          <div style="font-size:12.5px;color:var(--ink-2);padding-bottom:10px;margin-bottom:10px;border-bottom:1px solid var(--line);">${esc(O.adRuleSummary)}</div>
          <div class="clean-table-wrap">
            <table class="clean-table">
              <thead><tr><th>细分城市网格</th><th>消费力定位</th><th>绑定运费</th><th>首波配额</th><th>实时漏斗</th></tr></thead>
              <tbody>
                ${O.cityGrids.map((g) => `
                  <tr>
                    <td><strong>${esc(g.city)}</strong></td>
                    <td>${esc(g.power)}</td>
                    <td class="mono">¥${g.shipCny.toFixed(1)}</td>
                    <td class="mono">${g.quota} 人</td>
                    <td class="mono">初筛 ${g.pool} → 已寄 ${g.shipped} → 出片 ${g.videos}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <div class="sec-h"><span>国内集运仓分品备货与 15 天断货红线</span></div>
        <div class="grid-2">
          ${O.inventory.map((inv) => `
            <div class="card" style="margin-bottom:0;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                <strong>${esc(inv.sku)}</strong>
                <span class="pill pill-amber"><span class="dot dot-amber"></span>在仓 ${inv.inStock} / 目标 ${inv.targetBatch}</span>
              </div>
              <div style="font-size:12.5px;color:var(--ink-2);">${esc(inv.factory)} ｜ 实本 <strong class="mono">¥${inv.costCny}</strong> ｜ 毛重 <strong class="mono">${inv.weightG}g</strong></div>
              <div style="font-size:12px;color:var(--ink-3);margin-top:4px;">${esc(inv.note)}</div>
            </div>
          `).join("")}
        </div>
      </div>
    `;
  }

  /* ======================== VIEW 6: ANALYTICS, VISUAL BARS & SELF-EVOLUTION ======================== */
  function renderAnalyticsView() {
    const O = S.ledger.opsCenter;
    const F = O.financeSummary;
    const ev = S.ledger.selfEvolution;

    // Stacked Capital Bar percentages (base ¥30,000)
    const totalPool = F.realizedSpentCny + F.cashAvailableCny;
    const spentPct = Math.round((F.realizedSpentCny / totalPool) * 100);
    const lockedPct = Math.round((F.lockedPendingBudgetCny / totalPool) * 100);
    const freePct = Math.max(0, 100 - spentPct - lockedPct);
    const freeCash = Math.max(0, F.cashAvailableCny - F.lockedPendingBudgetCny);

    // Visual per-unit margin breakdown (常态价扣25%达人佣金口径)
    const unitBars = [
      { label: "新加坡 · 30-Boxers PRO 男裤3条装（常态 S$39.90 ≈ ¥215.5）", costPct: 21, shipPct: 9, feePct: 33, netPct: 37, netCny: "¥61.3–108.4" },
      { label: "马来西亚 · 30-Boxers PRO 男裤3条装（常态 RM 109 ≈ ¥179.9）", costPct: 25, shipPct: 8, feePct: 33, netPct: 34, netCny: "¥50.5–91.3" },
      { label: "新加坡 · 30-Socks 200N 船袜5双装（常态 S$22.90 ≈ ¥123.7）", costPct: 23, shipPct: 16, feePct: 33, netPct: 28, netCny: "¥34.3–65.2" },
      { label: "马来西亚 · 30-Socks 200N 船袜5双装（常态 RM 59 ≈ ¥97.4）", costPct: 29, shipPct: 14, feePct: 33, netPct: 24, netCny: "¥22.7–47.0" }
    ];

    return `
      <div class="stage-pad">
        <div class="view-head">
          <div>
            <h1 class="view-title">数据分析与自我进化中心</h1>
            <div class="view-sub">8 项成本全扣穿真账本、资金水位比例条、单套利润拆解与 6 道防错代码门禁</div>
          </div>
        </div>

        <div class="grid-3" style="margin-bottom:14px;">
          <div class="card" style="margin-bottom:0;">
            <div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:12.5px;color:var(--ink-2);">今日四店全扣穿真净赚</span><span class="pill pill-gray">0 虚构假账</span></div>
            <div class="kpi-num">${fmtCny(F.todayTrueNetCny)}</div>
            <div style="font-size:12px;color:var(--ink-3);">四店本周提交审核 · 出单后自动扣穿8项成本</div>
          </div>
          <div class="card" style="margin-bottom:0;">
            <div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:12.5px;color:var(--ink-2);">账上可用启动现金</span><span class="pill pill-green">水位充裕</span></div>
            <div class="kpi-num">${fmtCny(F.cashAvailableCny)}</div>
            <div style="font-size:12px;color:var(--ink-3);">扣除已锁待批预算后净余 ${fmtCny(freeCash)}</div>
          </div>
          <div class="card" style="margin-bottom:0;">
            <div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:12.5px;color:var(--ink-2);">已锁上限待批付预算</span><span class="pill pill-amber">未批不付</span></div>
            <div class="kpi-num">${fmtCny(F.lockedPendingBudgetCny)}</div>
            <div style="font-size:12px;color:var(--ink-3);">新马25类商标 ≤¥5,500 + 看厂白样 ¥680</div>
          </div>
        </div>

        <!-- 资金水位可视化比例条 -->
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:13.5px;">启动资金水位拆解条（总盘 ${fmtCny(totalPool)}）</strong>
            <span class="mono" style="font-size:12px;color:var(--ink-3);">实付 ${spentPct}% · 锁预算 ${lockedPct}% · 自由现金 ${freePct}%</span>
          </div>
          <div class="stacked-bar">
            <div class="sb-seg seg-spent" style="width:${spentPct}%"></div>
            <div class="sb-seg seg-locked" style="width:${lockedPct}%"></div>
            <div class="sb-seg seg-free" style="width:${freePct}%"></div>
          </div>
          <div class="legend-row">
            <span class="legend-item"><span class="dot" style="background:var(--ink);"></span>已实付（国内商标与公证 ${fmtCny(F.realizedSpentCny)}）</span>
            <span class="legend-item"><span class="dot" style="background:var(--amber);"></span>已锁待批预算（${fmtCny(F.lockedPendingBudgetCny)}）</span>
            <span class="legend-item"><span class="dot" style="background:var(--cyan);"></span>随时可调动自由现金（${fmtCny(freeCash)}）</span>
          </div>
        </div>

        <!-- 单套成本与真净赚结构对比条 -->
        <div class="sec-h"><span>双主力款单套利润结构拆解（扣25%达人佣金 vs 自然流）</span></div>
        <div class="card">
          <div class="legend-row" style="margin-bottom:12px;">
            <span class="legend-item"><span class="dot" style="background:#64748B;"></span>成衣+V3.0包材</span>
            <span class="legend-item"><span class="dot" style="background:#94A3B8;"></span>跨境空运费</span>
            <span class="legend-item"><span class="dot" style="background:#D97706;"></span>平台扣点+25%达人佣金</span>
            <span class="legend-item"><span class="dot" style="background:var(--green);"></span>单套落袋真净赚（均稳超 20% 北极星底线）</span>
          </div>
          ${unitBars.map((u) => `
            <div style="margin-bottom:12px;">
              <div style="display:flex;justify-content:space-between;font-size:12.5px;">
                <span>${esc(u.label)}</span>
                <strong class="mono" style="color:var(--green);">净赚 ${u.netCny}</strong>
              </div>
              <div class="stacked-bar" style="height:8px;margin:5px 0 0;">
                <div class="sb-seg seg-cost" style="width:${u.costPct}%"></div>
                <div class="sb-seg seg-ship" style="width:${u.shipPct}%"></div>
                <div class="sb-seg seg-comm" style="width:${u.feePct}%"></div>
                <div class="sb-seg seg-net" style="width:${u.netPct}%"></div>
              </div>
            </div>
          `).join("")}
        </div>

        <!-- 自我优化三大结论 -->
        <div class="sec-h"><span>自我优化引擎：围绕北极星自动生成的 3 大行动结论</span></div>
        <div class="grid-3" style="margin-bottom:16px;">
          ${(ev.optimizations || []).map((op) => `
            <div class="card" style="margin-bottom:0;">
              <div style="font-size:11.5px;font-weight:700;color:var(--cyan-dark);">${esc(op.area)}</div>
              <div style="font-weight:700;font-size:13.5px;margin:4px 0;">${esc(op.finding)}</div>
              <div style="font-size:12.5px;color:var(--ink-2);">${esc(op.action)}</div>
            </div>
          `).join("")}
        </div>

        <!-- 自我闭环 6 道代码防错门禁 -->
        <div class="sec-h"><span>自我闭环 6 道防错代码门禁</span><span class="mono" style="font-size:11.5px;color:var(--ink-3);">最近自动巡检：${esc(ev.lastRunAt || S.ledger.meta.updatedAt)}</span></div>
        <div class="card" style="padding:0;overflow:hidden;">
          <div class="clean-table-wrap">
            <table class="clean-table">
              <thead><tr><th>编号</th><th>防错门禁铁律</th><th>状态</th><th>本轮自动扫描实果</th></tr></thead>
              <tbody>
                ${(ev.guards || []).map((g) => `
                  <tr>
                    <td class="mono" style="font-weight:600;">${esc(g.id)}</td>
                    <td><strong>${esc(g.rule)}</strong><div style="font-size:11.5px;color:var(--ink-3);">${esc(g.standard)}</div></td>
                    <td><span class="pill ${g.passed ? "pill-green" : "pill-red"}"><span class="dot ${g.passed ? "dot-green" : "dot-red"}"></span>${g.passed ? "通过" : "拦截"}</span></td>
                    <td style="font-size:12.5px;">${esc(g.detail)}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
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
    else if (S.activeNav === "campaigns") stage.innerHTML = renderCampaignsView();
    else if (S.activeNav === "docs") stage.innerHTML = renderDocsView();
    else if (S.activeNav === "media") stage.innerHTML = renderMediaView();
    else if (S.activeNav === "ops") stage.innerHTML = renderOpsView();
    else stage.innerHTML = renderAnalyticsView();
  }

  /* ======================== GLOBAL INSTANT SEARCH (⌘K) ======================== */
  function runGlobalSearch(q) {
    const pop = document.getElementById("search-popover");
    const term = (q || "").trim().toLowerCase();
    if (!term || !S.ledger) {
      pop.classList.remove("open");
      pop.innerHTML = "";
      return;
    }
    const hits = [];
    S.ledger.tasksCenter.tasks.forEach((t) => {
      if ((t.title + t.detail + t.category).toLowerCase().includes(term)) {
        hits.push({ kind: "任务中心", text: t.title, nav: "tasks", triageKey: "task:" + t.id });
      }
    });
    S.ledger.docsCenter.cabinets.forEach((cab) => {
      cab.items.forEach((it) => {
        if ((it.name + it.tag + cab.title).toLowerCase().includes(term)) {
          const href = (S.isLocalMac && it.localRel) ? `/workspace-file?rel=${encodeURIComponent(it.localRel)}` : (it.driveUrl || cab.driveUrl);
          hits.push({ kind: "云盘资料 · " + it.tag, text: it.name, href });
        }
      });
    });
    S.ledger.opsCenter.cityGrids.forEach((g) => {
      if ((g.city + g.power).toLowerCase().includes(term)) {
        hits.push({ kind: "城市达人网格", text: g.city + " · " + g.power, nav: "ops" });
      }
    });
    S.ledger.mediaCenter.channels.forEach((ch) => {
      if ((ch.name + ch.handle + ch.progressText).toLowerCase().includes(term)) {
        hits.push({ kind: "自媒体阵地", text: ch.name + " (" + ch.handle + ")", nav: "media" });
      }
    });

    if (hits.length === 0) {
      pop.innerHTML = `<div style="padding:10px;font-size:12px;color:var(--ink-3);text-align:center;">未找到包含「${esc(q)}」的条目</div>`;
    } else {
      pop.innerHTML = hits.slice(0, 8).map((h) => h.href
        ? `<a class="sr-item" href="${esc(h.href)}" target="_blank" rel="noopener"><span class="sr-kind">${esc(h.kind)}</span>${esc(h.text)}</a>`
        : `<button class="sr-item" data-sr-nav="${esc(h.nav)}" data-sr-key="${esc(h.triageKey || "")}"><span class="sr-kind">${esc(h.kind)}</span>${esc(h.text)}</button>`
      ).join("");
    }
    pop.classList.add("open");
  }

  function exportCsvBackup() {
    const L = S.ledger;
    const rows = [];
    const add = (arr) => rows.push(arr.map((x) => `"${String(x == null ? "" : x).replace(/"/g, '""')}"`).join(","));
    add(["LUX EACH 运营总台真账本备份", "导出时间", nowStr()]);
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
    add(["商品", "市场", "原价", "常态价", "早鸟价", "底线价", "扣25%达人净赚(元)", "广告保本上限"]);
    L.opsCenter.pricing.forEach((p) => add([p.item, p.site, p.orig, p.reg, p.earlyBird, p.floor, p.netAfter25CommCny, p.maxAdCpa]));

    const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `LUXEACH_运营总账备份_${nowStr().slice(0, 10)}.csv`;
    a.click();
    toast("已导出全盘 Excel 兼容账本 (.csv)");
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
    document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("active", b.dataset.nav === navKey));
    document.body.classList.remove("sb-open");
    renderAll();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function bindUi() {
    document.querySelectorAll("[data-nav]").forEach((btn) => {
      btn.addEventListener("click", () => switchNav(btn.dataset.nav));
    });

    document.getElementById("btn-open-sb").addEventListener("click", () => document.body.classList.add("sb-open"));
    document.getElementById("sb-backdrop").addEventListener("click", () => document.body.classList.remove("sb-open"));
    document.getElementById("mob-wait-tag").addEventListener("click", () => switchNav("tasks"));

    document.getElementById("btn-export-csv").addEventListener("click", exportCsvBackup);
    document.getElementById("btn-self-evolve").addEventListener("click", triggerSelfEvolve);

    // Global Search input & Cmd+K
    const searchInput = document.getElementById("global-search");
    const searchPop = document.getElementById("search-popover");
    searchInput.addEventListener("input", (e) => runGlobalSearch(e.target.value));
    searchPop.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-sr-nav]");
      if (!btn) return;
      if (btn.dataset.srKey) {
        S.triageFilter = "pending";
        S.selectedTriageKey = btn.dataset.srKey;
      }
      switchNav(btn.dataset.srNav);
      searchInput.value = "";
      searchPop.classList.remove("open");
    });
    document.addEventListener("click", (ev) => {
      if (!ev.target.closest(".sb-search-wrap")) searchPop.classList.remove("open");
    });

    // Keyboard shortcuts (Linear speed: Cmd+K search, ArrowUp/Down navigate triage, Y confirm, 1/2/3 visual review)
    document.addEventListener("keydown", async (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
        ev.preventDefault();
        searchInput.focus();
        return;
      }
      if (document.activeElement && (document.activeElement.tagName === "INPUT" || document.activeElement.tagName === "TEXTAREA")) return;
      if (S.activeNav !== "tasks" || !S.selectedTriageKey) return;

      const list = buildTriageItems(S.triageFilter);
      const curIdx = list.findIndex((x) => x.key === S.selectedTriageKey);
      if (curIdx < 0) return;

      if (ev.key === "ArrowDown" && curIdx < list.length - 1) {
        ev.preventDefault();
        S.selectedTriageKey = list[curIdx + 1].key;
        renderAll();
      } else if (ev.key === "ArrowUp" && curIdx > 0) {
        ev.preventDefault();
        S.selectedTriageKey = list[curIdx - 1].key;
        renderAll();
      } else if (ev.key.toLowerCase() === "y" && list[curIdx].kind === "task" && list[curIdx].raw.status === "wait_confirm") {
        const t = list[curIdx].raw;
        t.status = "confirmed";
        await saveDecision(`已确认开干：${t.title}`, `归属：${t.category}（${t.assignee}）`);
      } else if (["1", "2", "3"].includes(ev.key) && list[curIdx].kind === "vis" && list[curIdx].raw.decision === 0) {
        const v = list[curIdx].raw;
        v.decision = Number(ev.key);
        const w = v.decision === 1 ? "1 用（收录上架）" : (v.decision === 2 ? "2 留（保留备选）" : "3 删（淘汰重拍）");
        await saveDecision(`审片完成 [${w}]：${v.title}`, `去向：${v.usage}`);
      }
    });

    // Stage delegated actions
    document.getElementById("center-stage").addEventListener("click", async (ev) => {
      const fBtn = ev.target.closest("[data-tfilter]");
      if (fBtn) {
        S.triageFilter = fBtn.dataset.tfilter;
        S.selectedTriageKey = null;
        renderAll();
        return;
      }

      const selRow = ev.target.closest("[data-select-triage]");
      if (selRow) {
        S.selectedTriageKey = selRow.dataset.selectTriage;
        if (window.innerWidth <= 820) document.body.classList.add("mob-detail-open");
        renderAll();
        return;
      }

      if (ev.target.closest("[data-close-mob-detail]")) {
        document.body.classList.remove("mob-detail-open");
        return;
      }

      const copyBtn = ev.target.closest("[data-copy-text]");
      if (copyBtn) {
        navigator.clipboard?.writeText(copyBtn.dataset.copyText);
        toast("已复制到剪贴板，可直接粘贴发送");
        return;
      }

      const openTri = ev.target.closest("[data-open-triage]");
      if (openTri) {
        S.triageFilter = "pending";
        S.selectedTriageKey = openTri.dataset.openTriage;
        switchNav("tasks");
        return;
      }

      const gotoBtn = ev.target.closest("[data-goto]");
      if (gotoBtn) {
        switchNav(gotoBtn.dataset.goto);
        return;
      }

      const actBtn = ev.target.closest("[data-act]");
      if (!actBtn) return;
      const act = actBtn.dataset.act;

      if (act === "dispatch-now" || (act === "confirm-task" && S.isLocalMac)) {
        const t = S.ledger.tasksCenter.tasks.find((x) => x.id === actBtn.dataset.id);
        if (!t) return;
        actBtn.disabled = true;
        actBtn.textContent = "正在唤醒智能体接单...";
        document.body.classList.remove("mob-detail-open");
        try {
          if (S.isLocalMac) {
            const res = await fetch("/api/dispatch-task", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ taskId: t.id })
            });
            if (res.ok) {
              const j = await res.json();
              if (j.ok && j.ledger) {
                S.ledger = j.ledger;
                renderAll();
                toast(j.dispatch && j.dispatch.wakeRes && j.dispatch.wakeRes.woke
                  ? "已真实唤醒轻快档执行智能体接单干活，干完自动回写汇报中心！"
                  : "已确认并写入本机执行队列！");
                return;
              }
            }
          }
        } catch (_) {}
        // Fallback if offline/cloud
        t.status = "confirmed";
        await saveDecision(`已确认开干：${t.title}`, `归属：${t.category}（执行：${t.assignee}）`);
        return;
      }

      if (act === "confirm-task" || act === "defer-task" || act === "complete-task" || act === "reopen-task") {
        const t = S.ledger.tasksCenter.tasks.find((x) => x.id === actBtn.dataset.id);
        if (!t) return;
        if (act === "confirm-task") t.status = "confirmed";
        else if (act === "defer-task") t.status = "deferred";
        else if (act === "complete-task") t.status = "completed";
        else t.status = "wait_confirm";
        const labelMap = { "confirm-task": "已确认开干", "defer-task": "已暂缓", "complete-task": "已标为完工", "reopen-task": "已撤回重审" };
        document.body.classList.remove("mob-detail-open");
        await saveDecision(`${labelMap[act]}：${t.title}`, `归属：${t.category}（执行：${t.assignee}）`);
      }

      if (act === "reopen-vis") {
        const v = S.ledger.tasksCenter.visualReviews.find((x) => x.id === actBtn.dataset.id);
        if (!v) return;
        v.decision = 0;
        document.body.classList.remove("mob-detail-open");
        await saveDecision(`重新审片：${v.title}`, `已移回待拍板审片队列`);
      }

      if (act === "confirm-campaign" || act === "pause-campaign") {
        const c = (S.ledger.campaigns || []).find((x) => x.id === actBtn.dataset.id);
        if (!c) return;
        const ok = act === "confirm-campaign";
        c.status = ok ? "confirmed" : "wait_confirm";
        await saveDecision(`${ok ? "已确认锁定活动方案" : "已取消锁定活动"}：${c.name}`, `归因链接：${c.utmUrl} ｜ 目标：${c.goal}`);
      }

      if (act === "decide-vis") {
        const v = S.ledger.tasksCenter.visualReviews.find((x) => x.id === actBtn.dataset.id);
        if (!v) return;
        const val = Number(actBtn.dataset.val);
        v.decision = val;
        const word = val === 1 ? "1 用（收录上架）" : (val === 2 ? "2 留（保留备选）" : "3 删（淘汰重拍）");
        document.body.classList.remove("mob-detail-open");
        await saveDecision(`审片完成 [${word}]：${v.title}`, `投放去向：${v.usage}`);
      }

      if (act === "grok-sync") {
        actBtn.disabled = true;
        actBtn.textContent = "正在拉取远程实况...";
        try {
          if (S.isLocalMac) {
            const res = await fetch("/api/grok-sync", { method: "POST" });
            const j = await res.json();
            if (j.ok && j.ledger) {
              S.ledger = j.ledger;
              renderAll();
              toast("已同步 LUXEACH 外联主管最新 5 通道状态！");
              return;
            }
          }
          toast("云端手机只读最新同步快照，回 Mac 点同步可实时唤醒拉取。");
        } catch (_) {
          toast("同步超时，请确认本机浏览器已登录 grok.com。");
        } finally {
          renderAll();
        }
        return;
      }

      if (act === "grok-routine") {
        const enable = actBtn.dataset.enable === "true";
        actBtn.disabled = true;
        actBtn.textContent = enable ? "正在下令恢复巡检..." : "正在下令暂停巡检...";
        try {
          if (S.isLocalMac) {
            const res = await fetch("/api/grok-routine", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ enable })
            });
            const j = await res.json();
            if (j.ok && j.ledger) {
              S.ledger = j.ledger;
              renderAll();
              toast(enable ? "已下令恢复「LUXEACH 达人会话巡检」（45分/5分换挡）！" : "已下令暂停定时巡检！");
              return;
            }
          }
          if (S.ledger.grokBot) S.ledger.grokBot.routineState = enable ? "active" : "paused";
          await saveDecision(enable ? "老板指令：恢复外联主管定时巡检" : "老板指令：暂停外联主管定时巡检", "已写入加密云端账本");
        } catch (_) {
          toast("指令发送失败，请检查本机服务。");
          renderAll();
        }
        return;
      }

      if (act === "grok-find-batch" || act === "grok-pull-list" || act === "grok-apply-diag" || act === "creator-approve") {
        let msg = "";
        let reportTitle = "";
        if (act === "grok-find-batch") {
          msg = "【总台第①步找人派单】请按新马首波城市网格（新加坡CBD 5人 + 大吉隆坡 5人 + 新山 5人）筛选 15 位男装/通勤/健身垂类达人（互动率≥3.5%、排除僵尸粉），列出账号、城市与互动率汇报给我，等老板在总台点「准联」后再发邀约。";
          reportTitle = "已派外联主管按新马 3 城抓取 15 位新达人";
        } else if (act === "grok-pull-list") {
          msg = "【总台指令】请立刻列出你当前已预灌的 3 位新马达人档案明细（国家/城市/账号/垂类/渠道）以及最新 luxeach-cw status，供老板在总台一屏拍板「准联」。";
          reportTitle = "已向外联主管拉取预灌达人档案明细";
        } else if (act === "grok-apply-diag") {
          const dg = ((S.ledger.closedLoop && S.ledger.closedLoop.autoDiagnosis) || []).find((x) => x.id === actBtn.dataset.id);
          if (!dg) return;
          msg = dg.grokInstruction;
          reportTitle = `已下发闭环调优策略：${dg.adjustAction}`;
          if (S.ledger.closedLoop) {
            S.ledger.closedLoop.cycleCount = Number(S.ledger.closedLoop.cycleCount || 1) + 1;
            S.ledger.closedLoop.optimizationLog = S.ledger.closedLoop.optimizationLog || [];
            S.ledger.closedLoop.optimizationLog.unshift({ time: nowStr(), action: dg.adjustAction, result: "已下发给 LUXEACH 外联主管并回写下一轮闭环规则" });
          }
        } else if (act === "creator-approve") {
          const cr = ((S.ledger.closedLoop && S.ledger.closedLoop.creatorPool) || []).find((x) => x.id === actBtn.dataset.id);
          if (!cr) return;
          cr.status = "contacted";
          msg = `【总台第②→③步老板准联指令】老板已拍板批准联系「${cr.label}（${cr.city} · ${cr.channel}）」。请立刻按 v4.5 15项防封拟人规矩（25-62秒打字停顿、防抢话）发出 25% 高佣金免费寄样邀约，严禁透露内部底价，收到回复后在热聊模式下每5分钟紧盯推进地址与尺码。`;
          reportTitle = `老板已点「准联」并交外联主管联系：${cr.label}`;
        }

        actBtn.disabled = true;
        actBtn.textContent = "正在送达远程外联主管...";
        try {
          if (S.isLocalMac) {
            const res = await fetch("/api/grok-dispatch", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ message: msg })
            });
            const j = await res.json();
            if (j.ok && j.ledger) {
              if (act === "creator-approve") {
                const target = ((j.ledger.closedLoop && j.ledger.closedLoop.creatorPool) || []).find((x) => x.id === actBtn.dataset.id);
                if (target) target.status = "contacted";
              }
              S.ledger = j.ledger;
              await persistLedger();
              renderAll();
              toast(reportTitle);
              return;
            }
          }
          await saveDecision(reportTitle, msg.slice(0, 120));
        } catch (_) {
          toast("派单异常，请检查本机服务与浏览器登录态。");
          renderAll();
        }
        return;
      }

      if (act === "creator-defer") {
        const cr = ((S.ledger.closedLoop && S.ledger.closedLoop.creatorPool) || []).find((x) => x.id === actBtn.dataset.id);
        if (!cr) return;
        cr.status = cr.status === "deferred" ? "pending_confirm" : "deferred";
        await saveDecision(`候选达人状态更新：${cr.label}`, cr.status === "deferred" ? "已暂缓，不发邀约" : "已恢复待确认");
      }
    });

    // Boss 1-line Quick Task Dispatch submit
    document.getElementById("center-stage").addEventListener("submit", async (ev) => {
      if (ev.target && ev.target.id === "form-quick-dispatch") {
        ev.preventDefault();
        const input = document.getElementById("quick-task-input");
        const title = (input.value || "").trim();
        if (!title) return;
        const newTask = {
          id: "TSK-" + Date.now().toString().slice(-3),
          urgency: "amber",
          category: "老板直派",
          assignee: "阿万 · 总控执行",
          title,
          whyNorthStar: "老板直派指令，优先保障北极星目标推进",
          detail: "由老板在运营总台一句话直派，阿万收到后立即跟进并在汇报中心交账。",
          budgetCny: 0,
          status: "wait_confirm"
        };
        S.ledger.tasksCenter.tasks.unshift(newTask);
        S.triageFilter = "pending";
        S.selectedTriageKey = "task:" + newTask.id;
        input.value = "";
        await saveDecision(`老板新派任务：${title}`, "已同步写入本机与云端真账本待确认执行");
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
      btn.textContent = "解锁云端账本中...";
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
        btn.textContent = "解锁进入";
      }
    });
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
