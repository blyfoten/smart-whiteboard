// src/index.js — thin orchestrator

import './fabric-defaults.js';
import { getCanvas, resizeCanvas } from './canvas.js';
import { initializeSpeechRecognition } from './speech.js';
import { initializeModelSelectionUI, setupCanvasEventListeners, initializeEventListeners } from './ui.js';
import { initModes } from './modes.js';
import { initOutputPanel } from './output.js';
import { initVoice } from './voice.js';
import { initEquationSelection } from './equation-menu.js';
import { initGraphResize } from './api.js';
import { initHistory } from './history.js';
import { initStatePersistence } from './state.js';
import { initDrawSettings } from './draw-settings.js';
import { initConnectors } from './connectors.js';
import { initMoveSnap } from './snap-move.js';
import { initBoards, registerBoardExtension } from './boards.js';
import { initBoardsPanel } from './boards-panel.js';
import { solveEquation } from './api.js';
import { initCad, getSketchJSON, loadSketchJSON, scanBounds } from './cad/cad-mode.js';
import { initCadPanel } from './cad/cad-panel.js';
import { initCadMenu } from './cad/cad-menu.js';
import { getMode } from './modes.js';
import { initDebugCapture } from './debug-capture.js';
import { initDebugPanel } from './debug-panel.js';

// Before anything else: start recording console errors and unhandled rejections.
// When the user later says "that's broken", this buffer is the evidence handed
// to the backend coding agent — including anything thrown during start-up.
initDebugCapture();

function handleCommand(command) {
  const canvas = getCanvas();
  if (command.includes('clear') && canvas) {
    canvas.clear();
    canvas.backgroundColor = 'white';
    canvas.requestRenderAll();
  } else if (command.includes('solve equation')) {
    solveEquation();
  } else {
    alert('Command not recognized.');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const status = document.getElementById('status');
  try {
    // Restore saved preferences onto the controls before any module reads them.
    initStatePersistence();

    const canvas = getCanvas();

    if (canvas) {
      resizeCanvas(canvas);
      window.addEventListener('resize', () => resizeCanvas(canvas));
      initHistory(canvas);
      setupCanvasEventListeners();
      initModes(canvas);
      initDrawSettings(); // restore pen/shape colour, fill, corner radius
      initConnectors(canvas); // arrows between shapes follow them
      initMoveSnap(canvas); // align-to-objects snapping while moving (toggleable)
      initGraphResize(canvas); // re-render graphs crisply when resized
      initEquationSelection(canvas); // selecting an equation shows the action menu
      initCad(canvas, { getMode }); // parametric CAD sketching mode
      initCadPanel();
      initCadMenu(); // floating constraint/dimension menu beside CAD selections
      // The CAD sketch model lives outside the Fabric object list — persist it
      // with each board via the boards extension hook.
      registerBoardExtension({ key: 'cad', save: getSketchJSON, load: loadSketchJSON, bounds: scanBounds });

      // Web fonts load async and Fabric renders text to the canvas, so re-render
      // once Caveat is available (otherwise the first text uses a fallback font).
      if (document.fonts && document.fonts.load) {
        document.fonts.load("24px 'Caveat'")
          .then(() => canvas.requestRenderAll())
          .catch(() => {});
      }
    } else {
      throw new Error('getCanvas() returned null — Fabric canvas not initialized.');
    }

    initializeSpeechRecognition(handleCommand);
    initializeModelSelectionUI();
    initializeEventListeners();
    initOutputPanel();
    initDebugPanel(); // must precede initVoice: it re-attaches a session that survived a reload
    initVoice();

    // Boards panel + autosave: render the list, then load the active board.
    initBoardsPanel();
    initBoards();

    // Expose globals for HTML inline usage
    window.getCanvas = getCanvas;
    window.solveEquation = solveEquation;
  } catch (err) {
    // Surface init failures instead of leaving a silently-dead page.
    console.error('Initialization error:', err);
    if (status) {
      status.textContent = 'Init error: ' + (err && err.message ? err.message : err);
      status.style.color = 'red';
    }
  }
});
