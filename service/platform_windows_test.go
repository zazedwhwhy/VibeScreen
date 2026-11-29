package main

import "testing"

func TestOnlyOneTrayCanOwnAHostDirectory(t *testing.T) {
	dir := t.TempDir()
	closeFirst, err := lockHostDirectory(dir)
	if err != nil {
		t.Fatal(err)
	}
	if closeSecond, err := lockHostDirectory(dir); err == nil {
		closeSecond()
		closeFirst()
		t.Fatal("two tray processes could own the same authorization store")
	}
	closeFirst()
	closeNext, err := lockHostDirectory(dir)
	if err != nil {
		t.Fatal(err)
	}
	closeNext()
}
