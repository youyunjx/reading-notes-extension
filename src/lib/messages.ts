import type { NewNoteInput } from './types';

/** Runtime messages sent between content script, background, and side panel. */
export type RuntimeMessage =
  | { type: 'ADD_NOTE'; payload: NewNoteInput }
  | { type: 'OPEN_SIDE_PANEL' }
  | { type: 'FOCUS_NOTE'; payload: { noteId: string; sourceKey: string } }
  /** Side panel → background: open/focus the note's document and scroll to it. */
  | {
      type: 'NAVIGATE_TO_NOTE';
      payload: { noteId: string; url: string; quote: string; pdfPage?: number };
    }
  /** Background → content script: scroll to a quote on the current page. */
  | { type: 'SCROLL_TO_QUOTE'; payload: { noteId: string; quote: string } }
  /** PDF viewer → background: hand this PDF back to Chrome's built-in viewer. */
  | { type: 'OPEN_NATIVE_PDF'; payload: { url: string } };

export type RuntimeResponse =
  | { ok: true }
  | { ok: false; error: string };

/** Typed wrapper around chrome.runtime.sendMessage. Never throws — a failed send
 *  (e.g. the extension was reloaded and this content script's context is now
 *  invalidated, or the service worker didn't respond) resolves to an error
 *  response instead of rejecting, so callers can always recover the UI. */
export async function sendMessage(message: RuntimeMessage): Promise<RuntimeResponse> {
  try {
    const res = (await chrome.runtime.sendMessage(message)) as RuntimeResponse | undefined;
    // A missing response usually means the service worker never replied.
    return res ?? { ok: false, error: 'No response from the extension.' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/context invalidated/i.test(msg)) {
      return { ok: false, error: 'Extension was updated — reload this page and try again.' };
    }
    return { ok: false, error: msg };
  }
}
