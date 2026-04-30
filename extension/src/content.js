// content.js — Runs in ISOLATED world
// Receives intercepted messages, handles Ctrl+Shift+C export
(function () {
  'use strict';

  const PREFIX = '[Claude Export]';

  // ── Messages store ─────────────────────────────────────────────

  const messages = [];

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const { type, payload } = event.data || {};

    if (type === 'CLAUDE_EXPORT_HISTORY') {
      messages.length = 0;
      messages.push(...payload);
      console.log(PREFIX, `History loaded: ${messages.length} messages`);
      notifyBackground(messages.length);
    }

    if (type === 'CLAUDE_EXPORT_USER_MESSAGE') {
      payload.index = messages.length;
      messages.push(payload);
      console.log(PREFIX, `User msg added → total ${messages.length}`);
      notifyBackground(messages.length);
    }

    if (type === 'CLAUDE_EXPORT_SSE_COMPLETE') {
      payload.index = messages.length;
      messages.push(payload);
      console.log(PREFIX, `Assistant msg added → total ${messages.length}`);
      notifyBackground(messages.length);
    }
  });

  // ── Keyboard shortcut ─────────────────────────────────────────

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
      e.preventDefault();
      e.stopPropagation();
      handleExport();
    }
  }, true);

  // ── Export flow ────────────────────────────────────────────────

  function handleExport() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      showToast('No text selected');
      return;
    }

    const selectedText = selection.toString();
    if (!selectedText.trim()) {
      showToast('No text selected');
      return;
    }

    if (messages.length === 0) {
      showToast('No messages intercepted yet');
      return;
    }

    // 1. Detect both ends via DOM, then normalize order
    const anchorA = findAnchorFromDOM(selection, 'anchor');
    const anchorB = findAnchorFromDOM(selection, 'focus');
    console.log(PREFIX, `DOM detection: anchorNode→${anchorA}, focusNode→${anchorB}`);

    // Normalize: startAnchor = lower index, endAnchor = higher index
    let startAnchor, endAnchor;
    if (anchorA !== -1 && anchorB !== -1) {
      startAnchor = Math.min(anchorA, anchorB);
      endAnchor = Math.max(anchorA, anchorB);
    } else if (anchorA !== -1) {
      startAnchor = anchorA;
      endAnchor = -1;
    } else if (anchorB !== -1) {
      startAnchor = anchorB;
      endAnchor = -1;
    } else {
      startAnchor = -1;
      endAnchor = -1;
    }

    // 2. Fallback: text-search if DOM detection failed
    if (startAnchor === -1) {
      startAnchor = findAnchorByTextSearch(selectedText);
      if (startAnchor !== -1) {
        console.log(PREFIX, `DOM start detection failed, text search → Anchor ${startAnchor}`);
      }
    }
    if (endAnchor === -1 && startAnchor !== -1) {
      endAnchor = findEndAnchorByTextSearch(selectedText, startAnchor);
      if (endAnchor !== -1 && endAnchor !== startAnchor) {
        console.log(PREFIX, `DOM end detection failed, text search → Anchor ${endAnchor}`);
      }
    }

    // If still no end, assume same as start
    if (endAnchor === -1) endAnchor = startAnchor;
    console.log(PREFIX, `Final anchors: start=${startAnchor}, end=${endAnchor}`);

    if (startAnchor === -1) {
      // Diagnostic: show why matching failed
      console.log(PREFIX, '── MATCH FAILURE DIAGNOSTIC ──');
      console.log(PREFIX, `Selected text (${selectedText.length} chars): "${selectedText.slice(0, 100)}..."`);
      console.log(PREFIX, `Messages in store: ${messages.length}`);
      const emptyCount = messages.filter(m => !m.content).length;
      if (emptyCount > 0) console.warn(PREFIX, `${emptyCount} messages have empty content!`);
      messages.slice(0, 5).forEach((m, i) => {
        const preview = m.content ? m.content.slice(0, 80) : '(EMPTY)';
        console.log(PREFIX, `  msg[${i}] (${m.role}, ${(m.content || '').length} chars): "${preview}"`);
      });
      console.log(PREFIX, '── END DIAGNOSTIC ──');

      showToast('Could not locate message — raw text copied');
      copyToClipboard(selectedText);
      return;
    }

    let resultMarkdown, debugPayload;

    if (startAnchor === endAnchor) {
      // ── Single-anchor export (existing logic) ──
      const message = messages[startAnchor];
      console.log(PREFIX, `Single anchor ${startAnchor} (${message.role})`);

      const result = matchAndExpand(selectedText, message.content);
      resultMarkdown = result.markdown;
      debugPayload = {
        anchorIndex: startAnchor,
        endAnchorIndex: startAnchor,
        selectedLen: selectedText.length,
        resultLen: result.markdown.length,
        expanded: result.expanded,
        selectedFirst80: selectedText.slice(0, 80),
        selectedLast80: selectedText.slice(-80),
        resultFirst80: result.markdown.slice(0, 80),
        resultLast80: result.markdown.slice(-80),
      };
    } else {
      // ── Multi-anchor export ──
      console.log(PREFIX, `Multi-anchor export: ${startAnchor}..${endAnchor}`);
      const result = exportMultiAnchor(selectedText, startAnchor, endAnchor);
      resultMarkdown = result.markdown;
      debugPayload = {
        anchorIndex: startAnchor,
        endAnchorIndex: endAnchor,
        anchorCount: endAnchor - startAnchor + 1,
        selectedLen: selectedText.length,
        resultLen: result.markdown.length,
        expanded: true,
        selectedFirst80: selectedText.slice(0, 80),
        selectedLast80: selectedText.slice(-80),
        resultFirst80: result.markdown.slice(0, 80),
        resultLast80: result.markdown.slice(-80),
      };
    }

    copyToClipboard(resultMarkdown);

    // Debug: send result back to MAIN world for MCP inspection
    window.postMessage({ type: 'CLAUDE_EXPORT_DEBUG_RESULT', payload: debugPayload }, '*');

    const anchorLabel = startAnchor === endAnchor
      ? `Anchor ${startAnchor}`
      : `Anchors ${startAnchor}–${endAnchor}`;
    showToast(`Copied from ${anchorLabel} — ${resultMarkdown.length} chars`);
  }

  // ── Multi-anchor export ───────────────────────────────────────
  //    Exports full messages from startIdx to endIdx with role headers

  function exportMultiAnchor(selectedText, startIdx, endIdx) {
    const parts = [];

    for (let i = startIdx; i <= endIdx; i++) {
      const msg = messages[i];
      if (!msg || !msg.content) continue;

      const roleLabel = msg.role === 'user' ? '**User:**' : '**Assistant:**';

      if (i === startIdx) {
        // First anchor: match from selection start to end of message
        const result = matchAndExpand(selectedText, msg.content);
        // If matchAndExpand found something inside this message, use from that start to end of message
        const startPos = msg.content.indexOf(result.markdown);
        if (startPos !== -1 && startPos > 0) {
          // Selection starts mid-message — take from matched position to end
          const expanded = expandSyntaxBoundary(msg.content, startPos, msg.content.length);
          parts.push(roleLabel + '\n\n' + msg.content.slice(expanded.start));
        } else {
          // Selection starts from beginning of message or match covers full content
          parts.push(roleLabel + '\n\n' + msg.content);
        }
      } else if (i === endIdx) {
        // Last anchor: match from start of message to selection end
        const lastLines = selectedText.split('\n').slice(-5).map(l => l.trim()).filter(l => l.length >= 4);
        let endPos = msg.content.length;
        for (let li = lastLines.length - 1; li >= 0; li--) {
          const pos = msg.content.indexOf(lastLines[li]);
          if (pos !== -1) {
            endPos = pos + lastLines[li].length;
            break;
          }
        }
        const expanded = expandSyntaxBoundary(msg.content, 0, endPos);
        parts.push(roleLabel + '\n\n' + msg.content.slice(0, expanded.end));
      } else {
        // Middle anchors: full content
        parts.push(roleLabel + '\n\n' + msg.content);
      }
    }

    return { markdown: parts.join('\n\n---\n\n'), expanded: true };
  }

  // ── End-anchor text search ────────────────────────────────────
  //    Finds which message the END of the selection falls in

  function findEndAnchorByTextSearch(selectedText, startAnchor) {
    // Take last few lines of selection and search in ALL messages
    const lines = selectedText.split('\n').map(l => l.trim()).filter(l => l.length >= 4);
    if (lines.length === 0) return startAnchor;

    const tailLines = lines.slice(-Math.min(10, lines.length));
    let bestIdx = startAnchor;
    let bestHits = 0;

    for (let i = 0; i < messages.length; i++) {
      if (!messages[i].content) continue;
      const hitCount = tailLines.filter(l => messages[i].content.includes(l)).length;
      if (hitCount > bestHits) {
        bestHits = hitCount;
        bestIdx = i;
      }
    }

    if (bestIdx !== startAnchor) {
      console.log(PREFIX, `End anchor text search → Anchor ${bestIdx} (${bestHits}/${tailLines.length} tail lines hit)`);
    }
    return bestIdx;
  }

  // ── DOM-based anchor detection ─────────────────────────────────
  //    Finds the chat container, identifies message children (which have
  //    data-testid descendants), and returns the index of the child
  //    containing the selection node. This works for both user and
  //    assistant messages regardless of their specific data-testid values.

  function findAnchorFromDOM(selection, which) {
    // which: 'anchor' = selection start, 'focus' = selection end
    const node = which === 'focus' ? selection.focusNode : selection.anchorNode;
    if (!node) return -1;

    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!element) return -1;

    const container = findChatContainer();
    if (!container) {
      if (which === 'anchor') logDOMAncestry(element);
      return -1;
    }

    // Walk up from the selection node to find which direct child of container it's in
    let current = element;
    while (current && current.parentElement !== container) {
      current = current.parentElement;
    }
    if (!current) return -1;

    // Count message-bearing children (skip spacers/dividers)
    let idx = 0;
    for (const child of container.children) {
      if (child === current) return idx;
      if (isMessageChild(child)) idx++;
    }

    return -1;
  }

  function findChatContainer() {
    // Find a user-message element and walk up to the chat container
    const probe = document.querySelector('[data-testid="user-message"]');
    if (!probe) return null;

    // The container is the ancestor whose direct children are message wrappers.
    // Walk up until we find one with many children (alternating user/assistant).
    let el = probe.parentElement;
    while (el && el !== document.body) {
      if (el.children.length > 4) return el;
      el = el.parentElement;
    }
    return null;
  }

  function isMessageChild(el) {
    // Message children have data-testid descendants (action-bar-copy, user-message, etc.)
    // Spacers/dividers don't
    return el.querySelector('[data-testid]') !== null;
  }

  function logDOMAncestry(element) {
    const path = [];
    let el = element;
    for (let i = 0; i < 8 && el && el !== document.body; i++) {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : '';
      const cls = el.className
        ? '.' + (typeof el.className === 'string' ? el.className : '').split(/\s+/).slice(0, 3).join('.')
        : '';
      const data = [...el.attributes]
        .filter(a => a.name.startsWith('data-'))
        .map(a => `[${a.name}]`)
        .join('');
      path.push(`${tag}${id}${cls}${data}`);
      el = el.parentElement;
    }
    console.log(PREFIX, 'DOM ancestry (selection → root):', path.join(' → '));
  }

  // ── Markdown stripping with position map ─────────────────────
  //    Strips syntax markers, keeps plain text, builds posMap so
  //    stripped[i] came from raw[posMap[i]]

  function stripMarkdownWithMap(raw) {
    const stripped = [];
    const posMap = [];
    let i = 0;
    const len = raw.length;

    while (i < len) {
      // Code fence ``` — strip backticks, keep language name + inner content
      if (i < len - 2 && raw[i] === '`' && raw[i + 1] === '`' && raw[i + 2] === '`') {
        i += 3; // skip opening ```
        // Keep language name (rest of line)
        while (i < len && raw[i] !== '\n') {
          stripped.push(raw[i]); posMap.push(i); i++;
        }
        if (i < len) { stripped.push(raw[i]); posMap.push(i); i++; } // keep \n
        // Copy content until closing ```
        while (i < len) {
          if (i < len - 2 && raw[i] === '`' && raw[i + 1] === '`' && raw[i + 2] === '`') {
            // Skip closing fence line entirely
            while (i < len && raw[i] !== '\n') i++;
            if (i < len) i++; // skip \n
            break;
          }
          stripped.push(raw[i]); posMap.push(i); i++;
        }
        continue;
      }

      // Bold ** — skip marker
      if (i < len - 1 && raw[i] === '*' && raw[i + 1] === '*') { i += 2; continue; }

      // Italic * (single, not **) — skip marker
      if (raw[i] === '*' && (i === 0 || raw[i - 1] !== '*') && (i + 1 >= len || raw[i + 1] !== '*')) { i++; continue; }

      // Strikethrough ~~ — skip marker
      if (i < len - 1 && raw[i] === '~' && raw[i + 1] === '~') { i += 2; continue; }

      // Inline code ` — skip single backtick (not inside fence)
      if (raw[i] === '`') { i++; continue; }

      // Link [text](url) — keep text, skip [, ](url)
      if (raw[i] === '[') {
        const closeBracket = raw.indexOf('](', i + 1);
        if (closeBracket !== -1 && closeBracket - i < 500) {
          const closeParen = raw.indexOf(')', closeBracket + 2);
          if (closeParen !== -1) {
            i++; // skip [
            while (i < closeBracket) {
              stripped.push(raw[i]); posMap.push(i); i++;
            }
            i = closeParen + 1; // skip ](url)
            continue;
          }
        }
      }

      // Default: keep character
      stripped.push(raw[i]); posMap.push(i); i++;
    }

    return { stripped: stripped.join(''), posMap };
  }

  // ── Text-search: find which Anchor contains the selected text ─

  function findAnchorByTextSearch(selectedText) {
    const needle = selectedText.trim();

    // Pass 1: direct substring match
    const directMatches = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].content && messages[i].content.includes(needle)) {
        directMatches.push(i);
      }
    }
    if (directMatches.length >= 1) {
      if (directMatches.length > 1) console.log(PREFIX, `Direct match in ${directMatches.length} anchors, using first`);
      return directMatches[0];
    }

    // Pass 2: line-anchor search — find ANY line from selection in raw content
    // Score all anchors, return the best match (not the first passing threshold)
    const lines = needle.split('\n').map(l => l.trim()).filter(l => l.length >= 4);
    if (lines.length > 0) {
      let bestIdx = -1, bestHits = 0;
      const threshold = Math.max(1, Math.floor(lines.length / 3));
      for (let i = 0; i < messages.length; i++) {
        if (!messages[i].content) continue;
        const hitCount = lines.filter(l => messages[i].content.includes(l)).length;
        if (hitCount >= threshold && hitCount > bestHits) {
          bestHits = hitCount;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1) {
        console.log(PREFIX, `Line-anchor match → Anchor ${bestIdx} (${bestHits}/${lines.length} lines hit)`);
        return bestIdx;
      }
    }

    // Pass 3: table cell match — DOM tables use tabs, raw markdown uses pipes
    // Score all anchors, return the best match (not the first passing threshold)
    if (needle.includes('\t')) {
      const cells = extractTableCells(needle);
      if (cells.length >= 2) {
        let bestIdx = -1, bestHits = 0;
        const threshold = Math.max(2, Math.floor(cells.length / 3));
        for (let i = 0; i < messages.length; i++) {
          if (!messages[i].content) continue;
          const hitCount = cells.filter(c => messages[i].content.includes(c)).length;
          if (hitCount >= threshold && hitCount > bestHits) {
            bestHits = hitCount;
            bestIdx = i;
          }
        }
        if (bestIdx !== -1) {
          console.log(PREFIX, `Table cell match → Anchor ${bestIdx} (${bestHits}/${cells.length} cells hit)`);
          return bestIdx;
        }
      }
    }

    // Pass 4: stripped markdown match (handles inline **bold**, `code`, etc.)
    const strippedNeedle = needle.replace(/\s+/g, ' ');
    for (let i = 0; i < messages.length; i++) {
      if (!messages[i].content) continue;
      const { stripped } = stripMarkdownWithMap(messages[i].content);
      if (stripped.replace(/\s+/g, ' ').includes(strippedNeedle)) {
        console.log(PREFIX, `Stripped match → Anchor ${i}`);
        return i;
      }
    }

    console.log(PREFIX, 'Text not found in any message');
    return -1;
  }

  // ── Match & expand: find selected text in raw markdown ─────────
  //    Strategy: exact → line-anchored → stripped → fallback

  function matchAndExpand(selectedText, rawMarkdown) {
    const needle = selectedText.trim();

    // Strategy 1: exact substring
    const exactPos = rawMarkdown.indexOf(needle);
    if (exactPos !== -1) {
      console.log(PREFIX, `MATCH Strategy 1 (exact) at pos ${exactPos}..${exactPos + needle.length}`);
      const expanded = expandSyntaxBoundary(rawMarkdown, exactPos, exactPos + needle.length);
      console.log(PREFIX, `EXPAND result: ${expanded.start}..${expanded.end} (didExpand=${expanded.didExpand})`);
      console.log(PREFIX, `OUTPUT first 80 chars: "${rawMarkdown.slice(expanded.start, expanded.end).slice(0, 80)}"`);
      console.log(PREFIX, `OUTPUT last 80 chars: "${rawMarkdown.slice(expanded.start, expanded.end).slice(-80)}"`);
      return { markdown: rawMarkdown.slice(expanded.start, expanded.end), expanded: expanded.didExpand };
    }

    // Strategy 2+3: line-anchored + table, run both and combine ranges
    console.log(PREFIX, 'Strategy 1 failed, trying line-anchor + table');
    const lineResult = lineAnchorMatch(needle, rawMarkdown);
    const tableResult = needle.includes('\t') ? tableMatch(needle, rawMarkdown) : null;

    if (lineResult || tableResult) {
      // tableMatch may return {text} (cherry-picked rows) or {start,end} (range)
      if (tableResult?.text) {
        if (lineResult) {
          // Combine: line-anchor range + table cherry-pick
          const lineText = rawMarkdown.slice(lineResult.start, lineResult.end);
          console.log(PREFIX, `Combined line-anchor[${lineResult.start}..${lineResult.end}] + table cherry-pick`);
          return { markdown: lineText + '\n\n' + tableResult.text, expanded: true };
        }
        console.log(PREFIX, `Table cherry-pick (${tableResult.text.length} chars)`);
        return { markdown: tableResult.text, expanded: true };
      }

      let s, e;
      if (lineResult && tableResult) {
        s = Math.min(lineResult.start, tableResult.start);
        e = Math.max(lineResult.end, tableResult.end);
        console.log(PREFIX, `Combined line-anchor[${lineResult.start}..${lineResult.end}] + table[${tableResult.start}..${tableResult.end}] → raw[${s}..${e}]`);
      } else if (lineResult) {
        s = lineResult.start; e = lineResult.end;
        console.log(PREFIX, `Line-anchor → raw[${s}..${e}]`);
      } else {
        s = tableResult.start; e = tableResult.end;
        console.log(PREFIX, `Table → raw[${s}..${e}]`);
      }
      return { markdown: rawMarkdown.slice(s, e), expanded: true };
    }

    // Strategy 4: stripped markdown with position map
    const strippedResult = strippedMatch(needle, rawMarkdown);
    if (strippedResult) {
      console.log(PREFIX, `Stripped → raw[${strippedResult.start}..${strippedResult.end}]`);
      return { markdown: rawMarkdown.slice(strippedResult.start, strippedResult.end), expanded: true };
    }

    // Fallback: return selection as-is
    console.log(PREFIX, 'No match found, returning selected text');
    return { markdown: needle, expanded: false };
  }

  // Find match by locating recognizable lines of selection in raw markdown
  function lineAnchorMatch(needle, raw) {
    const lines = needle.split('\n').map(l => l.trim()).filter(l => l.length >= 4);
    if (lines.length === 0) return null;

    // Find start: try each line in full (no shortening), first match wins
    let startPos = -1;
    for (const line of lines) {
      const pos = raw.indexOf(line);
      if (pos !== -1) { startPos = pos; break; }
    }
    if (startPos === -1) return null;

    // Find end: try each line from the end, full match first, then tail fragment
    let endPos = -1;
    for (let li = lines.length - 1; li >= 0; li--) {
      const line = lines[li];
      // Try full line
      let pos = raw.indexOf(line, startPos);
      if (pos !== -1) {
        endPos = pos + line.length;
        break;
      }
      // Fallback: try progressively shorter tails until one matches
      if (line.length > 6) {
        for (let tlen = Math.min(25, line.length); tlen >= 6; tlen--) {
          const tail = line.slice(-tlen);
          pos = raw.indexOf(tail, startPos);
          if (pos !== -1) {
            endPos = pos + tail.length;
            break;
          }
        }
        if (endPos !== -1) break;
      }
    }
    if (endPos === -1 || endPos <= startPos) return null;

    console.log(PREFIX, `lineAnchorMatch: start=${startPos} end=${endPos}`);
    // Expand to include any surrounding syntax (code fences, bold, etc.)
    const expanded = expandSyntaxBoundary(raw, startPos, endPos);
    return { start: expanded.start, end: expanded.end };
  }

  // Stripped-markdown match with position mapping back to raw
  function strippedMatch(needle, rawMarkdown) {
    const { stripped, posMap } = stripMarkdownWithMap(rawMarkdown);
    const normNeedle = needle.replace(/\s+/g, ' ').trim();
    const normStripped = stripped.replace(/\s+/g, ' ');
    const pos = normStripped.indexOf(normNeedle);
    if (pos === -1) return null;

    // Map normalized position back to stripped position, then to raw
    const sIdx = mapNormPosToOriginal(stripped, pos);
    const eIdx = mapNormPosToOriginal(stripped, pos + normNeedle.length - 1);
    if (sIdx >= posMap.length || eIdx >= posMap.length) return null;

    const rawStart = posMap[sIdx];
    const rawEnd = posMap[eIdx] + 1;
    const expanded = expandSyntaxBoundary(rawMarkdown, rawStart, rawEnd);
    return { start: expanded.start, end: expanded.end };
  }

  // Map position in whitespace-normalized string back to original string
  function mapNormPosToOriginal(original, normPos) {
    let ni = 0, oi = 0, inSpace = false;
    while (oi < original.length && ni < normPos) {
      if (/\s/.test(original[oi])) {
        if (!inSpace) { ni++; inSpace = true; }
        oi++;
      } else {
        ni++; oi++; inSpace = false;
      }
    }
    while (oi < original.length && /\s/.test(original[oi])) oi++;
    return Math.min(oi, original.length - 1);
  }

  // ── Expand to syntax boundaries ────────────────────────────────

  function expandSyntaxBoundary(md, start, end) {
    let s = start;
    let e = end;
    let didExpand = false;

    // Bold: **...**
    if (s >= 2 && md.slice(s - 2, s) === '**') {
      const close = md.indexOf('**', e);
      if (close !== -1 && close - e < 500) { s -= 2; e = close + 2; didExpand = true; }
    }
    // Italic: *...* (not **)
    else if (s >= 1 && md[s - 1] === '*' && (s < 2 || md[s - 2] !== '*')) {
      const close = md.indexOf('*', e);
      if (close !== -1 && close - e < 500) { s -= 1; e = close + 1; didExpand = true; }
    }

    // Inline code: `...`
    if (s >= 1 && md[s - 1] === '`' && (s < 2 || md[s - 2] !== '`')) {
      const close = md.indexOf('`', e);
      if (close !== -1 && close - e < 500) { s -= 1; e = close + 1; didExpand = true; }
    }

    // Strikethrough: ~~...~~
    if (s >= 2 && md.slice(s - 2, s) === '~~') {
      const close = md.indexOf('~~', e);
      if (close !== -1 && close - e < 500) { s -= 2; e = close + 2; didExpand = true; }
    }

    // Link: [text](url)
    if (s >= 1 && md[s - 1] === '[') {
      const closeBracket = md.indexOf('](', e);
      if (closeBracket !== -1) {
        const closeParen = md.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) { s -= 1; e = closeParen + 1; didExpand = true; }
      }
    }

    // Code fence
    const fence = expandCodeFence(md, start, end);
    if (fence) { s = fence.start; e = fence.end; didExpand = true; }

    // Line-start prefix: expand to include #, >, -, 1. at start of line
    if (!fence) {
      const lineStart = md.lastIndexOf('\n', s - 1);
      const lineBegin = lineStart === -1 ? 0 : lineStart + 1;
      const prefix = md.slice(lineBegin, s);
      // Match: # ## ### #### ##### ###### | > | - | * (list) | 1. 2. etc.
      if (/^(?:#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)$/.test(prefix)) {
        s = lineBegin;
        didExpand = true;
      }
    }

    return { start: Math.max(0, s), end: Math.min(md.length, e), didExpand };
  }

  function expandCodeFence(md, start, end) {
    // Count ``` lines that START before `start`. If odd → inside a code fence.
    let fenceCount = 0;
    let lastFenceLineStart = -1;
    let i = 0;
    while (i < md.length) {
      let lineEnd = md.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = md.length;
      if (i >= start) break; // only count lines that START before our match
      const line = md.slice(i, lineEnd);
      if (line.trimStart().startsWith('```')) {
        fenceCount++;
        lastFenceLineStart = i;
      }
      i = lineEnd + 1;
    }

    console.log(PREFIX, `expandCodeFence: fenceCount=${fenceCount}, lastFenceLineStart=${lastFenceLineStart}, start=${start}, end=${end}`);
    if (fenceCount % 2 === 0) return null; // not inside a code fence

    // Opening fence is at lastFenceLineStart
    const openStart = lastFenceLineStart;

    // Find closing ``` after end: skip to next line, then search
    let searchFrom = md.indexOf('\n', end);
    if (searchFrom === -1) return null;
    searchFrom++;

    let closeEnd = -1;
    while (searchFrom < md.length) {
      let lineEnd = md.indexOf('\n', searchFrom);
      if (lineEnd === -1) lineEnd = md.length;
      const line = md.slice(searchFrom, lineEnd);
      if (line.trimStart().startsWith('```')) {
        closeEnd = lineEnd < md.length ? lineEnd + 1 : md.length;
        break;
      }
      searchFrom = lineEnd + 1;
    }

    if (closeEnd === -1) return null;

    console.log(PREFIX, `Code fence detected: raw[${openStart}..${closeEnd}]`);
    return { start: openStart, end: closeEnd };
  }

  // ── Table helpers ───────────────────────────────────────────────

  // Extract cell values from tab-separated DOM table text
  function extractTableCells(text) {
    return text.split('\n')
      .flatMap(row => row.split('\t'))
      .map(cell => cell.trim())
      .filter(cell => cell.length >= 2);
  }

  // Find the table block in raw markdown that best matches the selected cells,
  // then narrow down to only the selected rows (not the entire table)
  function tableMatch(needle, raw) {
    const cells = extractTableCells(needle);
    if (cells.length < 2) return null;

    // Find all table blocks (consecutive lines starting with |)
    const lines = raw.split('\n');
    const tables = [];
    let tableStart = -1;
    let charPos = 0;

    for (let i = 0; i < lines.length; i++) {
      const isTableLine = lines[i].trimStart().startsWith('|');
      if (isTableLine && tableStart === -1) {
        tableStart = charPos;
      } else if (!isTableLine && tableStart !== -1) {
        tables.push({ start: tableStart, end: charPos });
        tableStart = -1;
      }
      charPos += lines[i].length + 1; // +1 for \n
    }
    if (tableStart !== -1) tables.push({ start: tableStart, end: charPos - 1 });

    // Score each table block, pick the best
    let bestTable = null;
    let bestScore = 0;
    for (const table of tables) {
      const tableText = raw.slice(table.start, table.end);
      const score = cells.filter(c => tableText.includes(c)).length;
      if (score > bestScore) {
        bestScore = score;
        bestTable = table;
      }
    }

    if (!bestTable || bestScore < Math.max(2, Math.floor(cells.length / 3))) return null;

    // Narrow down to only selected rows (cherry-pick, not contiguous range)
    const selectedRows = needle.split('\n')
      .map(row => row.split('\t').map(c => c.trim()).filter(c => c.length >= 2))
      .filter(row => row.length >= 1);

    if (selectedRows.length === 0) return bestTable;

    const tableText = raw.slice(bestTable.start, bestTable.end);
    const tableLines = tableText.split('\n').filter(l => l.length > 0);
    const isSeparator = (line) => /^\|[\s\-:]+\|/.test(line.trim());

    // Identify header and separator lines
    const headerLines = [];
    for (let ti = 0; ti < tableLines.length; ti++) {
      if (isSeparator(tableLines[ti])) {
        // Include everything up to and including first separator as header block
        for (let h = 0; h <= ti; h++) headerLines.push(tableLines[h]);
        break;
      }
    }
    // Fallback: if no separator found, use first line as header
    if (headerLines.length === 0 && tableLines.length > 0) {
      headerLines.push(tableLines[0]);
    }

    // Cherry-pick: find which data rows match the selection
    const matchedDataRows = [];
    for (let ti = headerLines.length; ti < tableLines.length; ti++) {
      if (isSeparator(tableLines[ti])) continue;
      for (const selRow of selectedRows) {
        const hitCount = selRow.filter(sc => tableLines[ti].includes(sc)).length;
        if (hitCount >= Math.max(1, Math.ceil(selRow.length / 2))) {
          matchedDataRows.push(tableLines[ti]);
          break;
        }
      }
    }

    if (matchedDataRows.length === 0) return bestTable; // fallback

    // If ALL data rows matched, return the whole table as a range (no cherry-pick needed)
    const totalDataRows = tableLines.length - headerLines.length;
    if (matchedDataRows.length >= totalDataRows) {
      console.log(PREFIX, `tableMatch: all ${totalDataRows} data rows matched, returning full table`);
      return bestTable;
    }

    // Build cherry-picked table: header + separator + only matched rows
    const result = [...headerLines, ...matchedDataRows].join('\n');
    console.log(PREFIX, `tableMatch: cherry-picked ${matchedDataRows.length}/${totalDataRows} data rows`);
    return { text: result };
  }

  // ── Clipboard ──────────────────────────────────────────────────

  function copyToClipboard(text) {
    navigator.clipboard.writeText(text).then(
      () => console.log(PREFIX, `Clipboard: ${text.length} chars`),
      (err) => {
        console.error(PREFIX, 'Clipboard write failed:', err);
        // Fallback: execCommand
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
    );
  }

  // ── Toast notification ─────────────────────────────────────────

  function showToast(msg) {
    console.log(PREFIX, msg);

    const existing = document.getElementById('claude-export-toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.id = 'claude-export-toast';
    toast.textContent = msg;
    Object.assign(toast.style, {
      position: 'fixed',
      bottom: '24px',
      right: '24px',
      padding: '10px 18px',
      background: '#1a1a2e',
      color: '#e0e0e0',
      borderRadius: '8px',
      fontSize: '13px',
      fontFamily: 'system-ui, sans-serif',
      zIndex: '999999',
      boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
      transition: 'opacity 0.3s',
      opacity: '1',
    });
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 300);
    }, 2500);
  }

  // ── Badge communication ────────────────────────────────────────

  function notifyBackground(count) {
    try {
      chrome.runtime?.sendMessage({ type: 'UPDATE_BADGE', count });
    } catch (_) {
      // extension context may not be available
    }
  }
})();
