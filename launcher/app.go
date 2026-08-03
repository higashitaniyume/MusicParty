package main

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"launcher/pkg/config"
	"launcher/pkg/process"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	wails_runtime "github.com/wailsapp/wails/v2/pkg/runtime"
)

//go:embed all:bin
var embeddedBin embed.FS

type App struct {
	ctx     context.Context
	cfg     *config.AppConfig
	manager *process.ServiceManager
}

func NewApp() *App {
	return &App{
		cfg: config.LoadConfig(),
	}
}

func (a *App) LoadConfig() *config.AppConfig {
	a.cfg = config.LoadConfig()
	return a.cfg
}

func (a *App) SaveConfig(newConfig config.AppConfig) error {
	a.cfg = &newConfig
	return a.cfg.Save()
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	// 在后台运行提取，防止阻塞 UI 启动
	go a.extractAssets()
}

func (a *App) extractAssets() {
	baseDir := config.GetBaseDir()

	a.logToTerminal("[SYSTEM] Preparing environment assets...")

	// 递归提取嵌入的 bin 目录及其所有内容
	err := fs.WalkDir(embeddedBin, "bin", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}

		dest := filepath.Join(baseDir, path)

		if d.IsDir() {
			return os.MkdirAll(dest, 0755)
		}

		// 读取文件内容
		data, err := embeddedBin.ReadFile(path)
		if err != nil {
			a.logToTerminal(fmt.Sprintf("[ERROR] Failed to read embedded %s: %v", path, err))
			return err
		}

		// 只有不存在或大小不一致时才写入
		info, err := os.Stat(dest)
		if err == nil && info.Size() == int64(len(data)) {
			return nil
		}

		err = os.WriteFile(dest, data, 0755)
		if err == nil {
			a.logToTerminal(fmt.Sprintf("[SYSTEM] Extracted %s", path))
		} else {
			a.logToTerminal(fmt.Sprintf("[ERROR] Failed to write %s: %v", path, err))
		}
		return err
	})

	if err != nil {
		a.logToTerminal(fmt.Sprintf("[ERROR] Asset extraction failed: %v", err))
	} else {
		a.logToTerminal("[SYSTEM] Environment ready.")
	}
}

func (a *App) logToTerminal(msg string) {
	if a.ctx != nil {
		wails_runtime.EventsEmit(a.ctx, "log", msg)
	} else {
		fmt.Println(msg)
	}
}

func (a *App) GetServiceStatuses() map[string]bool {
	if a.manager == nil {
		return map[string]bool{
			"NETEASE_API": false,
			"NODE_SERVER": false,
		}
	}
	return a.manager.GetStatuses()
}

func (a *App) OpenBrowser(url string) {
	var err error
	switch runtime.GOOS {
	case "linux":
		err = exec.Command("xdg-open", url).Start()
	case "windows":
		err = exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	case "darwin":
		err = exec.Command("open", url).Start()
	default:
		err = fmt.Errorf("unsupported platform")
	}
	if err != nil {
		fmt.Printf("Error opening browser: %v\n", err)
	}
}

func (a *App) StartServices() {
	if a.manager != nil {
		a.StopServices()
	}
	
	a.manager = process.NewServiceManager()

	go func() {
		for logMsg := range a.manager.LogChannel {
			wails_runtime.EventsEmit(a.ctx, "log", logMsg)
		}
	}()

	binDir := a.getBinDir()

	// 1. 启动 Netease API
	// 注意：netease-api.exe 是 pkg 打包的 node 应用，会读取 PORT 环境变量并覆盖 -p 参数。
	// 通过子进程独立环境变量强制 PORT=3000（与下方 NETEASE_API_URL 一致），
	// 不能用 os.Setenv 全局设置（StartProcess 是异步 goroutine，存在读写竞态）。
	apiExe := filepath.Join(binDir, "netease-api.exe")
	if runtime.GOOS != "windows" {
		apiExe = filepath.Join(binDir, "netease-api")
	}
	a.manager.StartProcess("NETEASE_API", apiExe, []string{"-p", "3000"}, map[string]string{"PORT": "3000"})

	// 2. 启动 Node 后端 (TypeScript)
	nodeExe := filepath.Join(binDir, "node", "node.exe")
	if _, err := os.Stat(nodeExe); err != nil {
		nodeExe = "node"
	}

	serverPath := filepath.Join(binDir, "server.cjs")
	os.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	// 配置通过环境变量传入 (与 Docker 部署保持一致)
	os.Setenv("PORT", a.cfg.ServerPort)
	os.Setenv("SERVER_IP", a.cfg.ServerIP)
	os.Setenv("BASE_URL", a.cfg.BaseURL)
	os.Setenv("ADMIN_PASSWORD", a.cfg.AdminPassword)
	os.Setenv("APP_AUTHOR_NAME", a.cfg.AuthorName)
	os.Setenv("APP_BACK_WORDS", a.cfg.BackWords)
	os.Setenv("NETEASE_API_URL", "http://127.0.0.1:3000")
	os.Setenv("NETEASE_COOKIE", a.cfg.NeteaseCookie)
	os.Setenv("NETEASE_QUALITY", a.cfg.NeteaseQuality)
	os.Setenv("NETEASE_ENABLED", fmt.Sprintf("%v", a.cfg.NeteaseEnabled))
	os.Setenv("BILIBILI_COOKIE", a.cfg.BiliCookie)
	os.Setenv("BILIBILI_ENABLED", fmt.Sprintf("%v", a.cfg.BilibiliEnabled))
	os.Setenv("QUEUE_MAX_SIZE", fmt.Sprintf("%d", a.cfg.QueueMaxSize))
	os.Setenv("QUEUE_HISTORY_SIZE", fmt.Sprintf("%d", a.cfg.QueueHistorySize))
	os.Setenv("QUEUE_MAX_USER_SONGS", fmt.Sprintf("%d", a.cfg.QueueMaxUserSongs))
	os.Setenv("PLAYLIST_IMPORT_LIMIT", fmt.Sprintf("%d", a.cfg.MaxPlaylistImportSize))
	os.Setenv("CHAT_HISTORY_LIMIT", fmt.Sprintf("%d", a.cfg.ChatMaxHistorySize))
	os.Setenv("CHAT_MIN_INTERVAL", fmt.Sprintf("%d", a.cfg.ChatMinIntervalMs))
	os.Setenv("CHAT_MAX_LENGTH", fmt.Sprintf("%d", a.cfg.ChatMaxMessageLength))
	os.Setenv("CACHE_MAX_SIZE", a.cfg.CacheMaxSize)
	os.Setenv("AUTH_RATE_LIMIT_ENABLED", fmt.Sprintf("%v", a.cfg.AuthRateLimitEnabled))
	os.Setenv("AUTH_MAX_ATTEMPTS", fmt.Sprintf("%d", a.cfg.AuthMaxAttempts))
	os.Setenv("AUTH_WINDOW_SECONDS", fmt.Sprintf("%d", a.cfg.AuthWindowSeconds))
	os.Setenv("AUTH_BLOCK_DURATION", fmt.Sprintf("%d", a.cfg.AuthBlockDuration))
	os.Setenv("STATIC_DIR", filepath.Join(binDir, "static"))
	os.Setenv("CACHE_DIR", filepath.Join(binDir, "cached_media"))
	os.Setenv("QUEUE_DATA_FILE", filepath.Join(binDir, "data", "queue-data.json"))

	args := []string{serverPath}

	a.manager.StartProcess("NODE_SERVER", nodeExe, args, nil)
}

func (a *App) getBinDir() string {
	return filepath.Join(config.GetBaseDir(), "bin")
}

func (a *App) StopServices() {
	if a.manager != nil {
		a.manager.StopAll()
	}
}

func (a *App) beforeClose(ctx context.Context) (prevent bool) {
	a.StopServices()
	return false
}
