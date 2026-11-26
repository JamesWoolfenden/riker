package main

import (
	"crypto/tls"
	"database/sql"
	"fmt"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
)

var db *sql.DB

const baseDir = "/srv/files"

func userHandler(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	rows, err := db.Query("SELECT id FROM users WHERE name = '" + name + "'")
	if err != nil {
		http.Error(w, "error", 500)
		return
	}
	defer rows.Close()
	fmt.Fprintln(w, "ok")
}

func pingHandler(w http.ResponseWriter, r *http.Request) {
	out, _ := exec.Command("sh", "-c", "ping -c1 "+r.URL.Query().Get("host")).Output()
	w.Write(out)
}

func fileHandler(w http.ResponseWriter, r *http.Request) {
	p := filepath.Join(baseDir, r.URL.Query().Get("f"))
	data, err := os.ReadFile(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Write(data)
}

func newClient() *http.Client {
	return &http.Client{Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}}
}

func sessionToken() string {
	return fmt.Sprintf("%d", rand.Int63())
}

func main() {
	http.HandleFunc("/user", userHandler)
	http.HandleFunc("/ping", pingHandler)
	http.HandleFunc("/file", fileHandler)
	http.ListenAndServe(":8080", nil)
}
