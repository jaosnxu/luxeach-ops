#!/usr/bin/env node
/**
 * LUX EACH° 人机工位命令行通道（供 阿万 / OpenClaw / 外部机器人 直接写入本机与加密云端真账本）
 * 用法示例：
 *   node bot_cli.mjs status
 *   node bot_cli.mjs pull-cloud
 *   node bot_cli.mjs push-cloud
 *   node bot_cli.mjs add-creator --bot openclaw-bot --grid MY-KL --handle @kl_run_daily --followers 38500 --tags "吉隆坡晨跑" --size "L / EU42"
 */
import fs from "node:fs/promises";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_PATH = path.join(__dirname, "data", "luxeach_ops_ledger.json");
const SYNC_CFG_PATH = path.join(__dirname, "data", ".cloud_sync_local.json");
const webcrypto = globalThis.crypto;

const toB64 = (buf) => Buffer.from(buf).toString("base64");
const fromB64 = (b64) => new Uint8Array(Buffer.from(b64, "base64"));

function nowStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function getCloudCtx() {
  const cfg = JSON.parse(await fs.readFile(SYNC_CFG_PATH, "utf8"));
  const ghToken = execSync("gh auth token", { encoding: "utf8" }).trim();
  const dekKey = await webcrypto.subtle.importKey("raw", fromB64(cfg.dekB64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  return { gistId: cfg.gistId, ghToken, dekKey };
}

async function pushCloud(ledger) {
  const { gistId, ghToken, dekKey } = await getCloudCtx();
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(ledger));
  const ct = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, dekKey, plain);
  const payload = {
    schema: "luxeach-ops-cloud-v1",
    updatedAt: ledger.meta?.updatedAt || nowStr(),
    iv: toB64(iv),
    ct: toB64(ct)
  };
  const res = await fetch(`https://api.github.com/gists/${gistId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "luxeach-ops-bot-cli"
    },
    body: JSON.stringify({
      files: {
        "luxeach_cloud_ledger.enc.json": { content: JSON.stringify(payload, null, 2) }
      }
    })
  });
  if (!res.ok) throw new Error(`Cloud push failed: ${res.status}`);
  return payload.updatedAt;
}

async function pullCloud() {
  const { gistId, ghToken, dekKey } = await getCloudCtx();
  const res = await fetch(`https://api.github.com/gists/${gistId}`, {
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "luxeach-ops-bot-cli"
    }
  });
  if (!res.ok) throw new Error(`Cloud pull failed: ${res.status}`);
  const gist = await res.json();
  const rawContent = gist.files["luxeach_cloud_ledger.enc.json"].content;
  const encObj = JSON.parse(rawContent);
  const decBuf = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(encObj.iv) }, dekKey, fromB64(encObj.ct));
  const ledger = JSON.parse(new TextDecoder().decode(decBuf));
  await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
  return ledger;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const k = argv[i].slice(2);
      out[k] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    } else {
      out._.push(argv[i]);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || "status";

  if (cmd === "pull-cloud") {
    const ledger = await pullCloud();
    console.log(JSON.stringify({ ok: true, action: "pull-cloud", updatedAt: ledger.meta?.updatedAt }));
    return;
  }

  const ledger = JSON.parse(await fs.readFile(LEDGER_PATH, "utf8"));

  if (cmd === "push-cloud") {
    const ts = await pushCloud(ledger);
    console.log(JSON.stringify({ ok: true, action: "push-cloud", syncedAt: ts }));
    return;
  }

  if (cmd === "add-creator") {
    const bot = args.bot || "openclaw-bot";
    const botLabel = bot === "awan-bot" ? "阿万（总控智能体）" : bot === "openclaw-bot" ? "OpenClaw（Clawdbot）" : bot;
    const gridId = args.grid || "MY-KL";
    const handle = args.handle;
    if (!handle) throw new Error("--handle required");
    const item = {
      id: `CR-${Date.now().toString().slice(-5)}`,
      gridId,
      handle,
      followers: Number(args.followers || 15000),
      tags: args.tags || "都市运动通勤",
      size: args.size || "L / EU42",
      stage: "pool",
      trackingNo: "",
      deliveredDate: "",
      videoUrl: "",
      sparkCode: "",
      ordersBrought: 0,
      addedBy: botLabel,
      updatedAt: nowStr()
    };
    ledger.creatorHub.creators.unshift(item);
    const grid = ledger.creatorHub.cityGrids.find((g) => g.gridId === gridId);
    if (grid) grid.poolCount = (grid.poolCount || 0) + 1;
    ledger.meta.updatedAt = nowStr();
    ledger.meta.updatedBy = botLabel;
    ledger.auditLogs.unshift({
      time: nowStr(),
      actor: botLabel,
      seat: bot,
      dept: "第5部 · 达人部",
      action: `按城市网格 [${gridId}] 抓取候选达人 ${handle}（粉丝 ${item.followers}）入初筛待验池。`
    });
    await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
    await pushCloud(ledger);
    console.log(JSON.stringify({ ok: true, addedCreator: item.id, syncedCloud: true }));
    return;
  }

  // status
  console.log(JSON.stringify({
    ok: true,
    updatedAt: ledger.meta?.updatedAt,
    pendingApprovals: ledger.approvals.filter((a) => a.status === "pending").length,
    pendingContentReview: ledger.contentStudio.assets.filter((a) => a.bossDecision === 0).length,
    creatorsTotal: ledger.creatorHub.creators.length,
    workstationsCount: ledger.workstations.length
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
