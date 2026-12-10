package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
)

//go:embed public third_party/socket.io-client/*.js*
var webFiles embed.FS

// Prepare each representation once. Conditional and range requests are handled
// by net/http and every request gets its own reader over the immutable bytes.
func assetHandler(name string, clientBundle bool) (http.HandlerFunc, error) {
	content, err := webFiles.ReadFile(name)
	if err != nil {
		return nil, err
	}
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	if _, err := writer.Write(content); err != nil {
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	contentType := mime.TypeByExtension(path.Ext(name))
	if path.Ext(name) == ".map" {
		contentType = "application/json"
	}
	tag := fmt.Sprintf(`W/"%x"`, sha256.Sum256(content))
	return func(w http.ResponseWriter, r *http.Request) {
		header := w.Header()
		header.Set("Content-Type", contentType)
		header.Set("Cache-Control", "public, max-age=0")
		header.Set("ETag", tag)
		header.Set("Vary", "Accept-Encoding")
		if clientBundle {
			header.Set("Access-Control-Allow-Origin", "*")
		}
		body := content
		if acceptsGzip(r.Header.Get("Accept-Encoding")) {
			body = compressed.Bytes()
			header.Set("Content-Encoding", "gzip")
		}
		http.ServeContent(w, r, path.Base(name), time.Time{}, bytes.NewReader(body))
	}, nil
}

func acceptsGzip(encodings string) bool {
	for coding := range strings.SplitSeq(encodings, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(coding), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if params == "" {
			return true
		}
		key, value, ok := strings.Cut(params, "=")
		quality, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
		return ok && strings.EqualFold(strings.TrimSpace(key), "q") && err == nil && quality > 0 && quality <= 1
	}
	return false
}

func registerAssets(mux *http.ServeMux) error {
	for directory, prefix := range map[string]string{"public": "/", "third_party/socket.io-client": "/socket.io/"} {
		err := fs.WalkDir(webFiles, directory, func(name string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			handler, err := assetHandler(name, prefix == "/socket.io/")
			if err != nil {
				return err
			}
			url := prefix + strings.TrimPrefix(name, directory+"/")
			mux.HandleFunc("GET "+url, handler)
			if url == "/index.html" {
				mux.HandleFunc("GET /{$}", handler)
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}
