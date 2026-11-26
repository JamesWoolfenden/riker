package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var db *sql.DB

const baseDir = "/srv/files"

func userHandler(w http.ResponseWriter, r *http.Request) {
	rows, err := db.Query("SELECT id FROM users WHERE name = ?", r.URL.Query().Get("name"))
	if err != nil {
		http.Error(w, "error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	fmt.Fprintln(w, "ok")
}

func versionHandler(w http.ResponseWriter, _ *http.Request) {
	out, err := exec.Command("go", "version").Output()
	if err != nil {
		http.Error(w, "error", http.StatusInternalServerError)
		return
	}
	w.Write(out)
}

func fileHandler(w http.ResponseWriter, r *http.Request) {
	p := filepath.Join(baseDir, filepath.Clean("/"+r.URL.Query().Get("f")))
	if !strings.HasPrefix(p, baseDir+string(filepath.Separator)) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	data, err := os.ReadFile(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Write(data)
}

func sessionToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/user", userHandler)
	mux.HandleFunc("/version", versionHandler)
	mux.HandleFunc("/file", fileHandler)
	srv := &http.Server{Addr: ":8080", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	srv.ListenAndServe()
}
