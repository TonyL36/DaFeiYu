import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReport, buildSummary, BiliReporter, localDate } from "../src/bili";

const SAMPLE = `# 刷B站 · 2026-11-28 —— 这一轮没写出报告
> placeholder

---

# 刷B站 · 2026-11-28 · 19:04 轮（追加）

### BV1ec1MzCEFt
- 标题：Agent干了十几步一句话不说？我写了个插件治它！
- UP：爱吃正手大角 ｜ 链接：https://www.bilibili.com/video/BV1ec1MzCEFt ｜ 播放：9
- **档位**：值得看

### BV1B91TzEEVW
- 标题：【DSH插件】崩溃守护——崩溃自动重启恢复任务
- UP：寰宇星城 ｜ 链接：https://www.bilibili.com/video/BV1B91TzEEVW
- **档位**：可以看

### BV1ec1MzCEFt
- 标题：重复条目应被去重
`;

/** 2026-11-30 起的报告写法：没有前导 `-`，正文首行即标题，理由写「为什么值得」+「一句话」。 */
const SAMPLE_PLAIN = `# 刷B站 · 2026-11-30

### BV1gA1SzWE9u

泽连斯基拒绝割地：不送普京礼物、不让弱国为战争结束买单。
UP：探马-再探再报
链接：https://www.bilibili.com/video/BV1gA1SzWE9u
播放：14924（4:44）
**档位**：值得看
为什么值得：泽连斯基的原话、特朗普的回应、西班牙大选结果放在一条里。
一句话：把「计票中」和「美方统计」两处打上星号。
`;

describe("parseReport", () => {
  it("提取视频条目并去重", () => {
    const picks = parseReport(SAMPLE);
    expect(picks).toHaveLength(2);
    expect(picks[0].bv).toBe("BV1ec1MzCEFt");
    expect(picks[0].title).toContain("Agent干了十几步");
    expect(picks[0].url).toBe("https://www.bilibili.com/video/BV1ec1MzCEFt");
    expect(picks[0].tier).toBe("值得看");
    expect(picks[1].tier).toBe("可以看");
  });

  it("无前导横线的报告也能取到标题 / 档位 / UP / 理由", () => {
    const picks = parseReport(SAMPLE_PLAIN);
    expect(picks).toHaveLength(1);
    expect(picks[0].title).toContain("泽连斯基拒绝割地");
    expect(picks[0].tier).toBe("值得看");
    expect(picks[0].up).toBe("探马-再探再报");
    expect(picks[0].why).toContain("泽连斯基的原话");
    expect(picks[0].take).toContain("计票中");
    expect(picks[0].url).toBe("https://www.bilibili.com/video/BV1gA1SzWE9u");
  });

  it("空报告返回空数组", () => {
    expect(parseReport("# 什么都没写\n")).toEqual([]);
  });
});

describe("buildSummary", () => {
  it("无条目时给平静文案", () => {
    expect(buildSummary("2026-11-28", [])).toContain("海面挺平静");
  });

  it("有条目时包含计数与链接", () => {
    const txt = buildSummary("2026-11-28", parseReport(SAMPLE));
    expect(txt).toContain("挑了 2 条");
    expect(txt).toContain("https://www.bilibili.com/video/BV1B91TzEEVW");
  });

  it("像私信一样说清「为什么推给你」，且不剩 BV 号占位标题", () => {
    const txt = buildSummary("2026-11-30", parseReport(SAMPLE_PLAIN));
    expect(txt).toContain("为什么推给你");
    expect(txt).toContain("泽连斯基拒绝割地");
    expect(txt).toContain("https://www.bilibili.com/video/BV1gA1SzWE9u");
    expect(txt).not.toMatch(/^\d+\. BV[0-9A-Za-z]+$/m);
  });
});

describe("BiliReporter", () => {
  let dir: string;
  const fixedNow = () => new Date("2026-11-28T12:00:00+08:00");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bili-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeReporter(sent: Array<[number, string]>, online = true, targets = [2281612947]) {
    return new BiliReporter({
      reportDir: dir,
      pushUserIds: targets,
      statePath: join(dir, ".state.json"),
      now: fixedNow,
      send: (uid, text) => {
        if (!online) return false;
        sent.push([uid, text]);
        return true;
      },
    });
  }

  it("首次推向全部条目一次，且不重复推送", () => {
    writeFileSync(join(dir, `${localDate(fixedNow())}.md`), SAMPLE, "utf-8");
    const sent: Array<[number, string]> = [];
    const r = makeReporter(sent);
    r.check();
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe(2281612947);
    expect(sent[0][1]).toContain("新增 2 条");
    r.check(); // 未变化，不该再推
    expect(sent).toHaveLength(1);
  });

  it("报告被追加改写但条目没变 → 不重推；出现新条目 → 只推新增", () => {
    const report = join(dir, `${localDate(fixedNow())}.md`);
    const sent: Array<[number, string]> = [];
    const r = makeReporter(sent);

    writeFileSync(report, SAMPLE, "utf-8");
    r.check();
    expect(sent).toHaveLength(1);

    // 追加「评论复核」段落：整份文件变了，但视频条目没变 ⇒ 不该重推
    writeFileSync(report, `${SAMPLE}\n## 评论复核\n- 已复核，没新东西\n`, "utf-8");
    r.check();
    expect(sent).toHaveLength(1);

    // 追加一条新视频 ⇒ 只推这一条，旧条目不重复
    writeFileSync(
      report,
      `${SAMPLE}\n### BV1NEW000001\n\n新来的视频\n**档位**：可以看\n为什么值得：刚冒出来。\n一句话：看看。\n`,
      "utf-8",
    );
    r.check();
    expect(sent).toHaveLength(2);
    expect(sent[1][1]).toContain("新增 1 条");
    expect(sent[1][1]).toContain("BV1NEW000001");
    expect(sent[1][1]).not.toContain("BV1ec1MzCEFt"); // 旧条目不再重推
  });

  it("离线时不推进状态，下次可重试", () => {
    writeFileSync(join(dir, `${localDate(fixedNow())}.md`), SAMPLE, "utf-8");
    const sent: Array<[number, string]> = [];
    const offline = new BiliReporter({
      reportDir: dir,
      pushUserIds: [1],
      statePath: join(dir, ".state2.json"),
      now: fixedNow,
      send: () => false,
    });
    offline.check();
    expect(sent).toHaveLength(0);
    // 同一实例恢复在线后应能补推
    const online = makeReporter(sent);
    online.check();
    expect(sent).toHaveLength(1);
  });

  it("多收件人：逐个推送，已送达的不重复收", () => {
    writeFileSync(join(dir, `${localDate(fixedNow())}.md`), SAMPLE, "utf-8");
    const sent: Array<[number, string]> = [];
    const r = makeReporter(sent, true, [10001, 10002, 10001]); // 重复项会去重
    r.check();
    expect(sent.map(([uid]) => uid)).toEqual([10001, 10002]);
    r.check();
    expect(sent).toHaveLength(2); // 未变化 → 不再推
  });

  it("多收件人：只有一个离线 → 只补它，另一个不重复收", () => {
    writeFileSync(join(dir, `${localDate(fixedNow())}.md`), SAMPLE, "utf-8");
    const sent: Array<[number, string]> = [];
    let onlineUids = new Set([10001]); // 10002 离线
    const r = new BiliReporter({
      reportDir: dir,
      pushUserIds: [10001, 10002],
      statePath: join(dir, ".state-multi.json"),
      now: fixedNow,
      send: (uid, text) => {
        if (!onlineUids.has(uid)) return false;
        sent.push([uid, text]);
        return true;
      },
    });
    r.check();
    expect(sent.map(([uid]) => uid)).toEqual([10001]); // 10002 没收到
    onlineUids = new Set([10001, 10002]); // 10002 上线
    r.check();
    expect(sent.map(([uid]) => uid)).toEqual([10001, 10002]); // 只补 10002
    r.check();
    expect(sent).toHaveLength(2); // 已全部送达，不再推
  });

  it("没有收件人时不推送", () => {
    writeFileSync(join(dir, `${localDate(fixedNow())}.md`), SAMPLE, "utf-8");
    const sent: Array<[number, string]> = [];
    makeReporter(sent, true, []).check();
    expect(sent).toHaveLength(0);
  });

  it("占位报告（无条目）不推送", () => {
    writeFileSync(join(dir, `${localDate(fixedNow())}.md`), "# 没写出报告\n", "utf-8");
    const sent: Array<[number, string]> = [];
    makeReporter(sent).check();
    expect(sent).toHaveLength(0);
  });
});
