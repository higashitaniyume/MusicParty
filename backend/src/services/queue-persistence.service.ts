import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import { ChatMessage, Music, MusicQueueItem } from '../dto/dto';
import { ChatService } from './chat.service';
import { MusicQueueManager } from './music-queue-manager.service';
import * as fs from 'fs';
import * as path from 'path';

interface PersistentData {
  queue: MusicQueueItem[];
  history: Music[];
  chatHistory: ChatMessage[];
}

/**
 * 队列/历史/聊天记录持久化，对应原 QueuePersistenceService。
 * 文件格式与 Java 版一致（data/queue-data.json），旧数据可直接加载。
 */
@Injectable()
export class QueuePersistenceService implements OnModuleInit, OnApplicationShutdown {
  constructor(
    private readonly musicQueueManager: MusicQueueManager,
    private readonly chatService: ChatService,
  ) {}

  onModuleInit(): void {
    this.loadData();
    setInterval(() => this.saveData(), appConfig.queue.persistenceIntervalMs);
  }

  onApplicationShutdown(): void {
    this.saveData();
  }

  private saveData(): void {
    try {
      const file = this.getPersistenceFile();
      const data: PersistentData = {
        queue: this.musicQueueManager.getQueueSnapshot(),
        history: this.musicQueueManager.getHistorySnapshot(),
        chatHistory: this.chatService.getHistoryFull(),
      };

      fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
      // 保存失败，记录日志
    }
  }

  private loadData(): void {
    const file = this.getPersistenceFile();
    if (!fs.existsSync(file)) {
      return; // 没有持久化文件，全新启动
    }

    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as PersistentData;

      this.musicQueueManager.restore(
        data.queue != null ? data.queue : [],
        data.history != null ? data.history : [],
      );

      this.chatService.restore(data.chatHistory != null ? data.chatHistory : []);
    } catch (e) {
      // 加载失败，忽略（从空白开始）
    }
  }

  private getPersistenceFile(): string {
    const file = appConfig.queue.persistenceFile;
    const parent = path.dirname(file);
    if (parent !== '' && !fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }
    return file;
  }
}
