//go:build !windows

package process

import "syscall"

// 非 Windows 平台：无孤儿进程防护（子进程生命周期由 init/进程组管理）

func newSysProcAttr() *syscall.SysProcAttr { return nil }

func ensureJob() {}

func assignToJob(pid uint32) {}
