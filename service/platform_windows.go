package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"vibescreen.local/service/internal/winbrand"

	"github.com/getlantern/systray"
	"golang.org/x/sys/windows"
)

var kernel = windows.NewLazySystemDLL("kernel32.dll")
var user32 = windows.NewLazySystemDLL("user32.dll")
var shell32 = windows.NewLazySystemDLL("shell32.dll")

func wide(s string) *uint16    { p, _ := windows.UTF16PtrFromString(s); return p }
func hideWindow(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }
func reportError(e error) {
	user32.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(wide(e.Error()))), uintptr(unsafe.Pointer(wide("VibeScreen"))), 16)
}
func openConsole(link string) error {
	v, _, e := shell32.NewProc("ShellExecuteW").Call(0, uintptr(unsafe.Pointer(wide("open"))), uintptr(unsafe.Pointer(wide(link))), 0, 0, 1)
	if v <= 32 {
		return fmt.Errorf("Windows 无法打开控制台（ShellExecute 状态 %d）：%w", v, e)
	}
	return nil
}
func protect(data []byte) ([]byte, error)   { return crypt(data, true) }
func unprotect(data []byte) ([]byte, error) { return crypt(data, false) }
func crypt(data []byte, enc bool) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("主机状态文件为空")
	}
	in := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var out windows.DataBlob
	var err error
	if enc {
		err = windows.CryptProtectData(&in, nil, nil, 0, nil, 1, &out)
	} else {
		err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, 1, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return append([]byte(nil), unsafe.Slice(out.Data, out.Size)...), nil
}
func lockHostDirectory(dir string) (func(), error) {
	path, err := windows.UTF16PtrFromString(filepath.Join(dir, "host.lock"))
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(path, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil,
		windows.OPEN_ALWAYS, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, fmt.Errorf("无法独占主机授权目录，请检查其他托盘实例及目录权限：%w", err)
	}
	return func() { windows.CloseHandle(handle) }, nil
}

func desktop(tray, background bool, assets string) error {
	base, err := os.UserCacheDir()
	if err != nil || !filepath.IsAbs(base) {
		return errors.New("当前用户缺少有效的 LOCALAPPDATA 绝对路径")
	}
	dir := filepath.Join(base, "VibeScreen")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if !tray {
		return supervise(dir, assets, background)
	}
	unlock, err := lockHostDirectory(dir)
	if err != nil {
		return err
	}
	defer unlock()
	h, err := openHost(dir, assets)
	if err != nil {
		return err
	}
	link, shutdown, err := h.adminServer()
	if err != nil {
		return err
	}
	defer shutdown()
	secured, err := protect([]byte(link))
	if err != nil {
		return err
	}
	locator := filepath.Join(dir, "console.dat")
	if err = os.WriteFile(locator+".new", secured, 0600); err != nil {
		return err
	}
	if err = os.Rename(locator+".new", locator); err != nil {
		return err
	}
	defer os.Remove(locator)
	h.mu.Lock()
	err = h.restartLocked()
	if err != nil {
		h.pauseOnFailureLocked(err)
	}
	h.mu.Unlock()
	done := make(chan struct{})
	defer close(done)
	go h.powerLoop(done)
	showConsole := func() {
		if err := openConsole(link); err != nil {
			reportError(err)
		}
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	menu := windows.NewLazyDLL(filepath.Join(filepath.Dir(exe), "VibeScreenTray.dll")).NewProc("RunTrayLoop")
	if err := menu.Find(); err != nil {
		return fmt.Errorf("load tray menu: %w", err)
	}
	systray.Register(func() {
		systray.SetIcon(winbrand.Icon)
		systray.SetTooltip("VibeScreen")
		status := systray.AddMenuItem("VibeScreen", "")
		status.Disable()
		show := systray.AddMenuItem("打开控制台", "服务器配置与设备配对")
		pause := systray.AddMenuItem("暂停远控", "关闭所有控制连接")
		systray.AddSeparator()
		quit := systray.AddMenuItem("退出", "退出至下次手动或登录启动")
		if !background {
			go showConsole()
		}
		go func() {
			t := time.NewTicker(time.Second)
			defer t.Stop()
			last := ""
			var previous *peer
			for {
				select {
				case <-done:
					return
				case <-show.ClickedCh:
					go showConsole()
				case <-pause.ClickedCh:
					if e := h.change("paused", nil); e != nil {
						go reportError(e)
					}
				case <-quit.ClickedCh:
					systray.Quit()
					return
				case <-t.C:
					h.mu.Lock()
					label := h.status
					active := h.active
					if active != nil {
						label = "正在控制 · " + h.state.Devices[active.key].Name
					}
					h.mu.Unlock()
					if label != last {
						status.SetTitle(label)
						systray.SetTooltip("VibeScreen · " + label)
						last = label
					}
					if active != nil && active != previous {
						balloon(label)
					}
					previous = active
				}
			}
		}()
	}, func() { h.mu.Lock(); h.stopLocked(); h.mu.Unlock() })
	code, _, _ := menu.Call(trayWindow())
	if code != 0 {
		return fmt.Errorf("run tray menu: %w", syscall.Errno(code))
	}
	return nil
}
func supervise(dir, assets string, background bool) error {
	mutex, e := windows.CreateMutex(nil, false, wide("Local\\VibeScreen.Supervisor"))
	if mutex != 0 {
		defer windows.CloseHandle(mutex)
	}
	if errors.Is(e, windows.ERROR_ALREADY_EXISTS) {
		if !background {
			for i := 0; i < 15; i++ {
				b, err := os.ReadFile(filepath.Join(dir, "console.dat"))
				if err == nil {
					v, err := unprotect(b)
					if err != nil {
						return fmt.Errorf("无法解密当前用户的控制台入口：%w", err)
					}
					return openConsole(string(v))
				}
				if !os.IsNotExist(err) {
					return fmt.Errorf("无法读取控制台入口：%w", err)
				}
				time.Sleep(200 * time.Millisecond)
			}
			return errors.New("控制台仍在启动，请稍后从托盘打开")
		}
		return nil
	}
	if e != nil {
		return e
	}
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	for attempt := 0; attempt < 3; attempt++ {
		args := []string{"-tray", "-assets", assets}
		if background || attempt > 0 {
			args = append(args, "-background")
		}
		cmd := exec.Command(exe, args...)
		hideWindow(cmd)
		if e = cmd.Run(); e == nil {
			return nil
		}
		unlock, lockErr := lockHostDirectory(dir)
		if lockErr != nil {
			return lockErr
		}
		h, readErr := openHost(dir, assets)
		unlock()
		if readErr != nil {
			return readErr
		}
		h.note("host", fmt.Sprintf("托盘意外退出（第 %d 次）", attempt+1))
		if h.state.Mode == "paused" {
			return e
		}
		if attempt < 2 {
			time.Sleep(2 * time.Second)
		}
	}
	return fmt.Errorf("连续三次启动失败，已停止自动恢复：%w", e)
}
func (h *host) powerLoop(done <-chan struct{}) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	power := kernel.NewProc("GetSystemPowerStatus")
	set := kernel.NewProc("SetThreadExecutionState")
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	defer set.Call(0x80000000)
	for {
		var p [12]byte
		r, _, _ := power.Call(uintptr(unsafe.Pointer(&p[0])))
		h.mu.Lock()
		enabled := h.state.Mode != "paused" && h.runtimeStop != nil && h.state.Config.KeepAwake
		h.mu.Unlock()
		flags := uintptr(0x80000000)
		if enabled && r != 0 && p[0] == 1 {
			flags |= 1
		}
		set.Call(flags)
		select {
		case <-done:
			return
		case <-t.C:
		}
	}
}

func trayWindow() uintptr {
	var wnd uintptr
	for {
		wnd, _, _ = user32.NewProc("FindWindowExW").Call(0, wnd, uintptr(unsafe.Pointer(wide("SystrayClass"))), 0)
		if wnd == 0 {
			return 0
		}
		var pid uint32
		user32.NewProc("GetWindowThreadProcessId").Call(wnd, uintptr(unsafe.Pointer(&pid)))
		if int(pid) == os.Getpid() {
			return wnd
		}
	}
}

func balloon(message string) {
	wnd := trayWindow()
	if wnd == 0 {
		return
	}
	var n struct {
		Size                uint32
		Wnd                 uintptr
		ID, Flags, Callback uint32
		Icon                uintptr
		Tip                 [128]uint16
		State, Mask         uint32
		Info                [256]uint16
		Timeout             uint32
		Title               [64]uint16
		InfoFlags           uint32
		GUID                [16]byte
		Balloon             uintptr
	}
	n.Size = uint32(unsafe.Sizeof(n))
	n.Wnd = wnd
	n.ID = 100
	n.Flags = 16
	n.InfoFlags = 1
	v, _ := windows.UTF16FromString(message)
	copy(n.Info[:255], v)
	v, _ = windows.UTF16FromString("VibeScreen")
	copy(n.Title[:], v)
	shell32.NewProc("Shell_NotifyIconW").Call(1, uintptr(unsafe.Pointer(&n)))
}
