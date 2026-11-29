// The release builder appends a ZIP archive to this current-user installer.
package main

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	_ "vibescreen.local/service/internal/winbrand"
)

func message(text string, flags uintptr) {
	body, _ := windows.UTF16PtrFromString(text)
	title, _ := windows.UTF16PtrFromString("VibeScreen Setup")
	windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), flags)
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if len(os.Args) == 1 {
			message(err.Error(), 16)
		}
		os.Exit(1)
	}
}
func run() error {
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	z, e := zip.OpenReader(exe)
	if e != nil {
		return e
	}
	defer z.Close()
	if len(os.Args) == 2 && os.Args[1] == "-list" {
		for _, f := range z.File {
			fmt.Println(f.Name)
		}
		return nil
	}
	temp, e := os.MkdirTemp("", "VibeScreen-setup-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(temp)
	for _, f := range z.File {
		if !filepath.IsLocal(f.Name) || strings.Contains(f.Name, "\\") || f.Mode()&os.ModeSymlink != 0 {
			return errors.New("invalid path in installer archive")
		}
		dest := filepath.Join(temp, f.Name)
		if f.FileInfo().IsDir() {
			if e = os.MkdirAll(dest, 0700); e != nil {
				return e
			}
			continue
		}
		if e = os.MkdirAll(filepath.Dir(dest), 0700); e != nil {
			return e
		}
		if e = extract(f, dest); e != nil {
			return e
		}
	}
	for _, name := range []string{"VibeScreen.exe", "vibescreen-media.exe", "VibeScreenTray.dll", "libwebrtc.dll", "web/index.html", "install.ps1", "uninstall.ps1"} {
		if _, e = os.Stat(filepath.Join(temp, name)); e != nil {
			return e
		}
	}
	if len(os.Args) == 2 && os.Args[1] == "-verify" {
		return nil
	}
	if len(os.Args) != 1 {
		return errors.New("unknown installer option")
	}
	cmd := exec.Command("powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", filepath.Join(temp, "install.ps1"))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, e := cmd.CombinedOutput()
	if e != nil {
		return fmt.Errorf("Installation failed: %s (%w)", out, e)
	}
	return nil
}
func extract(f *zip.File, dest string) error {
	in, e := f.Open()
	if e != nil {
		return e
	}
	defer in.Close()
	out, e := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	_, e = io.Copy(out, in)
	ce := out.Close()
	if e != nil {
		return e
	}
	return ce
}
