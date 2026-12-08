/**
 * ToolArgumentCoercer — 工具参数类型强制转换器
 *
 * 借鉴 hermes-agent model_tools.py _coerce_value / _coerce_json：
 *
 * 核心机制：
 *   LLM 有时返回的参数类型与 schema 声明不匹配（例如 integer 字段返回 "42" 字符串）。
 *   本模块在工具调用前对参数进行类型强制转换，避免运行时类型错误。
 *
 * 支持的转换：
 *   - string → integer/number/boolean
 *   - string → JSON object/array（_coerce_json）
 *   - bare value → array（当 schema 声明 array）
 *   - null 检查（_schema_allows_null）
 *
 * 安全性：
 *   - 转换失败时保留原值（不抛异常）
 *   - 只做安全转换（不会丢失信息）
 *   - 兼容 OpenAI/Anthropic 的 JSON 字符串参数
 */

// ── 类型 ────────────────────────────────────────────────────────────────────

export type JsonSchema = Record<string, unknown>;

export interface CoerceResult {
  /** 转换后的值 */
  value: unknown;
  /** 是否进行了转换 */
  coerced: boolean;
  /** 转换原因（如果失败） */
  warning?: string;
}

// ── 工具函数 ────────────────────────────────────────────────────────────────

/**
 * 检查 schema 是否允许 null。
 * 借鉴 hermes-agent _schema_allows_null。
 */
function schemaAllowsNull(schema: JsonSchema | undefined): boolean {
  if (!schema || typeof schema !== "object") return false;

  const type = schema.type;
  if (type === "null") return true;
  if (Array.isArray(type) && type.includes("null")) return true;
  if (schema.nullable === true) return true;

  // anyOf/oneOf 包含 null
  for (const key of ["anyOf", "oneOf"]) {
    const subSchemas = schema[key];
    if (Array.isArray(subSchemas)) {
      for (const sub of subSchemas) {
        if (schemaAllowsNull(sub as JsonSchema)) return true;
      }
    }
  }

  return false;
}

/**
 * 获取 schema 的主类型。
 *
 * R23C（对齐 hermes b7da5e8d78d _union_branch_types）：无顶层 type 的
 * anyOf/oneOf 联合体此前只取**第一个**可判分支（anyOf[boolean, array] 误判成
 * boolean、JSON 字符串数组被腐蚀成 true/false；anyOf[integer, string] 把
 * "007" 这类合法字符串改坏）。改为：
 *   - 各分支均声明明确标量/容器类型时，去重成类型列表（null 分支剥除）交给
 *     转换器逐分支尝试（与 type-list 既有机制一致）；
 *   - 任一分支接受 string → 保守返回 null（字符串已是合法值，不做解释）；
 *   - 嵌套联合体 / $ref 分支 / 无类型分支 → 保守返回 null（不动值）。
 */
function getSchemaTypes(schema: JsonSchema | undefined): string[] | null {
  if (!schema || typeof schema !== "object") return null;

  const type = schema.type;
  if (typeof type === "string") {
    return type === "null" ? null : [type];
  }
  if (Array.isArray(type)) {
    const nonNull = type.filter((t) => t !== "null") as string[];
    return nonNull.length > 0 ? nonNull : ["null"];
  }

  // 无顶层 type：从 anyOf/oneOf 推导各分支类型（去重）
  for (const key of ["anyOf", "oneOf"]) {
    const subSchemas = schema[key];
    if (!Array.isArray(subSchemas)) continue;
    const branchTypes: string[] = [];
    let conservative = false;
    for (const sub of subSchemas) {
      const subSchema = sub as JsonSchema | undefined;
      const t = subSchema && typeof subSchema === "object" ? subSchema.type : undefined;
      if (typeof t === "string") {
        if (t === "string") {
          // 字符串分支接受任意原文 → 整体保守（与 hermes 一致，避免误解释）
          conservative = true;
          break;
        }
        if (t !== "null") branchTypes.push(t);
      } else if (Array.isArray(t)) {
        const nonNull = (t as unknown[]).filter((x) => x !== "null") as string[];
        if (nonNull.length === 0) continue; // 纯 null 分支
        if ((t as unknown[]).includes("string")) {
          conservative = true;
          break;
        }
        branchTypes.push(...nonNull);
      } else if (subSchema && typeof subSchema === "object" && subSchema.type === undefined) {
        // 嵌套联合体 / 无类型分支（含 $ref）→ 无法安全判定，整体保守
        conservative = true;
        break;
      }
    }
    if (!conservative && branchTypes.length > 0) {
      return [...new Set(branchTypes)];
    }
  }

  return null;
}

/**
 * 尝试解析 JSON 字符串。
 * 借鉴 hermes-agent _coerce_json。
 */
function tryParseJson(str: string): unknown | undefined {
  try {
    return JSON.parse(str);
  } catch {
    return undefined;
  }
}

// ── 核心转换函数 ────────────────────────────────────────────────────────────

/**
 * 强制转换值到 schema 声明的类型。
 * 借鉴 hermes-agent _coerce_value。
 *
 * @param value 原始值
 * @param schema 参数 schema
 * @returns 转换结果
 */
export function coerceValue(value: unknown, schema: JsonSchema | undefined): CoerceResult {
  // 无 schema，不转换
  if (!schema || typeof schema !== "object") {
    return { value, coerced: false };
  }

  // null 处理
  if (value === null) {
    if (schemaAllowsNull(schema)) {
      return { value, coerced: false };
    }
    // schema 不允许 null，尝试转换为默认值
    return { value, coerced: false, warning: "null value but schema does not allow null" };
  }

  const targetTypes = getSchemaTypes(schema);
  if (!targetTypes) {
    return { value, coerced: false };
  }

  // 已经是正确类型
  // 注意：typeof 对 array 返回 "object"，需要特殊处理
  if (targetTypes.includes("array") && Array.isArray(value)) {
    return coerceArrayItems(value, schema);
  }
  if (targetTypes.includes("object") && typeof value === "object" && value !== null && !Array.isArray(value)) {
    return coerceObjectProperties(value as Record<string, unknown>, schema);
  }
  if (targetTypes.length === 1 && targetTypes[0] !== "object" && targetTypes[0] !== "array" && typeof value === targetTypes[0]) {
    return { value, coerced: false };
  }

  // 类型转换
  if (targetTypes.length === 1) {
    switch (targetTypes[0]) {
      case "integer":
        return coerceToInteger(value);
      case "number":
        return coerceToNumber(value);
      case "boolean":
        return coerceToBoolean(value);
      case "string":
        return coerceToString(value);
      case "array":
        return coerceToArray(value, schema);
      case "object":
        return coerceToObject(value);
      default:
        return { value, coerced: false };
    }
  }

  // 多类型联合体（R23C：type-less anyOf/oneOf 去糖成类型列表）：
  // 只对**字符串**值逐分支尝试（hermes 语义：coercion 只修 string-typed args；
  // 原生值若已被某分支接受即原样保留，不做跨类型改写——原生 number 42 对
  // ["integer","string"] 保持 42，不得被 string 分支腐蚀成 "42"）。
  // 原生容器仍走既有归一（JSON 字符串元素展开）。
  if (targetTypes.length > 1) {
    if (typeof value === "string") {
      for (const t of targetTypes) {
        let result: CoerceResult;
        switch (t) {
          case "integer": result = coerceToInteger(value); break;
          case "number": result = coerceToNumber(value); break;
          case "boolean": result = coerceToBoolean(value); break;
          case "string": result = { value, coerced: false }; break; // 字符串分支接受原文，原样即成功
          case "array": result = coerceToArray(value, schema); break;
          case "object": result = coerceToObject(value); break;
          default: result = { value, coerced: false };
        }
        // 只接受「值确实变化且无 warning」的转换（值变化即转换成功——
        // coerceArrayItems 对已合规数组返回 coerced:false，不能只看该标志）；
        // 失败分支静默落到下一个。值变化时如实置 coerced（供统计/日志）。
        if (result.value !== value && !result.warning) {
          return result.coerced ? result : { ...result, coerced: true };
        }
      }
      // 全分支无有效转换：保留原字符串（值本身对某个分支合法，不制造 warning 噪声）
      return { value, coerced: false };
    }
    if (Array.isArray(value)) {
      return targetTypes.includes("array") ? coerceArrayItems(value, schema) : { value, coerced: false };
    }
    if (typeof value === "object" && value !== null) {
      return targetTypes.includes("object") ? coerceObjectProperties(value as Record<string, unknown>, schema) : { value, coerced: false };
    }
    // 原生 number/boolean：任一分支类型与之兼容即保留原值（不跨类型改写）
    if (typeof value === "number") {
      if (targetTypes.includes("number") || (targetTypes.includes("integer") && Number.isInteger(value))) {
        return { value, coerced: false };
      }
    }
    if (typeof value === "boolean" && targetTypes.includes("boolean")) {
      return { value, coerced: false };
    }
    return { value, coerced: false };
  }

  return { value, coerced: false };
}

/**
 * R23C（对齐 hermes dc9afec5048 精度族）：字符串整数字面量超出 2^53 时
 * JS number 无法精确表示（Discord snowflake / Telegram id 等）——parseInt/
 * parseFloat 会静默腐蚀成舍入值。此时保留原字符串（值在 handler 眼里仍精确），
 * 不做数值化。
 */
function isUnsafeBigIntLiteral(str: string): boolean {
  const digits = str.trim().replace(/^[+-]/, "");
  if (!/^\d+$/.test(digits)) return false;
  // MAX_SAFE_INTEGER = 9007199254740991（16 位）；位数更少必然安全，
  // 等位数字串做字典序比较即数值比较（不引入 BigInt，保持零依赖路径）
  if (digits.length < 16) return false;
  if (digits.length > 16) return true;
  return digits > "9007199254740991";
}

function coerceToInteger(value: unknown): CoerceResult {
  if (typeof value === "number") {
    if (Number.isInteger(value)) {
      return { value, coerced: false };
    }
    return { value: Math.trunc(value), coerced: true };
  }
  if (typeof value === "string") {
    // 大整数字面量（>2^53）不做数值化——number 会丢精度（保留精确字符串）
    if (isUnsafeBigIntLiteral(value)) {
      return { value, coerced: false, warning: "integer literal exceeds 2^53; kept as exact string (JS number would corrupt it)" };
    }
    const parsed = parseInt(value, 10);
    if (!isNaN(parsed)) {
      return { value: parsed, coerced: true };
    }
    // 尝试 parseFloat 后 trunc
    const floatVal = parseFloat(value);
    if (!isNaN(floatVal)) {
      return { value: Math.trunc(floatVal), coerced: true };
    }
  }
  if (typeof value === "boolean") {
    return { value: value ? 1 : 0, coerced: true };
  }
  return { value, coerced: false, warning: `cannot coerce ${typeof value} to integer` };
}

function coerceToNumber(value: unknown): CoerceResult {
  if (typeof value === "number") {
    return { value, coerced: false };
  }
  if (typeof value === "string") {
    const parsed = parseFloat(value);
    if (!isNaN(parsed)) {
      return { value: parsed, coerced: true };
    }
  }
  if (typeof value === "boolean") {
    return { value: value ? 1 : 0, coerced: true };
  }
  return { value, coerced: false, warning: `cannot coerce ${typeof value} to number` };
}

function coerceToBoolean(value: unknown): CoerceResult {
  if (typeof value === "boolean") {
    return { value, coerced: false };
  }
  if (typeof value === "string") {
    const lower = value.toLowerCase().trim();
    if (lower === "true" || lower === "1" || lower === "yes") {
      return { value: true, coerced: true };
    }
    if (lower === "false" || lower === "0" || lower === "no" || lower === "") {
      return { value: false, coerced: true };
    }
  }
  if (typeof value === "number") {
    return { value: value !== 0, coerced: true };
  }
  return { value, coerced: false, warning: `cannot coerce ${typeof value} to boolean` };
}

function coerceToString(value: unknown): CoerceResult {
  if (typeof value === "string") {
    return { value, coerced: false };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { value: String(value), coerced: true };
  }
  if (value === null) {
    return { value: "", coerced: true };
  }
  if (typeof value === "object") {
    try {
      return { value: JSON.stringify(value), coerced: true };
    } catch {
      return { value: String(value), coerced: true };
    }
  }
  return { value, coerced: false };
}

function coerceToArray(value: unknown, schema: JsonSchema): CoerceResult {
  if (Array.isArray(value)) {
    return coerceArrayItems(value, schema);
  }

  // bare value → [value]（当 schema 声明 array）
  // 借鉴 hermes-agent：数组包装
  if (value !== null && value !== undefined) {
    // 如果是 JSON 字符串，尝试解析
    if (typeof value === "string") {
      const parsed = tryParseJson(value);
      if (Array.isArray(parsed)) {
        return coerceArrayItems(parsed, schema);
      }
    }
    // 包装为单元素数组
    const itemsSchema = schema.items as JsonSchema | undefined;
    if (itemsSchema) {
      const itemResult = coerceValue(value, itemsSchema);
      return { value: [itemResult.value], coerced: true };
    }
    return { value: [value], coerced: true };
  }

  return { value, coerced: false, warning: `cannot coerce ${typeof value} to array` };
}

function coerceToObject(value: unknown): CoerceResult {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return coerceObjectProperties(value as Record<string, unknown>, { type: "object", properties: {} });
  }

  // JSON 字符串 → object
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { value: parsed, coerced: true };
    }
  }

  return { value, coerced: false, warning: `cannot coerce ${typeof value} to object` };
}

function coerceArrayItems(arr: unknown[], schema: JsonSchema): CoerceResult {
  const itemsSchema = schema.items as JsonSchema | undefined;
  if (!itemsSchema) {
    return { value: arr, coerced: false };
  }

  let anyCoerced = false;
  const result: unknown[] = [];
  for (const item of arr) {
    const itemResult = coerceValue(item, itemsSchema);
    if (itemResult.coerced) anyCoerced = true;
    result.push(itemResult.value);
  }

  return { value: result, coerced: anyCoerced };
}

function coerceObjectProperties(
  obj: Record<string, unknown>,
  schema: JsonSchema,
): CoerceResult {
  const properties = schema.properties as Record<string, JsonSchema> | undefined;
  if (!properties) {
    return { value: obj, coerced: false };
  }

  let anyCoerced = false;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key in properties) {
      const propResult = coerceValue(value, properties[key]);
      if (propResult.coerced) anyCoerced = true;
      result[key] = propResult.value;
    } else {
      result[key] = value;
    }
  }

  return { value: result, coerced: anyCoerced };
}

// ── 运行时统计（进程级）─────────────────────────────────────────────────────
// 供 /api/agent/coercer-stats 展示真实接线状态，避免 EnhancementHub 卡片
// 只显示静态占位数据。计数只增不减，重启归零。

export interface ToolArgumentCoercionStats {
  /** coerceToolArguments 调用次数 */
  calls: number;
  /** 实际发生类型转换的次数 */
  coerced: number;
  /** 转换失败/告警次数 */
  failed: number;
  byType: {
    stringToInt: number;
    stringToNumber: number;
    stringToBool: number;
    jsonToObject: number;
    bareToArray: number;
  };
}

const coercionStats: ToolArgumentCoercionStats = {
  calls: 0,
  coerced: 0,
  failed: 0,
  byType: {
    stringToInt: 0,
    stringToNumber: 0,
    stringToBool: 0,
    jsonToObject: 0,
    bareToArray: 0,
  },
};

/** 记录一次参数强制转换结果（由 LLM 调用循环在转换后调用）。 */
export function recordToolArgumentCoercion(result: {
  coerced: boolean;
  warnings: string[];
  byType?: Partial<ToolArgumentCoercionStats["byType"]>;
}): void {
  coercionStats.calls++;
  if (result.coerced) coercionStats.coerced++;
  if (result.warnings.length > 0) coercionStats.failed += result.warnings.length;
  if (result.byType) {
    for (const [k, v] of Object.entries(result.byType)) {
      if (typeof v === "number" && k in coercionStats.byType) {
        coercionStats.byType[k as keyof ToolArgumentCoercionStats["byType"]] += v;
      }
    }
  }
}

/** 读取参数强制转换统计（返回快照，调用方不能修改内部状态）。 */
export function getToolArgumentCoercionStats(): ToolArgumentCoercionStats {
  return { ...coercionStats, byType: { ...coercionStats.byType } };
}

// ── 主函数 ──────────────────────────────────────────────────────────────────

/**
 * 强制转换工具调用参数。
 *
 * @param args 原始参数（可能是字符串或对象）
 * @param schema 工具的 parameters schema
 * @returns 转换后的参数对象
 */
export function coerceToolArguments(
  args: Record<string, unknown> | string,
  schema: JsonSchema,
): { args: Record<string, unknown>; coerced: boolean; warnings: string[] } {
  let parsedArgs: Record<string, unknown>;

  // 如果 args 是字符串，先解析 JSON
  if (typeof args === "string") {
    const parsed = tryParseJson(args);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      parsedArgs = parsed as Record<string, unknown>;
    } else {
      // 无法解析，返回空对象
      return { args: {}, coerced: false, warnings: ["args string is not valid JSON object"] };
    }
  } else {
    parsedArgs = args;
  }

  const properties = schema.properties as Record<string, JsonSchema> | undefined;
  if (!properties) {
    return { args: parsedArgs, coerced: false, warnings: [] };
  }

  let anyCoerced = false;
  const warnings: string[] = [];
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(parsedArgs)) {
    if (key in properties) {
      const propResult = coerceValue(value, properties[key]);
      if (propResult.coerced) anyCoerced = true;
      if (propResult.warning) warnings.push(`${key}: ${propResult.warning}`);
      result[key] = propResult.value;
    } else {
      // schema 中未定义的参数，保留原值
      result[key] = value;
    }
  }

  // 补充默认值
  for (const [key, propSchema] of Object.entries(properties)) {
    if (!(key in result) && typeof propSchema === "object" && propSchema !== null) {
      if ("default" in propSchema) {
        result[key] = propSchema.default;
      }
    }
  }

  return { args: result, coerced: anyCoerced, warnings };
}
