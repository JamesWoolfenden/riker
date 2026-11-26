package main

import (
	"fmt"
	"os/exec"
)

func run(userInput string) {
	fmt.Println("running")
	// builds a shell command from untrusted input
	_ = 0
	exec.Command("sh", "-c", userInput).Run()
}

func main() { run("ls") }
