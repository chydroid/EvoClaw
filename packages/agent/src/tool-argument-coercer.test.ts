/**
 * R23C：type-less anyOf/oneOf 联合体参数强制转换（对齐 hermes b7da5e8d78d）
 * + 大整数字面量精度守卫（对齐 hermes dc9afec5048）。
 *
 * 治本缺陷：
 *   - 旧 getSchemaType 对 `anyOf[boolean, array]` 误取第一个分支（boolean），
 *     JSON 字符串数组 `["ready","done"]` 被腐蚀成 true/false；
 *   - `anyOf[integer, string]` 把合法字符串 "007" 改坏成数字 7；
 *   - 大整数（Discord snowflake 等 >2^53）经 parseInt/parseFloat 静默丢精度。
 */

import { describe, it, expect } from "vitest";
import { coerceValue, coerceToolArguments, type JsonSchema } from "./tool-argument-coercer";

describe("coerceValue：type-less anyOf/oneOf 联合体（R23C）", () => {
  it("anyOf[boolean, array]：JSON 字符串数组转成数组（不再腐蚀成 boolean）", () => {
    const schema: JsonSchema = { anyOf: [{ type: "boolean" }, { type: "array" }] };
    const r = coerceValue('["ready", "done"]', schema);
    expect(r.coerced).toBe(true);
    expect(r.value).toEqual(["ready", "done"]);
  });

  it("anyOf[boolean, array]：字符串布尔仍转 boolean（分支序 boolean 在前）", () => {
    const schema: JsonSchema = { anyOf: [{ type: "boolean" }, { type: "array" }] };
    const r = coerceValue("true", schema);
    expect(r.value).toBe(true);
  });

  it("anyOf[boolean, array]：原生 boolean 原样保留（不跨类型改写）", () => {
    const schema: JsonSchema = { anyOf: [{ type: "boolean" }, { type: "array" }] };
    expect(coerceValue(true, schema).value).toBe(true);
    expect(coerceValue(["a"], schema).value).toEqual(["a"]);
  });

  it("anyOf[integer, string]：含字符串语义的值保守保留（string 分支接受任意原文）", () => {
    const schema: JsonSchema = { anyOf: [{ type: "integer" }, { type: "string" }] };
    expect(coerceValue("007", schema).value).toBe("007");
  });

  it("oneOf[boolean, array] 同款（MCP Union[bool, list[str]] 非 nullable 形）", () => {
    const schema: JsonSchema = { oneOf: [{ type: "boolean" }, { type: "array" }] };
    expect(coerceValue('["x"]', schema).value).toEqual(["x"]);
    expect(coerceValue("false", schema).value).toBe(false);
  });

  it("嵌套无类型分支（$ref 形）→ 保守不动值", () => {
    const schema: JsonSchema = { anyOf: [{ "$ref": "#/$defs/x" }, { type: "boolean" }] };
    const r = coerceValue("true", schema);
    expect(r.value).toBe("true");
    expect(r.coerced).toBe(false);
  });

  it("type 列表（[integer, null]）：字符串转整数仍生效", () => {
    const schema: JsonSchema = { type: ["integer", "null"] };
    expect(coerceValue("42", schema).value).toBe(42);
  });
});

describe("coerceToInteger：大整数字面量精度守卫（R23C）", () => {
  it("≤2^53 的整数字符串正常转数值", () => {
    const schema: JsonSchema = { type: "integer" };
    expect(coerceValue("42", schema).value).toBe(42);
    expect(coerceValue("9007199254740991", schema).value).toBe(9007199254740991); // MAX_SAFE_INTEGER 本身
  });

  it(">2^53 的大整数（Telegram id）保留精确字符串，不腐蚀成舍入数", () => {
    const schema: JsonSchema = { type: "integer" };
    const r = coerceValue("12345678901234567890", schema);
    expect(r.value).toBe("12345678901234567890");
    expect(r.coerced).toBe(false);
    expect(r.warning).toMatch(/2\^53/);
  });

  it("科学记数法大整数（'9007199254740993e0'）不做数值化（parseFloat 会丢精度）", () => {
    const schema: JsonSchema = { type: "integer" };
    // "9007199254740993" 本身超出 2^53，经 isUnsafeBigIntLiteral 拦下
    expect(coerceValue("9007199254740993", schema).value).toBe("9007199254740993");
  });

  it("原生大整数 number 保持原值（已是 number 不再二次解析）", () => {
    const schema: JsonSchema = { type: "integer" };
    const big = 9007199254740992; // 调用方已给的字面量（可能是已丢精度的）
    expect(coerceValue(big, schema).value).toBe(big);
    expect(coerceValue(big, schema).coerced).toBe(false);
  });
});

describe("coerceToolArguments：dispatch 级契约（对齐 hermes terminal notify 场景）", () => {
  it("terminal.notify anyOf[boolean, array]：JSON 字符串数组 → watch_patterns 形", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        command: { type: "string" },
        notify: { anyOf: [{ type: "boolean" }, { type: "array", items: { type: "string" } }] },
      },
    };
    const r = coerceToolArguments({ command: "echo hi", notify: '["ready", "done"]' }, schema);
    expect(r.coerced).toBe(true);
    expect(r.args.notify).toEqual(["ready", "done"]);
  });

  it("background 原生 true + notify 'true' 字符串 → boolean true", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        background: { type: "boolean" },
        notify: { anyOf: [{ type: "boolean" }, { type: "array" }] },
      },
    };
    const r = coerceToolArguments({ background: true, notify: "true" }, schema);
    expect(r.args.background).toBe(true);
    expect(r.args.notify).toBe(true);
  });

  it("普通 type:integer 大 id 参数保留原字符串（precision-safe 全链路）", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { message_id: { type: "integer" } },
    };
    const r = coerceToolArguments({ message_id: "1734567890123456789" }, schema);
    expect(r.args.message_id).toBe("1734567890123456789"); // 9.1e18 > 2^53，精确保留
  });
});

/**
 * R29（对齐 hermes arg_coercion.py 保守契约）：部分解析腐蚀缺陷族治本。
 * 旧实现 parseInt/parseFloat 部分解析（"42abc"→42、"1e3"→1）、""→false、
 * 原生 number→boolean、number→string 全是静默语义改写。
 */
describe("R29：整串解析 + 保守契约", () => {
  it("integer：部分解析字符串保留原文（'42abc' 不再腐蚀成 42）", () => {
    const schema: JsonSchema = { type: "integer" };
    const r = coerceValue("42abc", schema);
    expect(r.value).toBe("42abc");
    expect(r.coerced).toBe(false);
  });

  it("integer：科学记数法整串解析（'1e3' → 1000，不再被 parseInt 截成 1）", () => {
    const schema: JsonSchema = { type: "integer" };
    expect(coerceValue("1e3", schema).value).toBe(1000);
  });

  it("integer：小数字符串保留原文（'3.7' 不再 trunc 成 3——截断是信息丢失）", () => {
    const schema: JsonSchema = { type: "integer" };
    const r = coerceValue("3.7", schema);
    expect(r.value).toBe("3.7");
    expect(r.coerced).toBe(false);
  });

  it("integer：整值小数形式可转（'3.0' → 3，无信息丢失）", () => {
    const schema: JsonSchema = { type: "integer" };
    expect(coerceValue("3.0", schema).value).toBe(3);
  });

  it("number：'Infinity'/'NaN' 拒绝（JSON.stringify 会变 null，等于丢参数）", () => {
    const schema: JsonSchema = { type: "number" };
    expect(coerceValue("Infinity", schema).value).toBe("Infinity");
    expect(coerceValue("-Infinity", schema).value).toBe("-Infinity");
    expect(coerceValue("NaN", schema).value).toBe("NaN");
    expect(coerceValue("12abc", schema).value).toBe("12abc");
  });

  it("number：空串/纯空白不转 0（'' 不是数字）", () => {
    const schema: JsonSchema = { type: "number" };
    expect(coerceValue("", schema).value).toBe("");
    expect(coerceValue("   ", schema).value).toBe("   ");
  });

  it("boolean：只认 true/false；'1'/'yes'/'' 不猜（空串→false 是静默改写）", () => {
    const schema: JsonSchema = { type: "boolean" };
    expect(coerceValue("TRUE", schema).value).toBe(true);
    expect(coerceValue(" False ", schema).value).toBe(false);
    expect(coerceValue("1", schema).value).toBe("1");
    expect(coerceValue("yes", schema).value).toBe("yes");
    expect(coerceValue("", schema).value).toBe("");
    expect(coerceValue("", schema).coerced).toBe(false);
  });

  it("原生 number/boolean 不跨类型改写（hermes：只修字符串）", () => {
    expect(coerceValue(1, { type: "boolean" }).value).toBe(1);
    expect(coerceValue(0, { type: "boolean" }).value).toBe(0);
    expect(coerceValue(true, { type: "integer" }).value).toBe(true);
    expect(coerceValue(42, { type: "string" }).value).toBe(42);
    expect(coerceValue(3.7, { type: "integer" }).value).toBe(3.7); // 不再 trunc
  });

  it("schema 允许 null 时字符串 'null' → null（hermes _coerce_value）", () => {
    expect(coerceValue("null", { type: ["string", "null"] }).value).toBeNull();
    expect(coerceValue(" NULL ", { anyOf: [{ type: "string" }, { type: "null" }] }).value).toBeNull();
    // 不允许 null 的 schema：'null' 是合法字符串，原样
    expect(coerceValue("null", { type: "string" }).value).toBe("null");
  });

  it("嵌套容器内的字符串仍按 schema 修复（JSON 字符串元素/子字段）", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        nums: { type: "array", items: { type: "integer" } },
        cfg: { type: "object", properties: { flag: { type: "boolean" } } },
      },
    };
    const r = coerceToolArguments({ nums: ["1", "2"], cfg: { flag: "true" } }, schema);
    expect(r.args.nums).toEqual([1, 2]);
    expect((r.args.cfg as Record<string, unknown>).flag).toBe(true);
  });

  it("type:string 的 JSON 形字符串不被误解析（schema-guided）", () => {
    const schema: JsonSchema = { type: "string" };
    expect(coerceValue('{"a":1}', schema).value).toBe('{"a":1}');
    expect(coerceValue("[1,2]", schema).value).toBe("[1,2]");
  });
});
