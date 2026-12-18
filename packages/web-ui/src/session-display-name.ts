/** 会话列表显示名：用户自定义 > 派生标题 > 首条消息预览 > 会话 ID 尾段。 */
export function sessionDisplayName(session: {
  sessionId: string;
  customName?: string | null;
  title?: string | null;
  preview?: string | null;
}, normalizePreview?: (value: string) => string): string {
  const customName = session.customName?.trim();
  if (customName) return customName;
  const title = session.title?.trim();
  if (title) return title;
  const preview = session.preview?.trim();
  if (preview) {
    const cleaned = normalizePreview ? normalizePreview(preview) : preview.replace(/\s+/g, " ").trim();
    if (cleaned) return cleaned.length > 23 ? `${cleaned.slice(0, 23)}...` : cleaned;
  }
  return `Session ${session.sessionId.slice(-8)}`;
}
