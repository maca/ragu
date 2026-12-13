package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	"golang.org/x/crypto/bcrypt"
)

const testLogin = "alice@example.com"

func newTestPrivate(t *testing.T, state, run string) *privateServer {
	t.Helper()
	hash, err := bcrypt.GenerateFromPassword([]byte("pw"), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	return &privateServer{
		state:        state,
		run:          run,
		drop:         filepath.Join(t.TempDir(), "drop"),
		user:         "u",
		passwordHash: hash,
		tsLogin:      testLogin,
		prefix:       "/Users/maca/",
		ragu:         "ragu",
		borg:         "borg",
		idle:         time.Hour,
		whois: func(_ context.Context, _ string) (string, error) {
			return testLogin, nil
		},
		tmpl: newViews("/Users/maca/"),
	}
}

func writeTestState(t *testing.T, state, passphrase, borgPass string) {
	t.Helper()
	id, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	var idBuf bytes.Buffer
	idBuf.WriteString(id.String() + "\n")

	// identity.age: the identity, passphrase-encrypted (scrypt) with a low work factor.
	rec, err := age.NewScryptRecipient(passphrase)
	if err != nil {
		t.Fatal(err)
	}
	rec.SetWorkFactor(12)
	var enc bytes.Buffer
	w, err := age.Encrypt(&enc, rec)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(idBuf.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "identity.age"), enc.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	encryptFor := func(name, content string) {
		t.Helper()
		var buf bytes.Buffer
		w, err := age.Encrypt(&buf, id.Recipient())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(state, name), buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	encryptFor("ragu.db.age", "fake pages db")
	encryptFor("borg.age", borgPass+"\n")
}

func TestUnlockRoundTrip(t *testing.T) {
	state, run := t.TempDir(), t.TempDir()
	writeTestState(t, state, "correct horse", "the-borg-pass")
	s := newTestPrivate(t, state, run)

	if err := s.unlock("correct horse"); err != nil {
		t.Fatalf("unlock: %v", err)
	}
	if !s.unlocked {
		t.Fatal("not unlocked")
	}
	if s.borgPass != "the-borg-pass" {
		t.Fatalf("borgPass = %q", s.borgPass)
	}
	if _, err := os.Stat(filepath.Join(run, "ragu.db")); err != nil {
		t.Fatalf("ragu.db missing: %v", err)
	}
	b, err := os.ReadFile(filepath.Join(run, "ragu.db"))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "fake pages db" {
		t.Fatalf("ragu.db contents = %q", b)
	}
	if _, err := os.Stat(filepath.Join(run, "ragu.db.tmp")); !os.IsNotExist(err) {
		t.Fatal("ragu.db.tmp should not remain")
	}
}

func TestWrongPassphraseStaysLocked(t *testing.T) {
	state, run := t.TempDir(), t.TempDir()
	writeTestState(t, state, "right", "secret")
	s := newTestPrivate(t, state, run)

	if err := s.unlock("wrong"); err == nil {
		t.Fatal("expected error for wrong passphrase")
	}
	if s.unlocked {
		t.Fatal("unlocked despite wrong passphrase")
	}
	if _, err := os.Stat(filepath.Join(run, "ragu.db")); !os.IsNotExist(err) {
		t.Fatal("ragu.db should not exist")
	}
	if _, err := os.Stat(filepath.Join(run, "ragu.db.tmp")); !os.IsNotExist(err) {
		t.Fatal("ragu.db.tmp should not remain")
	}
}

func TestLockWipesRun(t *testing.T) {
	state, run := t.TempDir(), t.TempDir()
	writeTestState(t, state, "pw", "secret")
	s := newTestPrivate(t, state, run)
	if err := s.unlock("pw"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(run, "extra"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	s.lock()
	if s.unlocked {
		t.Fatal("still unlocked")
	}
	if s.borgPass != "" {
		t.Fatal("borg passphrase not cleared")
	}
	entries, err := os.ReadDir(run)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("run dir not empty: %v", entries)
	}
}

func TestFetchRejectsOutsidePrefix(t *testing.T) {
	s := newTestPrivate(t, t.TempDir(), t.TempDir())
	req := httptest.NewRequest("POST", "/fetch", strings.NewReader("path=/etc/passwd"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth("u", "pw")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	rec := httptest.NewRecorder()

	s.handleFetch(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("got %d, want 403", rec.Code)
	}
}

func TestCSRFRejectsCrossSite(t *testing.T) {
	s := newTestPrivate(t, t.TempDir(), t.TempDir())
	req := httptest.NewRequest("POST", "/unlock", strings.NewReader("passphrase=x"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth("u", "pw")
	req.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()

	s.routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("got %d, want 403", rec.Code)
	}
}

func TestCSRFAcceptsSameOrigin(t *testing.T) {
	s := newTestPrivate(t, t.TempDir(), t.TempDir())
	req := httptest.NewRequest("POST", "/unlock", strings.NewReader("passphrase=x"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth("u", "pw")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	rec := httptest.NewRecorder()

	s.routes().ServeHTTP(rec, req)
	if rec.Code == http.StatusForbidden {
		t.Fatal("same-origin request rejected as CSRF")
	}
}

func TestFileRejectsTraversalID(t *testing.T) {
	s := newTestPrivate(t, t.TempDir(), t.TempDir())
	req := httptest.NewRequest("GET", "/file/x", nil)
	req.SetPathValue("id", "../../etc/passwd")
	rec := httptest.NewRecorder()

	s.handleFile(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("got %d, want 404", rec.Code)
	}
}

func TestShareRejectsTraversalID(t *testing.T) {
	s := newTestPrivate(t, t.TempDir(), t.TempDir())
	req := httptest.NewRequest("POST", "/share", strings.NewReader("id=../../etc/passwd&ttl=1h"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()

	s.handleShare(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", rec.Code)
	}
}

func TestAskRejectsUnknownMode(t *testing.T) {
	state, run := t.TempDir(), t.TempDir()
	writeTestState(t, state, "pw", "secret")
	s := newTestPrivate(t, state, run)
	if err := s.unlock("pw"); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/ask", strings.NewReader("q=hello&mode=bogus"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()

	s.handleAsk(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", rec.Code)
	}
}

func TestFetchDoesNotHoldLock(t *testing.T) {
	state, run := t.TempDir(), t.TempDir()
	writeTestState(t, state, "pw", "secret")
	s := newTestPrivate(t, state, run)
	if err := s.unlock("pw"); err != nil {
		t.Fatal(err)
	}

	borg := filepath.Join(t.TempDir(), "borg")
	if err := os.WriteFile(borg, []byte("#!/bin/sh\nsleep 2\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	s.borg = borg

	handler := s.routes()
	fetchDone := make(chan struct{})
	go func() {
		defer close(fetchDone)
		req := httptest.NewRequest("POST", "/fetch", strings.NewReader("path=/Users/maca/foo.pdf"))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.SetBasicAuth("u", "pw")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		handler.ServeHTTP(httptest.NewRecorder(), req)
	}()

	time.Sleep(100 * time.Millisecond)

	start := time.Now()
	req := httptest.NewRequest("GET", "/", nil)
	req.SetBasicAuth("u", "pw")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("GET / blocked for %v during fetch", elapsed)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d", rec.Code)
	}
	<-fetchDone
}

func TestFetchFileShareLayout(t *testing.T) {
	state, run := t.TempDir(), t.TempDir()
	writeTestState(t, state, "pw", "secret")
	s := newTestPrivate(t, state, run)
	if err := s.unlock("pw"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(s.drop, 0o700); err != nil {
		t.Fatal(err)
	}

	borg := filepath.Join(t.TempDir(), "borg")
	script := `#!/bin/sh
case "$1" in
  list) echo test-archive ;;
  extract) printf 'file contents' ;;
esac
`
	if err := os.WriteFile(borg, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	s.borg = borg

	req := httptest.NewRequest("POST", "/fetch", strings.NewReader("path=/Users/maca/report.pdf"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth("u", "pw")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	rec := httptest.NewRecorder()
	s.handleFetch(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("fetch status = %d, body %q", rec.Code, rec.Body.String())
	}

	filesDir := filepath.Join(run, "files")
	dirs, err := os.ReadDir(filesDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(dirs) != 1 {
		t.Fatalf("files dir has %d entries, want 1", len(dirs))
	}
	id := dirs[0].Name()
	if !validToken(id) {
		t.Fatalf("id %q not a valid token", id)
	}
	if _, err := os.Stat(filepath.Join(filesDir, id+".name")); !os.IsNotExist(err) {
		t.Fatal("stale .name side file remains")
	}
	entries, err := os.ReadDir(filepath.Join(filesDir, id))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "report.pdf" {
		t.Fatalf("id dir entries = %v", entries)
	}

	req = httptest.NewRequest("GET", "/file/"+id, nil)
	req.SetPathValue("id", id)
	rec = httptest.NewRecorder()
	s.handleFile(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("file status = %d", rec.Code)
	}
	if rec.Body.String() != "file contents" {
		t.Fatalf("file body = %q", rec.Body.String())
	}

	req = httptest.NewRequest("POST", "/share", strings.NewReader("id="+id+"&ttl=1h"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	s.handleShare(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("share status = %d, body %q", rec.Code, rec.Body.String())
	}
	dropEntries, err := os.ReadDir(s.drop)
	if err != nil {
		t.Fatal(err)
	}
	if len(dropEntries) != 2 {
		t.Fatalf("drop dir has %d entries, want 2", len(dropEntries))
	}
	var dataFile string
	for _, e := range dropEntries {
		if !strings.HasSuffix(e.Name(), ".json") {
			dataFile = filepath.Join(s.drop, e.Name())
		}
	}
	if dataFile == "" {
		t.Fatal("no staged data file")
	}
	b, err := os.ReadFile(dataFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "file contents" {
		t.Fatalf("staged contents = %q", b)
	}
}
