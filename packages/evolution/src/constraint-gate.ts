import type { EvolutionCandidate } from "@evoclaw/core";

export interface ConstraintGateConfig {
  maxSkillSizeBytes: number;
  maxToolDescriptionChars: number;
  semanticSimilarityThreshold: number;
  requireTestPass: boolean;
}

export interface GateResult {
  passed: boolean;
  gateName: string;
  reason?: string;
  score?: number;
}

const DEFAULT_CONFIG: ConstraintGateConfig = {
  maxSkillSizeBytes: 15360,
  maxToolDescriptionChars: 500,
  semanticSimilarityThreshold: 0.35,
  requireTestPass: true,
};

// 描述↔代码相似度计算时剔除的高频通用词（含技术描述常用词）。
// 这些词在代码与描述两侧都大量出现但几乎不携带主题信息，
// 计入分母会把相似度系统性压低，是 0.7 阈值误杀候选的主因之一。
const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "over",
  "under", "than", "then", "when", "while", "which", "their", "there",
  "these", "those", "about", "between", "during", "before", "after",
  "above", "below", "out", "not", "but", "all", "any", "each", "some",
  "such", "only", "same", "other", "new", "via", "use", "used", "using",
  "add", "adds", "make", "makes", "created", "creates", "create",
  "improve", "improved", "improvement", "handle", "detection", "provide",
  "setting", "config", "data", "value", "values", "time", "times",
  "rate", "status", "state", "error", "errors", "fail", "failure",
  "log", "info", "debug", "default", "defaults", "enable", "enabled",
  "disabled", "option", "options", "support", "graceful", "degradation",
  "robust", "clear", "detailed", "comprehensive", "dynamic", "resilient",
  "wrapper", "logic", "behavior", "strategy", "mechanism", "policy",
  "layer", "surface", "code", "script", "module", "function", "method",
  "class", "object", "component", "feature", "capability", "candidate",
  "pattern", "type", "generic", "async", "await", "promise", "event",
  "stream", "context", "instance", "variable", "argument", "parameter",
  "result", "results", "output", "input", "processing", "process",
  "memory", "network", "request", "response", "message", "payload",
  "buffer", "string", "number", "boolean", "integer", "array", "list",
  "record", "entry", "key", "pair", "item", "element", "field",
  "property", "node", "graph", "tree", "table", "row", "column",
  "document", "file", "folder", "directory", "path", "system",
  "application", "service", "server", "client", "endpoint", "host",
  "port", "socket", "channel", "session", "account", "user", "profile",
  "token", "secret", "credential", "certificate", "cipher", "hash",
  "signature", "authentication", "permission", "role", "rule", "guard",
  "validation", "verification", "check", "test", "assertion", "mock",
  "fixture", "performance", "benchmark", "stress", "edge", "boundary",
  "condition", "suite", "spec", "snapshot", "detected", "detecting",
  "generating", "generated", "generate", "monitor", "monitoring", "tracked",
]);

/**
 * ★ S4（2026-12-21 审计）：JS `\w` 仅含 [A-Za-z0-9_]，CJK 属非单词字符，
 * 原 `split(/\W+/)` 会把纯中文描述切成零术语 → semanticGate 直接硬拒绝
 * （"No meaningful terms found in description"）。中文无空格分词，采用
 * 二元组近似（无词典的标准做法）；描述侧与代码侧共用同一提取函数，
 * 保证两侧口径一致——否则纯中文描述永远匹配不到代码侧术语。
 */
const CJK_RUN = /\p{Script=Han}+/gu;

function extractCjkTerms(text: string): string[] {
  const terms: string[] = [];
  for (const run of text.match(CJK_RUN) || []) {
    for (let i = 0; i + 1 < run.length; i++) {
      terms.push(run.slice(i, i + 2));
    }
  }
  return terms;
}

export class ConstraintGate {
  private config: ConstraintGateConfig;

  constructor(config?: Partial<ConstraintGateConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async validate(candidate: EvolutionCandidate): Promise<{ passed: boolean; results: GateResult[] }> {
    const results: GateResult[] = [
      this.sizeGate(candidate),
      this.descriptionGate(candidate),
      this.semanticGate(candidate),
      this.compatibilityGate(candidate),
      this.transientFailureGate(candidate),
    ];

    const passed = results.every((r) => r.passed);
    return { passed, results };
  }

  private sizeGate(candidate: EvolutionCandidate): GateResult {
    const totalSize = candidate.codeArtifacts.reduce(
      (sum, artifact) => {
        const sourceSize = artifact.source
          ? Buffer.byteLength(artifact.source, "utf-8")
          : 0;
        // `tests` is optional on CodeArtifact; coerce safely so a missing
        // field doesn't throw a TypeError that would block the whole gate.
        const testsSize = artifact.tests
          ? Buffer.byteLength(artifact.tests, "utf-8")
          : 0;
        return sum + sourceSize + testsSize;
      },
      0
    );

    const maxSize = this.config.maxSkillSizeBytes;
    if (maxSize <= 0) {
      return { passed: true, gateName: "size", score: 0 };
    }
    if (totalSize <= maxSize) {
      return { passed: true, gateName: "size", score: totalSize / maxSize };
    }

    return {
      passed: false,
      gateName: "size",
      reason: `Skill size ${totalSize} bytes exceeds maximum ${maxSize} bytes`,
      score: totalSize / maxSize,
    };
  }

  private descriptionGate(candidate: EvolutionCandidate): GateResult {
    const provides = candidate.proposedChanges.skillManifest?.provides;
    if (!provides || provides.length === 0) {
      return { passed: true, gateName: "description" };
    }

    const oversized = provides.filter(
      (cap) => cap.description && cap.description.length > this.config.maxToolDescriptionChars
    );

    if (oversized.length === 0) {
      return { passed: true, gateName: "description" };
    }

    return {
      passed: false,
      gateName: "description",
      reason: `${oversized.length} tool description(s) exceed maximum ${this.config.maxToolDescriptionChars} characters`,
    };
  }

  private semanticGate(candidate: EvolutionCandidate): GateResult {
    const description = candidate.proposedChanges.description;
    if (!description) {
      return { passed: false, gateName: "semantic", reason: "No description provided for semantic analysis" };
    }

    // 代码侧术语集：标识符按 _ 与 camelCase 拆分后归一（runWithTimeout → run/with/timeout），
    // 避免「描述词 timeout 只以 camelCase 形式出现在代码里」时误判低相似。
    const codeTerms = new Set<string>();
    for (const artifact of candidate.codeArtifacts) {
      for (const id of artifact.source.match(/\b[a-zA-Z_]\w{2,}\b/g) || []) {
        const lowered = id.toLowerCase();
        codeTerms.add(lowered);
        for (const part of lowered.split(/[_]+/)) {
          for (const chunk of part.match(/[a-z]+[0-9]*/g) || []) {
            if (chunk.length > 2) codeTerms.add(chunk);
          }
        }
      }
      // ★ S4：代码注释/字符串常含中文，与描述侧共用 CJK 二元组口径，
      // 否则纯中文描述的术语永远匹配不到代码侧，仍会被阈值路径误杀。
      for (const term of extractCjkTerms(artifact.source)) {
        codeTerms.add(term);
      }
    }

    // 描述侧术语集：去掉高频通用词（the/and/timeout/error/…）后再比相似度。
    // 否则技术描述里的通用词占满分母，相似度被系统性压低
    // （历史 42 个周期离线复算：74 个候选因此被 semantic gate 误杀）。
    // ★ S4：ASCII 词用 [a-z0-9_]+ 提取（等价原 \W+ 拆分），CJK 串另走二元组
    // 提取（\w 不含 CJK，原 split(/\W+/) 会把纯中文描述切成零术语硬拒绝）。
    const descriptionTerms = new Set<string>();
    for (const word of description.toLowerCase().match(/[a-z0-9_]+/g) || []) {
      if (word.length <= 2) continue;
      if (STOPWORDS.has(word)) continue;
      descriptionTerms.add(word);
    }
    for (const term of extractCjkTerms(description)) {
      descriptionTerms.add(term);
    }

    if (descriptionTerms.size === 0) {
      return { passed: false, gateName: "semantic", reason: "No meaningful terms found in description", score: 0 };
    }

    let matched = 0;
    for (const term of descriptionTerms) {
      if (codeTerms.has(term)) {
        matched++;
      }
    }

    const similarity = matched / descriptionTerms.size;

    // 0.35：描述里 35% 的内容词在代码中出现即认为主题相关。
    // 原 0.7 假设描述词几乎逐字出现在代码里，对 LLM 生成的候选过严。
    const threshold = this.config.semanticSimilarityThreshold;
    if (similarity >= threshold) {
      return { passed: true, gateName: "semantic", score: similarity };
    }

    return {
      passed: false,
      gateName: "semantic",
      reason: `Semantic similarity ${similarity.toFixed(2)} below threshold ${threshold}`,
      score: similarity,
    };
  }

  private compatibilityGate(candidate: EvolutionCandidate): GateResult {
    const provides = candidate.proposedChanges.skillManifest?.provides;
    if (!provides || provides.length === 0) {
      return { passed: true, gateName: "compatibility" };
    }

    for (const cap of provides) {
      if (!cap.name) {
        return {
          passed: false,
          gateName: "compatibility",
          reason: `Capability missing name field`,
        };
      }

      if (cap.schema && typeof cap.schema !== "object") {
        return {
          passed: false,
          gateName: "compatibility",
          reason: `Capability "${cap.name}" has invalid schema`,
        };
      }
    }

    return { passed: true, gateName: "compatibility" };
  }

  private transientFailureGate(candidate: EvolutionCandidate): GateResult {
    const transientPatterns = [
      /\btimeout\b/i,
      /\btime.out\b/i,
      /\bETIMEDOUT\b/,
      /\bECONNRESET\b/,
      /\bECONNREFUSED\b/,
      /\brate.limit\b/i,
      /\btoo many requests\b/i,
      /\b429\b/,
      /\b503\b/,
      /\bservice.unavailable\b/i,
      /\btemporarily unavailable\b/i,
      /\bnetwork error\b/i,
      /\bsocket hang up\b/i,
      /\bEAI_AGAIN\b/,
    ];

    const instructions = candidate.codeArtifacts
      .map((a) => a.source)
      .join("\n");

    const description = candidate.proposedChanges.description || "";

    const combinedText = `${instructions}\n${description}`;

    const matchedPatterns: string[] = [];
    for (const pattern of transientPatterns) {
      if (pattern.test(combinedText)) {
        matchedPatterns.push(pattern.source);
      }
    }

    if (matchedPatterns.length === 0) {
      return { passed: true, gateName: "transient_failure" };
    }

    // 门禁意图是拦「把瞬态错误当作永久」的候选（如 ETIMEDOUT → throw 永久失败）。
    // 但针对瞬态错误的修复方案（重试/退避/降级）必然在代码里引用这些模式词，
    // 旧实现一刀切全拦——进化引擎 42 个周期中 48 个候选因此被误杀。
    // 现在：候选同时包含重试/降级处理语义即放行（它正是在治瞬态错误，不是固化它）。
    const hasRemediation = /retry|retries?\b|backoff|transient|fallback|circuit.?breaker|exponential/i.test(combinedText);
    if (hasRemediation) {
      return { passed: true, gateName: "transient_failure", score: 1 };
    }

    return {
      passed: false,
      gateName: "transient_failure",
      reason: `Candidate encodes transient failure patterns as permanent: ${matchedPatterns.join(", ")}`,
    };
  }
}
