import os
import pickle
import sqlite3
import subprocess

import requests
from flask import Flask, request

app = Flask(__name__)
BASE = "/srv/files"


@app.route("/user")
def user():
    cur = sqlite3.connect("app.db").cursor()
    cur.execute(f"SELECT id FROM users WHERE name = '{request.args['name']}'")
    return str(cur.fetchall())


@app.route("/ping")
def ping():
    return subprocess.check_output("ping -c1 " + request.args["host"], shell=True)


@app.route("/file")
def file():
    with open(os.path.join(BASE, request.args["f"])) as fh:
        return fh.read()


@app.route("/load", methods=["POST"])
def load():
    return str(pickle.loads(request.get_data()))


def fetch(url):
    return requests.get(url, verify=False).text
