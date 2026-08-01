import { Injectable } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import { createQueueItem, Music, MusicQueueItem, UserSummary } from '../dto/dto';
import { PlayMode, Priority, QueueItemStatus, TopResult } from '../enums/enums';
import { randomUUID } from 'crypto';

/**
 * 播放队列管理，对应原 MusicQueueManager。
 * JS 单线程模型下，原 synchronized 方法天然安全。
 */
@Injectable()
export class MusicQueueManager {
  private readonly queue: MusicQueueItem[] = [];
  private readonly playHistory: Music[] = [];

  /** 公平随机播放：记录上一个播放的用户 */
  private lastPlayedUserToken = '';

  /**
   * 向队列末尾添加一首歌曲
   * @returns 队列已满或重复时返回 null
   */
  add(music: Music, enqueuedBy: UserSummary, initialStatus: QueueItemStatus): MusicQueueItem | null {
    if (this.queue.length >= appConfig.queue.maxSize) {
      return null;
    }
    if (this.isMusicInQueue(music.id)) {
      return null;
    }
    const newItem = createQueueItem(randomUUID(), music, enqueuedBy, initialStatus);
    this.queue.push(newItem);
    return newItem;
  }

  /**
   * 将指定歌曲置顶。
   * - 已全局置顶 -> NONE
   * - 个人置顶 -> 升级为全局置顶 (GLOBAL)
   * - 普通歌曲：随机模式下 -> 个人置顶 (PERSONAL)；顺序/单曲循环下 -> 全局置顶 (GLOBAL)
   */
  top(queueId: string, playMode: PlayMode): TopResult {
    const item = this.findByQueueId(queueId);
    if (item == null) return TopResult.NONE;

    // 1. 如果已经是全局置顶，不做操作
    if (item.priority === Priority.GLOBAL_TOP) {
      return TopResult.NONE;
    }

    // 2. 个人置顶 -> 升级为全局置顶（无论当前是否随机模式）
    if (item.priority === Priority.USER_TOP) {
      const idx = this.queue.indexOf(item);
      if (idx !== -1) {
        this.queue.splice(idx, 1);
        this.queue.unshift({ ...item, priority: Priority.GLOBAL_TOP });
        return TopResult.GLOBAL;
      }
      return TopResult.NONE;
    }

    // 3. 普通歌曲
    if (playMode === PlayMode.SHUFFLE) {
      // 随机模式下 -> 变为个人置顶，保持物理顺序不变（原地替换）
      const idx = this.queue.indexOf(item);
      if (idx !== -1) {
        this.queue[idx] = { ...item, priority: Priority.USER_TOP };
        return TopResult.PERSONAL;
      }
    } else {
      // 顺序模式或单曲循环下 -> 直接变为全局置顶
      const idx = this.queue.indexOf(item);
      if (idx !== -1) {
        this.queue.splice(idx, 1);
        this.queue.unshift({ ...item, priority: Priority.GLOBAL_TOP });
        return TopResult.GLOBAL;
      }
    }
    return TopResult.NONE;
  }

  /** 移除指定用户的所有点歌，返回移除的数量 */
  removeByUser(userToken: string): number {
    const toRemove = this.queue.filter((item) => item.enqueuedBy.token === userToken);
    for (const item of toRemove) {
      const idx = this.queue.indexOf(item);
      if (idx !== -1) this.queue.splice(idx, 1);
    }
    return toRemove.length;
  }

  getItem(queueId: string): MusicQueueItem | null {
    return this.findByQueueId(queueId);
  }

  remove(queueId: string): MusicQueueItem | null {
    const item = this.findByQueueId(queueId);
    if (item != null) {
      const idx = this.queue.indexOf(item);
      if (idx !== -1) this.queue.splice(idx, 1);
    }
    return item ?? null;
  }

  /**
   * 从队列中取出下一首可播放的歌曲
   * @param playMode 当前播放模式
   * @param isFairShuffle 是否启用公平随机（轮询）
   * @param allowOfflineShuffle 是否允许随机到离线用户的歌
   * @param statusMap musicId -> 状态
   * @param onlineUserTokens 在线用户的 Token 集合
   */
  pollNext(
    playMode: PlayMode,
    isFairShuffle: boolean,
    allowOfflineShuffle: boolean,
    statusMap: Map<string, QueueItemStatus>,
    onlineUserTokens: Set<string>,
  ): MusicQueueItem | null {
    if (this.queue.length === 0) {
      return this.pollFromHistory(); // 队列为空时，尝试从历史记录播放
    }

    const candidates = [...this.queue];
    const isReadyOrFailed = (item: MusicQueueItem): boolean => {
      const status = statusMap.get(item.music.id) ?? QueueItemStatus.PENDING;
      return status === QueueItemStatus.READY || status === QueueItemStatus.FAILED;
    };

    // 1. 优先处理全局置顶项
    const topItem = candidates.find((item) => item.priority === Priority.GLOBAL_TOP && isReadyOrFailed(item));
    if (topItem != null) {
      this.removeFromQueue(topItem);
      return topItem;
    }

    // 2. 移除全局置顶项，进行常规调度
    const availableItems = candidates.filter(
      (item) => item.priority !== Priority.GLOBAL_TOP && isReadyOrFailed(item),
    );
    if (availableItems.length === 0) {
      return null; // 所有歌曲都在下载中
    }

    let chosenItem: MusicQueueItem | null;
    if (playMode === PlayMode.SHUFFLE) {
      if (isFairShuffle) {
        chosenItem = this.pollNextFairShuffle(availableItems, onlineUserTokens, allowOfflineShuffle);
      } else {
        chosenItem = this.pollNextTotalShuffle(availableItems, onlineUserTokens, allowOfflineShuffle);
      }
    } else {
      // 顺序播放或单曲循环模式下切歌：直接取第一个
      chosenItem = availableItems[0];
    }

    if (chosenItem == null) {
      return null;
    }

    this.removeFromQueue(chosenItem);
    this.lastPlayedUserToken = chosenItem.enqueuedBy.token;
    return chosenItem;
  }

  /** "完全"随机播放算法：在可用歌曲池中随机抽取 */
  private pollNextTotalShuffle(
    availableItems: MusicQueueItem[],
    onlineUserTokens: Set<string>,
    allowOffline: boolean,
  ): MusicQueueItem | null {
    const pool = allowOffline
      ? availableItems
      : availableItems.filter((item) => onlineUserTokens.has(item.enqueuedBy.token));

    if (pool.length === 0) {
      return null;
    }

    // 随机模式下也要尊重用户的置顶意愿
    const userTop = pool.find((i) => i.priority === Priority.USER_TOP);
    if (userTop != null) {
      return userTop;
    }

    return pool[Math.floor(Math.random() * pool.length)];
  }

  /** "公平"随机播放算法：严格轮询 + 在线优先 + 个人置顶优先 */
  private pollNextFairShuffle(
    availableItems: MusicQueueItem[],
    onlineUserTokens: Set<string>,
    allowOffline: boolean,
  ): MusicQueueItem | null {
    // 1. 按用户分组
    const userSongsMap = new Map<string, MusicQueueItem[]>();
    for (const item of availableItems) {
      const list = userSongsMap.get(item.enqueuedBy.token) ?? [];
      list.push(item);
      userSongsMap.set(item.enqueuedBy.token, list);
    }

    const allUserTokens = [...userSongsMap.keys()];

    // 2. 筛选目标用户池
    let targetUserTokens: string[];
    if (allowOffline) {
      targetUserTokens = allUserTokens;
    } else {
      targetUserTokens = allUserTokens.filter((t) => onlineUserTokens.has(t));
    }

    if (targetUserTokens.length === 0) {
      return null;
    }

    // 3. 严格轮询逻辑
    targetUserTokens.sort();

    const lastToken = this.lastPlayedUserToken;
    let nextIndex = 0;

    if (targetUserTokens.includes(lastToken)) {
      const currentIndex = targetUserTokens.indexOf(lastToken);
      nextIndex = (currentIndex + 1) % targetUserTokens.length;
    } else {
      // 寻找 Token 排序中紧随其后的用户
      for (let i = 0; i < targetUserTokens.length; i++) {
        if (targetUserTokens[i] > lastToken) {
          nextIndex = i;
          break;
        }
      }
    }

    const selectedUserToken = targetUserTokens[nextIndex];
    const userSongs = userSongsMap.get(selectedUserToken)!;

    // 4. 检查是否有个人置顶
    const userTop = userSongs.find((i) => i.priority === Priority.USER_TOP);
    if (userTop != null) {
      return userTop;
    }

    // 5. 用户内部随机
    return userSongs[Math.floor(Math.random() * userSongs.length)];
  }

  private findByQueueId(queueId: string): MusicQueueItem | null {
    return this.queue.find((item) => item.queueId === queueId) ?? null;
  }

  /** 将播放完的歌曲加入历史记录（最新在前） */
  addToHistory(music: Music): void {
    if (music == null) return;
    const idx = this.playHistory.findIndex(
      (m) => m.id === music.id && m.platform === music.platform,
    );
    if (idx !== -1) this.playHistory.splice(idx, 1);
    this.playHistory.unshift(music);
    if (this.playHistory.length > appConfig.queue.historySize) {
      this.playHistory.pop();
    }
  }

  clearAll(): void {
    this.queue.length = 0;
    this.playHistory.length = 0;
    this.lastPlayedUserToken = '';
  }

  clearPendingQueue(): void {
    this.queue.length = 0;
  }

  getQueueSnapshot(): MusicQueueItem[] {
    return [...this.queue];
  }

  getHistorySnapshot(): Music[] {
    return [...this.playHistory];
  }

  /** 从持久化存储恢复队列和历史记录 */
  restore(loadedQueue: MusicQueueItem[] | null, loadedHistory: Music[] | null): void {
    this.queue.length = 0;
    this.playHistory.length = 0;
    this.lastPlayedUserToken = '';

    if (loadedQueue != null) {
      for (const item of loadedQueue) {
        // 兼容旧数据（TOP-/USERTOP- 前缀），与 Java compact constructor 行为一致
        this.queue.push(
          createQueueItem(item.queueId, item.music, item.enqueuedBy, item.status, item.priority),
        );
      }
    }
    if (loadedHistory != null) {
      this.playHistory.push(...loadedHistory);
    }
  }

  private isMusicInQueue(musicId: string): boolean {
    return this.queue.some((item) => item.music.id === musicId);
  }

  private removeFromQueue(item: MusicQueueItem): void {
    const idx = this.queue.indexOf(item);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  /** 当队列为空时，从历史记录随机取一首作为 AutoDJ */
  private pollFromHistory(): MusicQueueItem | null {
    if (this.playHistory.length === 0) {
      return null;
    }
    const randomSong = this.playHistory[Math.floor(Math.random() * this.playHistory.length)];

    const systemUser: UserSummary = { token: 'SYSTEM', sessionId: 'SYSTEM', name: 'AutoDJ', isGuest: false };

    // 历史记录出来的歌需要重新判断状态
    return createQueueItem(randomUUID(), randomSong, systemUser, QueueItemStatus.PENDING);
  }
}
