package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestEmbeddedAssets(t *testing.T) {
	mux := http.NewServeMux()
	if err := registerAssets(mux); err != nil {
		t.Fatal(err)
	}
	for _, url := range []string{"/", "/script.js", "/peer.js", "/stats.js", "/socket.io/socket.io.js", "/socket.io/socket.io.esm.min.js.map"} {
		req := httptest.NewRequest("GET", url, nil)
		req.Header.Set("Accept-Encoding", "gzip;q=0")
		plain := httptest.NewRecorder()
		mux.ServeHTTP(plain, req)
		if plain.Code != 200 || plain.Body.Len() == 0 || plain.Header().Get("Content-Encoding") != "" {
			t.Fatalf("unexpected response for %s: %d %v", url, plain.Code, plain.Header())
		}
		req.Header.Set("Accept-Encoding", "gzip, deflate, br")
		compressed := httptest.NewRecorder()
		mux.ServeHTTP(compressed, req)
		reader, err := gzip.NewReader(compressed.Body)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(reader)
		reader.Close()
		if err != nil || !bytes.Equal(body, plain.Body.Bytes()) {
			t.Fatalf("gzip mismatch for %s: %v", url, err)
		}
		req.Header.Set("If-None-Match", plain.Header().Get("ETag"))
		cached := httptest.NewRecorder()
		mux.ServeHTTP(cached, req)
		if cached.Code != 304 || cached.Body.Len() != 0 {
			t.Fatalf("revalidation for %s returned %d", url, cached.Code)
		}
	}
}
