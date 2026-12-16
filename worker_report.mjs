#!/usr/bin/env node
/**
 * LUX EACH° 执行智能体完工自动汇报回写接口 (worker_report.mjs)
 * 供被唤醒的 Jason 助理 / 微信执行智能体 / 邮箱执行智能体 / Grok 机器人 干完活后调用：
 * 自动把执行实果、报价明细、微信截图路径写入总台「汇报中心」，并可自动推下一条待老板确认的任务单！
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
        "User-Agent": "luxeach-worker-report"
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const taskId = args["task-id"] || "";
  const state = args.state || "done"; // running | done
  const title = args.title || "执行进展更新";
  const summary = args.summary || "";
  const actor = args.actor || "Jason 助理（执行智能体）";
  const nextTaskTitle = args["next-task"] || "";

  const ledger = JSON.parse(await fs.readFile(LEDGER_PATH, "utf8"));
  const ts = nowStr();

  if (taskId) {
    const task = ledger.tasksCenter.tasks.find((t) => t.id === taskId);
    if (task) {
      task.execution = task.execution || { state: "running", steps: [] };
      task.execution.state = state;
      task.execution.steps.push(`${ts} ${actor}：${title}`);
      if (state === "done") {
        task.execution.finishedAt = ts;
      }
    }
  }

  ledger.tasksCenter.reports.unshift({
    id: "REP-" + Date.now().toString().slice(-4),
    time: ts,
    actor,
    tag: state === "done" ? "执行交账" : "执行进展",
    title,
    summary
  });

  if (nextTaskTitle) {
    ledger.tasksCenter.tasks.unshift({
      id: "TSK-" + Date.now().toString().slice(-3),
      urgency: "red",
      category: "接力待拍板",
      assignee: "Jason 助理 · 桌面微信",
      channel: "本机桌面微信",
      title: nextTaskTitle,
      whyNorthStar: "承接上一轮沟通实果，需老板拍板推进下一步",
      detail: summary,
      budgetCny: Number(args["next-budget"] || 0),
      status: "wait_confirm"
    });
  }

  ledger.meta.updatedAt = ts;
  await fs.writeFile(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
  const cloudSynced = await pushCloud(ledger);
  console.log(JSON.stringify({ ok: true, taskId, state, cloudSynced }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
