# Community Radar

Start the local dashboard with `python3 server.py` and open
<http://127.0.0.1:8765/>. No Python packages are needed.

## Optional DocumentDB storage

The dashboard uses only Python's standard library. If `RADAR_DOCUMENTDB_URI` is
configured, the local server invokes the already-installed `mongosh` executable
to read and write `community_radar.radar_state`; otherwise it stores data in
this browser.

```bash
read -s RADAR_DOCUMENTDB_URI
printf '\n'
export RADAR_DOCUMENTDB_URI
python3 server.py
```

Run these commands from this directory. Keep the connection string in your
local shell environment; do not commit it or paste it into the browser. The
cluster must allow this machine's network and the database user must have
read/write access. `RADAR_DOCUMENTDB_DATABASE` can override the default
database name.

## LinkedIn

- **Discover public posts:** set `RADAR_BRAVE_SEARCH_KEY` to a Brave Search API
  key on a plan that permits storing search results. The dashboard searches
  indexed LinkedIn posts using your saved phrases. Only use public search terms:
  the dashboard sends them to Brave. Indexed coverage can lag or omit posts.
- **Monitor your posts:** paste a LinkedIn post permalink under **My posts &
  impact**. For automatic reaction and comment-count snapshots, set
  `RADAR_LINKEDIN_TOKEN` to an approved LinkedIn Community Management access
  token with read permission for the post, and `RADAR_LINKEDIN_VERSION` to a
  supported API version (`YYYYMM`). Personal-post read permissions are
  restricted. A rise in total comments (including replies) flags **Follow-up
  needed**; it does not identify individual replies.

Restart the server after setting these variables locally. LinkedIn refreshes
on page load, on demand, and every 30 minutes while the tab is visible.
Manual links and snapshots work without credentials.
