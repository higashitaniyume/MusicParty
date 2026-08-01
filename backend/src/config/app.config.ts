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
  sessdata = process.env.BILIBILI_SESSDATA ?? '';
  enabled = (process.env.BILIBILI_ENABLED ?? 'true') !== 'false';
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
}

export const appConfig = new AppConfig();
