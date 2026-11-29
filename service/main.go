package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"time"
)

func main() {
	relayMode := flag.Bool("relay", false, "Run public signaling behind HTTPS reverse proxy")
	tray := flag.Bool("tray", false, "Run the Windows tray process")
	background := flag.Bool("background", false, "Start on login without opening settings")
	check := flag.Bool("version", false, "Print version and exit")
	listen := flag.String("listen", "127.0.0.1:8787", "Relay HTTP listen address")
	exe, err := os.Executable()
	if err != nil {
		panic(err)
	}
	assets := flag.String("assets", filepath.Join(filepath.Dir(exe), "web"), "Mobile site directory")
	flag.Parse()
	if *check {
		fmt.Println("VibeScreen", version, runtime.GOOS, runtime.GOARCH)
		return
	}
	if *relayMode {
		err = runRelay(*listen, *assets)
	} else {
		err = desktop(*tray, *background, *assets)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		if !*relayMode && !*tray {
			reportError(err)
		}
		os.Exit(1)
	}
}
func mobileSite(assets string) http.Handler {
	files := http.FileServer(http.Dir(assets))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'; script-src 'self'; base-uri 'none'; object-src 'none'")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		files.ServeHTTP(w, r)
	})
}

func runRelay(listen, assets string) error {
	c := config{Origin: os.Getenv("VIBESCREEN_ORIGIN"), PublicSignal: os.Getenv("VIBESCREEN_PUBLIC_SIGNAL"), RelayToken: os.Getenv("VIBESCREEN_RELAY_TOKEN")}
	if err := c.validate(); err != nil {
		return err
	}
	if c.Origin == "" || len(c.RelayToken) < 24 || c.PublicSignal == "" {
		return errors.New("set VIBESCREEN_ORIGIN, VIBESCREEN_PUBLIC_SIGNAL and a VIBESCREEN_RELAY_TOKEN of at least 24 characters")
	}
	if _, err := os.Stat(filepath.Join(assets, "index.html")); err != nil {
		return err
	}
	origin, _ := url.Parse(c.Origin)
	pub, _ := url.Parse(c.PublicSignal)
	rel := &relay{guests: map[string]*socket{}, token: c.RelayToken, origin: c.Origin}
	meter, err := relayMeter()
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", rel.guest)
	mux.HandleFunc("/host", rel.register)
	mux.HandleFunc("/usage", func(w http.ResponseWriter, r *http.Request) { meter.serve(w, r, c.RelayToken) })
	mux.HandleFunc("/client-config.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		respond(w, obj{"publicSignal": c.PublicSignal})
	})
	mux.Handle("/", mobileSite(assets))
	srv := &http.Server{Addr: listen, ReadHeaderTimeout: 6 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != origin.Host && r.Host != pub.Host {
			http.Error(w, "invalid host", 403)
			return
		}
		w.Header().Set("Referrer-Policy", "no-referrer")
		mux.ServeHTTP(w, r)
	})}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	go meter.run(ctx)
	go func() { <-ctx.Done(); srv.Close() }()
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
