---
name: page-summary
description: Summarize a public web page for a busy reader.
argument-hint: "[url]"
allowed-tools: WebFetch
metadata:
  category: research
---

# Page summary

1. Fetch the page with WebFetch.
2. Run `python scripts/clean_html.py` to strip navigation.
3. Write a five-bullet summary with the main claim first.

- If the page has no main content, say so instead of guessing.
