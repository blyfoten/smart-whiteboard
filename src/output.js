// src/output.js — the result/output panel (moved out of the inline HTML script).
// Owns the "Solution Output" panel: appending result cards, clearing, and the
// mobile collapse toggle.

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

  const timestamp = document.createElement('div');
  timestamp.style.fontSize = '11px';
  timestamp.style.color = '#777';
  timestamp.style.marginTop = '5px';
  timestamp.textContent = new Date().toLocaleTimeString();
  resultBlock.appendChild(timestamp);

  outputContent.appendChild(resultBlock);
  outputContent.scrollTop = outputContent.scrollHeight;
}

export function initOutputPanel() {
  const clearBtn = document.getElementById('clear-output');
  if (clearBtn) {
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const outputContent = document.getElementById('output-content');
      if (outputContent) outputContent.innerHTML = 'Output cleared.';
    });
  }

  const title = document.querySelector('.output-title');
  const panel = document.getElementById('output-panel');
  if (title && panel) {
    title.addEventListener('click', () => panel.classList.toggle('collapsed'));
    if (window.innerWidth <= 768) panel.classList.add('collapsed');
  }

  // Back-compat: some code paths reference window.appendToOutput.
  window.appendToOutput = appendToOutput;
}
