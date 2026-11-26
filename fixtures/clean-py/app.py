import json
import os
import secrets
import sqlite3
import subprocess

import requests
from flask import Flask, abort, request

app = Flask(__name__)
BASE = os.path.realpath("/srv/files")


@app.route("/user")
def user():
    cur = sqlite3.connect("app.db").cursor()
    cur.execute("SELECT id FROM users WHERE name = ?", (request.args["name"],))
    return str(cur.fetchall())


@app.route("/version")
def version():
    return subprocess.check_output(["python", "--version"])


@app.route("/file")
def file():
    p = os.path.realpath(os.path.join(BASE, request.args["f"]))
    if not p.startswith(BASE + os.sep):
        abort(403)
    with open(p) as fh:
        return fh.read()


@app.route("/load", methods=["POST"])
def load():
    return str(json.loads(request.get_data()))


def fetch(url):
    return requests.get(url, timeout=5).text


def session_token():
    return secrets.token_hex(32)
