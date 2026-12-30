// src/output.js — the result/output panel (moved out of the inline HTML script).
// Owns the "Results" panel: appending result cards, clearing, and folding it down to
// its button, which is how it starts on a small screen.

import { isSmallScreen } from './layout.js';

// Messages are written as small bits of HTML around text that comes from elsewhere
// (an equation read from the board, an error, a tool's name), so only plain
// formatting is let through. A template is inert: nothing in it loads or runs.
const FORMATTING = new Set(['B', 'I', 'BR', 'CODE', 'PRE', 'SPAN', 'TABLE', 'TBODY', 'TR', 'TH', 'TD']);
const ATTRIBUTES = new Set(['style', 'class', 'border', 'cellpadding', 'colspan']);

function formatted(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  template.content.querySelectorAll('*').forEach((el) => {
    if (!FORMATTING.has(el.tagName)) {
      el.replaceWith(document.createTextNode(el.textContent));
      return;
    }
    [...el.attributes].forEach((a) => { if (!ATTRIBUTES.has(a.name)) el.removeAttribute(a.name); });
  });
  return template.content;
}

export function appendToOutput(content, isError = false) {
  const outputContent = document.getElementById('output-content');
  if (!outputContent) return;

  const resultBlock = document.createElement('div');
  resultBlock.className = isError ? 'result-block error-block' : 'result-block';
  resultBlock.appendChild(formatted(content));

  const timestamp = document.createElement('small');
  timestamp.textContent = new Date().toLocaleTimeString();
  resultBlock.appendChild(timestamp);

  outputContent.appendChild(resultBlock);
  // Nothing else tells what went wrong, so an error is not left behind a closed panel.
  if (isError) setOutputOpen(true);
  outputContent.scrollTop = outputContent.scrollHeight;
}

function setOutputOpen(open) {
  const panel = document.getElementById('output-panel');
  if (!panel) return;
  panel.classList.toggle('collapsed', !open);
  if (open) panel.classList.remove('unread');
  document.getElementById('output-toggle').setAttribute('aria-expanded', String(open));
}

export function initOutputPanel() {
  const clearBtn = document.getElementById('clear-output');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      const outputContent = document.getElementById('output-content');
      if (outputContent) outputContent.replaceChildren();
    });
  }

  const panel = document.getElementById('output-panel');
  if (panel) {
    document.getElementById('output-toggle').addEventListener('click', () => setOutputOpen(panel.classList.contains('collapsed')));
    setOutputOpen(!isSmallScreen());
    // A dot on the closed panel's button when there is something new to read.
    new MutationObserver(() => {
      if (panel.classList.contains('collapsed')) panel.classList.add('unread');
    }).observe(document.getElementById('output-content'), { childList: true, subtree: true });
  }

  // Back-compat: some code paths reference window.appendToOutput.
  window.appendToOutput = appendToOutput;
}
