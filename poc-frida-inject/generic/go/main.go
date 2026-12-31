package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

//go:embed app.zip
var appZip []byte

func extractZip(data []byte, dst string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	cleanDst := filepath.Clean(dst)
	for _, f := range zr.File {
		name := filepath.FromSlash(f.Name)
		target := filepath.Join(cleanDst, name)
		rel, err := filepath.Rel(cleanDst, target)
		if err != nil || strings.HasPrefix(rel, "..") {
			return fmt.Errorf("非法压缩包路径: %s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			rc.Close()
			return err
		}
		_, cpErr := io.Copy(out, rc)
		out.Close()
		rc.Close()
		if cpErr != nil {
			return cpErr
		}
		// Zip entries created on another OS may lack Unix mode bits; directories
		// and the node binary are normalised explicitly by the caller.
		if mode := f.Mode().Perm(); runtime.GOOS != "windows" && mode != 0 {
			_ = os.Chmod(target, mode)
		}
	}
	return nil
}

func writableDir(p string) bool {
	probe := filepath.Join(p, ".probe")
	if err := os.MkdirAll(probe, 0o755); err != nil {
		return false
	}
	_ = os.Remove(probe)
	return true
}

// chooseRuntimeBase picks the extraction root. It never defaults to C: —
// first choice is next to the exe (when the exe itself is not on C:), then
// the first writable non-C drive; an explicit --runtime-dir / env override
// wins over everything.
func chooseRuntimeBase(exeDir string, override string) (string, error) {
	if override != "" {
		return override, nil
	}
	if v := os.Getenv("WORKDADDY_FRIDA_RUNTIME_DIR"); v != "" {
		return v, nil
	}
	if runtime.GOOS == "windows" {
		exeDrive := strings.ToUpper(filepath.VolumeName(exeDir))
		if exeDrive != "" && exeDrive != "C:" {
			cand := filepath.Join(exeDir, "WorkDaddyFridaRuntime")
			if writableDir(cand) {
				return cand, nil
			}
		}
		for c := byte('D'); c <= byte('Z'); c++ {
			root := string(c) + ":\\"
			if _, err := os.Stat(root); err != nil {
				continue
			}
			cand := filepath.Join(root, "WorkDaddyFridaRuntime")
			if writableDir(cand) {
				return cand, nil
			}
		}
		return "", fmt.Errorf("未找到可用的非 C 盘解压目录；请用 --runtime-dir <目录> 或环境变量 WORKDADDY_FRIDA_RUNTIME_DIR 指定")
	}
	// macOS / Linux: keep the unpacked runtime beside the executable when that
	// directory is writable; otherwise fall back to the user's cache/data dir.
	if cand := filepath.Join(exeDir, "WorkDaddyFridaRuntime"); writableDir(cand) {
		return cand, nil
	}
	home, err := os.UserHomeDir()
	if err == nil && home != "" {
		var cand string
		if runtime.GOOS == "darwin" {
			cand = filepath.Join(home, "Library", "Application Support", "WorkDaddyFridaRuntime")
		} else if cache, e := os.UserCacheDir(); e == nil && cache != "" {
			cand = filepath.Join(cache, "WorkDaddyFridaRuntime")
		} else {
			cand = filepath.Join(home, ".cache", "WorkDaddyFridaRuntime")
		}
		if writableDir(cand) {
			return cand, nil
		}
	}
	if cache, e := os.UserCacheDir(); e == nil && cache != "" {
		if cand := filepath.Join(cache, "WorkDaddyFridaRuntime"); writableDir(cand) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("未找到可写的运行目录；请用 --runtime-dir <目录> 或环境变量 WORKDADDY_FRIDA_RUNTIME_DIR 指定")
}

func backgroundLogFile() string {
	if v := os.Getenv("WORKDADDY_FRIDA_LOG"); v != "" {
		return v
	}
	home, _ := os.UserHomeDir()
	var dir string
	switch runtime.GOOS {
	case "windows":
		base := os.Getenv("APPDATA")
		if base == "" && home != "" {
			base = filepath.Join(home, "AppData", "Roaming")
		}
		if base != "" {
			dir = filepath.Join(base, "WorkDaddy")
		}
	case "darwin":
		if home != "" {
			dir = filepath.Join(home, "Library", "Application Support", "WorkDaddy")
		}
	default:
		base := os.Getenv("XDG_CONFIG_HOME")
		if base == "" && home != "" {
			base = filepath.Join(home, ".config")
		}
		if base != "" {
			dir = filepath.Join(base, "WorkDaddy")
		}
	}
	if dir == "" {
		dir = os.TempDir()
	}
	return filepath.Join(dir, "workdaddy-frida.log")
}

func main() {
	setConsoleUTF8()

	exePath, _ := os.Executable()
	exeDir := filepath.Dir(exePath)

	// Background mode: re-launch this executable detached (hidden console on
	// Windows / new session on Unix) with stdout+stderr appended to a log file,
	// then let the caller's window close without stopping the CDP bridge.
	wantBackground := false
	hasInjectOnly := false
	for _, a := range os.Args[1:] {
		if a == "--background" || a == "-d" {
			wantBackground = true
		} else if a == "--foreground" {
			wantBackground = false
		} else if a == "--inject-only" {
			hasInjectOnly = true
		}
	}
	if wantBackground && !hasInjectOnly && os.Getenv("WORKDADDY_FRIDA_BG_CHILD") != "1" {
		childArgs := make([]string, 0, len(os.Args))
		for _, a := range os.Args[1:] {
			if a == "--background" || a == "-d" || a == "--foreground" {
				continue
			}
			childArgs = append(childArgs, a)
		}
		logFile := backgroundLogFile()
		env := append(os.Environ(), "WORKDADDY_FRIDA_BG_CHILD=1")
		pid, err := spawnBackground(exePath, childArgs, env, logFile)
		if err != nil {
			fmt.Println("转入后台失败:", err)
			pause()
			os.Exit(1)
		}
		fmt.Printf("已转入后台运行 (PID=%d)\n", pid)
		fmt.Println("日志文件:", logFile)
		fmt.Println("可以关闭本窗口，不会停止后台 CDP 服务；停止请运行 Stop-WorkDaddy-Frida 脚本。")
		return
	}

	// Parse launcher-only flags; forward the rest to the Node script.
	runtimeOverride := ""
	scriptName := "proxy-main.mjs"
	passArgs := make([]string, 0, len(os.Args)-1)
	allArgs := os.Args[1:]
	for i := 0; i < len(allArgs); i++ {
		a := allArgs[i]
		if a == "--background" || a == "-d" || a == "--foreground" {
			continue
		}
		if a == "--inject-only" {
			scriptName = "inject.mjs"
			continue
		}
		if a == "--runtime-dir" {
			if i+1 < len(allArgs) {
				runtimeOverride = allArgs[i+1]
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "--runtime-dir=") {
			runtimeOverride = strings.TrimPrefix(a, "--runtime-dir=")
			continue
		}
		passArgs = append(passArgs, a)
	}

	base, err := chooseRuntimeBase(exeDir, runtimeOverride)
	if err != nil {
		fmt.Println("运行目录选择失败:", err)
		pause()
		os.Exit(1)
	}

	sum := sha256.Sum256(appZip)
	tag := hex.EncodeToString(sum[:4])
	dir := filepath.Join(base, "app-"+tag)
	marker := filepath.Join(dir, ".ok")

	if _, err := os.Stat(marker); err != nil {
		tmp := dir + ".tmp"
		_ = os.RemoveAll(tmp)
		if err := os.MkdirAll(tmp, 0o755); err != nil {
			fmt.Println("创建目录失败:", err)
			pause()
			os.Exit(1)
		}
		if err := extractZip(appZip, tmp); err != nil {
			fmt.Println("解包失败:", err)
			pause()
			os.Exit(1)
		}
		if err := os.WriteFile(filepath.Join(tmp, ".ok"), []byte(tag), 0o644); err != nil {
			fmt.Println("写入标记失败:", err)
			pause()
			os.Exit(1)
		}
		_ = os.RemoveAll(dir)
		if err := os.Rename(tmp, dir); err != nil {
			fmt.Println("准备运行目录失败:", err)
			pause()
			os.Exit(1)
		}
		// 清理其它旧版本的解包目录（尽力而为）
		if entries, err := os.ReadDir(base); err == nil {
			for _, e := range entries {
				n := e.Name()
				if e.IsDir() && strings.HasPrefix(n, "app-") && n != "app-"+tag {
					_ = os.RemoveAll(filepath.Join(base, n))
				}
			}
		}
	}

	nodeName := "node"
	if runtime.GOOS == "windows" {
		nodeName = "node.exe"
	}
	nodeExe := filepath.Join(dir, "node", nodeName)
	script := filepath.Join(dir, "lib", scriptName)
	if _, err := os.Stat(nodeExe); err != nil {
		fmt.Println("缺少内置 Node 运行时:", err)
		pause()
		os.Exit(1)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(nodeExe, 0o755)
	}

	fmt.Println("运行目录:", dir)

	cmdArgs := append([]string{script}, passArgs...)
	cmd := exec.Command(nodeExe, cmdArgs...)
	cmd.Dir = dir
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Env = append(os.Environ(), "WBS_EXE_DIR="+exeDir)
	if os.Getenv("WORKDADDY_FRIDA_BG_CHILD") == "1" {
		applyChildNoWindow(cmd)
	}

	code := 0
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			fmt.Println("启动失败:", err)
			code = 1
		}
	} else {
		code = 0
	}
	pause()
	if code != 0 {
		os.Exit(code)
	}
}

func pause() {
	fi, err := os.Stdin.Stat()
	if err != nil || fi.Mode()&os.ModeCharDevice == 0 {
		return
	}
	fmt.Print("\n按回车键退出...")
	var b [1]byte
	_, _ = os.Stdin.Read(b[:])
}
