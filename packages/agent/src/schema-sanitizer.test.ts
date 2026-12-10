import { describe, it, expect, beforeEach } from "vitest";
import {
  sanitizeToolSchemas,
  reactiveSanitize,
  getSchemaSanitizerStats,
  resetSchemaSanitizerStats,
  unrenameToolArgs,
  resolveLocalSchemaRef,
  sanitizePropertyKey,
  type ToolSchema,
} from "./schema-sanitizer";

function makeTool(parameters: Record<string, unknown>): ToolSchema {
  return {
    type: "function",
    function: { name: "demo", description: "demo tool", parameters },
  };
}

/**
 * 主链路在 buildOpenAITools 之后调用 sanitizeToolSchemas；失败后按 provider
 * 错误文本反应式清洗。这里锁定「真的清洗 + 真的计数」两件事。
 */
describe("SchemaSanitizer", () => {
  beforeEach(() => resetSchemaSanitizerStats());

  it("openai-codex 后端剥离顶层组合器", () => {
    const tools = [makeTool({
      type: "object",
      properties: { value: { type: "string" } },
      anyOf: [{ type: "string" }, { type: "number" }],
      enum: ["a", "b"],
    })];

    const [sanitized] = sanitizeToolSchemas(tools, { backend: "openai-codex" });
    expect(sanitized.function.parameters.anyOf).toBeUndefined();
    expect(sanitized.function.parameters.enum).toBeUndefined();

    const stats = getSchemaSanitizerStats();
    expect(stats.calls).toBe(1);
    expect(stats.toolsSanitized).toBe(1);
    expect(stats.byBackend["openai-codex"]).toBe(1);
  });

  it("anthropic 后端折叠可空联合类型", () => {
    const tools = [makeTool({
      type: "object",
      properties: {
        name: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
    })];

    const [sanitized] = sanitizeToolSchemas(tools, { backend: "anthropic" });
    const properties = sanitized.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(properties.name.type).toBe("string");
    expect(properties.name.anyOf).toBeUndefined();
  });

  it("reactiveSanitize 按 grammar 错误剥离 pattern/format 并计数", () => {
    const tools = [makeTool({
      type: "object",
      properties: { id: { type: "string", pattern: "^[a-z]+$", format: "uuid" } },
    })];

    const [sanitized] = reactiveSanitize(tools, "grammar parse error near pattern");
    const properties = sanitized.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(properties.id.pattern).toBeUndefined();
    expect(properties.id.format).toBeUndefined();
    expect(getSchemaSanitizerStats().reactiveCalls).toBe(1);
    expect(getSchemaSanitizerStats().calls).toBe(1);
  });

  it("未指定后端时不做破坏性清洗", () => {
    const tools = [makeTool({
      type: "object",
      properties: { value: { type: "string" } },
      anyOf: [{ type: "string" }, { type: "number" }],
    })];

    const [sanitized] = sanitizeToolSchemas(tools);
    expect(sanitized.function.parameters.anyOf).toBeDefined();
    expect(getSchemaSanitizerStats().byBackend.generic).toBe(1);
  });
});

/**
 * R29 结构清洗（对齐 hermes _sanitize_node）：所有后端都跑的形状修复。
 * 治本缺陷族：MCP 原始 inputSchema 的 type 数组/裸字符串/坏属性键/缺
 * properties 直接 400 严格后端；旧 strip 递归腐蚀字面量 default/const/enum。
 */
describe("SchemaSanitizer R29：结构清洗", () => {
  beforeEach(() => resetSchemaSanitizerStats());

  it("type 数组归一：单非 null 类型 → type + nullable 提示", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: { name: { type: ["string", "null"] } },
    })], { backend: "openai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.name.type).toBe("string");
    expect(props.name.nullable).toBe(true);
  });

  it("type 数组归一：多非 null 类型 → anyOf 单类型分支（不丢分支）", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: { v: { type: ["number", "string", "null"] } },
    })], { backend: "openai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.v.type).toBeUndefined();
    expect(props.v.anyOf).toEqual([{ type: "number" }, { type: "string" }]);
    expect(props.v.nullable).toBe(true);
  });

  it("裸字符串 schema → {type}；object 节点补 properties/required", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: { a: "string", b: { type: "object" } },
    })], { backend: "openai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.a).toEqual({ type: "string" });
    expect(props.b.properties).toEqual({});
    expect(props.b.required).toEqual([]);
  });

  it("required 列表剪枝：引用不存在属性的名字被剔除；非列表 → []", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a", "ghost"],
    })], { backend: "openai" });
    expect(s.function.parameters.required).toEqual(["a"]);

    const [s2] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: { a: { type: "string" } },
      required: true as unknown as string[],
    })], { backend: "openai" });
    expect(s2.function.parameters.required).toEqual([]);
  });

  it("非法属性键重命名 + required 跟随 + unrenameToolArgs 逆映射", () => {
    const original = {
      type: "object",
      properties: {
        "bad key!": { type: "string" },
        "ok_key": { type: "string" },
      },
      required: ["bad key!"],
    };
    const [s] = sanitizeToolSchemas([makeTool(original)], { backend: "anthropic" });
    const props = s.function.parameters.properties as Record<string, unknown>;
    expect(props["bad_key_"]).toBeDefined();
    expect(props["bad key!"]).toBeUndefined();
    expect(s.function.parameters.required).toEqual(["bad_key_"]);

    // dispatch 期：模型按清洗后键发参 → 映射回原始 wire 键
    const back = unrenameToolArgs(original, { bad_key_: "v", ok_key: "w" }) as Record<string, unknown>;
    expect(back).toEqual({ "bad key!": "v", ok_key: "w" });
  });

  it("重命名碰撞：数字后缀确定性消歧，逆映射一致", () => {
    const original = {
      type: "object",
      properties: {
        "a b": { type: "string" },
        "a!b": { type: "string" },
        a_b: { type: "string" },
      },
    };
    const [s] = sanitizeToolSchemas([makeTool(original)], { backend: "anthropic" });
    const props = s.function.parameters.properties as Record<string, unknown>;
    const keys = Object.keys(props);
    expect(keys).toContain("a_b");
    expect(keys).toContain("a_b_2");
    expect(keys).toContain("a_b_3");
    const back = unrenameToolArgs(original, { a_b_2: "x", a_b_3: "y", a_b: "z" }) as Record<string, unknown>;
    expect(back).toEqual({ "a b": "x", "a!b": "y", a_b: "z" });
  });

  it("legacy 属性级 required:true 提升进父级 required 列表", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string", required: true },
              note: { type: "string" },
            },
          },
        },
      },
    })], { backend: "openai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    const items = props.rows.items as Record<string, unknown>;
    expect(items.required).toEqual(["text"]);
    const itemProps = items.properties as Record<string, Record<string, unknown>>;
    expect(itemProps.text.required).toBeUndefined();
  });

  it("字面量 default/const/enum 不被 strip 腐蚀（缺陷族治本）", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        cfg: {
          type: "object",
          properties: { x: { type: "string" } },
          default: { pattern: "keep-me", format: "also-keep", enum: ["a/b"] },
        },
        mode: { type: "string", const: "a/b", enum: ["a/b", "c"] },
      },
    })], { backend: "llama-cpp" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.cfg.default).toEqual({ pattern: "keep-me", format: "also-keep", enum: ["a/b"] });
    expect(props.mode.const).toBe("a/b");
    expect(props.mode.enum).toEqual(["a/b", "c"]); // llama-cpp 不剥 enum
  });

  it("名为 pattern 的属性不被 grammar 剥离误伤（schema 标记判据）", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        pattern: { type: "string", description: "regex to search" },
        id: { type: "string", pattern: "^[a-z]+$" },
      },
    })], { backend: "llama-cpp" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.pattern).toBeDefined();
    expect(props.pattern.type).toBe("string");
    expect(props.id.pattern).toBeUndefined();
  });

  it("xAI slash-enum：整个 enum 关键字删除（不是过滤值），字面量 default 保留", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        model: { type: "string", enum: ["org/model-a", "plain"], default: "org/model-a" },
      },
    })], { backend: "xai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.model.enum).toBeUndefined();
    expect(props.model.default).toBe("org/model-a");
  });
});

describe("SchemaSanitizer R29：可空折叠 N 分支 + const 联合", () => {
  beforeEach(() => resetSchemaSanitizerStats());

  it("3 分支可空联合（2 null + 1 幸存）折叠，nullable 提示 + 元数据携带", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        v: {
          anyOf: [{ type: "null" }, { type: "string", title: "T" }, { type: "null" }],
          description: "outer-desc",
        },
      },
    })], { backend: "anthropic" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.v.type).toBe("string");
    expect(props.v.anyOf).toBeUndefined();
    expect(props.v.nullable).toBe(true);
    expect(props.v.title).toBe("T");
    expect(props.v.description).toBe("outer-desc");
  });

  it("嵌套可空联合不被误判成 null 分支（精确 type==='null' 判据）", () => {
    // 旧实现 schemaAllowsNull 递归判 null：anyOf[anyOf[string,null], number]
    // 会被误判成 [null分支, number] 折叠成 number，丢掉 string 语义
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        v: { anyOf: [{ anyOf: [{ type: "string" }, { type: "null" }] }, { type: "number" }] },
      },
    })], { backend: "anthropic" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    // 外层 2 个非 null 分支 → 不折叠；内层 [string,null] 折叠成 string+nullable
    expect(Array.isArray(props.v.anyOf)).toBe(true);
    const branches = props.v.anyOf as Record<string, unknown>[];
    expect(branches[0].type).toBe("string");
    expect(branches[0].nullable).toBe(true);
  });

  it("同类型 const 联合 → enum（分支序保留）", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: {
        color: { anyOf: [{ const: "red" }, { const: "green" }, { type: "null" }] },
      },
    })], { backend: "openai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.color.type).toBe("string");
    expect(props.color.enum).toEqual(["red", "green"]);
    expect(props.color.nullable).toBe(true);
    expect(props.color.anyOf).toBeUndefined();
  });

  it("混合类型 const 联合不合并（bool 不与 integer 合并）", () => {
    const [s] = sanitizeToolSchemas([makeTool({
      type: "object",
      properties: { v: { anyOf: [{ const: true }, { const: 1 }] } },
    })], { backend: "openai" });
    const props = s.function.parameters.properties as Record<string, Record<string, unknown>>;
    expect(props.v.anyOf).toBeDefined();
    expect(props.v.enum).toBeUndefined();
  });
});

describe("SchemaSanitizer R29：$ref 解析", () => {
  it("本地 pointer ref 解析 + 兄弟关键字合并（被引用 schema 优先）", () => {
    const root = {
      $defs: { Name: { type: "string", minLength: 1 } },
      properties: { n: { $ref: "#/$defs/Name", description: "d" } },
    };
    const props = root.properties as Record<string, unknown>;
    const resolved = resolveLocalSchemaRef(props.n, root) as Record<string, unknown>;
    expect(resolved.type).toBe("string");
    expect(resolved.minLength).toBe(1);
    expect(resolved.description).toBe("d");
  });

  it("悬空/远程/循环 ref 原样返回", () => {
    const root = { $defs: { A: { $ref: "#/$defs/A" } } };
    const defs = root.$defs as Record<string, unknown>;
    expect(resolveLocalSchemaRef({ $ref: "#/$defs/missing" }, root)).toEqual({ $ref: "#/$defs/missing" });
    expect(resolveLocalSchemaRef({ $ref: "https://x/y" }, root)).toEqual({ $ref: "https://x/y" });
    expect(resolveLocalSchemaRef(defs.A, root)).toEqual({ $ref: "#/$defs/A" });
  });

  it("sanitizePropertyKey：非法字符→_，截断 64，空→param", () => {
    expect(sanitizePropertyKey("a b!c")).toBe("a_b_c");
    expect(sanitizePropertyKey("x".repeat(100))).toBe("x".repeat(64));
    expect(sanitizePropertyKey("!!!")).toBe("___");
    expect(sanitizePropertyKey("")).toBe("param");
  });
});
