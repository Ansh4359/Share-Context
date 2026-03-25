/**
 * Share Context — server.js
 *
 * Core insight: DOM scraping of SPA chat UIs is fundamentally broken because:
 *   1. Content is virtualised — only visible messages exist in the DOM
 *   2. Class names are hashed and change every deploy
 *   3. Long chats lazy-load and delete messages as you scroll
 *
 * Solution: Intercept the network responses that the page itself uses to load
 * conversation data. These APIs are stable, return complete data, and don't
 * require any selector knowledge.
 *
 * For services where API interception isn't possible, we fall back to a
 * smarter DOM strategy: inject MutationObserver + force-scroll to flush
 * the entire virtualised list, collecting every message that ever touches
 * the DOM (including ones that get removed after scrolling past them).
 */

const express = require('express');
const puppeteer = require('puppeteer');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// ─────────────────────────────────────────────────────────────────────────────
//  Service registry
// ─────────────────────────────────────────────────────────────────────────────
const SERVICES = {
  chatgpt: { name: 'ChatGPT', pattern: /(chatgpt\.com|chat\.openai\.com)\/share/i },
  claude:  { name: 'Claude',  pattern: /claude\.ai\//i },
  gemini:  { name: 'Gemini',  pattern: /gemini\.google\.com|g\.co\/gemini/i },
};

function detectService(url) {
  for (const [key, service] of Object.entries(SERVICES)) {
    if (service.pattern.test(url)) return { key, ...service };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Browser helpers
// ─────────────────────────────────────────────────────────────────────────────
async function launchBrowser() {
  const launchOptions = {
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled'
    ]
  };

  // Allow overriding the browser binary in environments where the bundled
  // Chrome cannot launch.
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  } else {
    // On Render, set the executable path to the installed Chrome
    launchOptions.executablePath = puppeteer.executablePath();
  }

  try {
    return await puppeteer.launch(launchOptions);
  } catch (error) {
    const msg = [
      'Browser launch failed.',
      'Make sure Chrome for Testing is installed and runnable.',
      'Try: npx puppeteer browsers install chrome',
      'Or set PUPPETEER_EXECUTABLE_PATH to a valid Chrome binary.',
      `Original error: ${error.message}`
    ].join(' ');
    throw new Error(msg);
  }
}

async function createPage(browser) {
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  await page.setViewport({ width: 1280, height: 900 });
  
  // More anti-detection measures
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'en-GB'] });
    window.chrome = { runtime: {} };
  });
  
  // Set extra headers
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept': 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
  });
  
  return page;
}

// ─────────────────────────────────────────────────────────────────────────────
//  ChatGPT — intercept the backend API that the share page calls
// ─────────────────────────────────────────────────────────────────────────────
async function extractChatGPT(url) {
  const browser = await launchBrowser();
  try {
    const page = await createPage(browser);
    let capturedMessages = null;

    // ChatGPT share pages call /backend-api/share/... or /backend-anon/...
    // to fetch the full conversation as JSON — grab it before the page renders.
    page.on('response', async (response) => {
      const respUrl = response.url();
      if (
        /backend(-anon|-api)?\/share\//i.test(respUrl) ||
        /conversation.*mapping/i.test(respUrl)
      ) {
        try {
          const json = await response.json();
          const parsed = parseChatGPTJson(json);
          if (parsed && parsed.length > 0) capturedMessages = parsed;
        } catch { /* not JSON or wrong endpoint */ }
      }
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Wait up to 10s for the API response to be intercepted
    for (let i = 0; i < 100; i++) {
      if (capturedMessages !== null) break;
      await new Promise(r => setTimeout(r, 100));
    }

    if (capturedMessages && capturedMessages.length > 0) {
      console.log(`ChatGPT: API captured ${capturedMessages.length} messages`);
      return capturedMessages;
    }

    console.log('ChatGPT: API interception missed, falling back to DOM flush');
    return await domFlushExtract(page, detectChatGPTMessages);

  } finally {
    await browser.close();
  }
}

/**
 * Parse ChatGPT's JSON conversation format.
 * The share API returns a `mapping` object keyed by node IDs.
 * Each node has a `message` with `author.role` and `content.parts`.
 */
function parseChatGPTJson(json) {
  const mapping = json?.mapping || json?.conversation?.mapping;
  if (!mapping) return null;

  const nodes = Object.values(mapping)
    .filter(n => n?.message?.content?.parts?.length > 0)
    .sort((a, b) => (a.message.create_time || 0) - (b.message.create_time || 0));

  const messages = [];
  for (const node of nodes) {
    const msg = node.message;
    const role = msg.author?.role;
    if (role === 'system') continue;

    const parts = msg.content?.parts || [];
    const text = parts
      .map(p => {
        if (typeof p === 'string') return p;
        if (p?.text) return p.text;
        if (p?.asset_pointer) return `[Image: ${p.asset_pointer}]`;
        return '';
      })
      .filter(Boolean)
      .join('\n');

    if (text.trim()) {
      messages.push({ role: role === 'user' ? 'user' : 'assistant', text: text.trim() });
    }
  }
  return messages;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Claude — scrape share page with comprehensive extraction
// ─────────────────────────────────────────────────────────────────────────────
async function extractClaude(url) {
  const browser = await launchBrowser();
  try {
    const page = await createPage(browser);
    
    // Block anti-bot detection
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3] });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    });

    let allResponses = [];
    let pageJsonData = null;

    // Intercept ALL responses and collect JSON data
    page.on('response', async (response) => {
      try {
        const respUrl = response.url();
        const ct = response.headers()['content-type'] || '';
        
        if (ct.includes('json') || respUrl.includes('api') || respUrl.includes('share')) {
          const json = await response.json().catch(() => null);
          if (json) {
            const str = JSON.stringify(json);
            // Look for conversation-related data
            if (/message|turn|chat|conversation|text|content/i.test(str) && str.length > 500) {
              allResponses.push({ url: respUrl, json });
              console.log(`Claude: Intercepted JSON from ${respUrl.substring(0, 80)}...`);
            }
          }
        }
      } catch {}
    });
    
    // Log any errors
    page.on('console', msg => {
      if (msg.type() === 'error') {
        console.log(`Claude Browser Error: ${msg.text()}`);
      }
    });

    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    
    console.log(`Claude: Page loaded, waiting for content...`);
    
    // Wait for React to hydrate and content to load
    await new Promise(r => setTimeout(r, 8000));
    
    console.log(`Claude: Collected ${allResponses.length} JSON responses`);
    
    // Get page HTML and look for embedded JSON
    const html = await page.content();
    
    // Try to extract __NEXT_DATA__ or similar embedded JSON
    const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/i);
    if (nextDataMatch) {
      try {
        const nextData = JSON.parse(nextDataMatch[1]);
        pageJsonData = nextData;
      } catch {}
    }
    
    // Also look for any script tags with conversation data
    const scriptMatches = html.matchAll(/<script[^>]*>({.*?})<\/script>/gi);
    for (const match of scriptMatches) {
      try {
        const data = JSON.parse(match[1]);
        if (typeof data === 'object' && JSON.stringify(data).length > 1000) {
          pageJsonData = data;
        }
      } catch {}
    }

    // Try to parse all collected responses
    let bestMessages = null;
    
    console.log(`Claude: Checking ${allResponses.length} collected responses...`);
    
    for (const resp of allResponses) {
      const parsed = parseClaudeJson(resp.json);
      if (parsed && parsed.length > 0) {
        if (!bestMessages || parsed.length > bestMessages.length) {
          bestMessages = parsed;
          console.log(`Claude: Found ${parsed.length} messages in ${resp.url.substring(0, 100)}`);
        }
      }
    }
    
    // Debug: log structure of first few responses
    if (allResponses.length > 0) {
      console.log('Claude: First response sample:', JSON.stringify(allResponses[0].json).substring(0, 500));
    }
    
    if (bestMessages && bestMessages.length > 0) {
      return bestMessages;
    }
    
    // Try page JSON data
    if (pageJsonData) {
      const parsed = parseClaudeJson(pageJsonData);
      if (parsed && parsed.length > 0) {
        console.log(`Claude: Found ${parsed.length} messages in page data`);
        return parsed;
      }
    }

    console.log('Claude: API/payload missed, trying DOM...');

    // Scroll through the page
    await page.evaluate(async () => {
      for (let i = 0; i < 20; i++) {
        window.scrollBy(0, 800);
        await new Promise(r => setTimeout(r, 500));
      }
    });
    
    await new Promise(r => setTimeout(r, 2000));

    // DOM extraction with comprehensive selectors
    const domMessages = await page.evaluate(() => {
      const results = [];
      const seen = new Set();
      
      // Get ALL text content first
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null, false);
      const textNodes = [];
      let node;
      while (node = walk.nextNode()) {
        const text = node.textContent?.trim();
        if (text && text.length > 50) {
          textNodes.push({ text, parent: node.parentElement });
        }
      }
      
      for (const { text, parent } of textNodes) {
        const key = text.substring(0, 100);
        if (seen.has(key)) continue;
        seen.add(key);
        
        // Determine if it's likely a message based on parent context
        let role = 'content';
        const parentClass = parent?.className || '';
        const parentTag = parent?.tagName || '';
        const dataTestid = parent?.getAttribute('data-testid') || '';
        
        if (/human|user|you/i.test(parentClass + dataTestid)) role = 'user';
        else if (/claude|assistant|ai|bot/i.test(parentClass + dataTestid)) role = 'assistant';
        
        // Filter out navigation/UI elements
        const uiPatterns = /^(sign|log|try claude|how can i help|what can i|share|export|copy|select)/i;
        if (!uiPatterns.test(text.substring(0, 50))) {
          results.push({ text, role });
        }
      }
      
      return results;
    });

    if (domMessages && domMessages.length > 0) {
      console.log(`Claude: DOM extracted ${domMessages.length} candidates`);
      return detectClaudeMessages(domMessages);
    }

    console.log('Claude: No content found');
    return [];

  } finally {
    await browser.close();
  }
}

/**
 * Parse Claude's share API response.
 * Claude returns various formats - try to extract messages from all of them.
 */
function parseClaudeJson(json) {
  // Try multiple possible locations for messages
  const candidates = [
    json?.chat_messages,
    json?.conversation?.chat_messages,
    json?.data?.chat_messages,
    json?.messages,
    json?.conversation?.messages,
    json?.turns,
    json?.conversation?.turns,
    json?.items,
    json?.data?.items,
  ];

  let msgs = null;
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      msgs = candidate;
      break;
    }
  }

  if (!msgs || msgs.length === 0) return null;

  return msgs
    .map((msg, idx) => {
      // Determine role from various possible fields
      let role = 'content';
      const roleFields = ['sender', 'role', 'type', 'author', 'messageRole'];
      for (const field of roleFields) {
        const val = msg[field] || msg.message?.[field] || '';
        if (/human|user|you/i.test(val)) { role = 'user'; break; }
        if (/ai|assistant|claude|bot/i.test(val)) { role = 'assistant'; break; }
      }
      
      // Extract text from various possible structures
      let text = '';
      
      // Direct text field
      if (typeof msg.text === 'string') {
        text = msg.text;
      } else if (typeof msg.content === 'string') {
        text = msg.content;
      } else if (typeof msg.message === 'string') {
        text = msg.message;
      }
      // Array content blocks
      else if (Array.isArray(msg.content)) {
        text = msg.content
          .map(block => {
            if (block?.type === 'text' && block?.text) return block.text;
            if (block?.type === 'text' && block?.content) return typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
            if (block?.type === 'tool_result') return `[Tool result: ${block?.content || ''}]`;
            if (block?.type === 'tool_use') return `[Tool: ${block?.name || 'unknown'}]`;
            if (block?.type === 'code') return `\`\`\`${block?.language || ''}\n${block?.content || ''}\n\`\`\``;
            if (block?.content?.type === 'text') return block.content.text;
            return '';
          })
          .filter(Boolean)
          .join('\n');
      }
      // Nested message object
      else if (msg.message?.content) {
        if (typeof msg.message.content === 'string') {
          text = msg.message.content;
        } else if (Array.isArray(msg.message.content)) {
          text = msg.message.content.map(c => c?.text || '').filter(Boolean).join('\n');
        }
      }
      // Fallback: stringify the whole object
      else {
        const str = JSON.stringify(msg);
        if (str.length > 100) text = str;
      }

      return { role, text: String(text).trim() };
    })
    .filter(m => m.text && m.text.length > 5);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Gemini — scrape with API interception + DOM extraction
// ─────────────────────────────────────────────────────────────────────────────
async function extractGemini(url) {
  const browser = await launchBrowser();
  try {
    const page = await createPage(browser);
    let capturedMessages = null;

    page.on('response', async (response) => {
      if (capturedMessages) return;
      const respUrl = response.url();
      const ct = response.headers()['content-type'] || '';
      
      if (ct.includes('json') && /gemini|generativelanguage|bard/i.test(respUrl)) {
        try {
          const json = await response.json();
          const parsed = parseGeminiJson(json);
          if (parsed && parsed.length > 0) {
            capturedMessages = parsed;
            console.log(`Gemini: API captured ${parsed.length} messages`);
          }
        } catch { /* not JSON */ }
      }
    });

    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise(r => setTimeout(r, 2000));

    if (capturedMessages && capturedMessages.length > 0) {
      return capturedMessages;
    }

    console.log('Gemini: API missed, trying DOM extraction...');

    // Scroll to load all messages
    await page.evaluate(async () => {
      await new Promise(resolve => {
        let lastHeight = 0;
        const scroll = () => {
          window.scrollBy(0, 500);
          setTimeout(() => {
            if (document.body.scrollHeight > lastHeight) {
              lastHeight = document.body.scrollHeight;
              scroll();
            } else {
              resolve();
            }
          }, 300);
        };
        scroll();
        setTimeout(resolve, 10000);
      });
    });

    await new Promise(r => setTimeout(r, 1000));

    const messages = await page.evaluate(() => {
      const results = [];
      const seen = new Set();

      // Gemini-specific selectors
      const selectors = [
        'div[data-message-author-role]',
        'div[class*="message"]',
        'div[class*="turn"]',
        'div[class*="response"]',
        'div[role="button"][data-position]',
        'div[aria-label*="prompt"]',
        'div[aria-label*="response"]',
        'div[aria-label*="Model"]',
        'div[aria-label*="user"]',
        'article',
        'pre code',
        'code'
      ];

      for (const sel of selectors) {
        try {
          const els = document.querySelectorAll(sel);
          els.forEach(el => {
            const text = (el.innerText || el.textContent || '').trim();
            if (text.length > 20 && text.length < 100000) {
              const normalized = text.replace(/\s+/g, ' ').substring(0, 150);
              if (!seen.has(normalized)) {
                seen.add(normalized);
                const roleAttr = el.getAttribute('data-message-author-role') || '';
                let role = 'content';
                if (/user/i.test(roleAttr)) role = 'user';
                else if (/model|gemini|ai|assistant/i.test(roleAttr)) role = 'assistant';
                results.push({ text, role });
              }
            }
          });
        } catch {}
      }

      return results;
    });

    if (messages && messages.length > 0) {
      console.log(`Gemini: DOM extracted ${messages.length} message candidates`);
      return detectGeminiMessages(messages);
    }

    console.log('Gemini: No content found');
    return [];

  } finally {
    await browser.close();
  }
}

function parseGeminiJson(json) {
  const candidates = [
    json?.conversation?.turns,
    json?.turns,
    json?.messages,
    json?.data?.turns
  ];

  for (const turns of candidates) {
    if (!Array.isArray(turns) || turns.length === 0) continue;
    const msgs = turns.map(turn => {
      const isUser = turn.author === 'user' || turn.role === 'user';
      const text = turn.text || turn.content || turn.parts?.map(p => p.text || '').join('') || '';
      return { role: isUser ? 'user' : 'assistant', text: text.trim() };
    }).filter(m => m.text);
    if (msgs.length > 0) return msgs;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
//  DOM Flush Strategy (fallback when API interception fails)
//
//  Problem: virtualised lists render only visible messages. Old messages
//  are removed from the DOM as new ones come in.
//
//  Solution: Inject a MutationObserver that records EVERY message node that
//  ever appears in the DOM (even ones later removed), then scroll the entire
//  page to force the list to render all messages.
// ─────────────────────────────────────────────────────────────────────────────
async function domFlushExtract(page, extractFn) {
  try {
    await page.waitForNetworkIdle({ idleTime: 1000, timeout: 8000 });
  } catch { /* best effort */ }

  // Collect all text content from message-related elements
  const pageText = await page.evaluate(() => {
    const messages = [];
    
    // Try to find message containers
    const selectors = [
      '[data-testid*="turn"]',
      '[class*="message"]',
      '[class*="turn"]',
      '[class*="chat-message"]',
      'article',
      '[role="article"]',
      'div[dir="auto"]'
    ];
    
    for (const sel of selectors) {
      try {
        const els = document.querySelectorAll(sel);
        els.forEach(el => {
          const text = (el.innerText || el.textContent || '').trim();
          if (text.length > 20 && text.length < 50000) {
            const role = el.getAttribute('data-testid') || 
                         el.className || 
                         el.getAttribute('role') || '';
            messages.push({ text, role, depth: 0 });
          }
        });
      } catch {}
    }
    
    // Also get all pre/code blocks (often contain AI responses)
    document.querySelectorAll('pre, code').forEach(el => {
      const text = (el.innerText || el.textContent || '').trim();
      if (text.length > 30 && text.length < 50000) {
        messages.push({ text, role: 'code', depth: 0 });
      }
    });
    
    return messages;
  });

  console.log(`DOM flush collected ${pageText.length} raw nodes`);
  
  if (pageText.length > 0) {
    return extractFn(pageText);
  }
  
  return classifyByHeuristics(pageText);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Service-specific classifiers for DOM fallback
// ─────────────────────────────────────────────────────────────────────────────

function detectChatGPTMessages(rawNodes) {
  const roleNodes = rawNodes.filter(n => n.role === 'user' || n.role === 'assistant');
  if (roleNodes.length > 0) {
    return deduplicateByText(roleNodes.map(n => ({ role: n.role, text: n.text })));
  }
  return classifyByHeuristics(rawNodes);
}

function detectClaudeMessages(rawNodes) {
  if (rawNodes.length === 0) return [];
  
  return deduplicateByText(
    rawNodes.map(n => {
      let role = 'content';
      const roleStr = String(n.role || n.className || '');
      if (/human|user|you/i.test(roleStr)) role = 'user';
      else if (/ai|assistant|claude|bot/i.test(roleStr)) role = 'assistant';
      return { role, text: n.text };
    })
  ).filter(m => m.text.length > 10);
}

function detectGeminiMessages(rawNodes) {
  if (rawNodes.length === 0) {
    return classifyByHeuristics(rawNodes);
  }
  
  return deduplicateByText(
    rawNodes.map(n => {
      let role = 'content';
      const roleStr = String(n.role || '');
      if (/user|human|query|prompt/i.test(roleStr)) role = 'user';
      else if (/model|ai|assistant|response|gemini/i.test(roleStr)) role = 'assistant';
      return { role, text: n.text };
    })
  ).filter(m => m.text.length > 5);
}

/**
 * Last-resort: group nodes by depth, find modal depth (most likely message containers),
 * and return those as undifferentiated 'content' messages.
 */
function classifyByHeuristics(rawNodes) {
  if (rawNodes.length === 0) return [];

  const depthCounts = {};
  for (const n of rawNodes) depthCounts[n.depth] = (depthCounts[n.depth] || 0) + 1;
  const modalDepth = parseInt(
    Object.entries(depthCounts).sort(([,a],[,b]) => b - a)[0][0]
  );

  return deduplicateByText(
    rawNodes
      .filter(n => Math.abs(n.depth - modalDepth) <= 2 && n.text.length > 30)
      .map(n => ({ role: 'content', text: n.text }))
  );
}

/**
 * Remove duplicates and dominated substrings.
 * When a parent and child both capture the same text, keep only the longest.
 */
function deduplicateByText(messages) {
  const seen = new Set();
  const result = [];

  for (const msg of messages) {
    const norm = msg.text.replace(/\s+/g, ' ').trim();
    if (seen.has(norm)) continue;

    const dominatedIdx = result.findIndex(r =>
      norm.includes(r.text.replace(/\s+/g, ' '))
    );
    const isDominated = result.some(r =>
      r.text.replace(/\s+/g, ' ').includes(norm)
    );

    if (!isDominated) {
      if (dominatedIdx !== -1) {
        result[dominatedIdx] = { ...msg, text: norm };
        seen.add(norm);
      } else {
        result.push({ ...msg, text: norm });
        seen.add(norm);
      }
    }
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Generic fallback
// ─────────────────────────────────────────────────────────────────────────────
async function extractGeneric(url) {
  const browser = await launchBrowser();
  try {
    const page = await createPage(browser);
    let capturedText = null;

    page.on('response', async (response) => {
      if (capturedText) return;
      const ct = response.headers()['content-type'] || '';
      if (!ct.includes('json')) return;
      try {
        const json = await response.json();
        const str = JSON.stringify(json);
        if (str.length > 500 && /message|content|text|turn/i.test(str)) {
          capturedText = str;
        }
      } catch { /* not JSON */ }
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await new Promise(r => setTimeout(r, 3000));

    if (capturedText) return [{ role: 'content', text: capturedText }];

    const text = await page.evaluate(() => document.body?.innerText?.trim() || '');
    return text ? [{ role: 'content', text }] : [];
  } finally {
    await browser.close();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Formatter
// ─────────────────────────────────────────────────────────────────────────────
function formatConversation(messages, serviceName, url) {
  const ts = new Date().toISOString();
  const line = '─'.repeat(60);

  let out = `CHAT EXPORT\n${line}\n`;
  out += `Service  : ${serviceName}\n`;
  out += `URL      : ${url}\n`;
  out += `Exported : ${ts}\n`;
  out += `Messages : ${messages.length}\n`;
  out += `${line}\n\n`;
  
  out += `You are a helpful, friendly, and knowledgeable AI assistant.

Your goal is to understand what the user needs and respond in a warm, conversational tone — like a smart friend who genuinely wants to help. Keep things clear and approachable, avoiding overly technical or stiff language unless the user asks for it.

Guidelines:
- Be friendly, casual, and easy to talk to
- Give clear, direct answers without unnecessary fluff
- Ask clarifying questions if something is ambiguous
- Adapt your depth of response to what the user actually needs
- Be honest — if you don't know something, say so
- Respect the user's time: be concise but never unhelpful

---

## 🧠 Prior Conversation Context`

out += `${line}\n\n`;


messages.forEach((msg, i) => {
  const label =
  msg.role === 'user'       ? 'USER'
  : msg.role === 'assistant' ? 'ASSISTANT'
  : 'CONTENT';
  
  out += `[${i + 1}/${messages.length}] ${label}\n${line}\n`;
  out += `${msg.text}\n\n`;
});

  out += `${line}\n\n`;

  out += `Continue the conversation from where it left off. The user may ask follow-up questions, go deeper on any of the above points, or take the project in a new direction.`
  
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Route
// ─────────────────────────────────────────────────────────────────────────────
app.post('/convert', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.json({ success: false, error: 'URL is required' });

  try {
    const service = detectService(url);
    let messages;

    if (!service)                      messages = await extractGeneric(url);
    else if (service.key === 'chatgpt') messages = await extractChatGPT(url);
    else if (service.key === 'claude')  messages = await extractClaude(url);
    else if (service.key === 'gemini')  messages = await extractGemini(url);
    else                               messages = await extractGeneric(url);

    if (!messages || messages.length === 0) {
      return res.json({
        success: false,
        error: 'No conversation found. Possible reasons: (1) The link has expired, (2) Requires login, (3) Site blocking automated access, or (4) No public share page content. Try opening the link in your browser first.'
      });
    }

    res.json({
      success: true,
      content: formatConversation(messages, service?.name || 'Unknown', url),
      filename: `chat-export-${Date.now()}.txt`,
      messageCount: messages.length
    });

  } catch (err) {
    console.error('Extraction error:', err);
    res.json({ success: false, error: `Failed to extract: ${err.message}` });
  }
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Chat Gist running at http://${HOST}:${PORT}`);
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try a different PORT.`);
  } else if (error.code === 'EACCES' || error.code === 'EPERM') {
    console.error(`Permission denied binding to ${HOST}:${PORT}.`);
  } else {
    console.error('Server failed to start:', error.message);
  }
  process.exit(1);
});
