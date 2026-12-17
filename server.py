import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from html import unescape
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parent
HN_SEARCH = "https://hn.algolia.com/api/v1/search_by_date"
HN_ITEM = "https://hacker-news.firebaseio.com/v0/item/"
REDDIT = "https://oauth.reddit.com"
GOOGLE_NEWS = "https://news.google.com/rss/search"
TOKEN = os.environ.get("RADAR_REDDIT_TOKEN")
BRAVE_KEY = os.environ.get("RADAR_BRAVE_SEARCH_KEY")
LINKEDIN_TOKEN = os.environ.get("RADAR_LINKEDIN_TOKEN")
LINKEDIN_VERSION = os.environ.get("RADAR_LINKEDIN_VERSION", "")
LINKEDIN_METRICS = bool(LINKEDIN_TOKEN and re.fullmatch(r"\d{4}(0[1-9]|1[0-2])", LINKEDIN_VERSION))
STATE_LIMIT = 1024 * 1024


def documentdb_failure(stderr):
    error = stderr.lower()
    if any(s in error for s in ("not authorized", "unauthorized", "requires authentication")):
        return "The database user lacks access. Check its permissions on the dashboard database."
    if any(s in error for s in ("authentication failed", "bad auth", "scram", "authsource")):
        return "Authentication failed. Check the credentials and authentication settings in the Azure portal connection string."
    if any(s in error for s in ("mongoparseerror", "invalid scheme", "invalid connection string", "invalid uri", "uri malformed")):
        return "Invalid connection string. Use the MongoDB connection string from the Azure portal."
    if any(s in error for s in ("querysrv", "querytxt", "enotfound", "eai_again")):
        return "Could not resolve the cluster hostname. Check the connection string and your DNS or VPN."
    if any(s in error for s in ("certificate", "ssl", "tls")):
        return "TLS connection failed. Check the Azure connection settings and your network's certificate configuration."
    if any(s in error for s in ("etimedout", "econnrefused", "server selection", "ip address", "firewall")):
        return "Could not reach the cluster. Check its firewall, private network access, and current IP allowlist."
    return "Database request failed. Check the connection string, network access, and database permissions."


class DocumentStore:
    def __init__(self, uri, database, executable):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,63}", database):
            raise ValueError("Invalid DocumentDB database name.")
        self.uri = uri
        self.database = database
        self.executable = executable

    def execute(self, operation):
        script = """
const uri = process.env.RADAR_DOCUMENTDB_URI;
const database = process.env.RADAR_DOCUMENTDB_DATABASE;
const targetDB = connect(uri).getSiblingDB(database);
const collection = targetDB.getCollection("radar_state");
const op = JSON.parse(%s);
if (op.action === "read") {
  const row = collection.findOne({_id: "dashboard"});
  print(JSON.stringify({ok: true, row: row ? {
    revision: row.revision,
    state: typeof row.state === "string" ? JSON.parse(row.state) : row.state
  } : null}));
} else if (op.revision === 0) {
  try {
    collection.insertOne({_id: "dashboard", revision: 1, state: op.state});
    print(JSON.stringify({ok: true}));
  } catch (error) {
    if (error.code === 11000) print(JSON.stringify({ok: false}));
    else throw error;
  }
} else {
  const result = collection.replaceOne(
    {_id: "dashboard", revision: op.revision},
    {_id: "dashboard", revision: op.revision + 1, state: op.state}
  );
  print(JSON.stringify({ok: result.matchedCount === 1}));
}
""" % json.dumps(json.dumps(operation, separators=(",", ":")))
        environment = os.environ.copy()
        environment["RADAR_DOCUMENTDB_URI"] = self.uri
        environment["RADAR_DOCUMENTDB_DATABASE"] = self.database
        with tempfile.NamedTemporaryFile(mode="w", suffix=".js", encoding="utf-8") as file:
            file.write(script)
            file.flush()
            try:
                result = subprocess.run(
                    [self.executable, "--nodb", "--norc", "--quiet", "--file", file.name],
                    check=False, capture_output=True, text=True, timeout=15,
                    env=environment,
                )
            except subprocess.TimeoutExpired as exc:
                raise DocumentStoreError(documentdb_failure("server selection timeout")) from exc
            except OSError as exc:
                raise DocumentStoreError("Could not run mongosh against DocumentDB.") from exc
        if result.returncode:
            # Never include raw mongosh output: it can contain connection details.
            raise DocumentStoreError(documentdb_failure(result.stderr))
        try:
            return json.loads(result.stdout.strip().splitlines()[-1])
        except (json.JSONDecodeError, IndexError) as exc:
            raise DocumentStoreError("mongosh returned an invalid DocumentDB response.") from exc

    def read(self):
        document = self.execute({"action": "read"})["row"]
        return (document["revision"], json.dumps(document["state"])) if document else (0, None)

    def write(self, revision, state):
        operation = {"action": "write", "revision": revision, "state": json.loads(state)}
        return self.execute(operation)["ok"]


class DocumentStoreError(Exception):
    pass


def get_json(url, reddit=False):
    headers = {"Accept": "application/json", "User-Agent": "CommunityRadar/0.1"}
    if reddit:
        headers["User-Agent"] = os.environ.get(
            "RADAR_REDDIT_USER_AGENT", "macos:documentdb-community-radar:0.1"
        )
    request = Request(url, headers=headers)
    if reddit:
        request.add_unredirected_header("Authorization", f"Bearer {TOKEN}")
    with urlopen(request, timeout=8) as response:
        return json.load(response)


def timestamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat() if value else None


def reddit_url(permalink):
    return "https://www.reddit.com/" + permalink.lstrip("/")


def google_news(query):
    args = urlencode({"q": '"' + query.replace('"', "") + '"', "hl": "en-US",
                      "gl": "US", "ceid": "US:en"})
    with urlopen(f"{GOOGLE_NEWS}?{args}", timeout=8) as response:
        body = response.read(2 * STATE_LIMIT + 1)
    if len(body) > 2 * STATE_LIMIT:
        raise ValueError("Google News returned an oversized feed.")
    feed = ElementTree.fromstring(body)
    channel = feed.find("channel")
    if channel is None:
        raise ElementTree.ParseError("Expected an RSS channel")
    for item in channel.findall("item")[:40]:
        title, url = item.findtext("title"), item.findtext("link")
        if not title or not url or urlsplit(url).hostname != "news.google.com":
            continue
        try:
            date = parsedate_to_datetime(item.findtext("pubDate")).astimezone(timezone.utc)
        except (ValueError, TypeError):
            continue
        identity = hashlib.sha256((item.findtext("guid") or url).encode()).hexdigest()
        yield {"id": f"news:{identity}", "title": title, "url": url, "date": date.isoformat(),
               "community": item.findtext("source"), "text": title}


def linkedin_search(query):
    phrase = query.replace('"', "")
    args = urlencode({"q": f'site:linkedin.com/posts "{phrase}"', "count": 15})
    request = Request(f"https://api.search.brave.com/res/v1/web/search?{args}")
    request.add_unredirected_header("X-Subscription-Token", BRAVE_KEY)
    with urlopen(request, timeout=8) as response:
        results = json.load(response).get("web", {}).get("results", [])
    for row in results:
        url = row.get("url", "")
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or parsed.hostname not in ("linkedin.com", "www.linkedin.com")
                or not parsed.path.startswith("/posts/") or parsed.username or parsed.password):
            continue
        title = unescape(row.get("title") or "LinkedIn post")
        yield {"url": url, "title": title, "date": datetime.now(timezone.utc).isoformat(),
               "text": f"{title} {unescape(row.get('description') or '')}", "indexed": True}


def discover(source, query):
    if source == "news":
        return list(google_news(query))
    if source == "linkedin":
        return list(linkedin_search(query))
    rows = {}
    if source == "hn":
        args = urlencode({"query": query, "tags": "(story,comment)", "hitsPerPage": 40,
                          "typoTolerance": "false", "queryType": "prefixNone"})
        for hit in get_json(f"{HN_SEARCH}?{args}")["hits"]:
            thread = hit.get("story_id") or hit["objectID"]
            title = hit.get("title") or hit.get("story_title") or "Hacker News discussion"
            text = " ".join(filter(None, [title, hit.get("comment_text"), hit.get("story_text"),
                                          hit.get("url"), hit.get("story_url")]))
            if query.casefold() not in text.casefold():
                continue
            rows.setdefault(str(thread), {
                "id": f"hn:{thread}", "title": title,
                "url": f"https://news.ycombinator.com/item?id={hit['objectID']}",
                "date": hit["created_at"], "score": hit.get("points"),
                "count": hit.get("num_comments"), "text": text,
            })
    else:
        args = urlencode({"q": f'"{query}"', "sort": "new", "limit": 40, "type": "link"})
        for child in get_json(f"{REDDIT}/search?{args}", reddit=True)["data"]["children"]:
            post = child["data"]
            rows[post["id"]] = {
                "id": f"reddit:{post['id']}", "title": post["title"],
                "url": reddit_url(post["permalink"]), "date": timestamp(post["created_utc"]),
                "score": post.get("score"), "count": post.get("num_comments"),
                "community": f"r/{post['subreddit']}",
                "text": " ".join(post.get(key) or "" for key in ("title", "selftext", "url")),
            }
    return list(rows.values())


def metric(source, item):
    if source == "linkedin":
        if not re.fullmatch(r"urn:li:(?:activity|share|ugcPost):\d{1,24}", item):
            raise ValueError("Use a LinkedIn post permalink containing a post ID.")
        request = Request(f"https://api.linkedin.com/rest/socialMetadata/{quote(item, safe='')}",
                          headers={"LinkedIn-Version": LINKEDIN_VERSION,
                                   "X-Restli-Protocol-Version": "2.0.0"})
        request.add_unredirected_header("Authorization", f"Bearer {LINKEDIN_TOKEN}")
        with urlopen(request, timeout=8) as response:
            data = json.load(response)
        reactions = data.get("reactionSummaries")
        comments = data.get("commentSummary") or {}
        return {"score": sum(entry["count"] for entry in reactions.values()) if reactions is not None else None,
                "count": comments.get("count"), "countLabel": "Comments (including replies)"}
    if source == "hn":
        if not re.fullmatch(r"[0-9]{1,16}", item):
            raise ValueError("Invalid Hacker News item ID.")
        post = get_json(f"{HN_ITEM}{item}.json")
        if not post or post.get("deleted") or post.get("dead"):
            raise ValueError("This Hacker News item is unavailable.")
        comment = post["type"] == "comment"
        return {"title": post.get("title"), "score": post.get("score"),
                "count": len(post.get("kids", [])) if comment else post.get("descendants"),
                "countLabel": "Direct replies" if comment else "Thread comments"}
    if not re.fullmatch(r"t[13]_[a-z0-9]{1,16}", item):
        raise ValueError("Invalid Reddit item ID.")
    args = urlencode({"id": item})
    results = get_json(f"{REDDIT}/api/info?{args}", reddit=True)["data"]["children"]
    if not results:
        raise ValueError("This Reddit item is unavailable.")
    post = results[0]["data"]
    return {"title": post.get("title"), "score": post.get("score"),
            "count": post.get("num_comments"), "countLabel": "Thread comments"}


class Handler(BaseHTTPRequestHandler):
    def send(self, status, kind, body):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def json(self, status, data):
        self.send(status, "application/json; charset=utf-8", json.dumps(data).encode())

    def local(self):
        port = self.server.server_port
        return self.headers.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}")

    def do_PUT(self):
        if not self.local() or self.headers.get("Origin") != f"http://{self.headers.get('Host')}":
            return self.json(403, {"error": "Only same-origin dashboard writes are allowed."})
        if self.path != "/api/state" or not self.server.store:
            return self.json(404, {"error": "DocumentDB storage is not configured."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= STATE_LIMIT:
                return self.json(413, {"error": "Dashboard state exceeds the 1 MiB limit."})
            data = json.loads(self.rfile.read(size))
            revision, state = data["revision"], data["state"]
            if (type(revision) is not int or not 0 <= revision < 2**53 - 1
                    or not isinstance(state, dict)
                    or any(not isinstance(state.get(k), list) for k in ("terms", "exclude"))
                    or any(not isinstance(state.get(k), dict) for k in ("threads", "posts", "status"))):
                raise ValueError
            encoded = json.dumps(state)
        except (ValueError, UnicodeError, KeyError, TypeError):
            return self.json(400, {"error": "Invalid dashboard state."})
        try:
            if not self.server.store.write(revision, encoded):
                return self.json(409, {"error": "Dashboard changed in another tab. Reload before editing again."})
        except DocumentStoreError as exc:
            return self.json(503, {"error": str(exc)})
        self.json(200, {"revision": revision + 1})

    def do_GET(self):
        url = urlsplit(self.path)
        if not self.local():
            return self.json(403, {"error": "Only local dashboard requests are allowed."})
        static = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
                  "/style.css": ("style.css", "text/css")}
        if url.path in static:
            name, mime = static[url.path]
            return self.send(200, f"{mime}; charset=utf-8", (ROOT / name).read_bytes())
        if url.path == "/api/status":
            return self.json(200, {"reddit": bool(TOKEN), "documentdb": bool(self.server.store),
                                   "linkedinSearch": bool(BRAVE_KEY), "linkedinMetrics": LINKEDIN_METRICS})
        if url.path == "/api/state":
            if not self.server.store:
                return self.json(404, {"error": "DocumentDB storage is not configured."})
            try:
                revision, state = self.server.store.read()
                return self.json(200, {"revision": revision, "state": json.loads(state) if state else None})
            except DocumentStoreError as exc:
                return self.json(503, {"error": f"Could not load dashboard state from DocumentDB. {exc}"})
            except ValueError:
                return self.json(503, {"error": "DocumentDB returned invalid dashboard state."})
        if url.path not in ("/api/discover", "/api/metric"):
            return self.json(404, {"error": "Not found."})
        params = parse_qs(url.query)
        source = params.get("source", [""])[0]
        if source not in ("hn", "reddit", "linkedin") and not (url.path == "/api/discover" and source == "news"):
            return self.json(400, {"error": "Unknown source."})
        if source == "reddit" and not TOKEN:
            return self.json(503, {"error": "Reddit API not configured. Manual tracking is available."})
        if source == "linkedin":
            if url.path == "/api/discover" and not BRAVE_KEY:
                return self.json(503, {"error": "LinkedIn discovery requires a Brave Search API key."})
            if url.path == "/api/metric" and not LINKEDIN_METRICS:
                return self.json(503, {"error": "LinkedIn monitoring requires an approved API token and version."})
        try:
            if url.path == "/api/discover":
                query = params.get("q", [""])[0].strip()
                if not 2 <= len(query) <= 100:
                    raise ValueError("Search terms must contain 2–100 characters.")
                data = discover(source, query)
            else:
                data = metric(source, params.get("id", [""])[0])
        except HTTPError as exc:
            if source == "linkedin" and exc.code in (401, 403):
                detail = ("Check the Brave Search API key and plan." if url.path == "/api/discover"
                          else "Check the LinkedIn token and its approved read permissions for this post.")
                return self.json(502, {"error": f"Source returned HTTP {exc.code}. {detail}"})
            return self.json(502, {"error": f"Source returned HTTP {exc.code}. Try again later"
                                           + (" or check Reddit API access." if source == "reddit" else ".")})
        except (URLError, TimeoutError, KeyError, TypeError, json.JSONDecodeError, ElementTree.ParseError):
            return self.json(502, {"error": "Source is unavailable or returned an unexpected response."})
        except ValueError as exc:
            return self.json(400, {"error": str(exc)})
        self.json(200, data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Serve DocumentDB Community Radar locally.")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    store = None
    if uri := os.environ.get("RADAR_DOCUMENTDB_URI"):
        mongosh = shutil.which("mongosh")
        if not mongosh:
            parser.exit(1, "DocumentDB is configured but mongosh is not on PATH. Install mongosh and restart.\n")
        try:
            store = DocumentStore(
                uri, os.environ.get("RADAR_DOCUMENTDB_DATABASE", "community_radar"), mongosh
            )
        except ValueError as exc:
            parser.exit(1, f"{exc}\n")
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.store = store
        print(f"Community Radar: http://127.0.0.1:{server.server_port}/", flush=True)
        server.serve_forever()
