const express = require("express");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const BASE = path.resolve("/srv/files");

app.get("/user", (req, res) => {
  req.db.query("SELECT id FROM users WHERE name = $1", [String(req.query.name)], (err, rows) => res.json(rows));
});

app.get("/version", (req, res) => {
  execFile("node", ["--version"], (err, out) => res.send(out));
});

app.get("/file", (req, res) => {
  const p = path.resolve(BASE, String(req.query.f));
  if (!p.startsWith(BASE + path.sep)) return res.sendStatus(403);
  fs.readFile(p, (err, data) => res.send(data));
});

function sessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

app.listen(3000);
module.exports = { sessionToken };
