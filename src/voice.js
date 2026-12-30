// src/voice.js — conversational voice mode (Gemini Live) client.
//
// On toggle: capture mic audio (downsampled to 16kHz PCM16) and whiteboard video
// frames (~1 fps JPEG), stream both over a WebSocket to the server relay, and
// play back the model's 24kHz audio replies. Transcripts go to the output panel.

import { getCanvas } from './canvas.js';
import { appendToOutput } from './output.js';
import { executeAction } from './canvas-actions.js';
import { boardView, coveredAreas } from './board-view.js';
import { captureForBugReport, noteVoiceTool } from './debug-capture.js';
import { setDebugSession, getDebugSessionId, onDebugAttachRequest } from './debug-panel.js';
import { setButton } from './icons.js';

let active = false;
let ws = null;
let micCtx = null;
let micStream = null;
let processor = null;
let sourceNode = null;
let videoTimer = null;
let hintShown = false;
let reconnectAttempts = 0;
let reconnectTimer = null;

// The coding agent restarts the server every time it pushes a fix, which drops
// this socket. Reconnecting (rather than dying) is what lets a debug session
// survive its own deployment.
const MAX_RECONNECTS = 8;

// Coalesce streaming transcript fragments into one growing line per speaker.
let _transcriptRole = null;
let _transcriptEl = null;

function appendTranscript(role, fragment) {
  const outputContent = document.getElementById('output-content');
  if (!outputContent) return;
  if (role !== _transcriptRole) {
    _transcriptRole = role;
    _transcriptEl = null;
  }
  if (!_transcriptEl) {
    _transcriptEl = document.createElement('div');
    _transcriptEl.className = 'result-block';
    const label = role === 'user' ? 'You' : 'Assistant';
    _transcriptEl.innerHTML = `<b>${label}:</b> <span class="t"></span>`;
    outputContent.appendChild(_transcriptEl);
  }
  _transcriptEl.querySelector('.t').textContent += fragment;
  outputContent.scrollTop = outputContent.scrollHeight;
}

function resetTranscript() {
  _transcriptRole = null;
  _transcriptEl = null;
}

// Execute assistant tool calls on the canvas and report results back so the
// model knows they succeeded.
async function handleToolCalls(calls) {
  if (!Array.isArray(calls)) return;
  const responses = [];
  for (const call of calls) {
    let result;
    try {
      result = await executeAction(call.name, call.args || {});
    } catch (e) {
      result = { error: (e && e.message) || String(e) };
    }
    responses.push({ id: call.id, name: call.name, result });
    noteVoiceTool(call.name, call.args || {}); // evidence for a later bug report
    appendToOutput(`<i>${call.name}</i>`);
  }
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'tool_response', responses }));
  }
}

// Playback
let playCtx = null;
let nextPlayTime = 0;
let scheduledSources = [];

const FRAME_INTERVAL_MS = 1000;
const MAX_FRAME_WIDTH = 768;

function setStatus(text) {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

// With a thinking level set, the assistant keeps working between the things it
// says; without this the silence looks like it is waiting for you.
function setWorking(working) {
  setStatus(working ? 'Voice: thinking…' : 'Voice: listening. Speak now');
}

// ---- audio helpers ----------------------------------------------------------

function downsampleTo16k(float32, inRate) {
  if (inRate === 16000) return float32;
  const ratio = inRate / 16000;
  const outLen = Math.floor(float32.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.floor((i + 1) * ratio);
    let sum = 0;
    let count = 0;
    for (let j = start; j < end && j < float32.length; j++) {
      sum += float32[j];
      count++;
    }
    out[i] = count ? sum / count : 0;
  }
  return out;
}

function floatToPCM16Base64(float32) {
  const buf = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function playPCM16Base64(b64) {
  if (!playCtx) playCtx = new (window.AudioContext || window.webkitAudioContext)();
  const binary = atob(b64);
  const sampleCount = Math.floor(binary.length / 2);
  if (sampleCount === 0) return;
  const buffer = playCtx.createBuffer(1, sampleCount, 24000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < sampleCount; i++) {
    const lo = binary.charCodeAt(i * 2);
    const hi = binary.charCodeAt(i * 2 + 1);
    let val = (hi << 8) | lo;
    if (val >= 0x8000) val -= 0x10000; // signed
    channel[i] = val / 32768;
  }
  const src = playCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(playCtx.destination);
  const now = playCtx.currentTime;
  if (nextPlayTime < now) nextPlayTime = now;
  src.start(nextPlayTime);
  nextPlayTime += buffer.duration;
  scheduledSources.push(src);
  src.onended = () => {
    scheduledSources = scheduledSources.filter((s) => s !== src);
  };
}

function stopPlayback() {
  scheduledSources.forEach((s) => {
    try { s.stop(); } catch (e) { /* noop */ }
  });
  scheduledSources = [];
  nextPlayTime = 0;
}

// ---- video frame capture ----------------------------------------------------

// Exported for the ⚙ Developer "Save AI camera frame" button — downloads exactly
// what the assistant sees (board + coordinate grid) for placement debugging.
export function captureFrameBase64() {
  const canvas = getCanvas();
  if (!canvas || !canvas.lowerCanvasEl) return null;
  const srcEl = canvas.lowerCanvasEl;
  if (!srcEl.width || !srcEl.height) return null;
  const scale = Math.min(1, MAX_FRAME_WIDTH / srcEl.width);
  const w = Math.max(1, Math.round(srcEl.width * scale));
  const h = Math.max(1, Math.round(srcEl.height * scale));
  const off = document.createElement('canvas');
  off.width = w;
  off.height = h;
  const ctx = off.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(srcEl, 0, 0, w, h);

  // The panels that float over the board, so the model can see where a drawing
  // would be hidden from the user.
  ctx.save();
  ctx.font = '12px sans-serif';
  ctx.textAlign = 'center';
  for (const p of coveredAreas()) {
    const [x, y, pw, ph] = [p.x * w, p.y * h, p.width * w, p.height * h].map((v) => v / 100);
    ctx.fillStyle = 'rgba(120,120,120,0.35)';
    ctx.fillRect(x, y, pw, ph);
    ctx.fillStyle = '#444';
    ctx.fillText(p.name, x + pw / 2, y + ph / 2, pw);
  }
  ctx.restore();

  // Faint 0-100 coordinate grid so the model can READ positions/proportions off
  // the image instead of guessing. Drawn only on the streamed frame, never on
  // the user's board.
  ctx.save();
  ctx.lineWidth = 1;
  ctx.font = 'bold 13px sans-serif';
  ctx.textBaseline = 'top';
  // Thin SOLID lines at the 5s: positions between the numbered lines are where
  // the model misreads (calibration showed "15" snapping to "20" — it quantizes
  // to the nearest visible line, and dotted/low-alpha lines vanish when the
  // frame is downscaled on the model side). Solid and clearly visible, but
  // thinner-looking than the numbered 10s.
  ctx.strokeStyle = 'rgba(0,120,255,0.2)';
  for (let p = 5; p < 100; p += 10) {
    const x = (p / 100) * w;
    const y = (p / 100) * h;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  for (let p = 0; p <= 100; p += 10) {
    const x = (p / 100) * w;
    const y = (p / 100) * h;
    ctx.strokeStyle = p % 50 === 0 ? 'rgba(0,120,255,0.5)' : 'rgba(0,120,255,0.32)';
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    if (p > 0 && p < 100) {
      // Labels on ALL four edges (x along top+bottom, y along left+right) so the
      // model never has to trace a gridline far from a number — reading accuracy
      // degrades with distance to the nearest label. White halo + blue text.
      const label = String(p);
      const lw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText(label, x + 2, 1);
      ctx.fillText(label, x + 2, h - 14);
      ctx.fillText(label, 2, y + 1);
      ctx.fillText(label, w - lw - 2, y + 1);
      ctx.fillStyle = 'rgba(0,80,200,0.95)';
      ctx.fillText(label, x + 1, 0);
      ctx.fillText(label, x + 1, h - 15);
      ctx.fillText(label, 1, y);
      ctx.fillText(label, w - lw - 3, y);
    }
  }
  ctx.restore();

  const dataUrl = off.toDataURL('image/jpeg', 0.72);
  return dataUrl.split(',')[1];
}

// ---- lifecycle --------------------------------------------------------------

async function start() {
  if (active) return;
  hintShown = false;
  resetTranscript();

  // Browsers only expose the microphone on secure origins (https:// or localhost).
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus('Voice: needs HTTPS');
    appendToOutput(
      '<b>Voice mode needs a secure origin.</b> Microphone access is blocked on ' +
      'plain <code>http://</code>. Serve the site over <b>https://</b> (or open it via ' +
      '<code>localhost</code> on the host) to use voice mode.',
      true
    );
    return;
  }

  setStatus('Voice: connecting...');

  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    setStatus('Voice: microphone permission denied.');
    appendToOutput('<b>Voice mode:</b> microphone access was denied.', true);
    return;
  }

  openSocket();
  active = true;
  updateButton();
}

// Open (or re-open) the relay socket. The mic graph and frame timer are built
// once and keep writing to whatever socket `ws` currently points at, so a
// reconnect does not disturb the microphone.
function openSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // On a reconnect the relay must NOT restart the conversation with a greeting,
  // and should re-bind the debug session before the model says anything — both
  // are decided from these parameters, which arrive before the socket is live.
  const params = new URLSearchParams();
  if (reconnectAttempts > 0) params.set('resume', '1');
  const thinking = document.getElementById('voice-thinking-select');
  if (thinking) params.set('thinking', thinking.value);
  const { widthToHeight, free } = boardView();
  params.set('board', [widthToHeight, free.x, free.y, free.width, free.height].join(','));
  const debugId = getDebugSessionId();
  if (debugId) params.set('debug', debugId);
  const query = params.toString();
  ws = new WebSocket(`${proto}//${location.host}/voice${query ? `?${query}` : ''}`);

  ws.onopen = () => {
    if (!micCtx) {
      micCtx = new (window.AudioContext || window.webkitAudioContext)();
      sourceNode = micCtx.createMediaStreamSource(micStream);
      processor = micCtx.createScriptProcessor(4096, 1, 1);
      sourceNode.connect(processor);
      processor.connect(micCtx.destination);

      processor.onaudioprocess = (e) => {
        if (!ws || ws.readyState !== 1) return;
        const input = e.inputBuffer.getChannelData(0);
        const down = downsampleTo16k(input, micCtx.sampleRate);
        ws.send(JSON.stringify({ type: 'audio', data: floatToPCM16Base64(down) }));
      };
    }

    // Stream whiteboard frames ~1 fps.
    if (!videoTimer) {
      videoTimer = setInterval(() => {
        if (!ws || ws.readyState !== 1) return;
        const frame = captureFrameBase64();
        if (frame) ws.send(JSON.stringify({ type: 'video', data: frame }));
      }, FRAME_INTERVAL_MS);
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch (e) { return; }
    switch (msg.type) {
      case 'ready': {
        setStatus('Voice: listening. Speak now');
        reconnectAttempts = 0;
        // A debug session outlives this socket (and the server restart that
        // usually killed it) — re-bind the new Live session to it.
        const debugId = getDebugSessionId();
        if (debugId && ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'debug_attach', sessionId: debugId }));
        }
        // A stored calibration (from calibrate_check) primes the new session so
        // the assistant's eye-based aim is corrected without re-calibrating.
        try {
          const cal = JSON.parse(localStorage.getItem('sw_voicecal') || 'null');
          if (cal && cal.corrText && ws && ws.readyState === 1) {
            ws.send(JSON.stringify({
              type: 'text',
              data:
                'SYSTEM NOTE (silent context — not the user speaking, do not mention it): a stored ' +
                'calibration exists for this board. Whenever the coordinates you pass to a drawing ' +
                'tool come from READING the video frame, pass fromVideo=true and they are corrected ' +
                'automatically — never do correction math yourself, and never set fromVideo for ' +
                'coordinates from get_objects or tool results (those are exact).',
            }));
          }
        } catch (e) { /* ignore bad stored value */ }
        if (!hintShown) {
          hintShown = true;
          appendToOutput(
            '<b>Voice mode is on</b> — the assistant will greet you, then just talk. Try:<br>' +
            '• "What do you see on the whiteboard?"<br>' +
            '• "Solve x squared plus three x minus four."<br>' +
            '• "Plot y equals x squared."<br>' +
            '• (draw something) "What is this?" / "Is this a 7 or a 1?"<br>' +
            '<i>Press Stop to end.</i>'
          );
        }
        break;
      }
      case 'audio':
        playPCM16Base64(msg.data);
        break;
      case 'interrupted':
        stopPlayback();
        break;
      case 'text':
        appendTranscript(msg.role, msg.data);
        break;
      case 'tool_call':
        handleToolCalls(msg.calls);
        break;
      case 'turn_complete':
        resetTranscript();
        setWorking(msg.working);
        break;
      case 'working':
        setWorking(msg.working);
        break;
      case 'info':
        appendToOutput(`<i>${msg.message}</i>`);
        break;
      case 'error':
        appendToOutput(`<b>Voice error:</b> ${msg.message}`, true);
        setStatus('Voice: error — see Results');
        break;
      case 'closed':
        if (msg.message) appendToOutput(`<b>Voice session closed:</b> ${msg.message}`, true);
        setStatus('Voice: session closed');
        break;

      // ---- debug / bug-fix mode ------------------------------------------
      // The assistant is handing a problem to the backend coding agent: attach
      // the evidence only the browser has — a clean board screenshot and the
      // errors the page actually threw.
      case 'debug_capture_request': {
        let payload = { screenshot: null, context: null };
        try {
          payload = captureForBugReport();
        } catch (e) {
          appendToOutput(`<b>Debug capture failed:</b> ${e.message}`, true);
        }
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'debug_capture', id: msg.id, ...payload }));
        }
        break;
      }
      case 'debug_tool':
        appendToOutput(`<i>${msg.name}</i>`);
        break;
      case 'debug_state':
        setDebugSession(msg.state || null);
        break;
      case 'debug_event':
        // The panel streams these itself over SSE (it must keep working across
        // the server restarts the agent causes) — nothing to do here.
        break;

      default:
        break;
    }
  };

  ws.onerror = () => {
    if (!reconnectAttempts) appendToOutput('<b>Voice mode:</b> WebSocket connection error.', true);
  };

  ws.onclose = () => {
    if (!active) return;
    // A drop mid-session is usually the server restarting — which the coding
    // agent causes itself whenever it pushes a fix. Come back rather than
    // dumping the user out of the conversation.
    if (reconnectAttempts < MAX_RECONNECTS) {
      const delay = Math.min(15000, 1500 * Math.pow(2, reconnectAttempts));
      reconnectAttempts++;
      setStatus(`Voice: reconnecting (${reconnectAttempts}/${MAX_RECONNECTS})…`);
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => { if (active) openSocket(); }, delay);
      return;
    }
    appendToOutput('<b>Voice mode:</b> lost the connection to the server.', true);
    stop();
  };
}

function stop() {
  active = false;
  reconnectAttempts = 0;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (videoTimer) { clearInterval(videoTimer); videoTimer = null; }
  if (processor) { try { processor.disconnect(); } catch (e) {} processor = null; }
  if (sourceNode) { try { sourceNode.disconnect(); } catch (e) {} sourceNode = null; }
  if (micCtx) { try { micCtx.close(); } catch (e) {} micCtx = null; }
  if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  stopPlayback();
  if (ws) {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop' }));
      ws.close();
    } catch (e) { /* noop */ }
    ws = null;
  }
  setStatus('');
  updateButton();
}

function updateButton() {
  const btn = document.getElementById('voice-btn');
  if (!btn) return;
  setButton(btn, active ? 'stop' : 'voice', active ? 'Stop' : 'Voice');
  btn.title = active ? 'Stop talking to the assistant' : 'Talk to the assistant (Gemini Live)';
  btn.classList.toggle('active', active);
}

export function initVoice() {
  // Picking a different session in the debug panel re-points the live assistant
  // at it too, so the panel and the voice conversation never disagree.
  onDebugAttachRequest((sessionId) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'debug_attach', sessionId }));
  });

  const thinking = document.getElementById('voice-thinking-select');
  if (thinking) {
    thinking.addEventListener('change', () => {
      if (active) appendToOutput('<i>Voice thinking applies the next time you start voice.</i>');
    });
  }

  const btn = document.getElementById('voice-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (active) stop();
    else start();
  });
  updateButton();
}
