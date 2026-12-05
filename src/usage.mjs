// 一覧の上に出す利用枠（5時間枠・週間枠）の使用率とリセット時刻（ADR-0006）。
// Claude Code の `/usage` を `claude -p "/usage"` で数分おきに呼び、その文章から読み取る。
// `/usage` はモデルを呼ばずに手元で答えるので、トークンを使わない（実測：費用 0・約2秒・2026-11-30）
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, delimiter } from "node:path";
import { config } from "./config.mjs";

const DAY = 24 * 60 * 60 * 1000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "Nov 30, 4:40pm" / "Dec 2, 10am" / "4:40pm" を、この端末の時刻として読む。
// `/usage` はこの端末のタイムゾーンで書くので、そのまま読めばよい。年は書かれていないので、近い未来に寄せる
export function parseResetTime(text, now = Date.now()) {
  const m = text.match(/^(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return null;
  const h = (Number(m[3]) % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  const min = Number(m[4] || 0);
  const today = new Date(now);
  if (!m[1]) {
    const t = new Date(today.getFullYear(), today.getMonth(), today.getDate(), h, min).getTime();
    return t < now ? t + DAY : t;
  }
  const mon = MONTHS.indexOf(m[1].toLowerCase());
  if (mon < 0) return null;
  const at = (y) => new Date(y, mon, Number(m[2]), h, min).getTime();
  const t = at(today.getFullYear());
  return t < now - DAY ? at(today.getFullYear() + 1) : t; // 12月に「Jan 2」と出たら翌年
}

// `/usage` の文章から、5時間枠（Current session）と週間枠（Current week (all models)）を読む。どちらも読めなければ null
export function parseUsage(text, now = Date.now()) {
  const line = (label) => {
    const m = String(text).match(new RegExp(`^\\s*${label}:\\s*(\\d+(?:\\.\\d+)?)%\\s*used(?:[^\\n]*?resets\\s+([^\\n(]+))?`, "mi"));
    return m ? { pct: Number(m[1]), resetsAt: m[2] ? parseResetTime(m[2].trim(), now) : null } : null;
  };
  const fiveHour = line("Current session");
  const week = line("Current week \\(all models\\)");
  return fiveHour || week ? { fiveHour, week } : null;
}

const version = (name) => (name.match(/(\d+)\.(\d+)\.(\d+)/) || [0, 0, 0, 0]).slice(1).map(Number);
const newer = (a, b) => {
  const [x, y] = [version(a), version(b)];
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

// claude の本体を探す。CC_DASH_CLAUDE → PATH → VSCode 拡張に入っている本体（新しい順）→ ネイティブ版の既定の置き場所。
// VSCode 拡張だけで使っている端末では、claude が PATH に無い
export function findClaude(env = process.env, home = homedir()) {
  if (env.CC_DASH_CLAUDE) return env.CC_DASH_CLAUDE;
  const win = process.platform === "win32";
  const exe = win ? "claude.exe" : "claude";
  for (const d of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    for (const n of win ? [exe, "claude.cmd"] : [exe]) if (d && existsSync(join(d, n))) return join(d, n);
  }
  const ext = join(home, ".vscode", "extensions");
  try {
    for (const d of readdirSync(ext).filter((n) => n.startsWith("anthropic.claude-code-")).sort(newer)) {
      const p = join(ext, d, "resources", "native-binary", exe);
      if (existsSync(p)) return p;
    }
  } catch {}
  const local = join(home, ".local", "bin", exe);
  return existsSync(local) ? local : null;
}

// claude を起動する（利用枠と Haiku 分類で共用）。npm で入れた Windows の claude.cmd はシェル経由でしか起動できない
export function spawnClaude(bin, args, opts) {
  const viaShell = /\.(cmd|bat)$/i.test(bin);
  return spawn(viaShell ? `"${bin}"` : bin, viaShell ? args.map((a) => `"${a}"`) : args, { ...opts, shell: viaShell, windowsHide: true });
}

// claude -p を呼ぶときに渡す、フックを止める設定を書いておく（利用枠と Haiku 分類で共用）。
// cc-dash のフックに加えて、ユーザーが入れているほかのフックも動かさない
export function writeQuietSettings() {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(config.usageSettingsFile, JSON.stringify({ disableAllHooks: true }));
}

function runUsage(bin) {
  return new Promise((resolve, reject) => {
    // `/usage` は手元で答えるが、念のためツールと MCP を外す。フックも止め、cc-dash のイベント記録に跡を残さない。
    // 会話記録も残さないので、一覧にも出てこない
    const args = ["-p", "/usage", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--settings", config.usageSettingsFile, "--output-format", "json"];
    const p = spawnClaude(bin, args, { cwd: config.dataDir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), 30_000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`exit ${code}: ${err.slice(0, 200)}`));
      try {
        resolve(String(JSON.parse(out).result ?? ""));
      } catch {
        reject(new Error("claude の出力を JSON として読めません"));
      }
    });
  });
}

// 数分おきに取り直し、変わったら "change" を出す。取れなかったときは前の値を残す（画面に確認した時刻が出る）
export class Usage extends EventEmitter {
  constructor({ run = null, intervalMs = config.usageMs } = {}) {
    super();
    this.run = run;
    this.intervalMs = intervalMs;
    this.current = null; // { fiveHour: { pct, resetsAt } | null, week: 同, checkedAt }
    this.timer = null;
    this.warned = false;
  }

  start() {
    if (!this.run) {
      const bin = findClaude();
      if (!bin) return console.warn("[usage] claude が見つからないため、利用枠は出しません（CC_DASH_CLAUDE で場所を指定できます）");
      writeQuietSettings();
      this.run = () => runUsage(bin);
    }
    return this.refresh();
  }

  async refresh() {
    clearTimeout(this.timer);
    try {
      const parsed = parseUsage(await this.run());
      if (!parsed) throw new Error("/usage の答えから使用率を読み取れません（ログインしていない、または書き方が変わった）");
      this.current = { ...parsed, checkedAt: Date.now() };
      this.warned = false;
      this.emit("change");
    } catch (err) {
      if (!this.warned) console.warn("[usage] 取得に失敗:", err.message);
      this.warned = true;
    }
    this.timer = setTimeout(() => this.refresh(), this.nextDelay());
    this.timer.unref?.();
  }

  // ふだんは数分おき。それより先に枠がリセットされるなら、リセットの少しあとに取り直す
  nextDelay(now = Date.now()) {
    const resets = [this.current?.fiveHour?.resetsAt, this.current?.week?.resetsAt].filter((t) => t > now);
    return Math.min(this.intervalMs, ...resets.map((t) => t - now + 10_000));
  }

  stop() {
    clearTimeout(this.timer);
  }
}
