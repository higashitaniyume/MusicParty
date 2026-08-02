// src/composables/useAudio.js

import { ref, onMounted, onUnmounted, watch } from 'vue';
import { useToast } from './useToast';

// 静音 WAV（data-URI，无需网络加载）
// 仅用于保活音轨（AudioEngine，非 iOS 平台）。
// 注意：不能用来做 iOS 手势解锁 —— 播放静音音频会把 iOS 音频会话锁进"无声播放"状态，
// 之后 play() 全部"成功"但不出声，且前端检测不到。iOS 解锁必须播放真实音频。
export const SILENT_WAV = 'data:audio/wav;base64,UklGRjIAAABXQVZFRm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YRAAAAAAAAAAAAAAAAD//w==';

export function useAudio(audioRef, playerStore) {
    const localProgress = ref(0);
    const isBuffering = ref(false);
    const retryCount = ref(0);
    const isErrorState = ref(false);
    // iOS 自动播放被拦截（服务器在播但音频元素起不来）→ 播放器显示"恢复播放"按钮
    const isPlayBlocked = ref(false);
    const { info, error, success } = useToast();
    let syncTimer = null;
    let wakeLock = null;
    let stuckTicks = 0;

    // 请求唤醒锁 (防止 WebSocket 断连)
    const requestWakeLock = async () => {
        if ('wakeLock' in navigator) {
            try {
                wakeLock = await navigator.wakeLock.request('screen');
                console.log('Wake Lock active');
            } catch (err) {
                console.warn('Wake Lock request failed:', err);
            }
        }
    };

    // 释放唤醒锁
    const releaseWakeLock = async () => {
        if (wakeLock !== null) {
            await wakeLock.release();
            wakeLock = null;
        }
    };

    // 更新系统媒体中心 (锁屏控制)
    const updateMediaSession = () => {
        if (!('mediaSession' in navigator) || !playerStore.nowPlaying) return;

        const music = playerStore.nowPlaying.music;

        // 1. 设置元数据
        navigator.mediaSession.metadata = new MediaMetadata({
            title: music.name,
            artist: music.artists.join(' / '),
            artwork: [
                { src: music.coverUrl, sizes: '512x512', type: 'image/png' }
            ]
        });

        // 2. 注册控制事件 (关键：告诉系统我们支持后台控制)
        // 这样点击锁屏的下一首/暂停，会通过 WebSocket 发送给服务器
        try {
            navigator.mediaSession.setActionHandler('play', () => playerStore.togglePause());
            navigator.mediaSession.setActionHandler('pause', () => playerStore.togglePause());
            navigator.mediaSession.setActionHandler('previoustrack', null); // 暂不支持上一首
            navigator.mediaSession.setActionHandler('nexttrack', () => playerStore.playNext());
        } catch (e) {
            console.warn('Media Session actions warning:', e);
        }
    };

    // === iOS 音频解锁 ===
    // iOS Safari/WKWebView 只认真实声音：play() 必须在用户手势内同步播放"真实音频"才算数。
    // 监听页面上第一次用户手势：若有歌曲在手势内直接播；没有歌曲就什么都不做，
    // 等歌曲到达后异步 play() 会被拦（NotAllowedError）→ 播放器亮出"恢复播放"按钮，
    // 用户点击（手势）播放真实歌曲 → 解锁 + 出声，之后所有异步切歌都会被放行。
    let unlockHandlersBound = false;

    const unlockIosAudio = () => {
        const el = audioRef.value;
        if (!el) return;
        // 已有歌曲：直接在手势内播放主播放器，立即出声。
        // 若房间处于暂停，200ms 的同步循环会立刻重新暂停（短暂出声可接受）。
        if (playerStore.nowPlaying?.music?.url) {
            el.play().catch(() => {});
        }
    };

    const handleUnlockGesture = () => unlockIosAudio();

    const bindUnlockListeners = () => {
        if (unlockHandlersBound) return;
        unlockHandlersBound = true;
        // capture 阶段监听：即使子元素 stopPropagation 也能触发
        window.addEventListener('touchend', handleUnlockGesture, { capture: true, once: true });
        window.addEventListener('click', handleUnlockGesture, { capture: true, once: true });
    };

    const unbindUnlockListeners = () => {
        window.removeEventListener('touchend', handleUnlockGesture, { capture: true });
        window.removeEventListener('click', handleUnlockGesture, { capture: true });
        unlockHandlersBound = false;
    };

    // 尝试播放并处理浏览器拦截
    const safePlay = async () => {
        if (!audioRef.value || !playerStore.nowPlaying) return;

        try {
            await audioRef.value.play();
            isErrorState.value = false;
            isPlayBlocked.value = false;
            updateMediaSession();
            requestWakeLock();
        } catch (e) {
            // NotAllowedError 是浏览器由于缺乏用户交互而拦截
            if (e.name === 'NotAllowedError') {
                console.warn("Autoplay blocked. User interaction required.");
                isPlayBlocked.value = true;
                // 兜底：若解锁监听没挂上（或已被消费），在下一次用户手势时解锁并重试
                bindUnlockListeners();
            } else if (e.name !== 'AbortError') {
                console.warn("Play failed:", e);
            }
        }
    };

    // iOS 恢复播放：用户点击播放器按钮（手势内同步 play()），
    // 既解锁音频会话也立即出声 —— 这是 iOS 上唯一 100% 可靠的恢复方式
    const forcePlay = () => {
        if (!audioRef.value || !playerStore.nowPlaying) return;
        const el = audioRef.value;
        // 元素处于错误/未就绪状态时，先重新加载再播放
        if (el.error || el.readyState === 0) {
            el.load();
        }
        el.play().then(() => {
            isPlayBlocked.value = false;
            isErrorState.value = false;
            updateMediaSession();
            requestWakeLock();
        }).catch((e) => {
            if (e.name === 'NotAllowedError') {
                isPlayBlocked.value = true;
            } else if (e.name !== 'AbortError') {
                console.warn("Force play failed:", e);
            }
        });
    };

    // === 1. 监听资源加载 (canplay) ===
    // 这是修复你问题的关键：音频加载就绪后，主动判断是否需要播放
    const checkAutoPlay = () => {
        if (!playerStore.nowPlaying) return;
        isBuffering.value = false;

        if (playerStore.isPaused) {
            audioRef.value.pause();
        } else {
            safePlay();
        }
    };

    // === 2. 监听后端状态变化 ===
    watch(() => playerStore.isPaused, (newPaused) => {
        if (!audioRef.value) return;
        if (newPaused) {
            audioRef.value.pause();
            isPlayBlocked.value = false;
            navigator.mediaSession.playbackState = 'paused';
            releaseWakeLock();
        } else {
            safePlay();
            navigator.mediaSession.playbackState = 'playing';
        }
    });

    // === 3. 监听切歌 ===
    watch(() => playerStore.nowPlaying?.music?.id, () => {
        // 更新媒体中心信息 (锁屏显示)
        if ('mediaSession' in navigator && playerStore.nowPlaying) {
            const music = playerStore.nowPlaying.music;
            navigator.mediaSession.metadata = new MediaMetadata({
                title: music.name,
                artist: music.artists.join(' / '),
                artwork: [{ src: music.coverUrl, sizes: '512x512', type: 'image/png' }]
            });
        }

        retryCount.value = 0;
        isErrorState.value = false;
        // 切歌会导致 src 变化，自动触发 load -> canplay -> checkAutoPlay
        // 所以这里不需要手动 call play
        updateMediaSession();
    });

    // === 4. 错误重试机制 ===
    const handleError = () => {
        if (!playerStore.nowPlaying?.music?.url) return;

        // 忽略由切换 src 导致的中断错误
        if (audioRef.value && audioRef.value.error && audioRef.value.error.code === 20) return;

        isBuffering.value = false;
        if (retryCount.value >= 3) {
            isErrorState.value = true;
            return;
        }

        retryCount.value++;
        console.log(`Retry audio (${retryCount.value})...`);
        setTimeout(() => {
            if (audioRef.value) {
                audioRef.value.load();
                // load 完会触发 canplay，进而触发 checkAutoPlay
            }
        }, 1500);
    };

    // 页面可见性变化监听
    // 当重新回到前台时，如果发现 WebSocket 断了，应该自动重连
    // 这里主要处理 Wake Lock 的重新获取以及 Socket 的快速恢复
    const handleVisibilityChange = async () => {
        if (document.visibilityState === 'visible') {
            // 1. 尝试恢复 Wake Lock
            if (!playerStore.isPaused) {
                await requestWakeLock();
            }
            // 2. 检查连接状态，必要时重连
            playerStore.tryReconnect();
        }
    };
    
    // 网络状态监听
    const handleNetworkChange = () => {
        if (navigator.onLine) {
            console.log('[Network] Back online, checking socket...');
            playerStore.tryReconnect();
        }
    };

    // === 5. 进度条同步 ===
    onMounted(() => {
        bindUnlockListeners();
        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('online', handleNetworkChange);

        syncTimer = setInterval(() => {
            if (!playerStore.nowPlaying) {
                localProgress.value = 0;
                return;
            }

            // 1. 获取理论上的正确进度
            const targetTime = playerStore.getCurrentProgress();

            // 2. 更新 UI 绑定值 (localProgress)
            // 如果音频正在播放，直接用 audio.currentTime 作为 UI 显示源，这样最平滑
            // 如果没在播（缓冲中/暂停），用 targetTime
            if (audioRef.value && !audioRef.value.paused) {
                localProgress.value = audioRef.value.currentTime * 1000;
            } else {
                localProgress.value = targetTime;
            }

            // 自动播放被拦截检测：服务器在播，但音频元素却一直停着（iOS 常见）。
            // 覆盖两种情况：play() 被拦（元素就绪但 paused），或加载失败（error 状态）。
            // 持续约 1.6s 后标记 blocked，播放器按钮会变成"恢复播放"。
            if (!playerStore.isPaused && !isBuffering.value) {
                if (audioRef.value && audioRef.value.paused && (audioRef.value.readyState >= 2 || audioRef.value.error)) {
                    stuckTicks++;
                    if (stuckTicks >= 8) {
                        isPlayBlocked.value = true;
                    }
                } else {
                    stuckTicks = 0;
                    if (isPlayBlocked.value) isPlayBlocked.value = false;
                }
            }

            // 3. 强行同步逻辑 (纠偏)
            if (audioRef.value && !isBuffering.value && !isErrorState.value) {
                // 如果是暂停状态，强制对齐
                if (playerStore.isPaused) {
                    // 避免重复赋值导致杂音
                    if (Math.abs(audioRef.value.currentTime * 1000 - targetTime) > 200) {
                        audioRef.value.currentTime = targetTime / 1000;
                    }
                }
                // 如果是播放状态，只有偏差过大才对齐
                else {
                    const domTime = audioRef.value.currentTime * 1000;
                    // 动态调整阈值：前台 2s，后台 10s (避免后台节流导致的频繁 seek 卡顿)
                    const threshold = document.hidden ? 10000 : 2000;
                    
                    if (Math.abs(domTime - targetTime) > threshold) {
                        if (audioRef.value.readyState >= 2) {
                            console.log(`[Sync] Correcting time (${document.hidden ? 'bg' : 'fg'}): ${domTime} -> ${targetTime}`);
                            audioRef.value.currentTime = targetTime / 1000;
                        }
                    }
                }
            }
        }, 200);
    });

    onUnmounted(() => {
        unbindUnlockListeners();
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        window.removeEventListener('online', handleNetworkChange);
        clearInterval(syncTimer);
        releaseWakeLock();
    });

    return {
        localProgress,
        isBuffering,
        isErrorState,
        isPlayBlocked,
        retryCount,
        forcePlay,
        handleError,
        checkAutoPlay
    };
}