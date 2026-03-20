# Chat Gist - AI Chat to Text Converter

## Concept & Vision

A sleek web app that transforms shareable AI chat links into downloadable text files. Users paste a link from ChatGPT, Claude, or other AI apps, and get a clean .txt export of the conversation. Minimal, fast, and friction-free.

## Design Language

- **Aesthetic**: Dark terminal-inspired with accent highlights
- **Colors**:
  - Background: `#0d1117`
  - Surface: `#161b22`
  - Border: `#30363d`
  - Text: `#c9d1d9`
  - Accent: `#58a6ff`
  - Success: `#3fb950`
  - Error: `#f85149`
- **Typography**: `JetBrains Mono` for inputs, `Inter` for UI text
- **Motion**: Subtle fade-in on load, button hover scale, input focus glow

## Layout

- Single-page app with centered card
- Logo/title at top
- URL input field
- Service selector (ChatGPT, Claude, Gemini, Other)
- Convert button
- Status/progress area
- Download trigger on success

## Features

1. **URL Input**: Paste any AI chat share link
2. **Auto-detection**: Automatically detect which service the link belongs to
3. **Content Extraction**: Fetch and parse conversation content
4. **Text Conversion**: Format conversation into readable .txt
5. **Download**: One-click download of the .txt file

## Supported Services

| Service | Share Link Format |
|---------|-------------------|
| ChatGPT | `chatgpt.com/share/xxx` |
| Claude | `claude.ai/share/xxx` |
| Gemini | `g.co/gemini/share/xxx` |

## Tech Stack

- **Backend**: Node.js + Express
- **Frontend**: Vanilla HTML/CSS/JS
- **Fetching**: Puppeteer for JS-rendered content
- **File**: Client-side download via Blob/URL.createObjectURL

## API Endpoints

```
POST /convert
Body: { url: string }
Response: { success: boolean, content?: string, filename?: string, error?: string }
```

## Response Format

```
=== Chat Export ===
Service: ChatGPT
URL: [original link]
Exported: [timestamp]

--- Conversation ---

[User]: message
[Assistant]: response
[User]: message
...

--- End ---
```
