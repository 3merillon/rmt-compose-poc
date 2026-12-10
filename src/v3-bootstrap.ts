/**
 * Central bootstrap for RMT Compose v3 modules, keeping src/main.ts lean
 * and deferring UI panel listeners cleanly after DOMContentLoaded.
 */
import { initLibraryBrowserAndPins } from './library/browser-modal.ts';
import { initCommunityPublishAndSandbox } from './library/publish-modal.ts';
import { eventBus } from './utils/event-bus.ts';

function closeMainMenu(): void {
  const gw = document.getElementById('general-widget');
  if (gw) gw.style.display = 'none';
  document.querySelector('.dropdown-button')?.classList.remove('active');
}

export function initV3Features(): void {
  initLibraryBrowserAndPins();
  initCommunityPublishAndSandbox();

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
