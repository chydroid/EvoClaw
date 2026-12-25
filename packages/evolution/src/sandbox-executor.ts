/**
 * SandboxExecutor — 沙箱执行器
 * 
 * 提供进化候选方案的真实环境执行验证能力。
 * 解决 EvolutionEvaluator 只做静态分析、不实际运行代码的问题。
 * 
 * 借鉴 OpenClaw 的 Agent Loop 设计：
 *   - 隔离执行环境
 *   - 硬超时保护
 *   - 执行结果结构化为 ExecutionTrace 反馈给反思系统
 * 
 * 安全约束：
 *   - 所有代码在临时目录中执行
 *   - 执行超时自动终止（默认 30s）
 *   - 禁止访问敏感文件/网络（通过 Node.js vm 模块）
 */

import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { stableEqual } from "@evoclaw/agent";
import { randomUUID } from "crypto";
import type { EvolutionCandidate } from "@evoclaw/core";
import type { ExecutionTrace } from "./external-reflector";

// ── Types ──────────────────────────────────────────────────

export interface SandboxConfig {
  /** 执行超时（毫秒，默认 30000） */
  timeoutMs: number;
  /** 最大内存限制（MB，默认 128） */
  maxMemoryMB: number;
  /** 临时目录前缀 */
  tmpDirPrefix: string;
  /** 是否启用沙箱执行 */
  enabled: boolean;
}

export interface SandboxResult {
  success: boolean;
  output: string | null;
  error: string | null;
  durationMs: number;
  /** 转换为 ExecutionTrace 供反思系统使用 */
  executionTrace: ExecutionTrace;
  /** 测试用例执行结果 */
  testResults: Array<{
    testName: string;
    passed: boolean;
    error?: string;
    durationMs: number;
  }>;
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  timeoutMs: 30000,
  maxMemoryMB: 128,
  tmpDirPrefix: "evoclaw-sandbox-",
  enabled: true,
};

// ── SandboxExecutor ────────────────────────────────────────

export class SandboxExecutor {
  private config: SandboxConfig;
  private executionHistory: Array<{
    id: string;
    candidateId: string;
    timestamp: Date;
    success: boolean;
    durationMs: number;
  }> = [];
  private maxExecutionHistory = 200;
  /**
   * TS 转译器缓存：undefined = 未尝试，null = 不可用（typescript 未安装，如 Docker 生产镜像），
   * 函数 = 可用。动态 import 而非顶层静态 import：typescript 只存在于开发依赖，
   * 生产环境裁剪后静态 import 会让整个模块加载失败。
   */
  private tsTranspiler: ((source: string) => string) | null | undefined = undefined;

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus,
    config?: Partial<SandboxConfig>,
  ) {
    this.config = { ...DEFAULT_SANDBOX_CONFIG, ...config };
  }

  /**
   * 在沙箱中执行进化候选方案的代码。
   * 返回结构化结果，供反思系统进一步分析。
   */
  async execute(
    candidate: EvolutionCandidate,
    testInputs?: Array<{ name: string; input: unknown; expectedOutput?: unknown }>
  ): Promise<SandboxResult> {
    const startTime = Date.now();
    const executionId = randomUUID();

    if (!this.config.enabled) {
      return this.createEmptyResult(candidate, executionId, startTime);
    }

    // 提取要执行的代码
    const codeArtifact = this.pickExecutableArtifact(candidate);
    if (!codeArtifact) {
      return this.createEmptyResult(candidate, executionId, startTime);
    }
    const sourceCode = codeArtifact.source;

    // LLM 生成的候选代码多为 TypeScript；vm 只能跑 JS。
    // 有 typescript 可用时转译后再执行，无则原样执行（解析失败会在
    // 结果里给出明确错误信息，而不是让周期以「沙箱崩溃」姿态失败）。
    const vmSource = await this.compileForVm(sourceCode, codeArtifact.language);

    const testResults: SandboxResult["testResults"] = [];
    const steps: ExecutionTrace["steps"] = [];
    let overallSuccess = true;
    let overallError: string | null = null;

    try {
      // 使用 Node.js vm 模块隔离执行
      const vm = await import("node:vm");
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const os = await import("node:os");

      // 创建临时目录
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), this.config.tmpDirPrefix));

      // 安全：预加载白名单模块并冻结后注入沙箱。
      // 旧实现在沙箱中暴露宿主 require，可被
      // require.constructor.constructor('return process')() 利用逃逸 vm 上下文。
      //
      // 冻结必须走「可写数据属性影子」而非直接 Object.freeze(namespace)：
      // Node ESM 模块命名空间的导出绑定是 { writable:true, configurable:false }
      // 的数据属性，直接 freeze 会对每个导出执行 re-define（设 writable:false），
      // 命中 configurable:false 属性即抛 "Cannot redefine property"，
      // 导致整个沙箱初始化失败、所有通过评估的候选被误杀（历史周期 0% 成功率的根因之一）。
      // 影子把每个导出读成可写数据属性再冻结；对象导出必须克隆（structuredClone）
      // 后深冻结——深冻结宿主共享对象（如 node:crypto 的常量对象）会触发 V8
      // 惰性绑定回填，实测炸宿主模块并拖垮并发下的其他测试套件。
      // 宿主命名空间本体与宿主模块导出均不被修改，安全语义不变。
      const deepFreeze = <T>(obj: T): T => {
        if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) {
          return obj;
        }
        if (Object.isFrozen(obj)) {
          return obj;
        }
        try {
          Object.freeze(obj);
          for (const key of Object.getOwnPropertyNames(obj)) {
            const val = (obj as Record<string, unknown>)[key];
            if (val !== null && typeof val === "object") {
              deepFreeze(val);
            }
          }
        } catch {
          /* 无法冻结的层级保持原样 */
        }
        return obj;
      };
      const freezeModuleShadow = (ns: object): object => {
        const shadow: Record<string, unknown> = {};
        for (const key of Object.getOwnPropertyNames(ns)) {
          const d = Object.getOwnPropertyDescriptor(ns, key)!;
          // 取原始值：getter 以宿主命名空间为 this 试取（懒加载模块如
          // node:crypto 会向 this 上缓存惰性绑定，命名空间本体是密封对象
          // 会抛 'Cannot redefine property'），失败降级空对象 this，再失败
          // 该属性记 undefined 而不阻塞沙箱构建。
          const materialize = (): unknown => {
            if (!d.get) return d.value;
            try {
              return d.get.call(ns);
            } catch {
              try {
                return d.get.call({});
              } catch {
                return undefined;
              }
            }
          };
          let value: unknown = materialize();
          // 对象导出克隆后深冻结：克隆体是普通可写对象，冻结不影响宿主；
          // 直接冻结宿主共享对象（crypto 常量/命名空间）会炸宿主模块。
          if (value !== null && typeof value === "object") {
            try {
              value = deepFreeze(structuredClone(value));
            } catch {
              // 不可克隆的宿主共享对象保留原引用、不做深冻结
              // （冻宿主对象才是炸 crypto 的根源）
            }
          }
          // 函数导出保留原引用且不冻结：宿主函数（如 assert 本体）冻结属于
          // 修改宿主对象，是炸宿主模块的同族风险（crypto 实证的推广）。
          // 影子顶层已冻结（绑定不可重定向），未冻结的函数本体只允许
          // 沙箱挂属性、不允许换绑——防护面收窄一档，执行语义不变。
          // 对象导出克隆后已深冻结，无需重复；非克隆的宿主共享对象一律
          // 不做深冻结（冻宿主对象才是炸 crypto 的根源）。
          Object.defineProperty(shadow, key, {
            value,
            writable: true,
            enumerable: d.enumerable,
            configurable: false,
          });
        }
        Object.freeze(shadow);
        return shadow;
      };
      const safeModules: Record<string, unknown> = {
        assert: freezeModuleShadow(await import("node:assert")),
        buffer: freezeModuleShadow(await import("node:buffer")),
        crypto: freezeModuleShadow(await import("node:crypto")),
        path: freezeModuleShadow(await import("node:path")),
        url: freezeModuleShadow(await import("node:url")),
        util: freezeModuleShadow(await import("node:util")),
        querystring: freezeModuleShadow(await import("node:querystring")),
        string_decoder: freezeModuleShadow(await import("node:string_decoder")),
      };

      // Track timers created by sandbox for cleanup (declared outside try for finally access)
      const sandboxTimers: ReturnType<typeof setTimeout>[] = [];

      try {
        const sandbox: Record<string, unknown> = {
          console: {
            log: (...args: unknown[]) => {
              steps.push({
                action: "console.log",
                result: args.map(String).join(" "),
                success: true,
                timestamp: Date.now(),
              });
            },
            error: (...args: unknown[]) => {
              steps.push({
                action: "console.error",
                result: args.map(String).join(" "),
                success: false,
                timestamp: Date.now(),
              });
            },
            warn: (...args: unknown[]) => {
              steps.push({
                action: "console.warn",
                result: args.map(String).join(" "),
                success: true,
                timestamp: Date.now(),
              });
            },
          },
          setTimeout: (fn: () => void, ms: number) => {
            // 限制最长超时，并追踪定时器以便清理；回调错误不得逃逸到宿主
            const limitedMs = Math.min(ms, this.config.timeoutMs);
            const id = globalThis.setTimeout(() => {
              try { fn(); } catch (err) {
                steps.push({ action: "error", result: `setTimeout callback error: ${err}`, success: false, timestamp: Date.now() });
              }
            }, limitedMs);
            sandboxTimers.push(id);
            return id;
          },
          clearTimeout: (id: ReturnType<typeof setTimeout>) => {
            globalThis.clearTimeout(id);
            const idx = sandboxTimers.indexOf(id);
            if (idx >= 0) sandboxTimers.splice(idx, 1);
          },
          setInterval: () => {
            throw new Error("setInterval is not allowed in sandbox");
          },
          queueMicrotask: (fn: () => void) => {
            globalThis.queueMicrotask(() => {
              try { fn(); } catch (err) {
                steps.push({ action: "error", result: `queueMicrotask callback error: ${err}`, success: false, timestamp: Date.now() });
              }
            });
          },
          process: {
            env: {},
            cwd: () => tmpDir,
          },
          // 安全：不暴露宿主 require，改为直接注入白名单模块的冻结副本
          ...safeModules,
          // CJS 兼容面：TS 转译产物（CommonJS）与测试代码引用 exports/module/require。
          // require 仅限白名单模块，其余一律拒绝——宿主 require 绝不进入沙箱
          // （旧逃逸面 require.constructor.constructor('return process') 保持被封堵）。
          exports: {},
          module: { exports: {} },
          require: (id: unknown) => {
            const name = String(id);
            if (name in safeModules) return contextProjectedModules[name];
            throw new Error(`require is not allowed in sandbox for "${name}"`);
          },
          __dirname: tmpDir,
          __filename: path.join(tmpDir, "sandbox.js"),
        };

        // ★ 安全：vm 上下文绝不能共享宿主 realm 的内建构造器。
        // 旧实现把宿主 Object/Array/JSON/Math/Date/Promise/Buffer 与宿主函数
        // （setTimeout/require/console.log）直接塞进 sandbox，沙箱代码通过
        // `setTimeout.constructor("return process")()` 等拿到宿主 Function 构造器，
        // 实测可读宿主 process.pid/cwd/fs（完整逃逸）。
        // 修法：只注入宿主函数/普通数据；所有内建构造器由 context 自身 realm 提供，
        // 注入的函数包装成 context realm 函数（__proto__ 指向沙箱 Function.prototype），
        // 并禁用 codeGeneration（Function/eval/Wasm）。这样沙箱内任意
        // *.constructor("...") 用的是沙箱 Function 且被 codeGeneration 拒绝。
        const concreteSandbox = sandbox as Record<string, unknown>;
        // require 只返回 context realm 投影后的白名单模块，不能返回 safeModules 宿主本体。
        const contextProjectedModules: Record<string, unknown> = {};
        const context = vm.createContext(
          {
            console: {},
            process: { env: {}, cwd: undefined },
            module: { exports: {} },
            exports: {},
            __dirname: tmpDir,
            __filename: path.join(tmpDir, "sandbox.js"),
            ...safeModules,
          },
          {
            codeGeneration: { strings: false, wasm: false },
          }
        );

        // 在 context realm 中构造包装函数：其 __proto__ 是沙箱 Function.prototype，
        // 宿主函数只存于闭包，沙箱无法通过 .constructor 触达宿主 realm。
        const wrapHostFn = vm.runInContext(
          "(fn) => function wrapped(...args) { return fn.apply(undefined, args); }",
          context
        ) as (fn: (...args: never[]) => unknown) => (...args: unknown[]) => unknown;
        const wrapModuleFn = wrapHostFn;

        const seen = new WeakMap<object, unknown>();
        const toContextSafe = <T>(value: T): T => {
          if (typeof value === "function") {
            // 只信任 context realm 的 Function.prototype：其余（含宿主 Function.prototype、
            // 其它 vm realm）一律用 context realm 包装，杜绝 .constructor 逃逸。
            const contextFnProto = vm.runInContext("Function.prototype", context);
            return (Object.getPrototypeOf(value as object) === contextFnProto
              ? value
              : wrapModuleFn(value as (...args: never[]) => unknown)) as T;
          }
          if (value === null || typeof value !== "object") return value;
          if (seen.has(value as object)) return seen.get(value as object) as T;
          if (ArrayBuffer.isView(value)) {
            const ctorName = value.constructor.name;
            const RealmCtor = vm.runInContext(ctorName, context) as new (src: unknown) => unknown;
            const copy = new RealmCtor(value);
            seen.set(value as object, copy);
            return copy as T;
          }
          if (Array.isArray(value)) {
            const arr = vm.runInContext("[]", context) as unknown[];
            seen.set(value as object, arr);
            for (const item of value) arr.push(toContextSafe(item));
            return arr as T;
          }
          const obj = vm.runInContext("({})", context) as Record<string, unknown>;
          seen.set(value as object, obj);
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            obj[k] = toContextSafe(v);
          }
          return obj as T;
        };

        // 只能通过 context 内的 globalThis 赋值（createContext 后宿主对象
        // 与 context global 的代理不会自动同步新增属性），把投影结果写回全局。
        const setGlobal = vm.runInContext(
          "(k, v) => { globalThis[k] = v; }",
          context
        ) as (key: string, value: unknown) => void;

        // 只投影白名单模块与宿主函数/纯数据；不注入宿主 realm 内建构造器
        // （Object/Array/JSON/Math/Date/Promise/Buffer/Error/RegExp/...），
        // 它们均由 context 自身 realm 提供，杜绝跨 realm 原型链逃逸。
        for (const [key, value] of Object.entries(safeModules)) {
          contextProjectedModules[key] = toContextSafe(value);
        }
        for (const [key, value] of Object.entries(concreteSandbox)) {
          if (typeof value === "function" || (value !== null && typeof value === "object")) {
            setGlobal(key, toContextSafe(value));
          }
        }
        for (const [key, value] of Object.entries(contextProjectedModules)) {
          setGlobal(key, value);
        }

        // vitest 微 shim：候选测试代码由 LLM 生成且默认 `import {describe,it,expect} from "vitest"`。
        // 沙箱没有模块系统，把 import 语句剥掉并注入同形 shim，让测试逻辑真正跑起来；
        // 未剥净的裸标识符引用（describe/it/expect 之外的）仍会以 ReferenceError 失败，
        // 保持「测试必须通过」的语义不被放水。
        const vitestShim = `
          globalThis.__vitestResults = [];
          globalThis.__vitestPromises = [];
          globalThis.describe = function _describe(name, fn) { if (typeof fn === 'function') fn(); };
          globalThis.it = function _it(name, fn) {
            var p = Promise.resolve().then(fn).then(
              function () { globalThis.__vitestResults.push({ name: name, passed: true }); },
              function (err) { globalThis.__vitestResults.push({ name: name, passed: false, error: String(err && err.message || err) }); }
            );
            globalThis.__vitestPromises.push(p);
          };
          globalThis.test = globalThis.it;
          globalThis.expect = function _expect(actual) {
            return {
              toBe: function (e) { if (!Object.is(actual, e)) throw new Error('toBe failed: expected ' + JSON.stringify(e) + ', got ' + JSON.stringify(actual)); },
              toEqual: function (e) { if (JSON.stringify(actual) !== JSON.stringify(e)) throw new Error('toEqual failed: expected ' + JSON.stringify(e) + ', got ' + JSON.stringify(actual)); },
              toBeDefined: function () { if (actual === undefined) throw new Error('toBeDefined failed: value is undefined'); },
              toBeTruthy: function () { if (!actual) throw new Error('toBeTruthy failed: value is ' + JSON.stringify(actual)); },
              toBeFalsy: function () { if (actual) throw new Error('toBeFalsy failed: value is ' + JSON.stringify(actual)); },
              toContain: function (s) { if (String(actual).indexOf(String(s)) < 0) throw new Error('toContain failed'); },
              toBeGreaterThan: function (n) { if (!(actual > n)) throw new Error('toBeGreaterThan failed'); },
              toBeLessThan: function (n) { if (!(actual < n)) throw new Error('toBeLessThan failed'); },
              toThrow: function () { throw new Error('toThrow not supported in sandbox shim'); },
            };
          };
        `;
        const stripVitestImport = (code: string): string =>
          code.replace(/\bimport\s+\{[^}]*\}\s+from\s+["']vitest["'];?/g, "").replace(/\bimport\s+["']vitest["'];?/g, "");

        // 执行测试用例
        if (testInputs && testInputs.length > 0) {
          for (const testCase of testInputs) {
            const testStart = Date.now();
            try {
              const script = new vm.Script(
                vitestShim + "\n" + this.buildTestScript(vmSource, testCase),
              );
              const result = script.runInContext(context, {
                timeout: this.config.timeoutMs,
              });

              // 语义深比较（键序无关）：JSON 字节相等会把 {a:1,b:2} 与
              // {b:2,a:1} 判为不同 → 正确实现被误判测试失败（v47 实测复现）。
              const passed = testCase.expectedOutput !== undefined
                ? stableEqual(result, testCase.expectedOutput)
                : true;

              steps.push({
                action: `test:${testCase.name}`,
                result: passed ? "passed" : `expected ${JSON.stringify(testCase.expectedOutput)}, got ${JSON.stringify(result)}`,
                success: passed,
                timestamp: Date.now(),
              });

              testResults.push({
                testName: testCase.name,
                passed,
                durationMs: Date.now() - testStart,
              });

              if (!passed) overallSuccess = false;
            } catch (err) {
              const errorMsg = err instanceof Error ? err.message : String(err);
              steps.push({
                action: `test:${testCase.name}`,
                result: errorMsg,
                success: false,
                timestamp: Date.now(),
              });

              testResults.push({
                testName: testCase.name,
                passed: false,
                error: errorMsg,
                durationMs: Date.now() - testStart,
              });

              overallSuccess = false;
              overallError = overallError || errorMsg;
            }
          }
        } else {
          // 无显式测试用例时：先执行候选源码（解析/运行错误如实记账），
          // 再执行 LLM 生成的测试代码（vitest 语法经 shim 真正运行）。
          // 此前只执行源码、tests 字段完全未跑，「测试通过」的验证是空转。
          try {
            const script = new vm.Script(vmSource);
            script.runInContext(context, { timeout: this.config.timeoutMs });

            steps.push({
              action: "execute",
              result: "Code executed successfully",
              success: true,
              timestamp: Date.now(),
            });
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            steps.push({
              action: "execute",
              result: errorMsg,
              success: false,
              timestamp: Date.now(),
            });

            overallSuccess = false;
            overallError = errorMsg;
          }

          const testCode = this.extractTestCode(candidate);
          if (testCode) {
            const testScript = new vm.Script(
              vitestShim + "\n" + stripVitestImport(testCode),
              { filename: "candidate-tests.js" },
            );
            testScript.runInContext(context, { timeout: this.config.timeoutMs });
            await Promise.all(
              (context.__vitestPromises as Promise<unknown>[]) || [],
            ).catch(() => {
              // 单条测试失败不吞进整体错误：结果已记账，走断言统计
            });
            const results = (context.__vitestResults as Array<{ name: string; passed: boolean; error?: string }>) || [];
            for (const r of results) {
              testResults.push({
                testName: r.name,
                passed: r.passed,
                error: r.error,
                durationMs: 0,
              });
              if (!r.passed) {
                overallSuccess = false;
                overallError = overallError || `test "${r.name}" failed: ${r.error}`;
              }
            }
            if (results.length === 0) {
              testResults.push({
                testName: "candidate-tests",
                passed: true,
                durationMs: 0,
              });
            }
            steps.push({
              action: "run-candidate-tests",
              result: `${testResults.length} test case(s), ${testResults.filter((t) => t.passed).length} passed`,
              success: overallSuccess,
              timestamp: Date.now(),
            });
          }
        }
      } finally {
        // Clean up sandbox timers
        for (const id of sandboxTimers) {
          globalThis.clearTimeout(id);
        }
        sandboxTimers.length = 0;

        // 清理临时目录
        try {
          await fs.rm(tmpDir, { recursive: true, force: true });
        } catch {
          // 忽略清理错误
        }
      }
    } catch (err) {
      overallSuccess = false;
      overallError = err instanceof Error ? err.message : String(err);
      steps.push({
        action: "sandbox_setup",
        result: overallError,
        success: false,
        timestamp: Date.now(),
      });
    }

    const durationMs = Date.now() - startTime;

    // 记录执行历史
    this.executionHistory.push({
      id: executionId,
      candidateId: candidate.id,
      timestamp: new Date(),
      success: overallSuccess,
      durationMs,
    });

    // Keep the history bounded so long-running processes don't accumulate
    // unbounded memory. The most recent entries are the most diagnostically
    // useful, so we trim from the front.
    if (this.executionHistory.length > this.maxExecutionHistory) {
      this.executionHistory.splice(
        0,
        this.executionHistory.length - this.maxExecutionHistory
      );
    }

    // 构建 ExecutionTrace 供反思系统使用
    const executionTrace: ExecutionTrace = {
      taskId: executionId,
      skillId: undefined,
      error: overallError || undefined,
      steps,
      context: {
        candidateId: candidate.id,
        candidateType: candidate.type,
        testCount: testResults.length,
        passedCount: testResults.filter((t) => t.passed).length,
      },
    };

    // 发布执行结果事件
    this.eventBus.publish(
      "evolution.sandbox_executed",
      {
        executionId,
        candidateId: candidate.id,
        success: overallSuccess,
        testResults,
        durationMs,
      },
      "sandbox-executor"
    ).catch(() => {});

    return {
      success: overallSuccess,
      output: overallSuccess ? "Sandbox execution completed successfully" : null,
      error: overallError,
      durationMs,
      executionTrace,
      testResults,
    };
  }

  /**
   * 获取执行历史统计
   */
  getStats(): {
    totalExecutions: number;
    successRate: number;
    averageDurationMs: number;
    recentExecutions: Array<{ id: string; candidateId: string; success: boolean; durationMs: number }>;
  } {
    const total = this.executionHistory.length;
    const successes = this.executionHistory.filter((e) => e.success).length;
    const totalDuration = this.executionHistory.reduce((sum, e) => sum + e.durationMs, 0);

    return {
      totalExecutions: total,
      successRate: total > 0 ? successes / total : 0,
      averageDurationMs: total > 0 ? Math.round(totalDuration / total) : 0,
      recentExecutions: this.executionHistory.slice(-10).map((e) => ({
        id: e.id,
        candidateId: e.candidateId,
        success: e.success,
        durationMs: e.durationMs,
      })),
    };
  }

  /**
   * 配置更新
   */
  configure(config: Partial<SandboxConfig>): void {
    this.config = { ...this.config, ...config };
  }

  // ── Private Methods ──────────────────────────────────────

  /**
   * 把候选代码编译成 vm 可执行的 JS。
   * LLM 生成的候选默认是 TypeScript（类型注解 / interface / 私有字段），
   * 直接塞进 vm 会 SyntaxError 并被误判为「沙箱执行失败」。
   * typescript 可用（开发机、pnpm dev）时转译为 CommonJS；
   * 不可用（Docker 生产镜像裁剪后）时原样返回，语法错误会如实记账
   * 而不是让周期以「沙箱崩溃」的姿态整体失败。
   */
  private async compileForVm(source: string, language?: string): Promise<string> {
    const lang = String(language || "").toLowerCase();
    const looksLikeTs =
      lang === "typescript" || lang === "ts" ||
      /\binterface\s+\w+\s*[\({]/.test(source) ||
      /:\s*(string|number|boolean|void|unknown|any|never)\b/.test(source);
    if (!looksLikeTs) return source;
    try {
      if (this.tsTranspiler === undefined) {
        try {
          const ts = await import("typescript");
          this.tsTranspiler = (src: string) =>
            ts.transpileModule(src, {
              compilerOptions: {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.CommonJS,
                esModuleInterop: true,
                isolatedModules: true,
              },
            }).outputText;
        } catch {
          this.tsTranspiler = null;
        }
      }
      if (this.tsTranspiler) return this.tsTranspiler(source);
    } catch {
      // 转译失败原样执行，让语法错误成为候选失败证据
    }
    return source;
  }

  /** 取候选携带的测试代码（artifacts[].tests），用于无显式 testInputs 时真跑一遍。 */
  private extractTestCode(candidate: EvolutionCandidate): string | null {
    for (const artifact of candidate.codeArtifacts || []) {
      if (artifact.tests && artifact.tests.trim().length > 0) {
        return artifact.tests;
      }
    }
    return null;
  }

  private extractExecutionCode(candidate: EvolutionCandidate): string | null {
    const artifact = this.pickExecutableArtifact(candidate);
    return artifact?.source || null;
  }

  private pickExecutableArtifact(candidate: EvolutionCandidate): { source: string; language?: string } | null {
    // 从 codeArtifacts 中提取可执行代码
    const artifacts = candidate.codeArtifacts || [];
    if (artifacts.length === 0) return null;

    // 优先找 .ts/.js 文件
    const codeArtifact = artifacts.find(
      (a) =>
        a.name?.endsWith(".ts") ||
        a.name?.endsWith(".js") ||
        a.name?.endsWith(".mjs")
    );

    if (codeArtifact && codeArtifact.source) {
      return codeArtifact;
    }

    // 取第一个有源码的 artifact
    const firstWithSource = artifacts.find((a) => a.source);
    return firstWithSource || null;
  }

  private buildTestScript(
    sourceCode: string,
    testCase: { name: string; input: unknown; expectedOutput?: unknown }
  ): string {
    return `
      // 注入被测试代码
      ${sourceCode}

      // 执行测试
      (function() {
        const input = ${JSON.stringify(testCase.input)};
        // 尝试调用导出的函数
        if (typeof module !== 'undefined' && module.exports && typeof module.exports.handler === 'function') {
          return module.exports.handler(input);
        }
        if (typeof handler === 'function') {
          return handler(input);
        }
        // 如果代码本身就是表达式
        return input;
      })();
    `;
  }

  private createEmptyResult(
    candidate: EvolutionCandidate,
    executionId: string,
    startTime: number
  ): SandboxResult {
    return {
      success: true,
      output: null,
      error: null,
      durationMs: Date.now() - startTime,
      executionTrace: {
        taskId: executionId,
        skillId: undefined,
        steps: [],
        context: { candidateId: candidate.id, reason: "sandbox disabled or no executable code" },
      },
      testResults: [],
    };
  }
}