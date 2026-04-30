// interceptor.js — Runs in MAIN world (page context)
// Monkey-patches fetch to intercept claude.ai API responses
(function () {
  'use strict';

  const PREFIX = '[Claude Export]';
  const nativeFetch = window.fetch;

  // Debug: expose raw API data for console inspection
  window.__claudeExportDebug = { rawHistory: null, messages: [], sseEvents: [], lastExport: null };

  // Listen for debug results from content script (ISOLATED world)
  window.addEventListener('message', (event) => {
    if (event.data?.type === 'CLAUDE_EXPORT_DEBUG_RESULT') {
      window.__claudeExportDebug.lastExport = event.data.payload;
      console.log(PREFIX, 'Export result:', JSON.stringify(event.data.payload, null, 2));
    }
  });

  // ── Resilient fetch patch ─────────────────────────────────────
  //    Simple monkey-patch with polling to re-wrap if a page framework
  //    overwrites window.fetch. No defineProperty — avoids infinite loops.
  //    If we miss the history fetch during the overwrite window, we
  //    re-fetch it manually after page load.

  function wrapFetch(targetFetch) {
    const wrapped = async function (...args) {
      const [input, init] = args;
      const url = typeof input === 'string' ? input : input?.url || '';
      const method = (init?.method || 'GET').toUpperCase();

      const response = await targetFetch.apply(this, args);

      // --- History load: GET chat_conversations/{id} ---
      if (method === 'GET' && /\/chat_conversations\/[^/]+$/.test(url)) {
        handleHistoryResponse(response.clone(), url);
      }

      // --- New reply: POST completion ---
      if (method === 'POST' && url.includes('/completion')) {
        handleUserMessage(init?.body);
        handleSSEResponse(response.clone());
      }

      return response;
    };
    wrapped.__claudeExport = true;
    return wrapped;
  }

  // Install immediately at document_start
  window.fetch = wrapFetch(nativeFetch);
  console.log(PREFIX, 'Fetch interceptor installed');

  // Re-wrap if framework overwrites us
  const checker = setInterval(() => {
    if (!window.fetch.__claudeExport) {
      console.log(PREFIX, 'Re-wrapping after framework override');
      window.fetch = wrapFetch(window.fetch);
    }
  }, 50);

  // After page load: stop polling, and if we missed history, re-fetch it
  window.addEventListener('load', () => {
    // Final re-wrap check
    if (!window.fetch.__claudeExport) {
      console.log(PREFIX, 'Final re-wrap after load');
      window.fetch = wrapFetch(window.fetch);
    }
    setTimeout(() => clearInterval(checker), 3000);

    // If history was missed, manually re-fetch
    setTimeout(() => {
      if (window.__claudeExportDebug.messages.length === 0) {
        console.log(PREFIX, 'History missed during load, re-fetching...');
        refetchHistory();
      }
    }, 2000);
  });

  async function refetchHistory() {
    try {
      const chatId = window.location.href.match(/\/chat\/([a-f0-9-]+)/)?.[1];
      if (!chatId) return;
      const orgId = document.cookie.match(/lastActiveOrg=([^;]+)/)?.[1] || '';
      if (!orgId) return;
      const url = `/api/organizations/${orgId}/chat_conversations/${chatId}`;
      // Use nativeFetch to avoid double-interception
      const resp = await nativeFetch(url, { credentials: 'include' });
      if (resp.ok) {
        handleHistoryResponse(resp, url);
        console.log(PREFIX, 'History re-fetch successful');
      }
    } catch (e) {
      console.error(PREFIX, 'History re-fetch failed:', e);
    }
  }

  // ── History (JSON) ──────────────────────────────────────────────

  async function handleHistoryResponse(response, url) {
    try {
      const data = await response.json();
      window.__claudeExportDebug.rawHistory = data;
      console.log(PREFIX, 'Raw history response keys:', Object.keys(data));

      // Log first message structure for debugging
      const firstMsg = (data.chat_messages || data.messages || [])[0];
      if (firstMsg) {
        console.log(PREFIX, 'First message keys:', Object.keys(firstMsg));
        console.log(PREFIX, 'First message .content type:', typeof firstMsg.content,
          Array.isArray(firstMsg.content) ? `(array of ${firstMsg.content.length})` : '');
        if (Array.isArray(firstMsg.content) && firstMsg.content[0]) {
          console.log(PREFIX, 'First content block:', firstMsg.content[0]);
        }
      }

      const messages = extractHistoryMessages(data);
      if (messages.length === 0) {
        console.warn(PREFIX, 'No messages extracted from history. Raw data:', data);
        return;
      }

      window.__claudeExportDebug.messages = messages;
      console.log(PREFIX, `Extracted ${messages.length} messages from history`);

      // Log content sample of first few messages
      messages.slice(0, 3).forEach((m, i) => {
        const preview = m.content ? m.content.slice(0, 120) : '(empty)';
        console.log(PREFIX, `  msg[${i}] (${m.role}): "${preview}..."`);
      });

      window.postMessage({ type: 'CLAUDE_EXPORT_HISTORY', payload: messages }, '*');
    } catch (e) {
      console.error(PREFIX, 'History parse error:', e);
    }
  }

  function extractHistoryMessages(data) {
    // claude.ai responses may nest messages under different keys
    // Try known structures, log what we find
    const rawMessages = data.chat_messages || data.messages || [];
    if (rawMessages.length > 0 && !data.chat_messages && !data.messages) {
      console.warn(PREFIX, 'Messages found at unknown key. Top-level keys:', Object.keys(data));
    }

    return rawMessages.map((msg, index) => {
      const role = normalizeRole(msg.sender || msg.role);
      const content = extractTextContent(msg);
      return {
        index,
        role,
        content,
        timestamp: msg.created_at || msg.timestamp || new Date().toISOString(),
      };
    });
  }

  // ── User message (from POST body) ──────────────────────────────

  function handleUserMessage(body) {
    if (!body) return;
    try {
      const data = typeof body === 'string' ? JSON.parse(body) : JSON.parse(new TextDecoder().decode(body));
      // The user's prompt may be at data.prompt, data.messages[-1].content, etc.
      const text = data.prompt
        || data.content
        || (Array.isArray(data.messages) && extractLastUserText(data.messages));

      if (text) {
        console.log(PREFIX, 'User message captured:', text.slice(0, 80) + (text.length > 80 ? '...' : ''));
        window.postMessage({
          type: 'CLAUDE_EXPORT_USER_MESSAGE',
          payload: { role: 'user', content: text, timestamp: new Date().toISOString() },
        }, '*');
      } else {
        console.log(PREFIX, 'POST body keys (no user text found):', Object.keys(data));
      }
    } catch (e) {
      // body might be FormData or Blob — not critical for Phase 1
      console.log(PREFIX, 'Could not parse POST body:', e.message);
    }
  }

  function extractLastUserText(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i].role === 'user' || messages[i].sender === 'human') && messages[i].content) {
        return typeof messages[i].content === 'string'
          ? messages[i].content
          : extractTextContent(messages[i]);
      }
    }
    return null;
  }

  // ── SSE stream (new assistant reply) ───────────────────────────

  async function handleSSEResponse(response) {
    try {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const textParts = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6));
            collectTextDelta(event, textParts);
          } catch (_) {
            // non-JSON data line, skip
          }
        }
      }

      const content = textParts.join('');
      if (content) {
        console.log(PREFIX, `SSE complete — ${content.length} chars`);
        window.postMessage({
          type: 'CLAUDE_EXPORT_SSE_COMPLETE',
          payload: { role: 'assistant', content, timestamp: new Date().toISOString() },
        }, '*');
      } else {
        console.warn(PREFIX, 'SSE stream ended with no text content');
      }
    } catch (e) {
      console.error(PREFIX, 'SSE read error:', e);
    }
  }

  function collectTextDelta(event, parts) {
    // Anthropic streaming format
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      parts.push(event.delta.text);
      return;
    }
    if (event.type === 'content_block_start' && event.content_block?.text) {
      parts.push(event.content_block.text);
      return;
    }
    // claude.ai web may use a different format — log unknown event types once
    if (event.type && !collectTextDelta._seen?.has(event.type)) {
      (collectTextDelta._seen ??= new Set()).add(event.type);
      console.log(PREFIX, 'SSE event type:', event.type, event);
    }
  }

  // ── Helpers ────────────────────────────────────────────────────

  function normalizeRole(role) {
    if (role === 'human' || role === 'user') return 'user';
    if (role === 'assistant') return 'assistant';
    return role || 'unknown';
  }

  function extractTextContent(msg) {
    // msg.content can be a string or an array of content blocks
    if (typeof msg.content === 'string') return msg.content;
    if (!Array.isArray(msg.content)) return msg.text || '';

    const parts = [];
    for (const block of msg.content) {
      if (block.type === 'text' && block.text) {
        parts.push(block.text);
      }
    }
    // Fallback: if array had no text blocks, try msg.text
    return parts.length > 0 ? parts.join('\n\n') : (msg.text || '');
  }
})();
