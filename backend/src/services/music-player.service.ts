import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import {
  AdminConfigUpdateRequest,
  AppConfigSummary,
  Music,
  MusicQueueItem,
  NowPlayingInfo,
  PlayableMusic,
  PlayerState,
  UserSummary,
  withStatus,
} from '../dto/dto';
import {
  CacheStatus,
  PlayMode,
  PlayerAction,
  QueueItemStatus,
  SystemMessageLevel,
  TopResult,
} from '../enums/enums';
import {
  DownloadStatusEvent,
  EventBus,
  PlayerStateEvent,
  QueueUpdateEvent,
  StreamStatusEvent,
  SystemMessageEvent,
  UserCountChangeEvent,
} from '../events/event-bus';
import { ApiRequestException } from '../exceptions/api-request.exception';
import { UserService } from './user.service';
import { LocalCacheService } from './local-cache.service';
import { MusicQueueManager } from './music-queue-manager.service';
import { LiveStreamService } from './stream/live-stream.service';
import { IMusicApiService } from './api/imusic-api.service';

/**
 * 播放器核心服务，对应原 MusicPlayerService。
 * 1 秒循环驱动播放状态机；JS 单线程下原子变量天然安全。
 */
@Injectable()
export class MusicPlayerService implements OnModuleInit {
  private static readonly GLOBAL_COOLDOWN_MS = 1000;
  private static readonly IDLE_RESET_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 小时

  private readonly apiServiceMap = new Map<string, IMusicApiService>();

  // --- Player State ---
  private currentMusic: PlayableMusic | null = null;
  private currentEnqueuerId: string | null = null;
  private currentEnqueuerName: string | null = null;

  // 核心计时逻辑
  private positionAnchor = 0; // 上一次更新状态时的进度(ms)
  private timestampAnchor = 0; // 上一次更新状态时的系统时间(ms)

  private playMode: PlayMode = PlayMode.SEQUENTIAL;
  private isFairShuffle = true;
  private allowOfflineShuffle = false;
  private isPaused = false;
  private isPauseLocked = false;
  private isSkipLocked = false;
  private isPlayModeLocked = false;
  private isLoading = false;
  private isStreamActive = false;

  // 投票切歌状态
  private isVoteSkipEnabled = false;
  private voteSkipThreshold = 0.5;
  private voteSkipWaitTime = 15;
  private readonly skipVotes = new Set<string>();

  private currentLikedUserIds = new Set<string>();
  private currentLikeMarkers: number[] = [];

  private lastControlTimestamp = 0;

  /** 播放尝试版本号：skip/stop 时自增，使 pending 的解析结果失效 */
  private playHeadVersion = 0;

  constructor(
    @Inject('MUSIC_API_SERVICES') apiServices: IMusicApiService[],
    private readonly userService: UserService,
    private readonly localCacheService: LocalCacheService,
    private readonly liveStreamService: LiveStreamService,
    private readonly queueManager: MusicQueueManager,
    private readonly eventBus: EventBus,
  ) {
    for (const service of apiServices) {
      this.apiServiceMap.set(service.getPlatformName(), service);
    }
  }

  onModuleInit(): void {
    // 从配置初始化投票参数
    this.isVoteSkipEnabled = appConfig.player.voteSkipEnabled;
    this.voteSkipThreshold = appConfig.player.voteSkipThreshold;
    this.voteSkipWaitTime = appConfig.player.voteSkipWaitTime;

    // 注册事件监听（对应 Java 的 @EventListener）
    this.eventBus.on<DownloadStatusEvent>('downloadStatus', (event) => this.handleDownloadEvent(event));
    this.eventBus.on<UserCountChangeEvent>('userCountChange', (event) => this.onUserCountChanged(event));
    this.eventBus.on<StreamStatusEvent>('streamStatus', (event) => this.onStreamStatusChanged(event));

    setInterval(() => this.playerLoop(), 1000);
    setInterval(() => this.cleanupIdlePlayer(), 600000); // 每 10 分钟检查一次
  }

  private playerLoop(): void {
    if (this.isPaused) {
      return;
    }

    const music = this.currentMusic;

    if (music != null) {
      const currentPos = this.calculateCurrentPosition();

      // 检查是否播放结束
      if (currentPos >= music.duration && music.duration > 0) {
        if (this.playMode === PlayMode.REPEAT_ONE) {
          // 单曲循环模式：重置进度，重新播放当前歌曲
          this.positionAnchor = 0;
          this.timestampAnchor = Date.now();
          this.broadcastFullPlayerState();
          return;
        }

        const finishedMusic: Music = {
          id: music.id,
          name: music.name,
          artists: music.artists,
          duration: music.duration,
          platform: music.platform,
          coverUrl: music.coverUrl,
        };
        this.queueManager.addToHistory(finishedMusic);

        // 清空当前，触发下一首
        this.currentMusic = null;
        this.playNextInQueue();
      }
    } else {
      if (this.userService.getOnlineUserSummaries().length === 0 && !this.isStreamActive) {
        return;
      }
      if (this.queueManager.getQueueSnapshot().length > 0) {
        this.playNextInQueue();
      }
    }
  }

  private playNextInQueue(): void {
    if (this.currentMusic != null || this.isLoading) {
      return;
    }

    const statusMap = this.buildStatusMap();
    const onlineUserTokens = this.userService.getRecentlyActiveUserTokens();

    const nextItem = this.queueManager.pollNext(
      this.playMode,
      this.isFairShuffle,
      this.allowOfflineShuffle,
      statusMap,
      onlineUserTokens,
    );

    if (nextItem == null) {
      if (this.isLoading) {
        this.isLoading = false;
      }
      this.broadcastFullPlayerState();
      return;
    }

    // 处理失败项
    if (
      nextItem.status === QueueItemStatus.FAILED ||
      (statusMap.get(nextItem.music.id) === QueueItemStatus.FAILED)
    ) {
      // B站下载失败不直接跳过：getPlayableMusic 会尝试 html5 直连兜底，
      // 兜底也失败时再由下方 getPlayableMusic 的错误处理器跳过该曲。
      if (nextItem.music.platform.toLowerCase() !== 'bilibili') {
        this.eventBus.publish(
          'systemMessage',
          new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.ERROR_LOAD, 'SYSTEM', nextItem.music.name),
        );
        this.playNextInQueue(); // 递归尝试下一首
        return;
      }
      console.warn(
        `[PLAYER] Bilibili download failed for ${nextItem.music.name}, attempting html5 direct-play rescue.`,
      );
    }

    // 增加版本号，这表示"开始一次新的播放尝试"
    const currentVersion = ++this.playHeadVersion;
    this.isLoading = true;
    this.broadcastFullPlayerState();
    this.isPaused = false;

    const service = this.getApiService(nextItem.music.platform);

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('TIMEOUT')), 10000),
    );

    Promise.race([service.getPlayableMusic(nextItem.music.id), timeout])
      .then((playableMusic) => {
        // 检查版本号是否匹配：如果在请求期间执行了 skip/stop，丢弃结果
        if (this.playHeadVersion === currentVersion) {
          this.applyNewSong(playableMusic, nextItem);
        } else {
          // 丢弃过期的播放结果
        }
      })
      .catch(() => {
        this.eventBus.publish(
          'systemMessage',
          new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.ERROR_LOAD, 'SYSTEM', nextItem.music.name),
        );
        this.isLoading = false;
        this.broadcastFullPlayerState();
        this.playNextInQueue();
      });
  }

  private calculateCurrentPosition(): number {
    if (this.currentMusic == null) return 0;
    if (this.isPaused) {
      return this.positionAnchor;
    } else {
      return this.positionAnchor + (Date.now() - this.timestampAnchor);
    }
  }

  private applyNewSong(music: PlayableMusic, queueItem: MusicQueueItem): void {
    this.currentLikedUserIds.clear();
    this.currentLikeMarkers = [];
    this.skipVotes.clear(); // 切歌时清空投票

    // 重置计时器
    this.currentMusic = music;
    this.currentEnqueuerId = queueItem.enqueuedBy.token;
    this.currentEnqueuerName = queueItem.enqueuedBy.name;

    this.positionAnchor = 0;
    this.timestampAnchor = Date.now();
    this.isPaused = false;

    this.isLoading = false;
    this.broadcastFullPlayerState();
    this.broadcastQueueUpdate();

    // 发布开始播放事件（用于聊天栏展示）
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(SystemMessageLevel.INFO, PlayerAction.PLAY_START, queueItem.enqueuedBy.token, music.name),
    );
  }

  getCurrentPlayerState(): PlayerState {
    const music = this.currentMusic;
    let nowPlaying: NowPlayingInfo | null = null;

    if (music != null) {
      nowPlaying = {
        music,
        currentPosition: this.calculateCurrentPosition(),
        enqueuedById: this.currentEnqueuerId,
        enqueuedByName: this.currentEnqueuerName,
        likedUserIds: [...this.currentLikedUserIds],
        likeMarkers: [...this.currentLikeMarkers],
      };
    }

    const onlineTokens = this.userService.getRecentlyActiveUserTokens();
    const currentVoteCount = [...this.skipVotes].filter((t) => onlineTokens.has(t)).length;
    const eligibleCount = this.calculateEligibleUsers(onlineTokens);

    const config: AppConfigSummary = {
      maxQueueSize: appConfig.queue.maxSize,
      maxHistorySize: appConfig.queue.historySize,
      maxUserSongs: appConfig.queue.maxUserSongs,
      maxPlaylistImportSize: appConfig.player.maxPlaylistImportSize,
      maxChatHistorySize: appConfig.chat.maxHistorySize,
      minChatIntervalMs: appConfig.chat.minIntervalMs,
      maxChatMessageLength: appConfig.chat.maxMessageLength,
      neteaseEnabled: appConfig.netease.enabled,
      bilibiliEnabled: appConfig.bilibili.enabled,
      voteSkipEnabled: this.isVoteSkipEnabled,
      voteSkipThreshold: this.voteSkipThreshold,
      voteSkipWaitTime: this.voteSkipWaitTime,
    };

    return {
      nowPlaying,
      queue: this.getQueueWithUpdatedStatus(),
      playMode: this.playMode,
      isShuffle: this.playMode === PlayMode.SHUFFLE,
      isFairShuffle: this.isFairShuffle,
      allowOfflineShuffle: this.allowOfflineShuffle,
      onlineUsers: this.userService.getOnlineUserSummaries(),
      isPaused: this.isPaused,
      isPauseLocked: this.isPauseLocked,
      isSkipLocked: this.isSkipLocked,
      isPlayModeLocked: this.isPlayModeLocked,
      isLoading: this.isLoading,
      streamListenerCount: this.liveStreamService.getStreamListenerCount(),
      isStreamEnabled: this.liveStreamService.isEnabled(),
      isVoteSkipEnabled: this.isVoteSkipEnabled,
      voteSkipThreshold: this.voteSkipThreshold,
      voteSkipWaitTime: this.voteSkipWaitTime,
      currentVotes: currentVoteCount,
      eligibleUsers: eligibleCount,
      config,
    };
  }

  private calculateEligibleUsers(onlineTokens: Set<string>): number {
    const enqueuerToken = this.currentEnqueuerId;
    // 必须是在线、活跃、非游客、且不是点歌者
    return this.userService
      .getOnlineUserSummaries()
      .filter((u) => !u.isGuest)
      .filter((u) => onlineTokens.has(u.token))
      .filter((u) => u.token !== enqueuerToken)
      .length;
  }

  toggleFairShuffle(sessionId: string): void {
    if (this.isRateLimited(sessionId)) return;
    this.isFairShuffle = !this.isFairShuffle;
    this.broadcastFullPlayerState();
    this.broadcastQueueUpdate(); // 可能会影响前端展示
  }

  toggleAllowOfflineShuffle(sessionId: string): void {
    if (this.isRateLimited(sessionId)) return;
    this.allowOfflineShuffle = !this.allowOfflineShuffle;
    this.broadcastFullPlayerState();
  }

  clearOfflineSongs(): number {
    const onlineTokens = this.userService.getRecentlyActiveUserTokens();
    const snapshot = this.queueManager.getQueueSnapshot();
    let removedCount = 0;
    for (const item of snapshot) {
      if (!onlineTokens.has(item.enqueuedBy.token)) {
        this.queueManager.remove(item.queueId);
        removedCount++;
      }
    }
    this.broadcastQueueUpdate();
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(
        SystemMessageLevel.WARN,
        PlayerAction.SYSTEM_MESSAGE,
        'SYSTEM',
        `管理员已清理 ${removedCount} 首离线成员的点播歌曲`,
      ),
    );
    return removedCount;
  }

  setLock(type: string, locked: boolean): void {
    let target: { set: (v: boolean) => void; get: () => boolean };
    let desc: string;
    switch (type.toUpperCase()) {
      case 'PAUSE':
        target = { set: (v) => (this.isPauseLocked = v), get: () => this.isPauseLocked };
        desc = '暂停';
        break;
      case 'SKIP':
        target = { set: (v) => (this.isSkipLocked = v), get: () => this.isSkipLocked };
        desc = '切歌';
        break;
      case 'SHUFFLE':
        target = { set: (v) => (this.isPlayModeLocked = v), get: () => this.isPlayModeLocked };
        desc = '播放模式';
        break;
      default:
        throw new Error('Unknown lock type');
    }

    const old = target.get();
    target.set(locked);
    if (old !== locked) {
      this.broadcastFullPlayerState();
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(
          SystemMessageLevel.WARN,
          PlayerAction.SYSTEM_MESSAGE,
          'SYSTEM',
          locked ? `管理员锁定了${desc}` : `管理员解锁了${desc}`,
        ),
      );
    }
  }

  setAllLocks(locked: boolean): void {
    this.isPauseLocked = locked;
    this.isSkipLocked = locked;
    this.isPlayModeLocked = locked;
    this.broadcastFullPlayerState();
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(
        SystemMessageLevel.WARN,
        PlayerAction.SYSTEM_MESSAGE,
        'SYSTEM',
        locked ? '管理员锁定了所有控制' : '管理员解锁了所有控制',
      ),
    );
  }

  enqueue(request: { platform: string; musicId: string }, sessionId: string): void {
    const enqueuer = this.userService.getUser(sessionId);
    if (enqueuer == null) return;

    // 检查平台是否启用
    if (request.platform.toLowerCase() === 'netease' && !appConfig.netease.enabled) {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, enqueuer.token, '添加失败: 网易云音乐源已被禁用'),
      );
      return;
    }
    if (request.platform.toLowerCase() === 'bilibili' && !appConfig.bilibili.enabled) {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, enqueuer.token, '添加失败: Bilibili 源已被禁用'),
      );
      return;
    }

    // 检查用户点歌数量上限
    const userSongCount = this.queueManager
      .getQueueSnapshot()
      .filter((item) => item.enqueuedBy.token === enqueuer.token).length;

    if (userSongCount >= appConfig.queue.maxUserSongs) {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(
          SystemMessageLevel.ERROR,
          PlayerAction.SYSTEM_MESSAGE,
          enqueuer.token,
          `添加失败: 您的点歌数量已达上限 (${appConfig.queue.maxUserSongs}首)`,
        ),
      );
      return;
    }

    const service = this.getApiService(request.platform);
    service
      .getPlayableMusic(request.musicId)
      .then((playableMusic) => {
        const music: Music = {
          id: playableMusic.id,
          name: playableMusic.name,
          artists: playableMusic.artists,
          duration: playableMusic.duration,
          platform: playableMusic.platform,
          coverUrl: playableMusic.coverUrl,
        };

        const initialStatus =
          request.platform.toLowerCase() === 'bilibili' ? QueueItemStatus.PENDING : QueueItemStatus.READY;
        if (request.platform.toLowerCase() === 'bilibili') {
          service.prefetchMusic?.(music.id);
        }

        const enqueuerSummary: UserSummary = {
          token: enqueuer.token,
          sessionId: enqueuer.sessionId ?? '',
          name: enqueuer.name,
          isGuest: enqueuer.isGuest,
        };

        const newItem = this.queueManager.add(music, enqueuerSummary, initialStatus);

        if (newItem != null) {
          this.broadcastQueueUpdate();
          this.eventBus.publish(
            'systemMessage',
            new SystemMessageEvent(SystemMessageLevel.SUCCESS, PlayerAction.ADD, enqueuer.token, music.name),
          );
        }
      })
      .catch((error) => {
        let msg = error instanceof Error ? error.message : String(error);
        msg = msg.includes('Could not get Bilibili video info') ? '无效资源或API受限' : msg;
        this.eventBus.publish(
          'systemMessage',
          new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, enqueuer.token, `添加失败: ${msg}`),
        );
      });
  }

  // 点赞逻辑
  likeSong(sessionId: string): void {
    const music = this.currentMusic;
    if (music == null) return;

    const token = this.getUserToken(sessionId);

    // 1. 检查去重（单人单曲一次）
    if (this.currentLikedUserIds.has(token)) return;

    // 2. 更新数据
    this.currentLikedUserIds.add(token);

    // 使用计算出的当前进度作为 Marker
    const progress = this.calculateCurrentPosition();
    this.currentLikeMarkers.push(progress);

    // 3. 广播（特效 + 进度条打点和用户列表）
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(SystemMessageLevel.SUCCESS, PlayerAction.LIKE, token, music.name),
    );
    this.broadcastFullPlayerState();
  }

  enqueuePlaylist(request: { platform: string; playlistId: string }, sessionId: string): void {
    const enqueuer = this.userService.getUser(sessionId);
    if (enqueuer == null) return;

    // 检查平台是否启用
    if (request.platform.toLowerCase() === 'netease' && !appConfig.netease.enabled) {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, enqueuer.token, '导入失败: 网易云音乐源已被禁用'),
      );
      return;
    }
    if (request.platform.toLowerCase() === 'bilibili' && !appConfig.bilibili.enabled) {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, enqueuer.token, '导入失败: Bilibili 源已被禁用'),
      );
      return;
    }

    // 检查用户点歌数量上限
    const currentCount = this.queueManager
      .getQueueSnapshot()
      .filter((item) => item.enqueuedBy.token === enqueuer.token).length;
    const maxUserSongs = appConfig.queue.maxUserSongs;

    if (currentCount >= maxUserSongs) {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, enqueuer.token, '导入失败: 您的点歌数量已达上限'),
      );
      return;
    }

    // 计算剩余配额
    const remainingQuota = maxUserSongs - currentCount;
    const importLimit = Math.min(appConfig.player.maxPlaylistImportSize, remainingQuota);

    const service = this.getApiService(request.platform);
    service
      .getPlaylistMusics(request.playlistId, 0, importLimit)
      .then((musics) => {
        let count = 0;
        const initialStatus =
          request.platform.toLowerCase() === 'bilibili' ? QueueItemStatus.PENDING : QueueItemStatus.READY;
        const enqueuerSummary: UserSummary = {
          token: enqueuer.token,
          sessionId: enqueuer.sessionId ?? '',
          name: enqueuer.name,
          isGuest: enqueuer.isGuest,
        };

        for (const music of musics) {
          if (request.platform.toLowerCase() === 'bilibili') {
            service.prefetchMusic?.(music.id);
          }
          const newItem = this.queueManager.add(music, enqueuerSummary, initialStatus);
          if (newItem != null) {
            count++;
          }
        }

        this.broadcastQueueUpdate();
        this.eventBus.publish(
          'systemMessage',
          new SystemMessageEvent(SystemMessageLevel.SUCCESS, PlayerAction.IMPORT_PLAYLIST, enqueuer.token, String(count)),
        );
      })
      .catch(() => {
        // 导入失败（例如网络错误），静默处理
      });
  }

  topSong(queueId: string, sessionId: string): void {
    // 先执行置顶操作
    const result = this.queueManager.top(queueId, this.playMode);

    if (result !== TopResult.NONE) {
      this.broadcastQueueUpdate();

      // 只有全局置顶才发送系统消息广播
      if (result === TopResult.GLOBAL) {
        const songName = this.queueManager.getItem(queueId)?.music.name ?? '未知歌曲';
        this.eventBus.publish(
          'systemMessage',
          new SystemMessageEvent(SystemMessageLevel.INFO, PlayerAction.TOP, this.getUserToken(sessionId), songName),
        );
      }

      if (this.currentMusic == null) {
        this.playNextInQueue();
      }
    }
  }

  removeSongFromQueue(queueId: string, sessionId: string): void {
    const removedItem = this.queueManager.remove(queueId);
    if (removedItem != null) {
      this.broadcastQueueUpdate();
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.INFO, PlayerAction.REMOVE, this.getUserToken(sessionId), removedItem.music.name),
      );
    }
  }

  skipToNext(sessionId: string): void {
    if (this.isRateLimited(sessionId)) return;

    // 管理员通过控制面板切歌 (SYSTEM) 或未开启投票模式，直接切歌
    if (sessionId === 'SYSTEM' || !this.isVoteSkipEnabled) {
      this.executeSkip(sessionId);
      return;
    }

    // 投票模式逻辑
    this.handleVoteSkip(sessionId);
  }

  private handleVoteSkip(sessionId: string): void {
    if (this.currentMusic == null) return;

    const user = this.userService.getUser(sessionId);
    if (user == null || user.isGuest) return;

    const token = user.token;
    const enqueuerToken = this.currentEnqueuerId;

    // 特殊逻辑：点歌者切自己的歌，视为强制切歌，不走投票逻辑，且不设 15 秒限制
    if (token === enqueuerToken) {
      this.executeSkip(sessionId);
      return;
    }

    // 1. 检查播放时长（15 秒限制，仅针对投票者）
    const currentPos = this.calculateCurrentPosition();
    if (currentPos < this.voteSkipWaitTime * 1000) {
      return;
    }

    // 2. 切换投票状态 (Toggle)
    if (this.skipVotes.has(token)) {
      this.skipVotes.delete(token);
    } else {
      this.skipVotes.add(token);
    }

    // 3. 判定是否达成条件
    this.checkVoteSkipThreshold();

    // 4. 广播状态更新（用于前端角标）
    this.broadcastFullPlayerState();
  }

  private checkVoteSkipThreshold(): void {
    const onlineTokens = this.userService.getRecentlyActiveUserTokens();
    const currentVoteCount = [...this.skipVotes].filter((t) => onlineTokens.has(t)).length;
    const eligibleCount = this.calculateEligibleUsers(onlineTokens);

    if (eligibleCount > 0 && currentVoteCount / eligibleCount >= this.voteSkipThreshold) {
      const msg = `投票切歌通过！(${currentVoteCount}/${eligibleCount} 票)，正在进入下一首。`;
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.INFO, PlayerAction.SYSTEM_MESSAGE, 'SYSTEM', msg),
      );
      this.executeSkip('SYSTEM');
    }
  }

  private executeSkip(sessionId: string): void {
    if (this.isSkipLocked && sessionId !== 'SYSTEM') {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.ERROR, PlayerAction.SYSTEM_MESSAGE, this.getUserToken(sessionId), '切歌功能已被锁定'),
      );
      return;
    }

    // 切歌时版本号自增，废弃之前的任何 pending 请求
    this.playHeadVersion++;
    this.isLoading = false;

    this.currentMusic = null;
    this.positionAnchor = 0;

    if (sessionId !== 'SYSTEM') {
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(SystemMessageLevel.INFO, PlayerAction.SKIP, this.getUserToken(sessionId), null),
      );
    }
    this.playNextInQueue();
  }

  updateConfig(request: AdminConfigUpdateRequest): void {
    const logParts: string[] = ['System configuration updated:'];

    if (request.maxSize != null) {
      appConfig.queue.maxSize = request.maxSize;
      logParts.push(`MaxQueueSize=${request.maxSize}`);
    }
    if (request.historySize != null) {
      appConfig.queue.historySize = request.historySize;
      logParts.push(`HistorySize=${request.historySize}`);
    }
    if (request.maxUserSongs != null) {
      appConfig.queue.maxUserSongs = request.maxUserSongs;
      logParts.push(`MaxUserSongs=${request.maxUserSongs}`);
    }
    if (request.maxPlaylistImportSize != null) {
      appConfig.player.maxPlaylistImportSize = request.maxPlaylistImportSize;
      logParts.push(`MaxPlaylistImportSize=${request.maxPlaylistImportSize}`);
    }
    if (request.maxChatHistorySize != null) {
      appConfig.chat.maxHistorySize = request.maxChatHistorySize;
      logParts.push(`MaxChatHistorySize=${request.maxChatHistorySize}`);
    }
    if (request.minChatIntervalMs != null) {
      appConfig.chat.minIntervalMs = request.minChatIntervalMs;
      logParts.push(`MinChatInterval=${request.minChatIntervalMs}ms`);
    }
    if (request.maxChatMessageLength != null) {
      appConfig.chat.maxMessageLength = request.maxChatMessageLength;
      logParts.push(`MaxChatMessageLength=${request.maxChatMessageLength}`);
    }
    if (request.neteaseEnabled != null) {
      appConfig.netease.enabled = request.neteaseEnabled;
      logParts.push(`NeteaseEnabled=${request.neteaseEnabled}`);
    }
    if (request.bilibiliEnabled != null) {
      appConfig.bilibili.enabled = request.bilibiliEnabled;
      logParts.push(`BilibiliEnabled=${request.bilibiliEnabled}`);
    }
    if (request.voteSkipEnabled != null) {
      this.isVoteSkipEnabled = request.voteSkipEnabled;
      logParts.push(`VoteSkipEnabled=${request.voteSkipEnabled}`);
    }
    if (request.voteSkipThreshold != null) {
      this.voteSkipThreshold = request.voteSkipThreshold;
      logParts.push(`VoteSkipThreshold=${request.voteSkipThreshold}`);
    }
    if (request.voteSkipWaitTime != null) {
      this.voteSkipWaitTime = request.voteSkipWaitTime;
      logParts.push(`VoteSkipWaitTime=${request.voteSkipWaitTime}s`);
    }

    // 关键增强：如果更新了投票相关配置，立即触发一次阈值检查
    if (this.isVoteSkipEnabled && this.currentMusic != null) {
      this.checkVoteSkipThreshold();
    }

    this.broadcastFullPlayerState();
  }

  togglePause(sessionId: string): void {
    if (this.currentMusic == null) {
      if (this.queueManager.getQueueSnapshot().length > 0) {
        this.playNextInQueue();
      }
      return;
    }
    if (this.isRateLimited(sessionId)) return;

    // 锁定检查：系统操作放行；用户操作时，只有当前是播放状态（试图暂停）且锁定时才拦截
    if (sessionId !== 'SYSTEM') {
      if (this.isPauseLocked && !this.isPaused) {
        return;
      }
    }

    // 核心：在切换状态的一瞬间，更新 Anchor
    const currentPos = this.calculateCurrentPosition();

    const newState = !this.isPaused;
    this.isPaused = newState;

    this.positionAnchor = currentPos;
    this.timestampAnchor = Date.now();

    this.broadcastFullPlayerState();
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(
        SystemMessageLevel.INFO,
        newState ? PlayerAction.PAUSE : PlayerAction.PLAY,
        this.getUserToken(sessionId),
        null,
      ),
    );
  }

  cyclePlayMode(sessionId: string): void {
    if (this.isRateLimited(sessionId)) return;
    if (this.isPlayModeLocked && sessionId !== 'SYSTEM') return;

    let next: PlayMode;
    switch (this.playMode) {
      case PlayMode.SEQUENTIAL:
        next = PlayMode.SHUFFLE;
        break;
      case PlayMode.SHUFFLE:
        next = PlayMode.REPEAT_ONE;
        break;
      case PlayMode.REPEAT_ONE:
        next = PlayMode.SEQUENTIAL;
        break;
    }
    this.playMode = next;

    this.broadcastFullPlayerState();

    // 统一格式的通知
    const modeName = next === PlayMode.SEQUENTIAL ? '顺序播放' : next === PlayMode.SHUFFLE ? '随机播放' : '单曲循环';
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(SystemMessageLevel.INFO, PlayerAction.MODE_CHANGE, this.getUserToken(sessionId), modeName),
    );
  }

  resetSystem(): void {
    this.currentMusic = null;
    this.positionAnchor = 0;
    this.timestampAnchor = 0;

    this.queueManager.clearAll();
    this.isPaused = false;
    this.playMode = PlayMode.SEQUENTIAL;
    this.isLoading = false;

    this.broadcastFullPlayerState();
    this.broadcastQueueUpdate();
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(SystemMessageLevel.WARN, PlayerAction.RESET, 'SYSTEM', null),
    );
  }

  clearQueue(): void {
    this.queueManager.clearPendingQueue();
    this.broadcastQueueUpdate();
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(SystemMessageLevel.WARN, PlayerAction.SYSTEM_MESSAGE, 'SYSTEM', '管理员已清空播放列表'),
    );
  }

  private handleDownloadEvent(event: DownloadStatusEvent): void {
    const existsInQueue = this.queueManager
      .getQueueSnapshot()
      .some((item) => item.music.id === event.musicId);

    if (existsInQueue) {
      this.broadcastQueueUpdate();
      if (this.currentMusic == null) {
        this.playNextInQueue();
      }
    }
  }

  private onUserCountChanged(event: UserCountChangeEvent): void {
    if (event.onlineUserCount === 0 && !this.isStreamActive) {
      this.enterIdleMode();
    }

    // 用户变动时重新检查投票阈值
    if (this.isVoteSkipEnabled && this.currentMusic != null) {
      this.checkVoteSkipThreshold();
      this.broadcastFullPlayerState();
    }
  }

  private onStreamStatusChanged(event: StreamStatusEvent): void {
    const hasListeners = event.hasListeners;
    this.isStreamActive = hasListeners;

    if (hasListeners) {
      // 场景 A: 列表为空，有人连入流 -> 尝试开始播放下一首
      if (this.currentMusic == null) {
        this.playNextInQueue();
      }
      // 场景 B: 正在暂停中，且网页端没人，有人连入流 -> 自动恢复播放
      else if (this.isPaused && this.userService.getOnlineUserSummaries().length === 0) {
        this.togglePause('SYSTEM');
      }
    } else {
      // 场景 C: 流用户离开，且网页端也没人 -> 进入休眠
      // 额外校验确无流连接：并发的 addListener 可能在旧监听者断开后才登记新连接，
      // 此时陈旧的 StreamStatusEvent(false) 不应把播放器误送入休眠
      if (this.userService.getOnlineUserSummaries().length === 0 && this.liveStreamService.getStreamConnectionCount() === 0) {
        this.enterIdleMode();
      }
    }
    this.broadcastFullPlayerState();
  }

  /** 进入空闲模式，停止播放 */
  private enterIdleMode(): void {
    this.isLoading = false;

    // 如果正在播放，自动暂停，记录当前进度
    if (this.currentMusic != null && !this.isPaused) {
      const currentPos = this.calculateCurrentPosition();
      if (!this.isPaused) {
        // 暂停时，更新锚点为刚才计算出的准确进度
        this.isPaused = true;
        this.positionAnchor = currentPos;
        this.timestampAnchor = Date.now();
        this.broadcastFullPlayerState();
      }
    }
  }

  /** 定时清理长时间暂停的播放器状态 */
  private cleanupIdlePlayer(): void {
    if (this.isPaused && this.currentMusic != null) {
      // 在暂停状态下，timestampAnchor 记录的是暂停开始的时间
      const pausedDuration = Date.now() - this.timestampAnchor;
      if (pausedDuration > MusicPlayerService.IDLE_RESET_TIMEOUT_MS) {
        this.currentMusic = null;
        this.positionAnchor = 0;
        this.timestampAnchor = 0;
        this.isPaused = false;
        this.broadcastFullPlayerState();
      }
    }
  }

  // ---------- Broadcasting ----------

  broadcastQueueUpdate(): void {
    this.eventBus.publish('queueUpdate', new QueueUpdateEvent(this.getQueueWithUpdatedStatus()));
  }

  broadcastFullPlayerState(): void {
    this.eventBus.publish('playerState', new PlayerStateEvent(this.getCurrentPlayerState()));
  }

  broadcastOnlineUsers(): void {
    this.broadcastFullPlayerState();
  }

  broadcastPasswordChanged(): void {
    this.eventBus.publish(
      'systemMessage',
      new SystemMessageEvent(SystemMessageLevel.WARN, PlayerAction.SYSTEM_MESSAGE, 'SYSTEM', '房间密码已更改，请重新验证'),
    );
  }

  private getQueueWithUpdatedStatus(): MusicQueueItem[] {
    return this.queueManager.getQueueSnapshot().map((item) => {
      if (item.music.platform === 'netease') {
        return item.status === QueueItemStatus.READY ? item : withStatus(item, QueueItemStatus.READY);
      }
      if (item.music.platform === 'bilibili') {
        const cacheStatus = this.localCacheService.getStatus(item.music.id);
        const newStatus = this.mapCacheStatusToEnum(cacheStatus);
        if (item.status !== newStatus) {
          return withStatus(item, newStatus);
        }
      }
      return item;
    });
  }

  private buildStatusMap(): Map<string, QueueItemStatus> {
    const statusMap = new Map<string, QueueItemStatus>();
    for (const item of this.queueManager.getQueueSnapshot()) {
      if (item.music.platform === 'bilibili') {
        statusMap.set(item.music.id, this.mapCacheStatusToEnum(this.localCacheService.getStatus(item.music.id)));
      } else {
        statusMap.set(item.music.id, QueueItemStatus.READY);
      }
    }
    return statusMap;
  }

  private mapCacheStatusToEnum(status: CacheStatus | null): QueueItemStatus {
    if (status == null) return QueueItemStatus.PENDING;
    switch (status) {
      case CacheStatus.COMPLETED:
        return QueueItemStatus.READY;
      case CacheStatus.DOWNLOADING:
        return QueueItemStatus.DOWNLOADING;
      case CacheStatus.FAILED:
        return QueueItemStatus.FAILED;
      default:
        return QueueItemStatus.PENDING;
    }
  }

  private isRateLimited(userId: string): boolean {
    const now = Date.now();
    if (now - this.lastControlTimestamp < MusicPlayerService.GLOBAL_COOLDOWN_MS) {
      return true;
    }
    this.lastControlTimestamp = now;
    return false;
  }

  getApiService(platform: string): IMusicApiService {
    const service = this.apiServiceMap.get(platform.toLowerCase());
    if (service == null) throw new ApiRequestException(`Unsupported platform: ${platform}`);
    return service;
  }

  private getUserToken(sessionId: string): string {
    if (sessionId === 'SYSTEM') return 'SYSTEM';
    return this.userService.getUser(sessionId)?.token ?? 'UNKNOWN_TOKEN';
  }

  private getUserName(sessionId: string): string {
    return this.userService.getUser(sessionId)?.name ?? 'Unknown User';
  }
}
