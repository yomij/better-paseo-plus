import { Platform } from "react-native";

export interface ComposerImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  /** 不含 data:image/...;base64, 前缀的纯 Base64，直接透传给 Paseo SDK。 */
  data: string;
  /** 用于缩略图展示的完整 data URI。 */
  previewUri: string;
}

export const MAX_COMPOSER_IMAGES = 6;
export const MAX_COMPOSER_IMAGE_BYTES = 10 * 1024 * 1024;

/** 将 data URI 拆解为 Paseo SDK 所需的 `{ mimeType, data }` 结构。 */
export function parseImageDataUrl(dataUrl: string, fallbackMime = "image/png"): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  const mimeType = match[1]!.toLowerCase().startsWith("image/") ? match[1]!.toLowerCase() : fallbackMime;
  const data = match[2]!;
  if (!data) return null;
  return { mimeType, data };
}

/** 读取浏览器 File/Blob 列表中的图片文件并转为缩略图与 Base64 载荷。 */
export async function readImageFiles(
  files: Iterable<File>,
  existingCount: number,
  zh: boolean,
): Promise<{ added: ComposerImageAttachment[]; error: string | null }> {
  const added: ComposerImageAttachment[] = [];
  let error: string | null = null;
  const remaining = Math.max(0, MAX_COMPOSER_IMAGES - existingCount);

  const imageFiles: File[] = [];
  for (const file of files) {
    if (file.type?.toLowerCase().startsWith("image/")) imageFiles.push(file);
  }
  if (!imageFiles.length) return { added, error };

  if (remaining === 0) {
    return { added, error: zh ? `最多只能附带 ${MAX_COMPOSER_IMAGES} 张图片` : `Up to ${MAX_COMPOSER_IMAGES} images per message` };
  }

  for (const file of imageFiles.slice(0, remaining)) {
    if (file.size > MAX_COMPOSER_IMAGE_BYTES) {
      error = zh ? "单张图片不能超过 10 MB" : "Images must be 10 MB or smaller";
      continue;
    }
    try {
      const dataUrl = await fileToDataUrl(file);
      const parsed = parseImageDataUrl(dataUrl, file.type || "image/png");
      if (!parsed) continue;
      added.push({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: file.name || "image.png",
        mimeType: parsed.mimeType,
        data: parsed.data,
        previewUri: `data:${parsed.mimeType};base64,${parsed.data}`,
      });
    } catch {
      error = zh ? "读取图片失败，请重试" : "Could not read image";
    }
  }

  if (imageFiles.length > remaining && !error) {
    error = zh ? `已添加前 ${remaining} 张（最多 ${MAX_COMPOSER_IMAGES} 张）` : `Added first ${remaining} images (max ${MAX_COMPOSER_IMAGES})`;
  }
  return { added, error };
}

function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Unexpected FileReader result"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsDataURL(file);
  });
}

/** 仅用于生成幂等请求键的轻指纹，避免把数 MB Base64 重复 JSON.stringify。 */
export function imageAttemptSignature(images: readonly ComposerImageAttachment[]): string[] {
  return images.map((item) => `${item.mimeType}:${item.data.length}:${item.data.slice(0, 32)}:${item.data.slice(-16)}`);
}

/** 在桌面/浏览器中呼出原生文件选择器挑选图片。 */
export function openImageFilePicker(onFiles: (files: File[]) => void): void {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.multiple = true;
  input.style.display = "none";
  const cleanup = () => { input.remove(); };
  input.addEventListener("change", () => {
    const picked = input.files ? Array.from(input.files) : [];
    cleanup();
    if (picked.length) onFiles(picked);
  }, { once: true });
  input.addEventListener("cancel", cleanup, { once: true });
  document.body?.appendChild(input);
  input.click();
}

/** 监听悬浮框内的剪贴板图片粘贴与文件拖拽，原生端安全空实现。 */
export function bindComposerImageEvents(
  node: unknown,
  handlers: {
    onFiles(files: File[]): void;
    onDragChange(dragging: boolean): void;
  },
): () => void {
  if (Platform.OS !== "web") return () => {};
  const element = node as HTMLElement | null;
  if (!element || typeof element.addEventListener !== "function") return () => {};

  let dragDepth = 0;

  const extractClipboardImages = (clipboard: DataTransfer | null): File[] => {
    if (!clipboard) return [];
    const out: File[] = [];
    if (clipboard.items) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
          const file = item.getAsFile();
          if (file) out.push(file);
        }
      }
    }
    if (!out.length && clipboard.files) {
      for (const file of Array.from(clipboard.files)) {
        if (file.type.toLowerCase().startsWith("image/")) out.push(file);
      }
    }
    return out;
  };

  const hasFiles = (transfer: DataTransfer | null): boolean =>
    Boolean(transfer && Array.from(transfer.types ?? []).includes("Files"));

  const onPaste = (event: ClipboardEvent) => {
    const files = extractClipboardImages(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    handlers.onFiles(files);
  };

  const onDragEnter = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth += 1;
    handlers.onDragChange(true);
  };

  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) handlers.onDragChange(false);
  };

  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth = 0;
    handlers.onDragChange(false);
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    const images = files.filter((file) => file.type.toLowerCase().startsWith("image/"));
    if (images.length) handlers.onFiles(images);
  };

  element.addEventListener("paste", onPaste);
  element.addEventListener("dragenter", onDragEnter);
  element.addEventListener("dragover", onDragOver);
  element.addEventListener("dragleave", onDragLeave);
  element.addEventListener("drop", onDrop);
  return () => {
    element.removeEventListener("paste", onPaste);
    element.removeEventListener("dragenter", onDragEnter);
    element.removeEventListener("dragover", onDragOver);
    element.removeEventListener("dragleave", onDragLeave);
    element.removeEventListener("drop", onDrop);
  };
}
