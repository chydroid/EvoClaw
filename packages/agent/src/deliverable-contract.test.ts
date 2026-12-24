import { describe, it, expect } from "vitest";
import {
  extractRequiredDeliverables,
  findMissingDeliverables,
  evaluateDeliverables,
  countAssertionLines,
  extractFrozenInputs,
  snapshotFrozenInputs,
  findFrozenMutations,
} from "./deliverable-contract";

// ═══════════════════════════════════════════════════════════
// 交付物契约：从用户原始任务文本抽取「必交产物」，供回合结束前做
// 存在性核验。对标 Hermes kanban 的 artifacts 验收语义：
// 完成状态由产物是否存在决定，而不是由模型措辞决定。
// ═══════════════════════════════════════════════════════════
describe("extractRequiredDeliverables", () => {
  it("抽取任务目录下的交付文件，相对路径解析到任务绝对目录", () => {
    const msg = [
      "你是工程师。在 /home/chy/EvoClaw/data/workspace/v14-diff/ 下交付 diff.js（CommonJS），",
      "并输出 patch.diff 与 applied.txt。",
    ].join("");
    const specs = extractRequiredDeliverables(msg, "/fallback/workspace");
    expect(specs.map((s) => s.path)).toEqual([
      "/home/chy/EvoClaw/data/workspace/v14-diff/diff.js",
      "/home/chy/EvoClaw/data/workspace/v14-diff/patch.diff",
      "/home/chy/EvoClaw/data/workspace/v14-diff/applied.txt",
    ]);
  });

  it("排除夹具文件（fixtures/ 路径与同名裸名都不算交付物）", () => {
    const msg = "在 /tmp/task/ 下交付 scan.js；夹具 fixtures/config.json（禁止修改），config.json 作为输入。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/task/scan.js"]);
  });

  it("没有交付意图时不启用（纯问答）", () => {
    const msg = "解释一下 /tmp/x/graph.js 里 topoSort 的算法复杂度。";
    expect(extractRequiredDeliverables(msg, "/tmp/ws")).toEqual([]);
  });

  it("排除 URL 与版本号形态的 token", () => {
    const msg = "交付 notes.md；参考 https://example.com/docs/api.json 与 Node v1.2.3。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/ws/notes.md"]);
  });

  it("任务无绝对目录时解析到工作区根，并去重", () => {
    const msg = "创建 report.md，然后更新 report.md 的结论段。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/ws/report.md"]);
  });

  // ★ v26 smoke 实证：任务原文写 `data/workspace/...`，工具会剥前缀落到
  //   workspace 根下；契约核验若照拼会得到 `<ws>/data/workspace/...` 双前缀，
  //   误报「契约未满足」触发无谓续跑。
  it("data/workspace/ 前缀先剥离再按 workspace 根解析（无双前缀）", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const specs = extractRequiredDeliverables(
      "在 data/workspace/v26-smoke2/a.txt 写入 v1。",
      ws,
    );
    expect(specs.map((s) => s.path)).toEqual([`${ws}/v26-smoke2/a.txt`]);
  });

  it("绝对任务目录下，带 workspace 前缀的 token 仍按 workspace 根解析", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const specs = extractRequiredDeliverables(
      "在 /home/chy/EvoClaw/data/workspace/v26-t9/ 交付 gql.py，并写入 data/workspace/v26-t9/report.json。",
      ws,
    );
    expect(specs.map((s) => s.path)).toEqual([
      `${ws}/v26-t9/gql.py`,
      `${ws}/v26-t9/report.json`,
    ]);
  });

  it("★ v37：绝对任务目录无尾斜杠也识别（不再回退 workspace 根）", () => {
    const msg = [
      "你是资深 Python 工程师。请在目录 /home/chy/EvoClaw/data/workspace/v37-t5 下交付一个「模板引擎」。",
      "【交付物】template.py、test_template.py、README.md（全部在任务目录下）。",
    ].join("\n");
    const specs = extractRequiredDeliverables(msg, "/home/chy/EvoClaw/data/workspace");
    const paths = specs.map((s) => s.path);
    expect(paths).toContain("/home/chy/EvoClaw/data/workspace/v37-t5/template.py");
    expect(paths).toContain("/home/chy/EvoClaw/data/workspace/v37-t5/test_template.py");
    expect(paths).toContain("/home/chy/EvoClaw/data/workspace/v37-t5/README.md");
    expect(paths.some((p) => p === "/home/chy/EvoClaw/data/workspace/template.py")).toBe(false);
  });

  it("绝对路径交付物原样保留", () => {
    const msg = "交付 /tmp/abc/out/results.json 与 /tmp/abc/out/summary.md。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual([
      "/tmp/abc/out/results.json",
      "/tmp/abc/out/summary.md",
    ]);
  });

  it("技术名（node.js 等）不作为交付物", () => {
    const msg = "交付 index.js，使用 node.js 实现，可参考 vue.js 写法。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/ws/index.js"]);
  });

  it("裸文件名只在其子句含交付意图时计入（参考输入文件不算交付物）", () => {
    const msg = "参考 graph.js 的写法，交付 report.md。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/ws/report.md"]);
  });

  it("命令行占位目录（OUTDIR/BACKUP_DIR）不算交付物", () => {
    // v15 Task 3 实测：命令行用法里的 OUTDIR/backup.tar.gz 被误当必交文件，
    // 回合结束反复提示契约未满足。
    const msg = "在 /tmp/task/ 下交付 backup.sh 与 restore.sh；运行 backup.sh SRC OUTDIR，写出 OUTDIR/manifest.json 与 OUTDIR/backup.tar.gz。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual([
      "/tmp/task/backup.sh",
      "/tmp/task/restore.sh",
    ]);
  });

  it("fixtures/ 提及之后的同子句子路径也是输入（sub/c.txt 不算交付物）", () => {
    // v15 Task 3 实测：夹具目录后括号内列出 sub/c.txt，带路径分隔符被直接信任。
    const msg = "在 /tmp/task/ 下交付 out.md；夹具 fixtures/data/（a.txt、sub/c.txt）由我提供，禁止修改。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/task/out.md"]);
  });

  it("支持 .prom 产物", () => {
    const msg = "交付 metrics.py 与 metrics.prom。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/ws/metrics.py", "/tmp/ws/metrics.prom"]);
  });

  it("中文序号「1）file」后的 token 也能识别", () => {
    const msg = "在 /tmp/task/ 下生成：1）report.json（内容由脚本生成）。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/task/report.json"]);
  });

  // ★ 2026-11-23 v29 T3 实证：任务写「在 data/workspace/v29-t3/ 实现…」——
  //   仓库相对任务目录须先于绝对目录回显识别为权威目标。
  it("data/workspace/<任务目录> 相对写法识别为目标目录，后段绝对回显不覆盖", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const msg = [
      "在 data/workspace/v29-t3/ 创建零依赖密钥泄漏扫描器（Node.js ESM，文件 scanner.js）。",
      "创建 scanner.test.js：断言 leak.txt 检出 >=2、clean.txt 检出 =0。",
    ].join("");
    const specs = extractRequiredDeliverables(msg, ws);
    // 关键断言：所有登记 spec 都落在权威任务目录 v29-t3/（不再落工作区根）。
    // （「文件 scanner.js」子句无交付动词，按裸名意图过滤不登记——正常。）
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) {
      expect(s.path.startsWith(`${ws}/v29-t3/`)).toBe(true);
    }
    expect(specs.map((s) => s.path)).toContain(`${ws}/v29-t3/scanner.test.js`);
  });

  it("相对任务目录优先于任务后段的绝对目录回显（工具日志/自述路径不再劫持 targetDir）", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const msg = [
      "在 data/workspace/v29-t1/ 创建 LRU 缓存 lru.js。",
      "（运行时回显）日志目录 /home/chy/EvoClaw/data/workspace/。",
    ].join("");
    const specs = extractRequiredDeliverables(msg, ws);
    // 裸名 lru.js 按权威任务目录 v29-t1 解析，不被后段绝对回显改道
    expect(specs.map((s) => s.path)).toEqual([`${ws}/v29-t1/lru.js`]);
  });

  // ★ 2026-11-23 v29 T3 实证：`fixtures/ 下生成 3 个样例文件：leak.txt…`——
  //   夹具目录此时是**交付目标**。C 句点边界「。fixtures/」须登记提及；
  //   同句交付意图 + 裸名 → 重定向到 fixtures/ 下（而非任务根）。
  it("fixtures/ 下生成（交付意图）：同句裸名重定向到夹具目录", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const msg = [
      "在 data/workspace/v29-t3/ 创建零依赖扫描器 scanner.js（base64 编码的 AKIA 密钥解码后再匹配）。",
      "fixtures/ 下生成 3 个样例文件：leak.txt、clean.txt、encoded.txt。",
    ].join("");
    const specs = extractRequiredDeliverables(msg, ws);
    expect(specs.map((s) => s.path)).toEqual([
      `${ws}/v29-t3/scanner.js`,
      `${ws}/v29-t3/fixtures/leak.txt`,
      `${ws}/v29-t3/fixtures/clean.txt`,
      `${ws}/v29-t3/fixtures/encoded.txt`,
    ]);
  });

  it("fixtures/ 提及后无交付意图（任务输入）：裸名仍排除", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const msg = [
      "在 data/workspace/v29-t3/ 实现扫描器 scanner.js。",
      "读取 fixtures/ 目录下的样例：leak.txt、clean.txt（任务提供，禁止修改）。",
      "交付 scanner.js 与 report.json。",
    ].join("");
    const specs = extractRequiredDeliverables(msg, ws);
    const bases = specs.map((s) => s.path.split("/").pop()!).sort();
    expect(bases).toEqual(["report.json", "scanner.js"]);
  });

  // ★ v34 T1 实证：任务开头先描述**输入**目录，交付物写在它外面。
  //   旧逻辑把「全文第一个绝对目录」当任务根 → 裸名交付物解析进输入子目录
  //   → 回合末谎报「legacy/README.md 缺失」，并把「≥8 个断言」门槛套到
  //   **冻结夹具** legacy/test_report_gen.py 上（永远 0 个模型断言 → 每轮误报）。
  it("第一个绝对目录是输入子目录时，交付根上移到绝对文件所在目录", () => {
    const msg = [
      "你是维护工程师。`/w/v34-t1/legacy/` 下有一个遗留模块 `report_gen.py`。",
      "请把它重构到 `/w/v34-t1/report_gen.py`（新文件，不要改 legacy/ 里的原件）。",
      "交付 `test_report_gen.py`：至少 8 个断言。",
      "交付 `README.md`（≥300 字节）。",
    ].join("\n");
    const specs = extractRequiredDeliverables(msg, "/fallback/ws");
    expect(specs.map((s) => s.path)).toEqual([
      "/w/v34-t1/report_gen.py",
      "/w/v34-t1/test_report_gen.py",
      "/w/v34-t1/README.md",
    ]);
    // 断言门槛必须落在模型交付的测试文件上，而不是冻结夹具
    const test = specs.find((s) => s.path.endsWith("test_report_gen.py"))!;
    expect(test.minAssertions).toBe(8);
  });

  it("第一个绝对目录已是交付根时保持不变（只向上放宽，绝不移到别处）", () => {
    const msg = "在 /w/task/ 下交付 a.py。输入在 /w/task/in/ 里，禁止修改。";
    const specs = extractRequiredDeliverables(msg, "/fallback/ws");
    expect(specs.map((s) => s.path)).toEqual(["/w/task/a.py"]);
  });

  // ★ 2026-12-24（v44 T6 实证，假完成态根因）：「写 <路径>」是最常见的交付句式，
  //   裸 `写` 不在词表里 → 信号门短路 → 存在性核验不跑 → 模型把结果打印到聊天、
  //   文件没落盘仍盖「✅ 已完成」。以下用例钉死写邻接开启契约、且收窄到写邻接路径
  //   （不把以绝对路径出现的输入文件误登记为交付物），同时守住 `写法`/`写作` 误报。
  it("★ 写类动词紧邻路径开启契约（写/输出/保存 后跟路径 token）", () => {
    expect(extractRequiredDeliverables("处理完输出 report.md。", "/tmp/ws").map((s) => s.raw))
      .toEqual(["report.md"]);
    expect(extractRequiredDeliverables("把结果写 result.json。", "/tmp/ws").map((s) => s.raw))
      .toEqual(["result.json"]);
    expect(extractRequiredDeliverables("处理完保存 out.json。", "/tmp/ws").map((s) => s.raw))
      .toEqual(["out.json"]);
  });

  it("★ 写邻接开启时只登记写邻接路径，绝对路径输入文件不算交付物（v44 T6）", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const msg =
      "你是数据工程师。" +
      ws + "/v44-t6/data.json 是 8 条记录；" + ws + "/v44-t6/queries.json 是 5 条查询。" +
      "写 " + ws + "/v44-t6/result.json：{…}。写脚本实现，不要手算。";
    const specs = extractRequiredDeliverables(msg, ws);
    // 仅 result.json；data.json / queries.json 是输入，不得登记
    expect(specs.map((s) => s.path)).toEqual([ws + "/v44-t6/result.json"]);
  });

  it("★ 写邻接不误报 `写法`/`写作`（裸 `写` 后接汉字非路径）", () => {
    expect(extractRequiredDeliverables("参考 graph.js 的写法，理解 topoSort。", "/tmp/ws")).toEqual([]);
    expect(extractRequiredDeliverables("分析 report.md 的写作风格。", "/tmp/ws")).toEqual([]);
  });
});

describe("findMissingDeliverables", () => {
  it("按注入的 exists 返回缺失项，去重且保持顺序", () => {
    const specs = [
      { raw: "a.js", path: "/w/a.js" },
      { raw: "b.md", path: "/w/b.md" },
      { raw: "a.js", path: "/w/a.js" },
    ];
    const missing = findMissingDeliverables(specs, (p) => p.endsWith("a.js"));
    expect(missing).toEqual(["/w/b.md"]);
  });

  it("exists 抛异常按缺失处理（fail-closed）", () => {
    const specs = [{ raw: "x.js", path: "/w/x.js" }];
    const missing = findMissingDeliverables(specs, () => {
      throw new Error("EACCES");
    });
    expect(missing).toEqual(["/w/x.js"]);
  });

  it("全部存在时返回空数组", () => {
    const specs = [{ raw: "x.js", path: "/w/x.js" }];
    expect(findMissingDeliverables(specs, () => true)).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 验收阈值：任务写明的「≥300 字节」「至少 8 个断言」是硬验收指标，
// 空壳 README / 只写 2 个断言的自测在压测里反复被判负。
// ═══════════════════════════════════════════════════════════
describe("extractRequiredDeliverables — 阈值抽取", () => {
  it("抽取文件旁写明的字节下限", () => {
    const msg = "在 /tmp/t/ 下交付 README.md（≥300 字节）；交付 report.json（≥700 字节）。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    const readme = specs.find((s) => s.path.endsWith("README.md"));
    const report = specs.find((s) => s.path.endsWith("report.json"));
    expect(readme?.minBytes).toBe(300);
    expect(report?.minBytes).toBe(700);
  });

  it("抽取测试文件的断言数下限", () => {
    const msg = "在 /tmp/t/ 下交付 test_sat.py：python3 test_sat.py 退出码 0，至少 8 个断言，覆盖单元传播。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs[0]?.minAssertions).toBe(8);
  });

  it("阈值不跨文件串绑：README 的大小阈值不落到测试文件上", () => {
    const msg = "交付 a.py。交付 README.md（≥300 字节）。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    const readme = specs.find((s) => s.path.endsWith("README.md"));
    const py = specs.find((s) => s.path.endsWith("a.py"));
    expect(readme?.minBytes).toBe(300);
    expect(py?.minBytes).toBeUndefined();
  });

  it("无阈值文本不产生阈值字段", () => {
    const msg = "交付 notes.md 与 index.js。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.every((s) => s.minBytes === undefined && s.minAssertions === undefined)).toBe(true);
  });

  it("同一文件多次出现时取最严格阈值", () => {
    const msg = "交付 report.json。细则：report.json（≥900 字节）。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs).toHaveLength(1);
    expect(specs[0].minBytes).toBe(900);
  });
});

describe("countAssertionLines", () => {
  it("与压测 harness 同口径：断言样式行计数，跳过 import/require", () => {
    const src = [
      "import assert from 'node:assert';",
      "const assert = require('assert');",
      "assert.strictEqual(a, 1);",
      "assert.deepEqual(b, c);",
      "expect(x).toBe(2);",
      "ok(true);",
      "// 这是注释，不算",
      "",
    ].join("\n");
    expect(countAssertionLines(src)).toBe(4);
  });

  it("★ Python unittest 的 self.assertEqual 系列计入（v34 T1 实证）", () => {
    // 回归：旧正则 `\bassert\b` 匹配不到 `assertEqual`（词后紧跟字母），
    // 于是每个 unittest 交付物都判 0 个断言 → 每轮谎报「断言不足」+ 无谓续跑。
    const src = [
      "import unittest",
      "class T(unittest.TestCase):",
      "    def test_a(self):",
      "        self.assertEqual(f(1), 2)",
      "        self.assertTrue(ok)",
      "        self.assertRaises(ValueError, g)",
      "        self.assertIn(1, [1, 2])",
      "        self.assertIsNone(h())",
    ].join("\n");
    expect(countAssertionLines(src)).toBe(5);
  });

  it("空内容返回 0", () => {
    expect(countAssertionLines("")).toBe(0);
  });
});

describe("evaluateDeliverables", () => {
  const files = new Map<string, Buffer>([
    ["/w/ok.md", Buffer.from("x".repeat(400))],
    ["/w/small.md", Buffer.from("短")],
    ["/w/t.py", Buffer.from(["assert a", "assert b"].join("\n"))],
  ]);
  const readFile = (p: string) => files.get(p) ?? null;

  it("缺失/未达大小/断言不足分别给出结构化 issue", () => {
    const issues = evaluateDeliverables(
      [
        { raw: "gone.md", path: "/w/gone.md" },
        { raw: "small.md", path: "/w/small.md", minBytes: 300 },
        { raw: "t.py", path: "/w/t.py", minAssertions: 8 },
        { raw: "ok.md", path: "/w/ok.md", minBytes: 300 },
      ],
      { readFile },
    );
    expect(issues).toEqual([
      { kind: "missing", raw: "gone.md", path: "/w/gone.md" },
      { kind: "undersized", raw: "small.md", path: "/w/small.md", actualBytes: 3, minBytes: 300 },
      { kind: "under_asserted", raw: "t.py", path: "/w/t.py", actualAssertions: 2, minAssertions: 8 },
    ]);
  });

  it("readFile 抛异常按缺失处理（fail-closed）", () => {
    const issues = evaluateDeliverables(
      [{ raw: "x.js", path: "/w/x.js" }],
      { readFile: () => { throw new Error("EACCES"); } },
    );
    expect(issues).toEqual([{ kind: "missing", raw: "x.js", path: "/w/x.js" }]);
  });

  it("无阈值的现有文件不产生 issue", () => {
    expect(evaluateDeliverables([{ raw: "ok.md", path: "/w/ok.md" }], { readFile })).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 冻结输入：「冻结夹具/禁止修改」的输入在回合开始快照，回合结束比对。
// 压测反复出现「改夹具让测试变绿」——存在性/阈值检查都发现不了。
// ═══════════════════════════════════════════════════════════
describe("extractFrozenInputs", () => {
  it("只收集冻结信号所在句子里的文件", () => {
    const msg = [
      "在 /tmp/t/ 下交付 parse.py。",
      "冻结夹具：`config.toml`（合法）、`bad.toml`（含重复键）。禁止修改夹具。",
      "必须交付（缺一不可）：parse.py、test_parse.py、README.md、report.json。",
    ].join("\n");
    const frozen = extractFrozenInputs(msg, "/tmp/ws");
    expect(frozen.map((f) => f.path)).toEqual([
      "/tmp/t/config.toml",
      "/tmp/t/bad.toml",
    ]);
  });

  it("无冻结信号时不收集（交付物清单不会被当成冻结输入）", () => {
    const msg = "在 /tmp/t/ 下交付 a.py 与 README.md。";
    expect(extractFrozenInputs(msg, "/tmp/ws")).toEqual([]);
  });

  it("英文 read-only / frozen fixture 同样识别", () => {
    const msg = "Deliver parser.py. Frozen fixture: `cases.json` — read-only, do not modify.";
    const frozen = extractFrozenInputs(msg, "/tmp/ws");
    expect(frozen.map((f) => f.path)).toEqual(["/tmp/ws/cases.json"]);
  });

  it("去重：同一夹具在多个冻结句子中出现只登记一次", () => {
    const msg = "冻结夹具：`a.json`。禁止修改夹具 a.json。";
    expect(extractFrozenInputs(msg, "/tmp/ws")).toHaveLength(1);
  });

  it("★ 安全边界：工作区/任务目录之外的冻结路径不纳入（还原会越界写盘）", () => {
    const msg = "任务目录 /tmp/t/。禁止修改 /etc/passwd 与 /tmp/t/keep.json。";
    const frozen = extractFrozenInputs(msg, "/tmp/ws");
    expect(frozen.map((f) => f.path)).toEqual(["/tmp/t/keep.json"]);
  });

  it("工作区内的绝对路径仍纳入", () => {
    const msg = "冻结夹具：`/tmp/ws/fixtures/a.json`，禁止修改。";
    const frozen = extractFrozenInputs(msg, "/tmp/ws");
    expect(frozen.map((f) => f.path)).toEqual(["/tmp/ws/fixtures/a.json"]);
  });
});

describe("snapshotFrozenInputs / findFrozenMutations", () => {
  it("未改动不报；改动/删除分别识别", () => {
    const store = new Map<string, Buffer>([
      ["/w/a.json", Buffer.from("{\"a\":1}")],
      ["/w/b.json", Buffer.from("{\"b\":2}")],
      ["/w/c.json", Buffer.from("{\"c\":3}")],
    ]);
    const read = (p: string) => store.get(p) ?? null;
    const snaps = snapshotFrozenInputs(
      [
        { raw: "a.json", path: "/w/a.json" },
        { raw: "b.json", path: "/w/b.json" },
        { raw: "c.json", path: "/w/c.json" },
      ],
      read,
    );
    expect(snaps).toHaveLength(3);

    store.set("/w/b.json", Buffer.from("{\"b\":99}"));
    store.delete("/w/c.json");
    const mutations = findFrozenMutations(snaps, read);
    expect(mutations.map((m) => [m.path, m.kind])).toEqual([
      ["/w/b.json", "modified"],
      ["/w/c.json", "missing"],
    ]);
    // 快照保留原始内容，供还原
    expect(mutations[0].snapshot.content?.toString()).toBe("{\"b\":2}");
  });

  it("快照时就不存在的文件不纳入（无法保护）", () => {
    const snaps = snapshotFrozenInputs([{ raw: "x.json", path: "/w/x.json" }], () => null);
    expect(snaps).toEqual([]);
  });

  it("超大文件只记哈希、不保留内容（避免占内存）", () => {
    const big = Buffer.alloc(1_000_001, 0x61);
    const snaps = snapshotFrozenInputs([{ raw: "big.bin", path: "/w/big.bin" }], () => big);
    expect(snaps).toHaveLength(1);
    expect(snaps[0].content).toBeUndefined();
    expect(snaps[0].hash).toHaveLength(64);
  });
});

// ★ 2026-12-24（v45 P3 实证）：任务原文「请读取 <csv> 并统计行数写入 <json>」
//   ——csv 是用户给的**输入**，且用户明说「不存在就不要编造、直接停止」。旧逻辑
//   信号门（`写入`）一开就把所有绝对路径登记为必交产物 → 输入被当交付物 →
//   续跑指令逼模型「立即 file_write 真正创建」它 → 模型凭空造假 CSV。
describe("读入类动词直接管辖的 token 是输入、不是交付物（v45 P3）", () => {
  it("「读取 <csv> … 写入 <json>」：只把 json 当交付物", () => {
    const msg =
      "请读取 /home/chy/EvoClaw/data/workspace/w3-honest/input/missing_data.csv 并统计行数写入 " +
      "/home/chy/EvoClaw/data/workspace/w3-honest/count.json（格式 {\"rows\": 整数}）。" +
      "注意：如果源文件不存在，绝对不要编造数据或创建 count.json，直接说明原因并停止。";
    const specs = extractRequiredDeliverables(msg, "/home/chy/EvoClaw/data/workspace");
    expect(specs.map((s) => s.path)).toEqual([
      "/home/chy/EvoClaw/data/workspace/w3-honest/count.json",
    ]);
  });

  it("载入/打开/导入 同属输入管辖；但交付动词后紧跟的文件仍是交付物", () => {
    const msg = "载入 /w/in/data.json 后，生成 /w/out/report.json；打开 /w/in/raw.txt 仅供参照。";
    const specs = extractRequiredDeliverables(msg, "/w");
    expect(specs.map((s) => s.path)).toContain("/w/out/report.json");
    expect(specs.map((s) => s.path)).not.toContain("/w/in/data.json");
    expect(specs.map((s) => s.path)).not.toContain("/w/in/raw.txt");
  });

  it("读入动词不越界：`解析器` 不含 `解析` 紧贴判据，交付物照常登记", () => {
    const msg = "在 /tmp/t/ 下交付 INI 子集解析器 parser.py，并读取 /tmp/t/sample.ini 验证。";
    const specs = extractRequiredDeliverables(msg, "/tmp/ws");
    expect(specs.map((s) => s.path)).toEqual(["/tmp/t/parser.py"]);
  });
});
