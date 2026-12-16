#!/usr/bin/env node
/**
 * LUX EACH° × Grok Bot 真实通信桥接引擎 (grok_bot_bridge.mjs)
 * 直连老板已建好的「LUXEACH 外联主管 · 新加坡与马来西亚全渠道达人外联与客服自动回复员工」
 * Bot URL: https://grok.com/bot/73ed640f-8409-43b2-ab45-6623485750a0
 *
 * 支持动作：
 *   --action status                             读取远程云电脑状态、巡检开关、5通道待回复数与最新汇报，写回真账本
 *   --action dispatch --message "..." [--task-id "..."]  把总台指令直接发给 LUXEACH 外联主管远程执行
 *   --action toggle-routine --enable true|false  一键恢复或暂停「LUXEACH 达人会话巡检」
 */
import fs from "node:fs/promises";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_PATH = path.join(__dirname, "data", "luxeach_ops_ledger.json");
const SYNC_CFG_PATH = path.join(__dirname, "data", ".cloud_sync_local.json");
const BOT_URL = "https://grok.com/bot/73ed640f-8409-43b2-ab45-6623485750a0";
const webcrypto = globalThis.crypto;

const toB64 = (buf) => Buffer.from(buf).toString("base64");
const fromB64 = (b64) => new Uint8Array(Buffer.from(b64, "base64"));

function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const k = argv[i].slice(2);
      out[k] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    }
  }
  return out;
}

async function pushCloud(ledger) {
  try {
    const cfg = JSON.parse(await fs.readFile(SYNC_CFG_PATH, "utf8"));
    const ghToken = execSync("gh auth token", { encoding: "utf8" }).trim();
    const dekKey = await webcrypto.subtle.importKey("raw", fromB64(cfg.dekB64), { name: "AES-GCM" }, false, ["encrypt"]);
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const ct = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, dekKey, new TextEncoder().encode(JSON.stringify(ledger)));
    const payload = {
      schema: "luxeach-ops-cloud-v3",
      updatedAt: ledger.meta.updatedAt,
      iv: toB64(iv),
      ct: toB64(ct)
    };
    const res = await fetch(`https://api.github.com/gists/${cfg.gistId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "luxeach-grok-bridge"
      },
      body: JSON.stringify({
        files: { "luxeach_cloud_ledger.enc.json": { content: JSON.stringify(payload, null, 2) } }
      })
    });
    return res.ok;
  } catch (_) {
    return false;
  }
}

function runEgoScript(scriptSource) {
  const proc = spawnSync("ego-browser", ["nodejs"], {
    input: scriptSource,
    encoding: "utf8",
    timeout: 45000
  });
  const combined = (proc.stdout || "") + "\n" + (proc.stderr || "");
  const marker = "__LUXEACH_BRIDGE_RESULT__";
  const idx = combined.indexOf(marker);
  if (idx === -1) {
    throw new Error("ego-browser 未返回桥接结果: " + combined.slice(-400));
  }
  const line = combined.slice(idx + marker.length).split("\n")[0].trim();
  return JSON.parse(line);
}

function openBotSnippet() {
  return `
  await page.goto('https://grok.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  for (let i = 0; i < 18; i++) {
    const ready = await page.evaluate(() => document.body && (document.body.innerText.includes('机器人') || document.body.innerText.includes('LUXEACH 外联主管')));
    if (ready) break;
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(1000);
  // Ensure 机器人 list is expanded so LUXEACH 外联主管 is visible
  const hasLux1 = await page.evaluate(() => document.body.innerText.includes('LUXEACH 外联主管'));
  if (!hasLux1) {
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const exp = btns.find(b => b.innerText && b.innerText.trim() === '展开');
      if (exp) exp.click();
    });
    await page.waitForTimeout(1200);
  }
  const hasLux2 = await page.evaluate(() => document.body.innerText.includes('LUXEACH 外联主管'));
  if (!hasLux2) {
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const botBtn = btns.find(b => b.innerText && b.innerText.trim() === '机器人');
      if (botBtn) botBtn.click();
    });
    await page.waitForTimeout(1000);
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const exp = btns.find(b => b.innerText && b.innerText.trim() === '展开');
      if (exp) exp.click();
    });
    await page.waitForTimeout(1200);
  }
  const clicked = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, a'));
    const target = btns.find(b => b.innerText && b.innerText.includes('LUXEACH 外联主管'));
    if (target) { target.click(); return true; }
    return false;
  });
  if (!clicked) {
    await page.goto(${JSON.stringify(BOT_URL)}, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }
  await page.waitForTimeout(4500);
`;
}

function buildStatusEgoScript() {
  return `
const spaceMeta = await ego.createTaskSpace('luxeach-grok-status-' + Date.now());
const task = await taskSpace(spaceMeta.id);
try {
  const page = await task.newPage();
  ${openBotSnippet()}
  // Open right detail panel
  await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const matches = btns.filter(b => b.innerText && b.innerText.includes('LUXEACH 外联主管'));
    const target = matches.length > 1 ? matches[1] : matches[0];
    if (target) target.click();
  });
  await page.waitForTimeout(2500);
  const data = await page.evaluate(() => {
    const full = document.body ? document.body.innerText : '';
    const loggedIn = full.includes('LUXEACH 外联主管');
    const routinePaused = /LUXEACH 达人会话巡检[\\s\\n]+已暂停/.test(full);
    const routineActive = /LUXEACH 达人会话巡检[\\s\\n]+(Every|每|已启用|运行中)/.test(full);
    const computerAsleep = /Bot's computer[\\s\\n]+Asleep/.test(full);
    const computerAwake = /Bot's computer[\\s\\n]+(Running|Awake|Online|运行中)/.test(full);
    let parsedStatus = null;
    const jsonMatches = full.match(/\\{[\\s\\S]*?"guardrail_version"[\\s\\S]*?\\}\\s*\\}/g);
    if (jsonMatches && jsonMatches.length) {
      try { parsedStatus = JSON.parse(jsonMatches[jsonMatches.length - 1]); } catch (_) {}
    }
    const tailLines = full.split('\\n').map(s => s.trim()).filter(Boolean).slice(-25);
    return {
      loggedIn,
      url: location.href,
      routineState: routinePaused ? 'paused' : (routineActive ? 'active' : 'unknown'),
      computerState: computerAsleep ? 'asleep' : (computerAwake ? 'running' : 'standby'),
      parsedStatus,
      tailPreview: tailLines.slice(-8).join(' | ').slice(0, 320)
    };
  });
  console.log('__LUXEACH_BRIDGE_RESULT__' + JSON.stringify(data));
} finally {
  await task.finish({ keep: [] });
}
`;
}

function buildSendEgoScript(messageText) {
  return `
const spaceMeta = await ego.createTaskSpace('luxeach-grok-send-' + Date.now());
const task = await taskSpace(spaceMeta.id);
try {
  const page = await task.newPage();
  ${openBotSnippet()}
  const msg = ${JSON.stringify(messageText)};
  const sent = await page.evaluate((text) => {
    const input = document.querySelector('[data-testid="chat-input"] [contenteditable="true"], [contenteditable="true"][role="textbox"], div[contenteditable="true"], textarea');
    if (!input) return { ok: false, reason: 'input_not_found', url: location.href };
    input.focus();
    input.click();
    if (input.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
    }
    return { ok: true, url: location.href };
  }, msg);
  if (!sent.ok) {
    console.log('__LUXEACH_BRIDGE_RESULT__' + JSON.stringify(sent));
  } else {
    await page.waitForTimeout(900);
    const clickedSend = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => {
        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).toLowerCase();
        return (label.includes('send') || label.includes('发送') || label.includes('submit')) && !b.disabled;
      });
      if (btn) { btn.click(); return true; }
      return false;
    });
    if (!clickedSend) {
      await page.keyboard.press('Enter');
    }
    await page.waitForTimeout(5000);
    const replyTail = await page.evaluate(() => document.body ? document.body.innerText.slice(-1500) : '');
    console.log('__LUXEACH_BRIDGE_RESULT__' + JSON.stringify({ ok: true, clickedSend, url: sent.url, sentAt: new Date().toISOString(), replyTail }));
  }
} finally {
  await task.finish({ keep: [] });
}
`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const action = args.action || "status";
  const ts = nowStr();
  const ledger = JSON.parse(await fs.readFile(LEDGER_PATH, "utf8"));

  if (!ledger.grokBot) {
    ledger.grokBot = {
      name: "LUXEACH 外联主管",
      fullTitle: "LUXEACH 外联主管 · 新加坡与马来西亚全渠道达人外联与客服自动回复员工",
      botUrl: BOT_URL,
      version: "v4.5（15项真人防封 + 闲时45分/热聊5分自动换挡）",
      computerState: "asleep",
      routineName: "LUXEACH 达人会话巡检",
      routineState: "paused",
      inboxesCount: 5,
      openConversationsCount: 0,
      pendingSampleRequests: 0,
      prefedCreatorsCount: 3,
      openFounderAlerts: 0,
      bossTelegramBound: true,
      recommendedIntervalMin: 45,
      lastSyncedAt: ts,
      lastReplyPreview: "",
      dispatchHistory: []
    };
  }

  if (action === "status") {
    const res = runEgoScript(buildStatusEgoScript());
    if (!res.loggedIn) {
      console.log(JSON.stringify({ ok: false, error: "grok_not_logged_in", url: res.url }));
      return;
    }
    const ps = res.parsedStatus || {};
    ledger.grokBot.computerState = res.computerState;
    ledger.grokBot.routineState = res.routineState;
    ledger.grokBot.lastSyncedAt = ts;
    ledger.grokBot.lastReplyPreview = res.tailPreview || ledger.grokBot.lastReplyPreview;
    if (ps.inboxes_count !== undefined) ledger.grokBot.inboxesCount = ps.inboxes_count;
    if (ps.open_conversations_count !== undefined) ledger.grokBot.openConversationsCount = ps.open_conversations_count;
    if (ps.pending_sample_requests !== undefined) ledger.grokBot.pendingSampleRequests = ps.pending_sample_requests;
    if (ps.prefed_creators_count !== undefined) ledger.grokBot.prefedCreatorsCount = ps.prefed_creators_count;
    if (ps.open_founder_alerts !== undefined) ledger.grokBot.openFounderAlerts = ps.open_founder_alerts;
    if (ps.boss_telegram_bound !== undefined) ledger.grokBot.bossTelegramBound = ps.boss_telegram_bound;
    if (ps.routine_gear && ps.routine_gear.recommended_routine_interval_min) {
      ledger.grokBot.recommendedIntervalMin = ps.routine_gear.recommended_routine_interval_min;
    }
    ledger.meta.updatedAt = ts;
    await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
    const cloudSynced = await pushCloud(ledger);
    console.log(JSON.stringify({ ok: true, action: "status", grokBot: ledger.grokBot, cloudSynced }));
    return;
  }

  if (action === "dispatch") {
    const msg = String(args.message || "").trim();
    if (!msg) throw new Error("--message required");
    const sendRes = runEgoScript(buildSendEgoScript(msg));
    ledger.grokBot.dispatchHistory = ledger.grokBot.dispatchHistory || [];
    ledger.grokBot.dispatchHistory.unshift({
      id: "GB-" + Date.now().toString().slice(-4),
      time: ts,
      taskId: args["task-id"] || "",
      ok: !!sendRes.ok,
      preview: msg.slice(0, 140)
    });
    ledger.grokBot.dispatchHistory = ledger.grokBot.dispatchHistory.slice(0, 30);
    ledger.grokBot.lastSyncedAt = ts;
    if (sendRes.ok) ledger.grokBot.computerState = "running";

    ledger.tasksCenter.reports.unshift({
      id: "REP-" + Date.now().toString().slice(-4),
      time: ts,
      actor: "LUXEACH 外联主管 (Grok远程云电脑)",
      tag: sendRes.ok ? "已送达远程执行" : "派单待重试",
      title: sendRes.ok ? "远程外联主管已接单，正在按 15 项防封规矩执行" : "远程外联主管派单未送达，请检查浏览器登录态",
      summary: msg.slice(0, 200),
      linkTab: "stores",
      linkText: "查看8步闭环"
    });

    ledger.meta.updatedAt = ts;
    await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
    const cloudSynced = await pushCloud(ledger);
    console.log(JSON.stringify({ ok: !!sendRes.ok, action: "dispatch", sendRes, cloudSynced }));
    return;
  }

  if (action === "toggle-routine") {
    const enable = String(args.enable) === "true";
    const instruction = enable
      ? "【来自 LUX EACH° 运营总台指令】请立刻恢复开启你的定时例行程序「LUXEACH 达人会话巡检」（闲时每 45 分钟 / 热聊每 5 分钟自动换挡，夜间静默），并运行一次 luxeach-cw status 回报最新 5 通道状态。"
      : "【来自 LUX EACH° 运营总台指令】请暂时暂停你的定时例行程序「LUXEACH 达人会话巡检」（保留规则不删除），并确认已暂停。";
    const sendRes = runEgoScript(buildSendEgoScript(instruction));
    if (sendRes.ok) {
      ledger.grokBot.routineState = enable ? "active" : "paused";
      ledger.grokBot.lastSyncedAt = ts;
      ledger.tasksCenter.reports.unshift({
        id: "REP-" + Date.now().toString().slice(-4),
        time: ts,
        actor: "LUXEACH 外联主管 (Grok远程云电脑)",
        tag: enable ? "定时巡检已恢复" : "定时巡检已暂停",
        title: enable ? "已下令恢复「LUXEACH 达人会话巡检」（45分/5分自动换挡）" : "已下令暂停「LUXEACH 达人会话巡检」（规则保留）",
        summary: "指令已送达远程外联主管；有达人回复或寄样申请将自动回流并同步 Telegram 提醒。",
        linkTab: "stores",
        linkText: "查看外联主管"
      });
      ledger.meta.updatedAt = ts;
      await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
    }
    const cloudSynced = await pushCloud(ledger);
    console.log(JSON.stringify({ ok: !!sendRes.ok, action: "toggle-routine", enable, sendRes, cloudSynced }));
    return;
  }

  throw new Error("Unknown action: " + action);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
