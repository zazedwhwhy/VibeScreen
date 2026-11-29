//go:build !windows

package main

import (
	"errors"
	"os/exec"
)

func desktop(bool, bool, string) error      { return errors.New("use -relay on this platform") }
func hideWindow(*exec.Cmd)                  {}
func reportError(error)                     {}
func protect(data []byte) ([]byte, error)   { return data, nil }
func unprotect(data []byte) ([]byte, error) { return data, nil }
