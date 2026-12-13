package main

import (
	"encoding/json"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type dropMeta struct {
	Name    string `json:"name"`
	Expires int64  `json:"expires"`
}

type publicServer struct{ drop string }

func runPublic() {
	s := &publicServer{drop: env("DOCS_DROP", "/var/lib/docs-drop")}
	go s.cleanupLoop()

	server := &http.Server{
		Addr:              env("DOCS_LISTEN", "127.0.0.1:8081"),
		Handler:           securityHeaders(s.routes()),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      10 * time.Minute,
		IdleTimeout:       2 * time.Minute,
	}
	log.Fatal(server.ListenAndServe())
}

func (s *publicServer) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /d/{token}", s.handleGet)
	mux.HandleFunc("POST /d/{token}", s.handlePost)
	return mux
}

func (s *publicServer) handleGet(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	if !validToken(token) {
		s.notFound(w)
		return
	}
	meta, err := s.readMeta(token)
	if err != nil || meta.Expires <= time.Now().Unix() {
		s.notFound(w)
		return
	}
	viewTmpl.Execute(w, struct{ Name, Token string }{meta.Name, token})
}

func (s *publicServer) handlePost(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	if !validToken(token) {
		s.notFound(w)
		return
	}
	taken := filepath.Join(s.drop, token+".taken")
	if err := os.Rename(filepath.Join(s.drop, token), taken); err != nil {
		s.notFound(w)
		return
	}
	meta, err := s.readMeta(token)
	if err != nil || meta.Expires <= time.Now().Unix() {
		os.Remove(taken)
		s.notFound(w)
		return
	}
	f, err := os.Open(taken)
	if err != nil {
		os.Remove(taken)
		s.notFound(w)
		return
	}
	defer f.Close()
	defer os.Remove(taken)
	defer os.Remove(filepath.Join(s.drop, token+".json"))

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": meta.Name}))
	io.Copy(w, f)
}

func (s *publicServer) readMeta(token string) (dropMeta, error) {
	var m dropMeta
	b, err := os.ReadFile(filepath.Join(s.drop, token+".json"))
	if err != nil {
		return m, err
	}
	return m, json.Unmarshal(b, &m)
}

func (s *publicServer) notFound(w http.ResponseWriter) {
	w.WriteHeader(http.StatusNotFound)
	goneTmpl.Execute(w, nil)
}

func (s *publicServer) cleanupLoop() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for range t.C {
		s.cleanup()
	}
}

func (s *publicServer) cleanup() {
	entries, err := os.ReadDir(s.drop)
	if err != nil {
		return
	}
	now := time.Now().Unix()
	for _, e := range entries {
		name := e.Name()
		switch {
		case strings.HasSuffix(name, ".json"):
			token := strings.TrimSuffix(name, ".json")
			if m, err := s.readMeta(token); err != nil || m.Expires <= now {
				os.Remove(filepath.Join(s.drop, name))
				os.Remove(filepath.Join(s.drop, token))
			}
		case strings.HasSuffix(name, ".taken"):
			if info, err := e.Info(); err == nil && time.Since(info.ModTime()) > time.Hour {
				os.Remove(filepath.Join(s.drop, name))
			}
		case strings.HasSuffix(name, ".tmp"):
			os.Remove(filepath.Join(s.drop, name))
		}
	}
}

var viewTmpl = layout(nil, false, `{{.Name}}`, `<h1>{{.Name}}</h1>
<form method="post" action="/d/{{.Token}}"><button>Download</button></form>`)

var goneTmpl = layout(nil, false, "link expired", `<p>this link has expired or was already used</p>`)
