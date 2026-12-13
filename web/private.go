package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"html/template"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"filippo.io/age"
	"golang.org/x/crypto/bcrypt"
	"tailscale.com/tsnet"
)

type privateServer struct {
	state, run, drop, user, tsLogin, prefix, publicURL, ragu, borg string
	passwordHash                                                   []byte
	idle                                                           time.Duration
	whois                                                          func(ctx context.Context, remoteAddr string) (string, error)
	mu                                                             sync.Mutex
	unlocked                                                       bool
	borgPass                                                       string
	lastReq                                                        time.Time
	tmpl                                                           views
}

func runPrivate() {
	s := &privateServer{
		state:        env("DOCS_STATE", "/var/lib/docs"),
		run:          env("DOCS_RUN", "/dev/shm/docs"),
		drop:         env("DOCS_DROP", "/var/lib/docs-drop"),
		user:         os.Getenv("DOCS_USER"),
		passwordHash: []byte(os.Getenv("DOCS_PASSWORD_HASH")),
		tsLogin:      os.Getenv("DOCS_TS_LOGIN"),
		prefix:       env("DOCS_PREFIX", "/Users/maca/"),
		publicURL:    os.Getenv("DOCS_PUBLIC_URL"),
		ragu:         env("DOCS_RAGU", "ragu"),
		borg:         env("DOCS_BORG", "borg"),
		idle:         envDuration("DOCS_IDLE", 30*time.Minute),
	}
	s.tmpl = newViews(s.prefix)
	if s.user == "" || len(s.passwordHash) == 0 || s.tsLogin == "" {
		log.Fatal("DOCS_USER, DOCS_PASSWORD_HASH and DOCS_TS_LOGIN are required")
	}
	if err := os.MkdirAll(s.run, 0o700); err != nil {
		log.Fatal(err)
	}
	os.Chmod(s.run, 0o700)

	srv := &tsnet.Server{Hostname: env("DOCS_HOSTNAME", "docs"), Dir: filepath.Join(s.state, "tsnet")}
	s.whois = func(ctx context.Context, addr string) (string, error) {
		lc, err := srv.LocalClient()
		if err != nil {
			return "", err
		}
		wi, err := lc.WhoIs(ctx, addr)
		if err != nil {
			return "", err
		}
		if wi.UserProfile == nil {
			return "", errors.New("no tailscale user profile")
		}
		return wi.UserProfile.LoginName, nil
	}

	go s.idleLoop()
	ln, err := srv.ListenTLS("tcp", ":443")
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal((&http.Server{
		Handler:           securityHeaders(s.routes()),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      10 * time.Minute,
		IdleTimeout:       2 * time.Minute,
	}).Serve(ln))
}

func (s *privateServer) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.handleRoot)
	mux.HandleFunc("POST /unlock", s.handleUnlock)
	mux.HandleFunc("POST /lock", s.handleLock)
	mux.HandleFunc("POST /ask", s.handleAsk)
	mux.HandleFunc("POST /fetch", s.handleFetch)
	mux.HandleFunc("GET /file/{id}", s.handleFile)
	mux.HandleFunc("POST /share", s.handleShare)
	return s.withAuth(mux)
}

func (s *privateServer) withAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		login, err := s.whois(r.Context(), r.RemoteAddr)
		if err != nil || login != s.tsLogin {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		user, pass, ok := r.BasicAuth()
		if !ok || user != s.user || bcrypt.CompareHashAndPassword(s.passwordHash, []byte(pass)) != nil {
			w.Header().Set("WWW-Authenticate", `Basic realm="docs"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost && !sameOrigin(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		s.mu.Lock()
		s.lastReq = time.Now()
		s.mu.Unlock()
		next.ServeHTTP(w, r)
	})
}

func sameOrigin(r *http.Request) bool {
	if r.Header.Get("Sec-Fetch-Site") == "same-origin" {
		return true
	}
	if u, err := url.Parse(r.Header.Get("Origin")); err == nil {
		return u.Host == r.Host
	}
	return false
}

func (s *privateServer) credentials() (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.borgPass, s.unlocked
}

func (s *privateServer) lock() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lockLocked()
}

func (s *privateServer) lockLocked() {
	os.RemoveAll(s.run)
	os.MkdirAll(s.run, 0o700)
	s.borgPass = ""
	s.unlocked = false
}

func (s *privateServer) idleLoop() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for range t.C {
		s.mu.Lock()
		if s.unlocked && time.Since(s.lastReq) > s.idle {
			s.lockLocked()
		}
		s.mu.Unlock()
	}
}

func (s *privateServer) handleRoot(w http.ResponseWriter, r *http.Request) {
	if _, unlocked := s.credentials(); !unlocked {
		s.tmpl.unlock.Execute(w, nil)
		return
	}
	s.tmpl.question.Execute(w, nil)
}

func (s *privateServer) handleUnlock(w http.ResponseWriter, r *http.Request) {
	if err := s.unlock(r.FormValue("passphrase")); err != nil {
		s.tmpl.unlock.Execute(w, map[string]string{"Error": err.Error()})
		return
	}
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *privateServer) unlock(passphrase string) error {
	ids, err := s.decryptIdentity(passphrase)
	if err != nil {
		return err
	}
	pagesDB := filepath.Join(s.run, "ragu.db")
	if err := decryptTo(filepath.Join(s.state, "ragu.db.age"), pagesDB, ids...); err != nil {
		return err
	}
	borgPass, err := decryptBytes(filepath.Join(s.state, "borg.age"), ids...)
	if err != nil {
		os.Remove(pagesDB)
		return err
	}
	s.mu.Lock()
	s.unlocked = true
	s.borgPass = strings.TrimRight(string(borgPass), "\r\n")
	s.lastReq = time.Now()
	s.mu.Unlock()
	return nil
}

func (s *privateServer) decryptIdentity(passphrase string) ([]age.Identity, error) {
	id, err := age.NewScryptIdentity(passphrase)
	if err != nil {
		return nil, err
	}
	plain, err := decryptBytes(filepath.Join(s.state, "identity.age"), id)
	if err != nil {
		return nil, err
	}
	return age.ParseIdentities(bytes.NewReader(plain))
}

func decrypt(src string, ids ...age.Identity) (io.Reader, io.Closer, error) {
	f, err := os.Open(src)
	if err != nil {
		return nil, nil, err
	}
	r, err := age.Decrypt(f, ids...)
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return r, f, nil
}

func decryptBytes(src string, ids ...age.Identity) ([]byte, error) {
	r, c, err := decrypt(src, ids...)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return io.ReadAll(r)
}

func decryptTo(src, dst string, ids ...age.Identity) error {
	r, c, err := decrypt(src, ids...)
	if err != nil {
		return err
	}
	defer c.Close()
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, r); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

func (s *privateServer) handleLock(w http.ResponseWriter, r *http.Request) {
	s.lock()
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *privateServer) handleAsk(w http.ResponseWriter, r *http.Request) {
	if _, unlocked := s.credentials(); !unlocked {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	q := strings.TrimSpace(r.FormValue("q"))
	if q == "" {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	mode := r.FormValue("mode")
	args, ok := askArgs(mode)
	if !ok {
		http.Error(w, "bad mode", http.StatusBadRequest)
		return
	}
	cmd := exec.CommandContext(r.Context(), s.ragu, append(args, q)...)
	cmd.Env = append(os.Environ(), "RAGU_HOME="+s.run, "XDG_CACHE_HOME="+filepath.Join(s.run, "cache"))
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		s.fail(w, errors.New(strings.TrimSpace(stderr.String())))
		return
	}
	if mode == "find" {
		s.tmpl.pre.Execute(w, stdout.String())
		return
	}
	var res raguResponse
	if err := json.Unmarshal(stdout.Bytes(), &res); err != nil {
		s.fail(w, errors.New("ragu output invalid: "+err.Error()))
		return
	}
	s.tmpl.results.Execute(w, res)
}

func askArgs(mode string) ([]string, bool) {
	switch mode {
	case "ask":
		return []string{"ask"}, true
	case "documents":
		return []string{"ask", "documents"}, true
	case "mail":
		return []string{"ask", "mail"}, true
	case "find":
		return []string{"find"}, true
	}
	return nil, false
}

func (s *privateServer) handleFetch(w http.ResponseWriter, r *http.Request) {
	path := r.FormValue("path")
	if !strings.HasPrefix(path, s.prefix) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	borgPass, unlocked := s.credentials()
	if !unlocked {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	archive, err := s.latestArchive(ctx, borgPass)
	if err != nil {
		s.fail(w, err)
		return
	}
	id := randomID()
	name := filepath.Base(path)
	dir := filepath.Join(s.run, "files", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		s.fail(w, err)
		return
	}
	dst := filepath.Join(dir, name)
	extract := exec.CommandContext(ctx, s.borg, "extract", "--stdout", "::"+archive, strings.TrimPrefix(path, s.prefix))
	extract.Env = append(os.Environ(), "BORG_PASSPHRASE="+borgPass)
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		s.fail(w, err)
		return
	}
	extract.Stdout = out
	var stderr bytes.Buffer
	extract.Stderr = &stderr
	runErr := extract.Run()
	out.Close()
	if runErr != nil {
		os.RemoveAll(dir)
		s.fail(w, errors.New(strings.TrimSpace(stderr.String())))
		return
	}
	s.tmpl.fetch.Execute(w, fetchView{ID: id, Name: name})
}

func (s *privateServer) latestArchive(ctx context.Context, borgPass string) (string, error) {
	cmd := exec.CommandContext(ctx, s.borg, "list", "--last", "1", "--short")
	cmd.Env = append(os.Environ(), "BORG_PASSPHRASE="+borgPass)
	var out, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &stderr
	if err := cmd.Run(); err != nil {
		return "", errors.New(strings.TrimSpace(stderr.String()))
	}
	if archive := strings.TrimSpace(out.String()); archive != "" {
		return archive, nil
	}
	return "", errors.New("no archive found")
}

func (s *privateServer) handleFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validToken(id) {
		http.NotFound(w, r)
		return
	}
	name, path, err := s.fetched(id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	ct := mime.TypeByExtension(filepath.Ext(name))
	if ct == "" {
		head := make([]byte, 512)
		n, _ := f.Read(head)
		ct = http.DetectContentType(head[:n])
		f.Seek(0, io.SeekStart)
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Security-Policy", "sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	io.Copy(w, f)
}

func (s *privateServer) handleShare(w http.ResponseWriter, r *http.Request) {
	id := r.FormValue("id")
	if !validToken(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	ttl, ok := shareTTL(r.FormValue("ttl"))
	if !ok {
		http.Error(w, "bad ttl", http.StatusBadRequest)
		return
	}
	name, path, err := s.fetched(id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	src, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer src.Close()

	token := randomID()
	if err := stageDrop(s.drop, token, src, name, ttl); err != nil {
		s.fail(w, err)
		return
	}
	s.tmpl.share.Execute(w, shareView{URL: strings.TrimRight(s.publicURL, "/") + "/d/" + token, Name: name})
}

func stageDrop(drop, token string, src io.Reader, name string, ttl time.Duration) (err error) {
	dst := filepath.Join(drop, token)
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			out.Close()
			os.Remove(dst)
		}
	}()
	if _, err = io.Copy(out, src); err != nil {
		return err
	}
	if err = out.Close(); err != nil {
		return err
	}
	meta, err := json.Marshal(dropMeta{Name: name, Expires: time.Now().Add(ttl).Unix()})
	if err != nil {
		return err
	}
	tmp := dst + ".json.tmp"
	if err = os.WriteFile(tmp, meta, 0o640); err != nil {
		return err
	}
	if err = os.Rename(tmp, dst+".json"); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

func (s *privateServer) fetched(id string) (name, path string, err error) {
	dir := filepath.Join(s.run, "files", id)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", "", err
	}
	if len(entries) == 0 {
		return "", "", os.ErrNotExist
	}
	name = entries[0].Name()
	return name, filepath.Join(dir, name), nil
}

func shareTTL(v string) (time.Duration, bool) {
	switch v {
	case "1h":
		return time.Hour, true
	case "24h":
		return 24 * time.Hour, true
	case "7d":
		return 7 * 24 * time.Hour, true
	}
	return 0, false
}

func randomID() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

type raguResponse struct {
	Question  string     `json:"question"`
	Documents []document `json:"documents"`
}

type document struct {
	Rank    int       `json:"rank"`
	Path    string    `json:"path"`
	Kind    string    `json:"kind"`
	Mail    *mailInfo `json:"mail"`
	Removed string    `json:"removed"`
	Pages   []page    `json:"pages"`
}

type mailInfo struct {
	Subject string `json:"subject"`
	From    string `json:"from"`
	Date    string `json:"date"`
}

type page struct {
	Page  int     `json:"page"`
	Score float64 `json:"score"`
	Text  string  `json:"text"`
}

type fetchView struct{ ID, Name string }
type shareView struct{ URL, Name string }

func (s *privateServer) fail(w http.ResponseWriter, err error) {
	w.WriteHeader(http.StatusBadGateway)
	s.tmpl.pre.Execute(w, err.Error())
}

type views struct {
	unlock, question, results, pre, fetch, share *template.Template
}

func newViews(prefix string) views {
	fm := template.FuncMap{"fetchable": func(path string) bool {
		return strings.HasPrefix(path, prefix) && !strings.Contains(path, "#")
	}}
	return views{
		unlock:   layout(fm, false, "docs", `{{if .Error}}<p style="color:red">{{.Error}}</p>{{end}}<form method="post" action="/unlock"><label>Passphrase <input type="password" name="passphrase" autofocus required></label><button>Unlock</button></form>`),
		question: layout(fm, false, "docs", `<form method="post" action="/ask"><input type="text" name="q" autofocus required><select name="mode"><option value="ask">ask (all)</option><option value="documents">documents</option><option value="mail">mail</option><option value="find">find</option></select><button>Ask</button></form><form method="post" action="/lock"><button>Lock</button></form>`),
		results:  layout(fm, true, "docs", `<h1>{{.Question}}</h1>{{range .Documents}}<article><h2>#{{.Rank}} {{.Kind}} · {{.Path}}</h2>{{with .Mail}}<p>{{.Subject}} — {{.From}} — {{.Date}}</p>{{end}}{{if .Removed}}<p>removed {{.Removed}}</p>{{end}}{{range .Pages}}<details><summary>page {{.Page}} (score {{.Score}})</summary><pre>{{.Text}}</pre></details>{{end}}{{if fetchable .Path}}<form method="post" action="/fetch"><input type="hidden" name="path" value="{{.Path}}"><button>Fetch</button></form>{{end}}</article>{{end}}`),
		pre:      layout(fm, true, "docs", `<pre>{{.}}</pre>`),
		fetch:    layout(fm, true, "docs", `<h1>{{.Name}}</h1><p><a href="/file/{{.ID}}">View</a></p><form method="post" action="/share"><input type="hidden" name="id" value="{{.ID}}"><label>Share for <select name="ttl"><option value="1h">1 hour</option><option value="24h">24 hours</option><option value="7d">7 days</option></select></label><button>Share</button></form>`),
		share:    layout(fm, true, "docs", `<h1>{{.Name}}</h1><p><a href="{{.URL}}">{{.URL}}</a></p>`),
	}
}
