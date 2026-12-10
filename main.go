package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/zishang520/socket.io/servers/socket/v3"
	"github.com/zishang520/socket.io/v3/pkg/types"
)

func run(ctx context.Context) error {
	ice, err := newICEHandler()
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	if err := registerAssets(mux); err != nil {
		return err
	}
	mux.Handle("/api/ice", ice)

	opts := socket.DefaultServerOptions()
	opts.SetServeClient(false) // The browser distribution is embedded in this binary.
	opts.SetCors(&types.Cors{Origin: "*", Methods: []string{"GET", "POST"}})
	io := socket.NewServer(nil, opts)
	registerSignaling(io)
	mux.Handle("/socket.io/", io.ServeHandler(nil))

	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		io.Close(nil)
		return err
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 90 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Printf("Server running on http://%s\n", listener.Addr())
	select {
	case err := <-done:
		io.Close(nil)
		return err
	case <-ctx.Done():
		// End long-poll requests and upgraded connections before draining HTTP.
		io.Close(nil)
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
