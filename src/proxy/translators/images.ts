/** Image inputs shared by the OpenAI and Anthropic request translators. */
import { readFileSync } from 'fs';
import { localFilePath } from '../loopbackSecurity';

export { localFilePath };

export interface GeminiImagePart {
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType?: string; fileUri: string };
}

type ImageMimeType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

export type ImageSource = { type: 'base64'; media_type: ImageMimeType; data: string } | { type: 'url'; url: string };

function isImageMimeType(mimeType: unknown): boolean {
  return typeof mimeType === 'string' && /^image\//i.test(mimeType.trim());
}

export function hasImagePart(part: GeminiImagePart): boolean {
  return (
    isImageMimeType(part.inlineData?.mimeType) ||
    isImageMimeType(part.fileData?.mimeType) ||
    isImageDataUrl(part.fileData?.fileUri)
  );
}

function isImageDataUrl(value: unknown): boolean {
  return typeof value === 'string' && /^data:image\//i.test(value);
}

export function assertUserImageParts(parts: GeminiImagePart[], role: string): void {
  if (role !== 'user' && parts.some(hasImagePart)) {
    throw new Error('Image inputs are only supported in user messages.');
  }
}

/**
 * A function response may itself carry parts. The language server reports media
 * produced by a tool execution as `functionResponse.parts[].inlineData`, because
 * the response payload is a JSON Struct and cannot hold image bytes itself.
 */
export interface GeminiNestedFunctionResponse {
  parts?: GeminiImagePart[];
}

/**
 * Text-only providers reject an image with a hard failure (OpenRouter returns
 * "No endpoints found that support image input"), which fails the whole request
 * rather than just the image. Forwarding images out of tool results is new, so a
 * model that was working before the fix must not start failing because a tool
 * happened to read a PNG. For a model not advertised as vision capable, replace
 * the tool's image with a readable placeholder and keep the response text.
 *
 * Only nested `functionResponse.parts` media is touched. Top-level user images
 * already had their own path and keep their existing behaviour, so a vision model
 * that matches no name pattern and carries no explicit flag is never affected.
 */
const OMITTED = '[Image omitted: this model does not support image input.]';

function isImageAttachment(field: 'inlineData' | 'fileData', attachment: Record<string, unknown> | undefined): boolean {
  if (!attachment || typeof attachment !== 'object') return false;
  return (
    (typeof attachment.mimeType === 'string' && /^image\//i.test(attachment.mimeType.trim())) ||
    (field === 'fileData' && typeof attachment.fileUri === 'string' && /^data:image\//i.test(attachment.fileUri))
  );
}

function hasImageAttachment(part: Record<string, unknown>): boolean {
  return (
    isImageAttachment('inlineData', part.inlineData as never) || isImageAttachment('fileData', part.fileData as never)
  );
}

function withoutImageAttachment(part: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...part };
  for (const field of ['inlineData', 'fileData'] as const) {
    if (isImageAttachment(field, copy[field] as never)) delete copy[field];
  }
  return copy;
}

export function omitUnsupportedToolImages<T extends { contents?: unknown[] }>(body: T, supportsImages: boolean): T {
  if (supportsImages) return body;
  const contents = body.contents;
  if (!Array.isArray(contents)) return body;
  let changed = false;
  const mapped = contents.map((content) => {
    const item = content as { parts?: unknown[] };
    if (!Array.isArray(item.parts)) return content;
    let touched = false;
    const parts = item.parts.map((rawPart) => {
      const part = (rawPart || {}) as Record<string, unknown>;
      const response = part.functionResponse as { parts?: unknown[] } | undefined;
      if (!response || typeof response !== 'object' || !Array.isArray(response.parts)) return rawPart;
      const nestedParts = response.parts.map((nested) => (nested || {}) as Record<string, unknown>);
      if (!nestedParts.some(hasImageAttachment)) return rawPart;
      touched = true;
      return { ...part, functionResponse: { ...response, parts: nestedParts.map(withoutImageAttachment) } };
    });
    if (!touched) return content;
    changed = true;
    // One placeholder per tool response, after the part that carried the image.
    return { ...item, parts: [...parts, { text: OMITTED }] };
  });
  return changed ? ({ ...body, contents: mapped } as T) : body;
}

export function nestedFunctionResponseParts(part: {
  functionResponse?: GeminiNestedFunctionResponse;
}): GeminiImagePart[] {
  const nested = part.functionResponse?.parts;
  return Array.isArray(nested) ? nested : [];
}

function imageMimeType(value: unknown): ImageMimeType {
  const base = (typeof value === 'string' ? value.trim().toLowerCase() : '').split(';', 1)[0].trim();
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base;
  if (
    normalized === 'image/jpeg' ||
    normalized === 'image/png' ||
    normalized === 'image/gif' ||
    normalized === 'image/webp'
  ) {
    return normalized;
  }
  throw new Error('Unsupported image format. Use JPEG, PNG, GIF, or WebP.');
}

/** Normalize and validate base64 data (whitespace stripped, unpadded length padded to 4). */
export function normalizeBase64Payload(data: unknown): string | undefined {
  if (typeof data !== 'string') return undefined;
  const normalized = data.replace(/\s/g, '');
  if (
    !normalized ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) ||
    normalized.length % 4 === 1 ||
    (normalized.includes('=') && normalized.length % 4 !== 0)
  ) {
    return undefined;
  }
  const remainder = normalized.length % 4;
  return remainder === 2 ? `${normalized}==` : remainder === 3 ? `${normalized}=` : normalized;
}

function imageBase64(data: unknown): string {
  const normalized = normalizeBase64Payload(data);
  if (!normalized) throw new Error('Invalid image input: expected base64 image data.');
  return normalized;
}

/** Never fetch remote URLs here; the selected provider resolves them. */
export function getImageSource(part: GeminiImagePart): ImageSource | undefined {
  if (isImageMimeType(part.inlineData?.mimeType)) {
    const inline = part.inlineData!;
    return { type: 'base64', media_type: imageMimeType(inline.mimeType), data: imageBase64(inline.data) };
  }
  if (!isImageMimeType(part.fileData?.mimeType) && !isImageDataUrl(part.fileData?.fileUri)) return undefined;
  const file = part.fileData!;
  if (isImageDataUrl(file.fileUri)) {
    const comma = file.fileUri.indexOf(',');
    const header = comma >= 0 ? file.fileUri.slice(5, comma) : '';
    const payload = comma >= 0 ? file.fileUri.slice(comma + 1) : '';
    const tokens = header
      .split(';')
      .map((token) => token.trim())
      .filter(Boolean);
    if (
      comma < 0 ||
      tokens.length < 2 ||
      !/^image\/[^;,]+$/i.test(tokens[0]) ||
      !tokens.slice(1).some((token) => token.toLowerCase() === 'base64')
    ) {
      throw new Error('Invalid image data URL. Use a base64-encoded JPEG, PNG, GIF, or WebP image.');
    }
    const mediaType = imageMimeType(tokens[0]);
    if (file.mimeType && imageMimeType(file.mimeType) !== mediaType) {
      throw new Error('Invalid image input: the declared format does not match the image data URL.');
    }
    return { type: 'base64', media_type: mediaType, data: imageBase64(payload) };
  }
  const mediaType = imageMimeType(file.mimeType);
  let url: URL;
  try {
    url = new URL(file.fileUri);
  } catch {
    throw new Error('Invalid image URL. Use a file, HTTP, or HTTPS URL.');
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (url.username || url.password) throw new Error('Image URLs must not contain embedded credentials.');
    return { type: 'url', url: file.fileUri };
  }
  if (url.protocol !== 'file:') throw new Error('Unsupported image URL. Use a file, HTTP, or HTTPS URL.');
  const localPath = localFilePath(url);
  let data: Buffer;
  try {
    data = readFileSync(localPath);
  } catch {
    // Filesystem errors include local paths; expose only a safe, actionable message.
    throw new Error('Unable to read the local image file. Check that it exists and is readable.');
  }
  if (!data.length) throw new Error('Invalid image input: the local image file is empty.');
  return { type: 'base64', media_type: mediaType, data: data.toString('base64') };
}
