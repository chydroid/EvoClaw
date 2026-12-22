/**
 * M4/M5（2026-12-21 审计）回归：
 * - M4：doughnut/radar 此前落入饼图分支被静默渲染成实心饼图。修复后
 *   doughnut 渲染环形、radar 渲染雷达图、未声明类型渲染占位提示。
 * - M5：饼图图例此前按 labels.length 迭代却取 values[i]，labels 与切片数
 *   错配时出现 "undefined" 或漏图例。修复后图例按切片数迭代。
 */
import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ReportGenerator, type ChartConfig } from "./report-generator";

function render(config: ChartConfig): string {
  const gen = new ReportGenerator(new ServiceRegistry(), new EventBus());
  const dataUri = gen.generateChartImage(config);
  const svg = dataUri.slice(dataUri.indexOf(",") + 1);
  return Buffer.from(svg, "base64").toString("utf-8");
}

const baseConfig: ChartConfig = {
  type: "pie",
  title: "测试图表",
  labels: ["甲", "乙", "丙"],
  datasets: [{ label: "数量", data: [10, 20, 30] }],
};

describe("ReportGenerator 图表渲染（M4/M5 回归）", () => {
  it("M4：doughnut 渲染为环形（切片路径含内外双弧），不再等于实心饼图", () => {
    const doughnut = render({ ...baseConfig, type: "doughnut" });
    const pie = render({ ...baseConfig, type: "pie" });

    // 环形切片路径：同一 path 内含两个 A 弧命令（外弧 + 内弧）
    const annulusPaths = doughnut.match(/<path d="[^"]*A[^"]*A[^"]*"/g) ?? [];
    expect(annulusPaths.length).toBeGreaterThan(0);
    // 实心饼图路径以「圆心起线」开头，环形不使用该路径
    expect(doughnut).not.toContain('M 300 145 L');
    // 与饼图渲染结果不同
    expect(doughnut).not.toEqual(pie);
  });

  it("M4：radar 渲染为雷达图（同心网格多边形 + 轴标签），不再渲染成饼图", () => {
    const radar = render({
      ...baseConfig,
      type: "radar",
      datasets: [{ label: "指标A", data: [10, 20, 30] }],
    });

    // 雷达图特征：polygon 网格 + 轴线
    expect(radar).toContain("<polygon");
    expect(radar).toContain("<line");
    // 三个轴标签都出现在轴端
    expect(radar).toContain("甲");
    expect(radar).toContain("乙");
    expect(radar).toContain("丙");
    // 不含饼图切片路径
    expect(radar).not.toContain('<path d="M 300 145 L');
  });

  it("M4：未声明的图表类型渲染占位提示，不再静默渲染成饼图", () => {
    const svg = render({
      ...baseConfig,
      type: "bubble" as ChartConfig["type"],
    });
    expect(svg).toContain("Unsupported chart type");
  });

  it("M5：labels 少于切片时图例按切片数生成且无 undefined", () => {
    const svg = render({
      ...baseConfig,
      labels: ["甲"],
      datasets: [{ label: "数量", data: [10, 20, 30, 40] }],
    });
    // 4 个切片 → 4 个图例条目（图例 rect 位于 x=75）
    const legendRects = svg.match(/<rect x="75" y="\d+"/g) ?? [];
    expect(legendRects.length).toBe(4);
    expect(svg).not.toContain("undefined");
  });

  it("M5：labels 多于切片时不产生多余图例条目，无 undefined", () => {
    const svg = render({
      ...baseConfig,
      labels: ["甲", "乙", "丙", "丁", "戊"],
      datasets: [{ label: "数量", data: [10, 20] }],
    });
    // 2 个切片 → 仅 2 个图例条目，多余的 labels 不产生条目
    const legendRects = svg.match(/<rect x="75" y="\d+"/g) ?? [];
    expect(legendRects.length).toBe(2);
    expect(svg).not.toContain("undefined");
  });

  it("M5：labels 与切片数一致时图例完整且带数值", () => {
    const svg = render(baseConfig);
    expect(svg).toContain("甲 (10)");
    expect(svg).toContain("乙 (20)");
    expect(svg).toContain("丙 (30)");
    expect(svg).not.toContain("undefined");
  });
});
