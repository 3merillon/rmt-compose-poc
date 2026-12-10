/**
 * Central bootstrap for RMT Compose v3 modules, keeping src/main.ts lean
 * and deferring UI panel listeners cleanly after DOMContentLoaded.
 */
import { initLibraryBrowserAndPins } from './library/browser-modal.ts';
import { initCommunityPublishAndSandbox } from './library/publish-modal.ts';
import { initQuickComposer } from './editor/quick-composer.ts';
import { initCommandPalette } from './editor/transforms-palette.ts';
import { initVoicesAndLanes } from './editor/voices-and-lanes.ts';
import { initMobileDockAndPwa } from './editor/mobile-ux.ts';
import { initStudioAudioAndMixer } from './audio/studio-mixer.ts';
import { initInteropModals } from './interop/interop-modals.ts';
import { initRmtCoreWasm } from './wasm/core-bridge.ts';
import { eventBus } from './utils/event-bus.ts';

function closeMainMenu(): void {
  const gw = document.getElementById('general-widget');
  if (gw && getComputedStyle(gw).display !== 'none') {
    document.querySelector<HTMLButtonElement>('.dropdown-button')?.click();
  }
}

export function initV3Features(): void {
  initLibraryBrowserAndPins();
  initCommunityPublishAndSandbox();
  initQuickComposer();
  initCommandPalette();
  initVoicesAndLanes();
  initMobileDockAndPwa();
  initStudioAudioAndMixer();
  initInteropModals();
  // Warm single-init Rust/WASM core lazily in the background.
  setTimeout(() => { void initRmtCoreWasm(); }, 500);

  document.getElementById('libraryTopBtn')?.addEventListener('click', () => {
    eventBus.emit('library:openBrowser', {});
  });
  document.getElementById('mixerTopBtn')?.addEventListener('click', () => {
    eventBus.emit('mixer:toggle', {});
  });
  document.getElementById('paletteTopBtn')?.addEventListener('click', () => {
    eventBus.emit('palette:open');
  });

  document.getElementById('openLibraryMenuBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('library:openBrowser', {});
  });
  document.getElementById('openMixerMenuBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('mixer:toggle', {});
  });
  document.getElementById('openVoicesMenuBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('voices:toggle', {});
  });
  document.getElementById('openLanesMenuBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('lanes:toggle', {});
  });
  document.getElementById('openImportWizardBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('midi:openImportWizard');
  });
  document.getElementById('openPublishHubBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('hub:openPublish');
  });
  document.getElementById('openPaletteMenuBtn')?.addEventListener('click', () => {
    closeMainMenu();
    eventBus.emit('palette:open');
  });
}
