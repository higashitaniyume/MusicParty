/**
 * 所有枚举，与 Java 版一一对应。
 * 序列化到 JSON 时使用字符串名（与 Jackson 对 enum 的默认行为一致）。
 */

/** 缓存状态 */
export enum CacheStatus {
  PENDING = 'PENDING',
  DOWNLOADING = 'DOWNLOADING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

/** 消息类型（聊天/系统日志/点赞/开始播放） */
export enum MessageType {
  CHAT = 'CHAT',
  SYSTEM = 'SYSTEM',
  LIKE = 'LIKE',
  PLAY_START = 'PLAY_START',
}

/** 播放模式 */
export enum PlayMode {
  SEQUENTIAL = 'SEQUENTIAL', // 顺序播放
  SHUFFLE = 'SHUFFLE', // 随机播放
  REPEAT_ONE = 'REPEAT_ONE', // 单曲循环
}

/** 播放器/队列操作类型 */
export enum PlayerAction {
  PLAY = 'PLAY',
  PAUSE = 'PAUSE',
  RESUME = 'RESUME',
  SKIP = 'SKIP',
  ADD = 'ADD',
  REMOVE = 'REMOVE',
  TOP = 'TOP',
  SHUFFLE_ON = 'SHUFFLE_ON',
  SHUFFLE_OFF = 'SHUFFLE_OFF',
  IMPORT_PLAYLIST = 'IMPORT_PLAYLIST',
  LIKE = 'LIKE',
  USER_JOIN = 'USER_JOIN',
  USER_LEAVE = 'USER_LEAVE',
  PLAY_START = 'PLAY_START',
  MODE_CHANGE = 'MODE_CHANGE',
  RESET = 'RESET',
  ERROR_LOAD = 'ERROR_LOAD',
  SYSTEM_MESSAGE = 'SYSTEM_MESSAGE',
  ADMIN_TRIGGER = 'ADMIN_TRIGGER',
}

/** 队列项优先级 */
export enum Priority {
  GLOBAL_TOP = 'GLOBAL_TOP',
  USER_TOP = 'USER_TOP',
  REGULAR = 'REGULAR',
}

/** 队列中单曲状态 */
export enum QueueItemStatus {
  PENDING = 'PENDING', // 初始状态（如 B 站视频需解析/下载）
  DOWNLOADING = 'DOWNLOADING', // 正在下载缓存
  READY = 'READY', // 就绪，随时可播
  PLAYING = 'PLAYING', // 当前正在播放
  FAILED = 'FAILED', // 解析或下载失败
}

/** 置顶操作结果 */
export enum TopResult {
  NONE = 'NONE', // 操作失败
  GLOBAL = 'GLOBAL', // 全局置顶
  PERSONAL = 'PERSONAL', // 个人置顶
}

export enum SystemMessageLevel {
  INFO = 'INFO',
  WARN = 'WARN',
  ERROR = 'ERROR',
  SUCCESS = 'SUCCESS',
}
