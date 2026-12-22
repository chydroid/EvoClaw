/**
 * 可选 PDF 文本提取（A2：web_fetch action=extract 的 PDF 直达）。
 *
 * 不把 pdfjs-dist 声明为硬依赖：该包当前仅作为 openclaw 的可选传递依赖出现在
 * pnpm store，且 engines 要求 Node >=22.13（本项目 engines >=20）。这里按
 * ① 正常包解析 ② pnpm store 布局 顺序尝试，解析不到就返回明确降级提示，
 * 由调用方作为「单条 URL 的错误」返回，绝不拖垮整批。
 */

import * as fs from "fs";
import * as path from "path";

const MAX_PDF_PAGES = 50;
const MAX_PDF_CHARS = 200_000;

interface PdfJsModule {
  // ★ 2026-12-22 审计修复：pdfjs 的 getDocument() 返回的是 **加载任务**
  // （PDFDocumentLoadingTask），真正的文档对象在 `task.promise` 上。
  // 旧实现把 task 当文档用：`pdf.numPages` 恒为 undefined →
  // `Math.min(undefined, 50)` 得 NaN → 页循环一次都不执行 → 拼接结果为空 →
  // 恒定抛出「PDF 中没有可提取的文本（可能是扫描件）」。
  // 也就是说：web_fetch 的 PDF 提取路径对**任何** PDF 都必然失败。
  getDocument(params: { data: Uint8Array; disableWorker?: boolean; standardFontDataUrl?: string }): {
    promise: Promise<{
      numPages: number;
      getPage(pageNo: number): Promise<{ getTextContent(): Promise<{ items: Array<{ str?: string }> }> }>;
    }>;
  };
}

async function resolvePdfJs(): Promise<PdfJsModule | null> {
  const candidates = [
    "pdfjs-dist/legacy/build/pdf.mjs",
    // pnpm 布局：openclaw 的可选传递依赖，未声明到 apps/server 时仍需可用
    ...readPnpmStoreCandidates(),
  ];
  for (const spec of candidates) {
    try {
      const mod = (await import(/* @vite-ignore */ spec)) as unknown as PdfJsModule;
      if (typeof mod.getDocument === "function") return mod;
    } catch {
      // 继续下一个候选
    }
  }
  return null;
}

/** 从 node_modules/.pnpm 找已安装的 pdfjs-dist（不写死版本） */
function readPnpmStoreCandidates(): string[] {
  try {
    const base = path.resolve(process.cwd(), "node_modules", ".pnpm");
    if (!fs.existsSync(base)) return [];
    return fs.readdirSync(base)
      .filter((name) => name.startsWith("pdfjs-dist@"))
      .map((name) =>
        path.join(base, name, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs")
      )
      .filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
}

/** 提取 PDF 文本；不可用时抛带可操作提示的错误 */
export async function extractPdfText(buffer: Buffer, charLimit: number): Promise<string> {
  const pdfjs = await resolvePdfJs();
  if (!pdfjs) {
    throw new Error("PDF 提取需要 pdfjs-dist（可安装 pdfjs-dist@5 或升级到 Node >=22.13 后重试）");
  }
  // ★ 2026-12-22 审计修复：必须 await task.promise 拿到真正的文档对象，
  // 否则 numPages 恒为 undefined，页循环永不执行（详见 PdfJsModule 注释）。
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer), disableWorker: true }).promise;
  const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);
  const chunks: string[] = [];
  for (let pageNo = 1; pageNo <= pages; pageNo++) {
    const page = await pdf.getPage(pageNo);
    const content = await page.getTextContent();
    const text = content.items.map((item) => item.str ?? "").filter(Boolean).join(" ");
    if (text.trim()) chunks.push(text.trim());
    if (chunks.join("\n\n").length >= MAX_PDF_CHARS) break;
  }
  const joined = chunks.join("\n\n").slice(0, MAX_PDF_CHARS);
  if (!joined.trim()) throw new Error("PDF 中没有可提取的文本（可能是扫描件）");
  return joined.slice(0, Math.max(charLimit, 2000));
}
