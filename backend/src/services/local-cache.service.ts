import { Injectable, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import { EventBus, DownloadStatusEvent } from '../events/event-bus';
import { CacheStatus } from '../enums/enums';
import { httpDownload } from '../utils/http';
import * as fs from 'fs';
import * as path from 'path';

interface CacheEntry {
  id: string;
  fileName: string | null;
  status: CacheStatus;
  size: number;
  lastAccessTime: number;
  originalUrl: string | null;
}

/**
 * 下载源：URL + 文件扩展名。
 * 扩展名随源变化（如 DASH 音频 .m4a、html5 兜底 MP4 .mp4），
 * 因此无法在提交任务时预先固定。
 */
export interface DownloadSource {
  url: string;
  extension: string;
}

interface DownloadTask {
  musicId: string;
  /** 提供下载源（URL + 扩展名）的异步函数，链接可能是动态获取的 */
  sourceProvider: () => Promise<DownloadSource>;
  headers: Record<string, string>;
}

/**
 * B 站音频本地缓存服务，对应原 LocalCacheService。
 * 单队列串行下载 + 3 秒冷却（防风控）+ LRU 容量清理。
 */
@Injectable()
export class LocalCacheService implements OnModuleInit {
  static readonly CACHE_DIR = appConfig.cacheDir;

  private static readonly DOWNLOAD_COOLDOWN_MS = 3000;

  private readonly cacheIndex = new Map<string, CacheEntry>();
  private currentTotalSize = 0;

  private readonly downloadQueue: DownloadTask[] = [];
  private queueProcessing = false;

  constructor(private readonly eventBus: EventBus) {}

  onModuleInit(): void {
    // 初始化时扫描目录，重建索引和计算大小
    if (!fs.existsSync(LocalCacheService.CACHE_DIR)) {
      fs.mkdirSync(LocalCacheService.CACHE_DIR, { recursive: true });
    }

    for (const f of fs.readdirSync(LocalCacheService.CACHE_DIR)) {
      const fullPath = path.join(LocalCacheService.CACHE_DIR, f);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      const id = f.split('.')[0];
      this.cacheIndex.set(id, {
        id,
        fileName: f,
        status: CacheStatus.COMPLETED,
        size: stat.size,
        lastAccessTime: Date.now(),
        originalUrl: null,
      });
      this.currentTotalSize += stat.size;
    }
  }

  /**
   * 提交下载任务
   * @param sourceProvider 提供下载源（URL + 扩展名）的异步函数，链接可能是动态获取的
   */
  submitDownload(
    musicId: string,
    sourceProvider: () => Promise<DownloadSource>,
    headers: Record<string, string>,
  ): void {
    const existing = this.cacheIndex.get(musicId);
    if (existing != null && existing.status === CacheStatus.COMPLETED) {
      this.touch(musicId);
      return;
    }

    // 检查是否正在处理或排队（关键去重）
    if (existing != null) {
      if (existing.status === CacheStatus.DOWNLOADING || existing.status === CacheStatus.PENDING) {
        return;
      }
    }

    // 初始化条目
    this.cacheIndex.set(musicId, {
      id: musicId,
      fileName: null,
      status: CacheStatus.PENDING,
      size: 0,
      lastAccessTime: Date.now(),
      originalUrl: null,
    });

    this.eventBus.publish('downloadStatus', new DownloadStatusEvent(musicId));

    this.downloadQueue.push({ musicId, sourceProvider, headers });
    void this.processQueue();
  }

  private async processQueue(): Promise<void> {
    if (this.queueProcessing) return;
    this.queueProcessing = true;

    try {
      while (this.downloadQueue.length > 0) {
        const task = this.downloadQueue.shift()!;
        try {
          await this.processTask(task);
        } catch (e) {
          // 吞掉异常，防止队列崩溃
        }
        // 关键：强制冷却时间，防止风控
        await new Promise((resolve) => setTimeout(resolve, LocalCacheService.DOWNLOAD_COOLDOWN_MS));
      }
    } finally {
      this.queueProcessing = false;
    }
  }

  private async processTask(task: DownloadTask): Promise<void> {
    const entry = this.cacheIndex.get(task.musicId);
    // 双重检查：如果任务在排队期间被移除了，就跳过
    if (entry == null) return;

    entry.status = CacheStatus.DOWNLOADING;
    this.eventBus.publish('downloadStatus', new DownloadStatusEvent(task.musicId));

    try {
      const source = await task.sourceProvider();
      entry.originalUrl = source.url;
      const fileName = task.musicId + source.extension;
      entry.fileName = fileName;
      const destPath = path.join(LocalCacheService.CACHE_DIR, fileName);

      const chunks: Buffer[] = [];
      await httpDownload(source.url, task.headers, (chunk) => chunks.push(chunk));

      fs.writeFileSync(destPath, Buffer.concat(chunks));
      const size = fs.statSync(destPath).size;
      entry.size = size;
      entry.status = CacheStatus.COMPLETED;
      this.currentTotalSize += size;
      this.eventBus.publish('downloadStatus', new DownloadStatusEvent(task.musicId));
      this.ensureCapacity();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[CACHE] Download failed for ${task.musicId}: ${msg}`);
      entry.status = CacheStatus.FAILED;
      this.eventBus.publish('downloadStatus', new DownloadStatusEvent(task.musicId));
    }
  }

  /** LRU 清理策略 */
  private ensureCapacity(): void {
    if (this.currentTotalSize <= appConfig.cache.maxSizeBytes) return;

    const entries = [...this.cacheIndex.values()]
      .filter((e) => e.status === CacheStatus.COMPLETED)
      .sort((a, b) => a.lastAccessTime - b.lastAccessTime);

    for (const entry of entries) {
      if (this.currentTotalSize <= appConfig.cache.maxSizeBytes) return;

      if (entry.fileName != null) {
        try {
          const filePath = path.join(LocalCacheService.CACHE_DIR, entry.fileName);
          fs.rmSync(filePath, { force: true });
          this.currentTotalSize -= entry.size;
          this.cacheIndex.delete(entry.id);
        } catch (e) {
          // 删除失败，忽略
        }
      }
    }
  }

  /** 获取文件访问 URL，返回 /media/id.ext */
  getLocalUrl(musicId: string): string | null {
    const entry = this.cacheIndex.get(musicId);
    if (entry != null && entry.status === CacheStatus.COMPLETED && entry.fileName != null) {
      this.touch(musicId);
      return '/media/' + entry.fileName;
    }
    return null;
  }

  getStatus(musicId: string): CacheStatus | null {
    const entry = this.cacheIndex.get(musicId);
    return entry != null ? entry.status : null;
  }

  getCacheEntry(musicId: string): CacheEntry | null {
    return this.cacheIndex.get(musicId) ?? null;
  }

  private touch(musicId: string): void {
    const entry = this.cacheIndex.get(musicId);
    if (entry != null) {
      entry.lastAccessTime = Date.now();
    }
  }
}
