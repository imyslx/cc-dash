import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUsage, parseResetTime, findClaude, Usage } from "../src/usage.mjs";

// `claude -p "/usage"` が返した文章（2026-11-30 の実物から、内訳の部分を省いたもの）
const SAMPLE = `You are currently using your subscription to power your Claude Code usage

Current session: 63% used · resets Nov 30, 4:40pm (Asia/Tokyo)
Current week (all models): 21% used · resets Dec 2, 10am (Asia/Tokyo)
Current week (Fable): 0% used · resets Dec 2, 10am (Asia/Tokyo)

What's contributing to your usage?
Approximate · sessions on this machine only · shares overlap`;

const NOW = new Date(2026, 10, 30, 14, 30).getTime(); // この端末の時刻で 11/30 14:30

test("利用枠：/usage の文章から、5時間枠と週間枠（全モデル）の使用率とリセット時刻を読む", () => {
  assert.deepEqual(parseUsage(SAMPLE, NOW), {
    fiveHour: { pct: 63, resetsAt: new Date(2026, 10, 30, 16, 40).getTime() },
    week: { pct: 21, resetsAt: new Date(2026, 11, 2, 10, 0).getTime() },
  });
});

test("利用枠：リセット時刻は年が書かれていないので、近い未来に寄せる。日付がなければ今日か明日", () => {
  const dec31 = new Date(2026, 11, 31, 23, 0).getTime();
  assert.equal(parseResetTime("Jan 2, 10am (Asia/Tokyo)", dec31), new Date(2027, 0, 2, 10, 0).getTime());
  assert.equal(parseResetTime("4:40pm", NOW), new Date(2026, 10, 30, 16, 40).getTime());
  assert.equal(parseResetTime("9am", NOW), new Date(2026, 11, 1, 9, 0).getTime());
  assert.equal(parseResetTime("12pm", NOW), new Date(2026, 11, 1, 12, 0).getTime());
  assert.equal(parseResetTime("someday", NOW), null);
});

test("利用枠：読めない文章なら null、片方だけでも読めればその分を返す", () => {
  assert.equal(parseUsage("Usage is not available for API key users", NOW), null);
  assert.deepEqual(parseUsage("Current session: 5% used", NOW), { fiveHour: { pct: 5, resetsAt: null }, week: null });
});

test("利用枠：数分おきに取り直し、取れなかったときは前の値を残す。リセットが先に来るならその直後に取り直す", async () => {
  const outputs = [SAMPLE, new Error("一時的な失敗")];
  const u = new Usage({ run: async () => { const o = outputs.shift(); if (o instanceof Error) throw o; return o; }, intervalMs: 5 * 60_000 });
  let changes = 0;
  u.on("change", () => changes++);
  try {
    await u.refresh();
    assert.equal(changes, 1);
    assert.equal(u.current.fiveHour.pct, 63);
    assert.equal(typeof u.current.checkedAt, "number");

    const before = u.current;
    await u.refresh();
    assert.equal(u.current, before);
    assert.equal(changes, 1);

    const reset = u.current.fiveHour.resetsAt;
    assert.equal(u.nextDelay(reset - 60_000), 70_000); // 1分後にリセット → その10秒後
    assert.equal(u.nextDelay(reset + 1), 5 * 60_000); // 週間枠のリセットはずっと先なので、ふだんの間隔
  } finally {
    u.stop();
  }
});

test("利用枠：claude は CC_DASH_CLAUDE → PATH → VSCode 拡張に入っている本体（新しい順）の順に探す", () => {
  const home = mkdtempSync(join(tmpdir(), "cc-dash-home-"));
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const bin = (dir) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, exe), ""), join(dir, exe));
  const ext = (v) => bin(join(home, ".vscode", "extensions", `anthropic.claude-code-${v}-x`, "resources", "native-binary"));

  assert.equal(findClaude({ PATH: "" }, home), null);
  ext("2.1.9");
  const newest = ext("2.1.10");
  assert.equal(findClaude({ PATH: "" }, home), newest);
  const onPath = bin(join(home, "bin"));
  assert.equal(findClaude({ PATH: join(home, "bin") }, home), onPath);
  assert.equal(findClaude({ PATH: join(home, "bin"), CC_DASH_CLAUDE: "/x/claude" }, home), "/x/claude");
});
