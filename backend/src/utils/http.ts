/**
 * 轻量 HTTP 客户端封装（对应原 WebClient，默认携带 UA）。
 * Node 18+ 内置 fetch。
 */
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export interface HttpOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** 非 2xx 时抛出 ApiRequestException（message 含状态码与响应体） */
  throwOnError?: boolean;
  apiName?: string;
}

export class HttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export async function httpGet(url: string, options: HttpOptions = {}): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10000);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': DEFAULT_UA,
        ...options.headers,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok && options.throwOnError !== false) {
    const body = await res.text().catch(() => '');
    throw new HttpError(
      `Netease API '${options.apiName ?? url}' failed with status ${res.status}: ${body}`,
      res.status,
    );
  }

  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    // 非 JSON 响应（如 B 站风控返回 HTML 页面）
    throw new HttpError(
      `API '${options.apiName ?? url}' returned non-JSON response (HTTP ${res.status}): ${text.trim().slice(0, 200)}`,
      res.status,
    );
  }
}

/** 流式下载到文件（用于 B 站音频缓存） */
export async function httpDownload(
  url: string,
  headers: Record<string, string>,
  onProgress?: (chunk: Buffer) => void,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': DEFAULT_UA, ...headers },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok || !res.body) {
    throw new HttpError(`Download failed with status ${res.status}`, res.status);
  }
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (onProgress) onProgress(Buffer.from(value));
  }
}
