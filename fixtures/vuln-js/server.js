const express = require("express");
const { exec } = require("child_process");
const fs = require("fs");
const path = require("path");

const app = express();
const BASE = "/srv/files";

app.get("/user", (req, res) => {
  const q = "SELECT id FROM users WHERE name = '" + req.query.name + "'";
  req.db.query(q, (err, rows) => res.json(rows));
});

app.get("/ping", (req, res) => {
  exec("ping -c1 " + req.query.host, (err, out) => res.send(out));
});

app.get("/file", (req, res) => {
  const p = path.join(BASE, req.query.f);
  fs.readFile(p, (err, data) => res.send(data));
});

app.post("/calc", express.json(), (req, res) => {
  res.json({ result: eval(req.body.expr) });
});

function sessionToken() {
  return Math.random().toString(36).slice(2);
}

app.listen(3000);
module.exports = { sessionToken };
