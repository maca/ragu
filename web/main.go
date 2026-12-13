package main

import (
	"fmt"
	"html/template"
	"net/http"
	"os"
	"regexp"
	"time"
)

var tokenRe = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func main() {
	mode := "private"
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	switch mode {
	case "private":
		runPrivate()
	case "public":
		runPublic()
	default:
		fmt.Fprintln(os.Stderr, "usage: docs [private|public]")
		os.Exit(2)
	}
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) time.Duration {
	if v := os.Getenv(key); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return fallback
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func validToken(s string) bool { return tokenRe.MatchString(s) }

func layout(fm template.FuncMap, back bool, title, body string) *template.Template {
	src := `<!doctype html><meta charset="utf-8"><title>` + title + `</title>`
	if back {
		src += `<p><a href="/">Back</a></p>`
	}
	return template.Must(template.New("page").Funcs(fm).Parse(src + body))
}
