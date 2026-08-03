package process

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
)

/** 将 map 形式的环境变量转换为 "KEY=VALUE" 切片 */
func envToSlice(env map[string]string) []string {
	result := make([]string, 0, len(env))
	for k, v := range env {
		result = append(result, k+"="+v)
	}
	return result
}

type ProcessStatus struct {
	Name    string `json:"name"`
	IsAlive bool   `json:"isAlive"`
}

type ServiceManager struct {
	ctx        context.Context
	cancel     context.CancelFunc
	wg         sync.WaitGroup
	LogChannel chan string
	StatusLock sync.RWMutex
	Statuses   map[string]bool
}

func NewServiceManager() *ServiceManager {
	ctx, cancel := context.WithCancel(context.Background())
	return &ServiceManager{
		ctx:        ctx,
		cancel:     cancel,
		LogChannel: make(chan string, 100),
		Statuses:   make(map[string]bool),
	}
}

// StartProcess 启动一个服务子进程。
// extraEnv 为 nil 时继承启动器当前环境变量；否则追加到子进程环境（如给 netease-api 单独指定 PORT）。
func (m *ServiceManager) StartProcess(name string, command string, args []string, extraEnv map[string]string) {
	m.wg.Add(1)
	m.setStatus(name, true)

	go func() {
		defer m.wg.Done()
		defer m.setStatus(name, false)

		m.LogChannel <- fmt.Sprintf("[SYSTEM] Starting %s...", name)
		cmd := exec.CommandContext(m.ctx, command, args...)
		if extraEnv != nil {
			cmd.Env = append(os.Environ(), envToSlice(extraEnv)...)
		}

		// 子进程启动属性（Windows 下隐藏命令行窗口，由平台文件实现）
		cmd.SysProcAttr = newSysProcAttr()

		stdout, _ := cmd.StdoutPipe()
		stderr, _ := cmd.StderrPipe()
		
		go m.captureOutput(name, stdout)
		go m.captureOutput(name, stderr)
		
		if err := cmd.Start(); err != nil {
			m.LogChannel <- fmt.Sprintf("[%s ERROR] Failed to start: %v", name, err)
			return
		}

		// 挂入作业对象：launcher 被强杀/崩溃时系统自动终止子进程，防孤儿进程占用端口
		ensureJob()
		assignToJob(uint32(cmd.Process.Pid))

		cmd.Wait()
		m.LogChannel <- fmt.Sprintf("[SYSTEM] %s exited.", name)
	}()
}

func (m *ServiceManager) setStatus(name string, alive bool) {
	m.StatusLock.Lock()
	defer m.StatusLock.Unlock()
	m.Statuses[name] = alive
}

func (m *ServiceManager) GetStatuses() map[string]bool {
	m.StatusLock.RLock()
	defer m.StatusLock.RUnlock()
	// 返回副本防止并发问题
	res := make(map[string]bool)
	for k, v := range m.Statuses {
		res[k] = v
	}
	return res
}

func (m *ServiceManager) captureOutput(name string, r io.Reader) {
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		m.LogChannel <- fmt.Sprintf("[%s] %s", name, scanner.Text())
	}
}

func (m *ServiceManager) StopAll() {
	m.cancel()
	m.wg.Wait()
	m.LogChannel <- "[SYSTEM] All services stopped."
}
