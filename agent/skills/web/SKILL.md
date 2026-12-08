---
name: web
description: Web search and URL fetching (text + links) via LibreWolf. Use for current info, docs, or reading URLs.
---

```bash
node ~/.pi/agent/skills/web/web.ts ddgSearch "<query>" [limit=8]        # url, title, snippet per result
node ~/.pi/agent/skills/web/web.ts fetchPage <url> [url2 ...] [max=20000] # parallel tabs; visible text (max chars), then "## Links" (first 100); max=0 for all
```

Uses a single dedicated LibreWolf window (agent profile, logged in to sites the user signed into there).  
Pass multiple URLs to `fetchPage` to fetch them in parallel tabs in one session.  
Use `fetchPage <url> 0 | rg <pattern>` to search a large page without truncation.  
Follow a result's URL from `## Links` to go deeper instead of searching again.  
For Reddit use `www.reddit.com`.  
Follow hints printed on stderr.  
