/**
 * SchemaSanitizer — JSON Schema 清洗器（多后端兼容）
 *
 * 对齐 hermes tools/schema_sanitizer.py（31a161a6d2b）：
 *
 * 两层清洗：
 *   1. 结构清洗（structural pass，所有后端都跑）——修复严格后端直接 400 的
 *      schema 形状：type 数组、裸字符串 schema、object 缺 properties、
 *      required 非列表/引用不存在的属性、非法属性键（Anthropic 键模式
 *      ^[a-zA-Z0-9_.-]{1,64}$，一个坏键 400 整个请求）、legacy 属性级
 *      required:true 提升到父级 required 列表。
 *   2. 反应式清洗（按后端方言）——
 *      - llama.cpp：grammar-parse 失败时剥离 pattern/format
 *      - OpenAI Codex：剥离顶层 allOf/anyOf/oneOf/enum/not
 *      - Fireworks：剥离 $ref 旁边的 default
 *      - xAI Responses：剥离含 / 的 enum
 *      - Anthropic：折叠 anyOf/oneOf 可空联合类型（N 分支，恰好 1 个非 null 幸存）
 *
 * R29 缺陷族修复（举一反三）：
 *   - 旧 strip 函数递归进**所有**对象/数组值——literal default/const/enum
 *     数据被当 schema 清洗（default:{pattern:"..."} 的 pattern 被剥、
 *     enum 里含 "/" 的字符串值被删）。现在结构清洗与反应式清洗都只在
 *     **schema 位置**递归（hermes _SCHEMA_MAP_KEYS/_SCHEMA_CHILD_KEYS/
 *     _NON_SCHEMA_LIST_KEYS 白名单），字面量数据原样保留。
 *   - 旧可空折叠只认恰好 2 分支 + schemaAllowsNull 递归判 null（嵌套可空
 *     联合被误判成 null 分支）。现在精确判 type==="null"，N 分支只要恰好
 *     1 个非 null 幸存即折叠，nullable:true 提示保留（供 arg-coercion
 *     "null"→null），外层 title/description/default/examples 元数据携带。
 *   - 新增 collapse_const_unions：同类型纯 const 联合 → enum（Rust/TS MCP
 *     服务器常见 {"anyOf":[{"const":"red"},{"const":"green"}]}）。
 *   - 新增属性键重命名 + dispatch 期 unrenameToolArgs 逆映射（模型看到的是
 *     清洗后的键，handler 拿到的必须还是原始 wire 键）。
 */

// ── 类型 ────────────────────────────────────────────────────────────────────

export type JsonSchema = Record<string, unknown>;

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: JsonSchema;
  };
}

export type BackendType =
  | "openai"
  | "anthropic"
  | "google"
  | "openai-codex"
  | "fireworks"
  | "xai"
  | "llama-cpp"
  | "ollama"
  | "generic";

export interface SanitizeOptions {
  /** 目标后端 */
  backend?: BackendType;
  /** 是否剥离 pattern/format（llama.cpp 兼容） */
  stripPatternFormat?: boolean;
  /** 是否剥离含 / 的 enum（xAI 兼容） */
  stripSlashEnum?: boolean;
  /** 是否剥离顶层组合器（OpenAI Codex 兼容） */
  stripTopLevelCombinators?: boolean;
  /** 是否剥离 $ref 兄弟（Fireworks 兼容） */
  stripRefSiblings?: boolean;
  /** 是否折叠可空联合（Anthropic 兼容） */
  stripNullableUnions?: boolean;
}

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 顶层禁止的关键字（OpenAI Codex 不支持） */
const TOP_LEVEL_FORBIDDEN_KEYS = ["allOf", "anyOf", "oneOf", "enum", "not"];

/** $ref 旁边禁止的兄弟关键字（Fireworks 不支持） */
const REF_FORBIDDEN_SIBLINGS = new Set(["default"]);

/** Anthropic（及 Bedrock/Vertex/Azure 前置）属性键模式；一个坏键 400 整个请求 */
const PROP_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const PROP_KEY_BAD_CHARS = /[^a-zA-Z0-9_.-]/g;

const UNION_KEYS = ["anyOf", "oneOf"] as const;
/** 折叠联合时携带到幸存分支的外层元数据 */
const UNION_META_KEYS = ["title", "description", "default", "examples"] as const;

/** 裸字符串 schema 的合法类型名 */
const BARE_TYPE_NAMES = new Set(["object", "string", "number", "integer", "boolean", "array", "null"]);
/** 值不是 schema 的列表键（递归会把 required 里的 "path" 当裸 schema） */
const NON_SCHEMA_LIST_KEYS = new Set(["required", "enum", "examples", "dependentRequired"]);
/** 值是「键→schema」映射的键 */
const SCHEMA_MAP_KEYS = new Set(["properties", "$defs", "definitions", "patternProperties", "dependentSchemas"]);
/** 值是 schema（或 schema 列表）的子键 */
const SCHEMA_CHILD_KEYS = new Set([
  "items", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties",
  "contains", "propertyNames", "not", "if", "then", "else", "anyOf", "oneOf", "allOf", "prefixItems",
]);
/** 反应式剥离只在带这些标记的节点上生效（名为 pattern 的**属性**不受牵连） */
const SCHEMA_MARKERS = new Set(["type", "anyOf", "oneOf", "allOf"]);

// ── 工具函数 ────────────────────────────────────────────────────────────────

/**
 * 深拷贝 JSON Schema。
 */
function deepClone<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(deepClone) as unknown as T;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    result[key] = deepClone(value);
  }
  return result as unknown as T;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function emptyObjectSchema(): JsonSchema {
  return { type: "object", properties: {}, required: [] };
}

/** 精确 null 分支判定（hermes _is_null_branch）：只看 type==="null"，不递归。 */
function isNullBranch(item: unknown): boolean {
  return isRecord(item) && item.type === "null";
}

/**
 * 折叠联合时把外层元数据携带到替换节点（缺省才补；$ref 旁不补 default——
 * Fireworks 等严格后端拒绝）。
 */
function carryUnionMeta(outer: JsonSchema, replacement: JsonSchema, skipDefaultOnRef: boolean): void {
  for (const metaKey of UNION_META_KEYS) {
    if (metaKey in outer && !(metaKey in replacement) &&
        !(skipDefaultOnRef && metaKey === "default" && "$ref" in replacement)) {
      replacement[metaKey] = outer[metaKey];
    }
  }
}

// ── 属性键重命名（provider 键模式兼容）─────────────────────────────────────

/** 确定性地把任意属性键映射成合规键（非法字符→_，截断 64，空→param）。 */
export function sanitizePropertyKey(key: string): string {
  return key.replace(PROP_KEY_BAD_CHARS, "_").slice(0, 64) || "param";
}

/**
 * 单个 properties 字典的 {原键: 合规键} 映射（恒等项省略）。
 * 确定性（插入序 + 碰撞数字后缀），保证模型可见 schema 与 dispatch 期
 * 从原始 schema 重算的逆映射一致。
 */
function renamePropertyKeys(props: Record<string, unknown>): Record<string, string> {
  const renames: Record<string, string> = {};
  const taken = new Set(Object.keys(props).filter((k) => PROP_KEY_RE.test(k)));
  for (const key of Object.keys(props)) {
    if (PROP_KEY_RE.test(key)) continue;
    const base = sanitizePropertyKey(key);
    let candidate = base;
    let i = 2;
    while (taken.has(candidate)) {
      const suffix = `_${i}`;
      candidate = base.slice(0, 64 - suffix.length) + suffix;
      i++;
    }
    taken.add(candidate);
    renames[key] = candidate;
  }
  return renames;
}

// ── 本地 $ref 解析（dispatch 期决策用）─────────────────────────────────────

/** RFC 6901：数组下标是 "0" 或无前导零数字；"~" 只允许 ~0/~1 转义。 */
const POINTER_INDEX = /^(0|[1-9][0-9]*)$/;
const BAD_POINTER_ESCAPE = /~(?![01])/;

/**
 * 跟随文档内 $ref（hermes resolve_local_schema_ref）。远程/畸形/悬空 ref
 * 原样返回；兄弟关键字保留，冲突时以被引用 schema 为准。
 */
export function resolveLocalSchemaRef(
  schema: unknown,
  rootSchema: unknown,
  seenRefs?: Set<string>,
): unknown {
  if (!isRecord(schema) || !isRecord(rootSchema)) return schema;

  const ref = schema.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#")) return schema;
  // $ref 是 URI 引用：先百分号解码 fragment，再按 JSON Pointer 读
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return schema;
  }
  if (pointer && !pointer.startsWith("/")) return schema; // "#Address" 平名锚，非 pointer
  const seen = seenRefs ?? new Set<string>();
  if (seen.has(ref)) return schema;

  let target: unknown = rootSchema;
  for (const rawToken of pointer.split("/").slice(1)) {
    if (BAD_POINTER_ESCAPE.test(rawToken)) return schema;
    const token = rawToken.replace(/~1/g, "/").replace(/~0/g, "~");
    if (isRecord(target) && token in target) {
      target = target[token];
    } else if (Array.isArray(target) && POINTER_INDEX.test(token) && Number(token) < target.length) {
      // 路径 ref 可穿过数组，如 zod-to-json-schema 的 "#/properties/a/anyOf/0"
      target = target[Number(token)];
    } else {
      return schema;
    }
  }
  if (!isRecord(target)) return schema;

  const resolved = resolveLocalSchemaRef(target, rootSchema, new Set([...seen, ref]));
  const siblings = Object.fromEntries(Object.entries(schema).filter(([k]) => k !== "$ref"));
  if (Object.keys(siblings).length === 0 || !isRecord(resolved)) return resolved;
  const combined: Record<string, unknown> = { ...resolved };
  for (const [key, value] of Object.entries(siblings)) {
    if (!(key in combined)) combined[key] = value;
  }
  return combined;
}

/**
 * 把模型按**清洗后**键名发出的参数映射回原始 wire 键（hermes unrename_tool_args）。
 * paramsSchema 是**原始**注册 schema；递归进对象/数组 items，跟随本地 $ref
 * （清洗器也会重命名 $defs 里的键）；未知键原样通过。
 */
export function unrenameToolArgs(paramsSchema: unknown, args: unknown, rootSchema?: unknown): unknown {
  const root = rootSchema === undefined ? paramsSchema : rootSchema;
  const resolved = resolveLocalSchemaRef(paramsSchema, root);
  if (!isRecord(resolved) || !isRecord(args)) return args;
  const props = resolved.properties;
  if (!isRecord(props)) return args;

  const reverse: Record<string, string> = {};
  for (const [orig, renamed] of Object.entries(renamePropertyKeys(props))) {
    reverse[renamed] = orig;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const orig = reverse[key] ?? key;
    const sub = resolveLocalSchemaRef(props[orig], root);
    const subSchema = isRecord(sub) ? sub : {};
    if (isRecord(value)) {
      out[orig] = unrenameToolArgs(subSchema, value, root);
    } else if (Array.isArray(value) && isRecord(subSchema.items)) {
      out[orig] = value.map((item) => (isRecord(item) ? unrenameToolArgs(subSchema.items, item, root) : item));
    } else {
      out[orig] = value;
    }
  }
  return out;
}

// ── 结构清洗（所有后端都跑）─────────────────────────────────────────────────

/**
 * type 数组归一（hermes _normalize_type_array，源自 AI-SDK/opencode#31877）：
 * llama.cpp grammar 生成器与 Gemini（含 OpenAI 兼容网关转发路径）拒绝数组形。
 *   - 单个非 null 类型 → type: X（含 null 时补 nullable:true，无信息丢失）
 *   - 多个非 null 类型 → anyOf 单类型分支（每个分支都幸存，不静默丢弃）
 *   - 全 null/空 → type:"null"（或 object 兜底）
 */
function normalizeTypeArray(value: unknown[], out: JsonSchema): void {
  const hasNull = value.includes("null");
  const nonNull = value.filter((t): t is string => typeof t === "string" && t !== "null");
  if (nonNull.length === 0) {
    out.type = hasNull ? "null" : "object";
    return;
  }
  if (nonNull.length === 1) {
    out.type = nonNull[0];
  } else {
    out.anyOf = nonNull.map((t) => ({ type: t }));
  }
  if (hasNull && !("nullable" in out)) out.nullable = true;
}

/**
 * 递归结构清洗（hermes _sanitize_node）：
 *   - 裸字符串 schema → {type:<值>}（未知字符串 → 宽松 object）
 *   - object 节点补 properties:{}；required 恒为列表且只留 properties 里存在的名字
 *   - type 数组归一；属性键重命名且 required 跟随
 *   - legacy 属性级 required:true 提升进父级 required 列表
 *   - 只在 schema 位置递归；default/const/enum/examples 等字面量数据原样保留
 */
function sanitizeNode(node: unknown): unknown {
  if (typeof node === "string") {
    if (BARE_TYPE_NAMES.has(node)) {
      return node === "object" ? emptyObjectSchema() : { type: node };
    }
    return emptyObjectSchema();
  }
  if (Array.isArray(node)) {
    return node.map(sanitizeNode);
  }
  if (!isRecord(node)) return node;

  // 重命名先算好，required 在 properties 之前出现也能正确重映射
  const propsIn = isRecord(node.properties) ? node.properties : null;
  const propRenames = propsIn ? renamePropertyKeys(propsIn) : {};

  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" && Array.isArray(value)) {
      normalizeTypeArray(value, out);
    } else if (SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
      const renames = key === "properties" ? propRenames : {};
      const mapped: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        mapped[renames[k] ?? k] = sanitizeNode(v);
      }
      out[key] = mapped;
    } else if (key === "dependencies" && isRecord(value)) {
      const mapped: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        mapped[k] = isRecord(v) ? sanitizeNode(v) : deepClone(v);
      }
      out[key] = mapped;
    } else if (key === "items" || key === "additionalProperties") {
      // bool additionalProperties 合法；bool items 非标准但保留
      out[key] = typeof value === "boolean" ? value : sanitizeNode(value);
    } else if (NON_SCHEMA_LIST_KEYS.has(key)) {
      if (key === "required" && typeof value === "boolean") {
        continue; // legacy 属性级标志由父级提升
      }
      if (key === "required" && Object.keys(propRenames).length > 0 && Array.isArray(value)) {
        out[key] = value.map((r) => (typeof r === "string" ? (propRenames[r] ?? r) : r));
      } else {
        out[key] = deepClone(value);
      }
    } else if (SCHEMA_CHILD_KEYS.has(key)) {
      out[key] = sanitizeNode(value);
    } else {
      // default/const/扩展元数据是字面量数据，不是 schema
      out[key] = deepClone(value);
    }
  }

  // legacy 属性级 required:true 提升进父级 required 列表
  if (propsIn) {
    const lifted = Object.entries(propsIn)
      .filter(([, v]) => isRecord(v) && v.required === true)
      .map(([k]) => propRenames[k] ?? k);
    if (lifted.length > 0) {
      const required = Array.isArray(out.required) ? (out.required as unknown[]) : [];
      out.required = [...required, ...lifted.filter((k) => !required.includes(k))];
    }
  }

  if (out.type === "object") {
    if (!isRecord(out.properties)) out.properties = {};
    // required 恒为列表：缺失/非列表在严格 OpenAI 兼容代理上读作 null（#56123）
    const props = out.properties as Record<string, unknown>;
    const required = out.required;
    out.required = Array.isArray(required)
      ? required.filter((r): r is string => typeof r === "string" && r in props)
      : [];
  }
  return out;
}

// ── 反应式清洗函数 ──────────────────────────────────────────────────────────

/**
 * schema 位置感知的深变换：fn 作用于每个 schema 节点；字面量数据
 * （default/const/enum/examples/required 列表等）不进入。
 * 这是 R29「strip 腐蚀字面量」缺陷族的治本点——所有 strip 共用此遍历。
 */
function mapSchemaNodes(node: unknown, fn: (schema: JsonSchema) => JsonSchema): unknown {
  if (Array.isArray(node)) return node.map((item) => mapSchemaNodes(item, fn));
  if (!isRecord(node)) return node;

  const mapped: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
      const sub: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) sub[k] = mapSchemaNodes(v, fn);
      mapped[key] = sub;
    } else if (key === "dependencies" && isRecord(value)) {
      const sub: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        sub[k] = isRecord(v) || Array.isArray(v) ? mapSchemaNodes(v, fn) : v;
      }
      mapped[key] = sub;
    } else if ((key === "items" || key === "additionalProperties") && typeof value === "boolean") {
      mapped[key] = value;
    } else if (NON_SCHEMA_LIST_KEYS.has(key)) {
      mapped[key] = value; // 字面量列表，原样
    } else if (SCHEMA_CHILD_KEYS.has(key)) {
      mapped[key] = mapSchemaNodes(value, fn);
    } else {
      mapped[key] = value; // default/const/元数据：字面量
    }
  }
  return fn(mapped);
}

/**
 * 折叠 anyOf/oneOf 可空联合（hermes strip_nullable_unions）：
 * 精确 null 分支（type==="null"）被剥且**恰好 1 个**非 null 分支幸存时折叠。
 * N 分支支持（旧实现只认 2 分支）；nullable:true 提示保留（arg-coercion
 * "null"→null 依赖它）；外层元数据携带；幸存分支自身可能还是联合，继续折叠。
 */
function stripNullableUnionsImpl(schema: JsonSchema): JsonSchema {
  const collapse = (node: JsonSchema): JsonSchema => {
    for (const key of UNION_KEYS) {
      const variants = node[key];
      if (!Array.isArray(variants)) continue;
      const nonNull = variants.filter((item) => !isNullBranch(item));
      if (nonNull.length === 1 && nonNull.length !== variants.length) {
        const survivor = nonNull[0];
        const replacement: JsonSchema = isRecord(survivor) ? { ...survivor } : {};
        if (!("nullable" in replacement)) replacement.nullable = true;
        carryUnionMeta(node, replacement, true);
        return collapse(mapSchemaNodes(replacement, collapse) as JsonSchema);
      }
    }
    return node;
  };
  return mapSchemaNodes(schema, collapse) as JsonSchema;
}

/**
 * 同类型纯 const 联合 → enum（hermes collapse_const_unions，源自 block/goose）：
 * Rust/TS MCP 服务器常发 {"anyOf":[{"const":"red"},{"const":"green"}]}。
 * 仅当每个非 null 分支都是同一原始类型的纯 const（bool 不与 integer 合并）；
 * 容忍 1 个 {"type":"null"} 分支（nullable:true）；分支序保留；外层元数据携带。
 */
function collapseConstUnionsImpl(schema: JsonSchema): JsonSchema {
  const constBranchType = (branch: unknown): string | null => {
    if (!isRecord(branch) || !("const" in branch)) return null;
    const extraKeys = Object.keys(branch).filter((k) => !["const", "type", "title", "description"].includes(k));
    if (extraKeys.length > 0) return null;
    const v = branch.const;
    // typeof 精确判定（bool 不是 integer）
    const jsonType = typeof v === "boolean" ? "boolean"
      : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number")
      : typeof v === "string" ? "string"
      : null;
    if (jsonType === null) return null;
    return branch.type === undefined || branch.type === jsonType ? jsonType : null;
  };

  const collapse = (node: JsonSchema): JsonSchema => {
    for (const key of UNION_KEYS) {
      const variants = node[key];
      if (!Array.isArray(variants) || variants.length === 0) continue;
      const nullBranches = variants.filter((i) => isNullBranch(i) && !(isRecord(i) && "const" in i));
      const constBranches = variants.filter((i) => !nullBranches.includes(i));
      if (nullBranches.length > 1 || constBranches.length === 0) continue;
      const types = new Set(constBranches.map(constBranchType));
      if (types.size !== 1 || types.has(null)) continue;
      const replacement: JsonSchema = {
        type: [...types][0] as string,
        enum: constBranches.map((b) => (b as JsonSchema).const),
      };
      if (nullBranches.length > 0) replacement.nullable = true;
      carryUnionMeta(node, replacement, false);
      return replacement;
    }
    return node;
  };
  return mapSchemaNodes(schema, collapse) as JsonSchema;
}

/**
 * 剥离顶层组合器（只顶层；嵌套保留——它们通常是条件必填提示，handler 会再校验）。
 */
function stripTopLevelCombinatorsImpl(schema: JsonSchema): JsonSchema {
  if (!isRecord(schema)) return schema;
  const result = { ...schema };
  for (const key of TOP_LEVEL_FORBIDDEN_KEYS) {
    delete result[key];
  }
  return result;
}

/**
 * 剥离 $ref 旁边的禁止兄弟关键字（Fireworks）。只在 schema 位置递归。
 */
function stripRefSiblingsImpl(schema: JsonSchema): JsonSchema {
  return mapSchemaNodes(schema, (node) => {
    if (!("$ref" in node)) return node;
    const result = { ...node };
    for (const key of REF_FORBIDDEN_SIBLINGS) delete result[key];
    return result;
  }) as JsonSchema;
}

/**
 * 剥离 pattern/format（llama.cpp grammar 兼容）。
 * 只在带 schema 标记（type/anyOf/oneOf/allOf）的节点上剥——名为 pattern 的
 * **属性**（properties 里的键）不受牵连；字面量 default 里的 pattern 保留。
 */
function stripPatternAndFormatImpl(schema: JsonSchema): JsonSchema {
  return mapSchemaNodes(schema, (node) => {
    const isSchema = Object.keys(node).some((k) => SCHEMA_MARKERS.has(k));
    if (!isSchema) return node;
    const result = { ...node };
    delete result.pattern;
    delete result.format;
    return result;
  }) as JsonSchema;
}

/**
 * 剥离含 / 的 enum（xAI Responses grammar 编译兼容）。
 * hermes 语义：整个 enum 关键字删除（不是过滤值——过滤会静默改变合法值域）。
 * 只在 schema 位置生效；字面量 default/const 里的 "/" 字符串保留。
 */
function stripSlashEnumImpl(schema: JsonSchema): JsonSchema {
  return mapSchemaNodes(schema, (node) => {
    const enumVal = node.enum;
    if (Array.isArray(enumVal) && enumVal.some((v) => typeof v === "string" && v.includes("/"))) {
      const result = { ...node };
      delete result.enum;
      return result;
    }
    return node;
  }) as JsonSchema;
}

// ── 主函数 ──────────────────────────────────────────────────────────────────

// ── 统计（供 EnhancementHub 证明真实接线） ─────────────────────

export interface SchemaSanitizerStats {
  /** 调用 sanitizeToolSchemas 的次数 */
  calls: number;
  /** 累计清洗的工具 schema 数 */
  toolsSanitized: number;
  /** 各 backend 调用次数 */
  byBackend: Record<string, number>;
  /** 反应式清洗次数（provider 返回 grammar/组合器错误后触发） */
  reactiveCalls: number;
}

const sanitizerStats: SchemaSanitizerStats = {
  calls: 0,
  toolsSanitized: 0,
  byBackend: {},
  reactiveCalls: 0,
};

export function getSchemaSanitizerStats(): SchemaSanitizerStats {
  return { ...sanitizerStats, byBackend: { ...sanitizerStats.byBackend } };
}

export function resetSchemaSanitizerStats(): void {
  sanitizerStats.calls = 0;
  sanitizerStats.toolsSanitized = 0;
  sanitizerStats.byBackend = {};
  sanitizerStats.reactiveCalls = 0;
}

/**
 * 清洗单个工具 schema（hermes _sanitize_single_tool）：
 * 结构清洗恒跑（所有后端）；反应式 strip 按选项。
 */
function sanitizeSingleTool(tool: ToolSchema, options: SanitizeOptions): ToolSchema {
  const sanitized = deepClone(tool);
  const fn = sanitized.function;
  if (!isRecord(fn)) return sanitized;

  let params = fn.parameters;
  if (!isRecord(params)) {
    // 缺失/非对象 → 最小合法形状
    fn.parameters = emptyObjectSchema();
    return sanitized;
  }

  // 结构清洗（type 数组/裸字符串/properties/required/键重命名/legacy 提升）
  const node = sanitizeNode(params);
  let top: JsonSchema = isRecord(node) ? node : {};
  // const 联合 → enum 先于顶层形状收口：顶层本身是 const 联合时替换节点
  // 没有 type:"object"，收口在前会把 enum 误挂到 object 上
  top = collapseConstUnionsImpl(top);
  // 顶层收口只对「对象形」参数生效：顶层 const 联合折叠出的 enum 形
  // （无 properties）保持原样，强改 type:"object" 会造出 enum/type 矛盾
  if (top.type === "object" || isRecord(top.properties)) {
    top.type = "object";
    if (!isRecord(top.properties)) top.properties = {};
    if (!Array.isArray(top.required)) top.required = [];
  }

  if (options.stripNullableUnions) {
    top = stripNullableUnionsImpl(top);
  }
  if (options.stripTopLevelCombinators) {
    top = stripTopLevelCombinatorsImpl(top);
  }
  if (options.stripRefSiblings) {
    top = stripRefSiblingsImpl(top);
  }
  if (options.stripPatternFormat) {
    top = stripPatternAndFormatImpl(top);
  }
  if (options.stripSlashEnum) {
    top = stripSlashEnumImpl(top);
  }

  fn.parameters = top;
  return sanitized;
}

/**
 * 根据 backend 推断清洗选项。
 */
function inferOptions(backend: BackendType): Required<SanitizeOptions> {
  const base: Required<SanitizeOptions> = {
    backend,
    stripPatternFormat: false,
    stripSlashEnum: false,
    stripTopLevelCombinators: false,
    stripRefSiblings: false,
    stripNullableUnions: false,
  };

  switch (backend) {
    case "anthropic":
      // Anthropic 不支持 anyOf/oneOf
      base.stripNullableUnions = true;
      break;
    case "openai-codex":
      // OpenAI Codex 不支持顶层组合器
      base.stripTopLevelCombinators = true;
      base.stripNullableUnions = true;
      break;
    case "fireworks":
      // Fireworks 不支持 $ref 旁边有 default
      base.stripRefSiblings = true;
      base.stripNullableUnions = true;
      break;
    case "xai":
      // xAI Responses 不支持含 / 的 enum
      base.stripSlashEnum = true;
      base.stripNullableUnions = true;
      break;
    case "llama-cpp":
    case "ollama":
      // llama.cpp grammar-parse 可能失败，剥离 pattern/format
      base.stripPatternFormat = true;
      base.stripNullableUnions = true;
      break;
    case "openai":
    case "google":
    case "generic":
    default:
      // 通用后端：结构清洗仍跑（sanitizeSingleTool），不做反应式剥离
      break;
  }

  return base;
}

/**
 * 清洗工具 schema 列表。
 * 借鉴 hermes-agent sanitize_tool_schemas。
 *
 * @param tools 工具 schema 列表
 * @param options 清洗选项（可指定 backend 自动推断）
 */
export function sanitizeToolSchemas(
  tools: ToolSchema[],
  options: SanitizeOptions = {},
): ToolSchema[] {
  if (!tools || tools.length === 0) return tools;

  // 如果指定了 backend 但没有显式指定清洗选项，则自动推断
  let opts: Required<SanitizeOptions>;
  if (options.backend && !options.stripNullableUnions && !options.stripTopLevelCombinators &&
      !options.stripRefSiblings && !options.stripPatternFormat && !options.stripSlashEnum) {
    opts = inferOptions(options.backend);
  } else {
    opts = {
      backend: options.backend || "generic",
      stripPatternFormat: options.stripPatternFormat ?? false,
      stripSlashEnum: options.stripSlashEnum ?? false,
      stripTopLevelCombinators: options.stripTopLevelCombinators ?? false,
      stripRefSiblings: options.stripRefSiblings ?? false,
      stripNullableUnions: options.stripNullableUnions ?? false,
    };
  }

  const sanitized = tools.map((tool) => sanitizeSingleTool(tool, opts));
  sanitizerStats.calls++;
  sanitizerStats.toolsSanitized += sanitized.length;
  sanitizerStats.byBackend[opts.backend] = (sanitizerStats.byBackend[opts.backend] ?? 0) + 1;
  return sanitized;
}

/**
 * 反应式清洗：当 LLM 返回 grammar-parse 错误时调用。
 * 借鉴 hermes-agent strip_pattern_and_format 的反应式调用模式。
 */
export function reactiveSanitize(
  tools: ToolSchema[],
  errorText: string,
): ToolSchema[] {
  if (!tools || tools.length === 0) return tools;
  sanitizerStats.reactiveCalls++;

  // 根据错误文本判断需要哪种清洗
  const lowerError = errorText.toLowerCase();

  if (lowerError.includes("grammar") || lowerError.includes("pattern") || lowerError.includes("format")) {
    // llama.cpp grammar 错误
    return sanitizeToolSchemas(tools, { stripPatternFormat: true });
  }

  if (lowerError.includes("anyof") || lowerError.includes("oneof")) {
    // 组合器不支持
    return sanitizeToolSchemas(tools, { stripNullableUnions: true, stripTopLevelCombinators: true });
  }

  if (lowerError.includes("enum") && lowerError.includes("/")) {
    // enum 含 / 错误
    return sanitizeToolSchemas(tools, { stripSlashEnum: true });
  }

  if (lowerError.includes("$ref") && lowerError.includes("default")) {
    // $ref 兄弟冲突
    return sanitizeToolSchemas(tools, { stripRefSiblings: true });
  }

  // 默认全量清洗
  return sanitizeToolSchemas(tools, {
    stripNullableUnions: true,
    stripTopLevelCombinators: true,
    stripRefSiblings: true,
    stripPatternFormat: true,
    stripSlashEnum: true,
  });
}