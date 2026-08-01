import { SystemMessageEvent } from '../events/event-bus';
import { PlayerAction } from '../enums/enums';

/** 对应 Java 的 MessageFormatter */
export function formatMessage(event: SystemMessageEvent, userName: string): string {
  const payload = event.payload ?? '';

  if (event.action == null) {
    return payload;
  }

  switch (event.action) {
    case PlayerAction.PLAY_START:
      return `正在播放来自于 ${userName} 的 ${payload}`;
    case PlayerAction.USER_JOIN:
      return `${userName} 加入了派对`;
    case PlayerAction.USER_LEAVE:
      return `${userName} 离开了派对`;
    case PlayerAction.PLAY:
      return `${userName} 恢复了播放`;
    case PlayerAction.PAUSE:
      return `${userName} 暂停了播放`;
    case PlayerAction.SKIP:
      return `${userName} 切到了下一首`;
    case PlayerAction.ADD:
      return `${userName} 添加了: ${payload}`;
    case PlayerAction.REMOVE:
      return `${userName} 移除了: ${payload}`;
    case PlayerAction.TOP:
      return `${userName} 置顶了: ${payload}`;
    case PlayerAction.LIKE:
      return `${userName} 觉得很赞`;
    case PlayerAction.IMPORT_PLAYLIST:
      return `${userName} 导入了歌单 (${payload}首)`;
    case PlayerAction.MODE_CHANGE:
      return `${userName} 切换到了${payload}`;
    case PlayerAction.RESET:
      return '系统已被重置';
    case PlayerAction.ERROR_LOAD:
      return `加载失败: ${payload}`;
    case PlayerAction.SYSTEM_MESSAGE: {
      if (event.userId != null && event.userId !== 'SYSTEM') {
        return `${userName} ${payload}`;
      }
      return payload;
    }
    default:
      return `${userName} 执行操作: ${event.action}`;
  }
}
