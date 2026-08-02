import { Music, PlayableMusic, Playlist, UserSearchResult } from '../../dto/dto';

/** 音乐平台 API 抽象，对应原 IMusicApiService */
export interface IMusicApiService {
  getPlatformName(): string;
  searchMusic(keyword: string): Promise<Music[]>;
  getPlayableMusic(musicId: string, level?: string): Promise<PlayableMusic>;
  getUserPlaylists(userId: string): Promise<Playlist[]>;
  getPlaylistMusics(playlistId: string, offset: number, limit: number): Promise<Music[]>;
  searchUsers(keyword: string): Promise<UserSearchResult[]>;
  getLyric(musicId: string): Promise<string>;
  prefetchMusic?(musicId: string): void;
}
