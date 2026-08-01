import { User } from '../../dto/dto';

/** 聊天命令接口，对应原 ChatCommand */
export interface ChatCommand {
  /** 命令关键词（例如 "stream"） */
  getCommand(): string;
  /** 执行逻辑 */
  execute(args: string, user: User): void;
}
