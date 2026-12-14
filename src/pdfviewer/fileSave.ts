/**
 * Writing the PDF back to disk.
 *
 * An extension can't write to a `file://` path, so a genuine "Save" — as
 * opposed to downloading a copy — needs a File System Access handle: the user
 * points at the file once, and from then on we can overwrite it in place.
 *
 * `showOpenFilePicker` / `showSaveFilePicker` are missing from TypeScript's DOM
 * library, so they're declared here. Both are optional: where they're absent
 * the caller falls back to chrome.downloads.
 */

interface FilePickerType {
  description?: string;
  accept: Record<string, string[]>;
}

interface OpenFilePickerOptions {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: FilePickerType[];
}

interface SaveFilePickerOptions {
  suggestedName?: string;
  excludeAcceptAllOption?: boolean;
  types?: FilePickerType[];
}

declare global {
  interface Window {
    showOpenFilePicker?: (
      options?: OpenFilePickerOptions,
    ) => Promise<FileSystemFileHandle[]>;
    showSaveFilePicker?: (
      options?: SaveFilePickerOptions,
    ) => Promise<FileSystemFileHandle>;
  }
}

const PDF_PICKER_TYPES: FilePickerType[] = [
  { description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } },
];

/**
 * Where a save should go.
 *
 *  - `reuse`    — overwrite the file we already hold a handle for, no dialog.
 *  - `pick`     — ask the user which file to write, then remember it.
 *  - `download` — hand it to Chrome's downloader (nothing on disk to write to).
 */
export type SaveRoute = 'reuse' | 'pick' | 'download';

export function chooseSaveRoute(opts: {
  mode: 'save' | 'saveAs';
  /** We've already been pointed at the file on disk. */
  hasHandle: boolean;
  /** The PDF came from file://, so a file on disk exists to write back to. */
  isLocalFile: boolean;
  /** File System Access is available in this browser. */
  canPick: boolean;
}): SaveRoute {
  // "Save as" means "ask me", so it never silently reuses the known file.
  if (opts.mode === 'save' && opts.hasHandle) return 'reuse';
  // A PDF served from the web has no file behind it to overwrite, so both
  // options fall back to saving a copy — as does a browser with no picker.
  if (!opts.isLocalFile || !opts.canPick) return 'download';
  return 'pick';
}

/** Whether this browser can hand us a writable file handle at all. */
export function supportsFilePicker(): boolean {
  return typeof window.showSaveFilePicker === 'function';
}

/** The user closed the file dialog — expected, not an error to report. */
export function isAbort(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError';
}

/** Ask the user for a PDF to open. Returns a handle we can also save back to. */
export async function pickPdfToOpen(): Promise<FileSystemFileHandle | null> {
  const open = window.showOpenFilePicker;
  if (!open) return null;
  const [handle] = await open({ multiple: false, types: PDF_PICKER_TYPES });
  return handle ?? null;
}

/** Ask the user where to write the PDF. */
export async function pickPdfToSave(
  suggestedName: string,
): Promise<FileSystemFileHandle | null> {
  const save = window.showSaveFilePicker;
  if (!save) return null;
  return (await save({ suggestedName, types: PDF_PICKER_TYPES })) ?? null;
}

/**
 * A handle from the open picker only carries read access, so writing to it
 * needs a one-time prompt. Chrome grants it per file; other engines don't
 * implement the permission methods at all, so there we just try the write.
 */
async function ensureWritable(handle: FileSystemFileHandle): Promise<boolean> {
  const h = handle as FileSystemFileHandle & {
    queryPermission?: (d: { mode: 'readwrite' }) => Promise<PermissionState>;
    requestPermission?: (d: { mode: 'readwrite' }) => Promise<PermissionState>;
  };
  if (!h.queryPermission || !h.requestPermission) return true;
  if ((await h.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  return (await h.requestPermission({ mode: 'readwrite' })) === 'granted';
}

/** Overwrite the file behind `handle` with `bytes`. */
export async function writeToHandle(
  handle: FileSystemFileHandle,
  bytes: Uint8Array,
): Promise<void> {
  if (!(await ensureWritable(handle))) {
    throw new Error('Write access to that file was declined.');
  }
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes as unknown as BlobPart);
    // close() is what actually commits the new contents to disk.
    await writable.close();
  } catch (err) {
    // Leave the original file untouched if anything went wrong mid-write.
    await writable.abort().catch(() => undefined);
    throw err;
  }
}
