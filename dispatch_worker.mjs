#!/usr/bin/env node
/**
 * LUX EACH° 真实派单执行引擎 (dispatch_worker.mjs)
 * 当老板在总台点击「确认开干 / 派智能体执行」时：
 * 1) 按任务类型匹配执行通道（本机桌面微信 CuaDriver / 已接通 Gmail 邮箱 / 荣耀真机 / 巡检引擎）；
 * 2) 调用本机 Antigravity ConversationService/CreateConversation (model: "flash") 真正唤醒轻快档执行智能体接单；
 * 3) 把唤醒回执与实时执行日志写回本机与加密云端真账本，智能体干完后通过 worker_report.mjs 自动交账进「汇报中心」。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_PATH = path.join(__dirname, "data", "luxeach_ops_ledger.json");
const SYNC_CFG_PATH = path.join(__dirname, "data", ".cloud_sync_local.json");
const QUEUE_PATH = path.join(__dirname, "data", "dispatch_queue.json");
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
        "User-Agent": "luxeach-dispatch"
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

function buildWorkerPrompt(task) {
  const reportCmd = `node "/Users/xuyongwenmacbookpro/Downloads/TikTok东南亚防晒内衣/08_LUXEACH_全盘运营后台_ops/worker_report.mjs" --task-id "${task.id}" --state done --title "<一句话结果>" --summary "<详细报价或执行实果>"`;
  return [
    `【LUX EACH° 运营总台正式派单 · 任务 ${task.id}】`,
    `项目唯一边界：仅限 /Users/xuyongwenmacbookpro/Downloads/TikTok东南亚防晒内衣/ 及大脑 01_项目/13_TikTok东南亚防晒内衣品牌/，严禁跨项目扫盘或读无关日志。`,
    `任务标题：${task.title}`,
    `执行通道：${task.channel || "Jason 助理 · 桌面微信 / 邮箱"}`,
    `北极星目的：${task.whyNorthStar}`,
    `执行标准与红线：${task.detail}`,
    `铁律要求：`,
    `1. 对外给商标代理、工厂或服务商发询价，严禁提前透露我方内部预算上限或心理目标价，一律要求对方先裸报含税/含官费一价全包明细，再横向压价。`,
    `2. 涉及微信沟通时，先读取 /Users/xuyongwenmacbookpro/.gemini/config/skills/sourcing-1688-wechat-ops/SKILL.md，严格使用 ~/.local/bin/cua-driver 后台无感查微信并核对个人聊天标题后才发信，严禁误发群聊。`,
    `3. 严禁擅自付款或签约；拿回书面报价、检索结论或执行证据后，必须立刻运行下方命令把结果写回总台「汇报中心」：`,
    reportCmd
  ].join("\n");
}

async function wakeAntigravityWorker(task) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const projId = process.env.ANTIGRAVITY_PROJECT_ID;
  if (!addr || !csrf) {
    return { woke: false, reason: "no_local_ls_env" };
  }
  const body = {
    title: `LUX EACH 执行单 [${task.id}] ${task.category}`,
    model: "flash",
    tags: ["luxeach-ops-worker", task.id],
    prompt: [{ text: buildWorkerPrompt(task) }]
  };
  if (projId) body.projectId = projId;

  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { woke: false, reason: "http_" + res.status };
    }
    const json = await res.json();
    const convId = (json.conversation && (json.conversation.conversationId || json.conversation.id)) || "started";
    return { woke: true, convId };
  } catch (err) {
    return { woke: false, reason: err.message || "fetch_err" };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const taskId = args["task-id"];
  if (!taskId) throw new Error("--task-id required");

  const ledger = JSON.parse(await fs.readFile(LEDGER_PATH, "utf8"));
  const task = ledger.tasksCenter.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error("Task not found: " + taskId);

  const ts = nowStr();
  const chText = `${task.channel || ""} ${task.assignee || ""} ${task.title || ""}`;
  const isOverseasGrokTask = /Grok|外联主管|达人|pr@luxeach|海外|邀约|催片/.test(chText);

  let wakeRes;
  if (args["dry-run"]) {
    wakeRes = { woke: false, reason: "dry_run" };
  } else if (isOverseasGrokTask) {
    const grokMsg = [
      `【来自 LUX EACH° 运营总台正式派单 · ${task.id}】`,
      `任务：${task.title}`,
      `目标：${task.whyNorthStar || "推进新马达人 8 步闭环"}`,
      `要求：${task.detail || "按 v4.5 15项防封拟人规矩执行，严禁透露内部底价，执行后汇报最新 luxeach-cw status 与结果明细。"}`
    ].join("\n");
    const br = spawnSync("node", [path.join(__dirname, "grok_bot_bridge.mjs"), "--action", "dispatch", "--task-id", task.id, "--message", grokMsg], {
      cwd: __dirname,
      encoding: "utf8",
      timeout: 50000
    });
    let parsed = null;
    try { parsed = JSON.parse((br.stdout || "").trim().split("\n").pop()); } catch (_) {}
    wakeRes = parsed && parsed.ok
      ? { woke: true, convId: "Grok远程云电脑 · LUXEACH外联主管", engine: "grok_bot" }
      : { woke: false, reason: "grok_bridge_err", engine: "grok_bot" };
  } else {
    wakeRes = await wakeAntigravityWorker(task);
  }

  task.status = "confirmed";
  task.execution = {
    state: wakeRes.woke ? "running" : "queued",
    channel: isOverseasGrokTask ? "LUXEACH 外联主管 (Grok远程云电脑 v4.5)" : (task.channel || "Jason 助理 · 桌面微信"),
    modelTier: isOverseasGrokTask ? "Grok 远程外联云电脑" : "轻快执行档 (flash)",
    workerConvId: wakeRes.convId || "",
    startedAt: ts,
    steps: [
      `${ts} 老板点「确认开干」，总台生成真实执行工单（通道：${isOverseasGrokTask ? "LUXEACH 外联主管 (Grok远程云电脑)" : (task.channel || "Jason 助理 · 桌面微信")}）`,
      wakeRes.woke
        ? `${ts} 已真实送达执行方开干（${wakeRes.convId}），干完自动回写「汇报中心」`
        : `${ts} 工单已入本机执行队列（待主窗/助手拉起执行：${wakeRes.reason}）`
    ]
  };

  ledger.tasksCenter.reports.unshift({
    id: "REP-" + Date.now().toString().slice(-4),
    time: ts,
    actor: "总台派单引擎",
    tag: wakeRes.woke ? "智能体已上岗" : "已入执行队列",
    title: `已派单给【${task.assignee}】：${task.title}`,
    summary: wakeRes.woke
      ? `已自动唤醒轻快档执行智能体（通道：${task.channel || "桌面微信/邮箱"}），正在按不露底牌红线推进，拿到对方回复后将自动写入本汇报中心。`
      : `执行工单已登记至本地队列 (${wakeRes.reason})，待本机助手窗口接力执行。`,
    linkTab: "tasks",
    linkText: "查看执行进度"
  });

  ledger.meta.updatedAt = ts;
  await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");

  // Append to local dispatch_queue.json audit file
  let q = [];
  try { q = JSON.parse(await fs.readFile(QUEUE_PATH, "utf8")); } catch (_) {}
  q.unshift({ ts, taskId: task.id, title: task.title, channel: task.channel, wakeRes });
  await fs.writeFile(QUEUE_PATH, JSON.stringify(q.slice(0, 100), null, 2), "utf8");

  const cloudSynced = await pushCloud(ledger);
  console.log(JSON.stringify({ ok: true, taskId, wakeRes, cloudSynced }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
