import 'dotenv/config'; // 支持 backend/.env 文件（已存在的环境变量优先，不会被覆盖）
import * as path from 'path';

/**
 * 全局配置：读取环境变量，对应原 Spring Boot 的 application.yml / 启动参数。
 * 所有环境变量名与原版（README / docker-compose / launcher）保持一致。
 * 优先级：真实环境变量 > backend/.env 文件 > 代码默认值。
 */
function parseSize(value: string | undefined, fallbackBytes: number): number {
  if (!value) return fallbackBytes;
  const m = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i.exec(value.trim());
  if (!m) return fallbackBytes;
  const num = parseFloat(m[1]);
  const unit = ((m[2] || 'B') as 'B' | 'KB' | 'MB' | 'GB').toUpperCase();
  const mult: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
  return Math.round(num * mult[unit]);
}

class QueueConfig {
  maxSize = Number(process.env.QUEUE_MAX_SIZE ?? 1000);
  historySize = Number(process.env.QUEUE_HISTORY_SIZE ?? 50);
  maxUserSongs = Number(process.env.QUEUE_MAX_USER_SONGS ?? 100);
  persistenceFile = process.env.QUEUE_DATA_FILE ?? path.resolve(process.cwd(), 'data', 'queue-data.json');
  persistenceIntervalMs = 60000; // 每 1 分钟保存一次
}

class PlayerConfig {
  maxPlaylistImportSize = Number(process.env.PLAYLIST_IMPORT_LIMIT ?? 100);
  voteSkipEnabled = false;
  voteSkipThreshold = 0.5;
  voteSkipWaitTime = 15;
}

class ChatConfig {
  maxHistorySize = Number(process.env.CHAT_HISTORY_LIMIT ?? 1000);
  minIntervalMs = Number(process.env.CHAT_MIN_INTERVAL ?? 1000);
  maxMessageLength = Number(process.env.CHAT_MAX_LENGTH ?? 200);
}

class CacheConfig {
  maxSizeBytes = parseSize(process.env.CACHE_MAX_SIZE, 1024 ** 3); // 默认 1GB
}

class AuthConfig {
  rateLimitEnabled = (process.env.AUTH_RATE_LIMIT_ENABLED ?? 'true') !== 'false';
  maxAttempts = Number(process.env.AUTH_MAX_ATTEMPTS ?? 5);
  windowSeconds = Number(process.env.AUTH_WINDOW_SECONDS ?? 60);
  blockDurationSeconds = Number(process.env.AUTH_BLOCK_DURATION ?? 300);
}

class NeteaseApiConfig {
  baseUrl = process.env.NETEASE_API_URL ?? 'http://netease-api:3000';
  cookie = process.env.NETEASE_COOKIE ?? '';
  quality = process.env.NETEASE_QUALITY ?? 'exhigh';
  enabled = (process.env.NETEASE_ENABLED ?? 'true') !== 'false';
}

class BilibiliApiConfig {
  baseUrl = process.env.BILIBILI_BASE_URL ?? 'https://api.bilibili.com';
  /** B站账号完整 Cookie（含 buvid3/SESSDATA/bili_jct 等），取代旧版 SESSDATA */
  cookie = process.env.BILIBILI_COOKIE ?? '';
  enabled = (process.env.BILIBILI_ENABLED ?? 'true') !== 'false';
}

/** 直播流（radio）模块配置 */
class StreamConfig {
  /** 最大同时连接的收听者数量（按连接数，非唯一 IP） */
  maxClients = Number(process.env.STREAM_MAX_CLIENTS ?? 100);
  /** 每个收听者的缓冲队列容量（块数），chunkSizeBytes * bufferChunks ≈ 缓冲时长 */
  bufferChunks = Number(process.env.STREAM_BUFFER_CHUNKS ?? 32);
  /** ffmpeg 输出的分块大小（字节），默认 16KB */
  chunkSizeBytes = Number(process.env.STREAM_CHUNK_SIZE_BYTES ?? 16384);
  /** seek 判定阈值（毫秒）：与实时进度的漂移超过该值才重启转码 */
  seekThresholdMs = Number(process.env.STREAM_SEEK_THRESHOLD_MS ?? 3000);
  /** 流响应超时（毫秒），默认 24h。Node/Express 默认无 async 超时，但代理/客户端可能依赖此语义 */
  emitterTimeoutMs = Number(process.env.STREAM_EMITTER_TIMEOUT_MS ?? 24 * 60 * 60 * 1000);
}

export class AppConfig {
  port = Number(process.env.PORT ?? 8080);
  host = process.env.SERVER_IP ?? process.env.HOST ?? '0.0.0.0';

  adminPassword = process.env.ADMIN_PASSWORD ?? 'admin123';
  baseUrl = process.env.BASE_URL ?? 'http://localhost:8080';
  authorName = process.env.APP_AUTHOR_NAME ?? 'ThorNex';
  backWords = process.env.APP_BACK_WORDS ?? 'THORNEX';
  ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg'; // 默认使用环境变量中的 ffmpeg

  /** 前端构建产物目录（SPA 静态资源） */
  staticDir = process.env.STATIC_DIR ?? path.resolve(process.cwd(), '..', 'music-party-web', 'dist');
  /** 本地媒体缓存目录（对应原 LocalResourceConfig.CACHE_DIR） */
  cacheDir = process.env.CACHE_DIR ?? path.resolve(process.cwd(), 'cached_media');

  queue = new QueueConfig();
  player = new PlayerConfig();
  chat = new ChatConfig();
  cache = new CacheConfig();
  auth = new AuthConfig();
  netease = new NeteaseApiConfig();
  bilibili = new BilibiliApiConfig();
  stream = new StreamConfig();
}

export const appConfig = new AppConfig();
