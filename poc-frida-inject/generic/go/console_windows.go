//go:build windows

package main

import "syscall"

func setConsoleUTF8() {
	k32 := syscall.NewLazyDLL("kernel32.dll")
	if p := k32.NewProc("SetConsoleOutputCP"); p.Find() == nil {
		p.Call(65001)
	}
	if p := k32.NewProc("SetConsoleCP"); p.Find() == nil {
		p.Call(65001)
	}
}
