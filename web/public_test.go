package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeDropFile(t *testing.T, drop, token, name, content string, expires int64) {
	t.Helper()
	if err := os.MkdirAll(drop, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(drop, token), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	meta, err := json.Marshal(dropMeta{Name: name, Expires: expires})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(drop, token+".json"), meta, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestGetDoesNotConsume(t *testing.T) {
	s := &publicServer{drop: t.TempDir()}
	token := randomID()
	writeDropFile(t, s.drop, token, "doc.pdf", "hello", time.Now().Add(time.Hour).Unix())

	rec := httptest.NewRecorder()
	s.routes().ServeHTTP(rec, httptest.NewRequest("GET", "/d/"+token, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	s.routes().ServeHTTP(rec, httptest.NewRequest("POST", "/d/"+token, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("first POST status = %d", rec.Code)
	}
	if rec.Body.String() != "hello" {
		t.Fatalf("body = %q", rec.Body.String())
	}
	if cd := rec.Header().Get("Content-Disposition"); cd == "" {
		t.Fatal("missing Content-Disposition")
	}
}

func TestSecondPost404(t *testing.T) {
	s := &publicServer{drop: t.TempDir()}
	token := randomID()
	writeDropFile(t, s.drop, token, "doc.pdf", "hello", time.Now().Add(time.Hour).Unix())

	rec := httptest.NewRecorder()
	s.routes().ServeHTTP(rec, httptest.NewRequest("POST", "/d/"+token, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("first POST status = %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	s.routes().ServeHTTP(rec, httptest.NewRequest("POST", "/d/"+token, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("second POST status = %d, want 404", rec.Code)
	}
}

func TestExpired404(t *testing.T) {
	s := &publicServer{drop: t.TempDir()}
	token := randomID()
	writeDropFile(t, s.drop, token, "doc.pdf", "hello", time.Now().Add(-time.Hour).Unix())

	rec := httptest.NewRecorder()
	s.routes().ServeHTTP(rec, httptest.NewRequest("GET", "/d/"+token, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET expired status = %d, want 404", rec.Code)
	}

	rec = httptest.NewRecorder()
	s.routes().ServeHTTP(rec, httptest.NewRequest("POST", "/d/"+token, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("POST expired status = %d, want 404", rec.Code)
	}
}
