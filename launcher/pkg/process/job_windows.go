//go:build windows

package process

import (
	"log"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

/** Windows 子进程启动属性：隐藏命令行窗口（CREATE_NO_WINDOW） */
func newSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

// 作业对象（Job Object）孤儿进程防护：
// 所有服务子进程挂进同一个作业，作业带 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 标志。
// launcher 进程无论正常退出还是被强杀/崩溃，Windows 内核都会在作业最后一个句柄
// 关闭时终止作业内的所有子进程 —— 防止 netease-api.exe / node.exe 变孤儿占用端口
// （表现为下次启动 EADDRINUSE / 502）。
var (
	jobOnce    sync.Once
	jobHandle  windows.Handle
	jobEnabled bool
)

func ensureJob() {
	jobOnce.Do(func() {
		h, err := windows.CreateJobObject(nil, nil)
		if err != nil {
			log.Printf("[process] failed to create job object: %v (orphan protection disabled)", err)
			return
		}
		info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
			BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
				LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
			},
		}
		_, err = windows.SetInformationJobObject(
			h,
			uint32(windows.JobObjectExtendedLimitInformation),
			uintptr(unsafe.Pointer(&info)),
			uint32(unsafe.Sizeof(info)),
		)
		if err != nil {
			windows.CloseHandle(h)
			log.Printf("[process] failed to configure job object: %v (orphan protection disabled)", err)
			return
		}
		// 禁止句柄被子进程继承：
		// 若 node.exe 等子进程继承了 job 句柄，launcher 退出后句柄仍被持有，
		// KILL_ON_JOB_CLOSE 永远不会触发，防护失效。
		if err := windows.SetHandleInformation(h, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
			windows.CloseHandle(h)
			log.Printf("[process] failed to set job handle non-inheritable: %v (orphan protection disabled)", err)
			return
		}
		jobHandle = h
		jobEnabled = true
		log.Printf("[process] job object created (KILL_ON_JOB_CLOSE), orphan protection enabled")
	})
}

func assignToJob(pid uint32) {
	if !jobEnabled {
		return
	}
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)
	if err := windows.AssignProcessToJobObject(jobHandle, h); err != nil {
		// launcher 本身若已被放入不允许嵌套的作业中（如被某些终端/服务宿主托管），
		// 分配会失败。降级：仅失去防孤儿能力，不影响服务功能。
		log.Printf("[process] AssignProcessToJobObject failed for pid %d: %v", pid, err)
	}
}
