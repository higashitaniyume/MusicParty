<template>
  <div class="hidden">
    <!-- 主播放器 -->
    <audio
        ref="audioRef"
        :src="audioSrc"
        @error="handleError"
        @waiting="player.isBuffering = true"
        @playing="player.isBuffering = false"
        @canplay="onCanPlay"
        @seeked="onCanPlay"
        referrerpolicy="no-referrer"
    ></audio>

    <!-- 极弱音轨保活 (Keep-Alive) -->
    <audio
        v-if="ui.keepAliveEnabled && !IS_IOS"
        ref="aliveAudioRef"
        :src="SILENT_WAV"
        loop
    ></audio>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { usePlayerStore } from '../stores/player';
import { useUiStore } from '../stores/ui';
import { useAudio, SILENT_WAV } from '../composables/useAudio';
import { musicApi } from '../api/music';

const player = usePlayerStore();
const ui = useUiStore();
const audioRef = ref(null);
const aliveAudioRef = ref(null);

// iOS 上网页无法后台播放（系统会整体挂起页面），保活音轨毫无作用；
// 且 iOS 同一时刻只允许一个 audio 元素出声，循环静音音轨会抢占音频会话，
// 导致主播放器无声（曾出现：手势解锁后保活音轨成功播放，手动切歌全部没声音）。
// 因此 iOS 上完全禁用保活音轨。
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const {
  localProgress,
  isBuffering,
  isErrorState,
  isPlayBlocked,
  forcePlay,
  handleError,
  checkAutoPlay
} = useAudio(audioRef, player);

const audioSrc = computed(() => fallbackUrl.value || player.nowPlaying?.music.url || '');

// iOS 无法播放网易云 FLAC（安卓/桌面正常），自动请求 mp3 音质（higher→standard 逐级降）替代播放源。
// 只影响 iOS 本设备的 <audio>，服务器广播的状态和其他设备完全不变。
const FLAC_RE = /\.flac(\?|$)/i;
const fallbackUrl = ref('');
watch(() => [player.nowPlaying?.music?.id, player.nowPlaying?.music?.url], async ([id, url]) => {
  fallbackUrl.value = '';
  if (!id || !url || !IS_IOS || player.nowPlaying?.music?.platform !== 'netease' || !FLAC_RE.test(url)) return;
  for (const level of ['higher', 'standard']) {
    try {
      const data = await musicApi.getPlayableUrl('netease', id, level);
      // 请求期间可能已切歌，丢弃过期结果
      if (id !== player.nowPlaying?.music?.id) return;
      if (data.url && !FLAC_RE.test(data.url)) {
        fallbackUrl.value = data.url;
        return;
      }
    } catch (e) {
      console.warn(`[iOS FLAC fallback] level=${level} failed:`, e);
    }
  }
});

// 同步状态到 playerStore
watch(localProgress, (val) => {
  player.localProgress = val;
});
watch(isBuffering, (val) => {
  player.isBuffering = val;
});
watch(isErrorState, (val) => {
  player.isErrorState = val;
});
watch(isPlayBlocked, (val) => {
  player.isPlayBlocked = val;
});

// 监听播放状态以维持保活音轨
watch(() => player.isPaused, (paused) => {
  if (!paused && ui.keepAliveEnabled && !IS_IOS) {
    aliveAudioRef.value?.play().catch(() => {});
  } else {
    aliveAudioRef.value?.pause();
  }
});

// 监听音量
watch(() => ui.volume, (newVol) => {
  if (audioRef.value) {
    audioRef.value.volume = newVol;
  }
}, { immediate: true });

const onCanPlay = () => {
  player.isBuffering = false;
  checkAutoPlay();
};

onMounted(() => {
  if (audioRef.value) {
    audioRef.value.volume = ui.volume;
  }
  // 注册"恢复播放"实现：播放器按钮在用户手势内同步 play()
  player.registerForcePlay(forcePlay);
  // 初始尝试播放保活音轨
  if (!player.isPaused && ui.keepAliveEnabled && !IS_IOS) {
    if (aliveAudioRef.value) {
      aliveAudioRef.value.volume = 0.001;
      aliveAudioRef.value.play().catch(() => {});
    }
  }
});

onUnmounted(() => {
  player.registerForcePlay(null);
});
</script>