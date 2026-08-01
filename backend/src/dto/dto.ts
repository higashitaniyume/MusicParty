import { MessageType, Priority, QueueItemStatus } from '../enums/enums';

/**
 * 所有 DTO，字段名与 Java record 完全一致（前端依赖这些 JSON 键名）。
 */

export interface Music {
  id: string;
  name: string;
  artists: string[];
  duration: number; // 毫秒
  platform: string;
  coverUrl: string;
}

export interface PlayableMusic extends Music {
  url: string; // 实际可播放的音频 URL
  needsProxy: boolean;
}

export interface UserSummary {
  token: string;
  sessionId: string;
  name: string;
  isGuest: boolean;
}

export interface MusicQueueItem {
  queueId: string;
  music: Music;
  enqueuedBy: UserSummary;
  status: QueueItemStatus;
  priority: Priority;
}

export interface NowPlayingInfo {
  music: PlayableMusic;
  currentPosition: number;
  enqueuedById: string | null;
  enqueuedByName: string | null;
  likedUserIds: string[];
  likeMarkers: number[];
}

export interface AppConfigSummary {
  maxQueueSize: number;
  maxHistorySize: number;
  maxUserSongs: number;
  maxPlaylistImportSize: number;
  maxChatHistorySize: number;
  minChatIntervalMs: number;
  maxChatMessageLength: number;
  neteaseEnabled: boolean;
  bilibiliEnabled: boolean;
  voteSkipEnabled: boolean;
  voteSkipThreshold: number;
  voteSkipWaitTime: number;
}

export interface PlayerState {
  nowPlaying: NowPlayingInfo | null;
  queue: MusicQueueItem[];
  playMode: string;
  isShuffle: boolean;
  isFairShuffle: boolean;
  allowOfflineShuffle: boolean;
  onlineUsers: UserSummary[];
  isPaused: boolean;
  isPauseLocked: boolean;
  isSkipLocked: boolean;
  isPlayModeLocked: boolean;
  isLoading: boolean;
  streamListenerCount: number;
  isStreamEnabled: boolean;
  isVoteSkipEnabled: boolean;
  voteSkipThreshold: number;
  voteSkipWaitTime: number;
  currentVotes: number;
  eligibleUsers: number;
  config: AppConfigSummary;
}

export interface ChatMessage {
  id: string; // UUID
  userId: string; // Token（用于区分是不是自己）
  userName: string;
  content: string;
  timestamp: number;
  type: MessageType;
}

export interface PlayerEvent {
  type: string;
  action: string;
  userId: string;
  message: string;
  payload: string | null;
}

export interface Playlist {
  id: string;
  name: string;
  coverImgUrl: string;
  trackCount: number;
  platform: string;
}

export interface UserSearchResult {
  id: string;
  name: string;
  avatarUrl: string;
  platform: string;
}

/** 内部用户对象（不对客户端直接序列化） */
export class User {
  readonly token: string;
  sessionId: string | null = null;
  name: string;
  isGuest: boolean;
  lastActiveTime: number;
  readonly bindings: Record<string, string> = {};

  constructor(token: string, sessionId: string | null, name: string) {
    this.token = token;
    this.sessionId = sessionId;
    this.name = name;
    this.isGuest = name == null || name.trim().toLowerCase().startsWith('guest') || name.trim().startsWith('游客');
    this.lastActiveTime = Date.now();
  }
}

// ---------- MusicQueueItem 工具方法（对应 Java record 的 withStatus/withPriority） ----------

export function withStatus(item: MusicQueueItem, newStatus: QueueItemStatus): MusicQueueItem {
  return { ...item, status: newStatus };
}

export function withPriority(item: MusicQueueItem, newPriority: Priority): MusicQueueItem {
  return { ...item, priority: newPriority };
}

/**
 * 构造队列项。对应 Java 的 compact constructor：
 * - priority 为空时根据 queueId 前缀做向后兼容推断（历史持久化数据）
 * - 剥离 "TOP-" / "USERTOP-" 前缀
 */
export function createQueueItem(
  queueId: string,
  music: Music,
  enqueuedBy: UserSummary,
  status: QueueItemStatus,
  priority?: Priority,
): MusicQueueItem {
  let finalPriority = priority;
  let finalId = queueId;
  if (finalPriority == null) {
    if (queueId != null && queueId.startsWith('TOP-')) {
      finalPriority = Priority.GLOBAL_TOP;
      finalId = queueId.substring(4);
    } else if (queueId != null && queueId.startsWith('USERTOP-')) {
      finalPriority = Priority.USER_TOP;
      finalId = queueId.substring(8);
    } else {
      finalPriority = Priority.REGULAR;
    }
  }
  return { queueId: finalId, music, enqueuedBy, status, priority: finalPriority };
}

// ---------- 请求 DTO ----------

export interface EnqueueRequest {
  platform: string;
  musicId: string;
}

export interface EnqueuePlaylistRequest {
  platform: string;
  playlistId: string;
}

export interface QueueActionRequest {
  queueId: string;
}

export interface RenameRequest {
  newName: string;
}

export interface BindRequest {
  platform: string;
  accountId: string;
}

export interface ChatRequest {
  content: string;
}

export interface ChatHistoryFetchRequest {
  offset: number;
  limit: number;
}

export interface AdminVerifyRequest {
  password: string;
}

export interface AdminLockRequest {
  type: string;
  locked: boolean;
}

export interface AdminPlayerActionRequest {
  action: string;
}

export interface AdminRoomPasswordRequest {
  password: string | null;
}

export interface AdminClearRequest {
  target: string;
}

export interface AdminCookieRequest {
  platform: string;
  value: string;
}

export interface AdminStreamRequest {
  enabled: boolean;
}

export interface AdminConfigUpdateRequest {
  maxSize?: number | null;
  historySize?: number | null;
  maxUserSongs?: number | null;
  maxPlaylistImportSize?: number | null;
  maxChatHistorySize?: number | null;
  minChatIntervalMs?: number | null;
  maxChatMessageLength?: number | null;
  neteaseEnabled?: boolean | null;
  bilibiliEnabled?: boolean | null;
  voteSkipEnabled?: boolean | null;
  voteSkipThreshold?: number | null;
  voteSkipWaitTime?: number | null;
}
