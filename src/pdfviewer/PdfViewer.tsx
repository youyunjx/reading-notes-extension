import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { addNote, getNotes, subscribeNotes } from '../lib/storage';
import {
  addAnnotation,
  deleteAnnotation,
  getAnnotations,
  subscribeAnnotations,
  updateAnnotation,
} from '../lib/annotations';
import { sendMessage } from '../lib/messages';
import type { AnnotationTool, Note, PdfAnnotation } from '../lib/types';
import { PdfPage } from './PdfPage';
import { pageNumberOf } from './textRange';
import { buildAnnotatedPdf } from './exportPdf';
import {
  chooseSaveRoute,
  isAbort,
  pickPdfToOpen,
  pickPdfToSave,
  supportsFilePicker,
  writeToHandle,
} from './fileSave';

// Bundled locally by Vite — no CDN, so the viewer works offline.
GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.mjs',
  import.meta.url,
).href;

/**
 * PDF.js runtime assets, shipped inside the extension (see
 * scripts/copy-pdfjs-assets.mjs).
 *
 * `standardFontDataUrl` is the important one: without it, a PDF that doesn't
 * embed its fonts gets a substitute whose letter widths differ from the ones
 * the invisible text layer is positioned with — so selection highlights drift
 * away from the glyphs they're meant to cover.
 */
const PDFJS_ASSET_OPTIONS = {
  standardFontDataUrl: chrome.runtime.getURL('pdfjs/standard_fonts/'),
  cMapUrl: chrome.runtime.getURL('pdfjs/cmaps/'),
  cMapPacked: true,
  wasmUrl: chrome.runtime.getURL('pdfjs/wasm/'),
} as const;

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;

/** "Save" writes back over the file; "Save as…" always asks where to put it. */
type SaveMode = 'save' | 'saveAs';

interface Draft {
  quote: string;
  page: number;
  x: number;
  y: number;
}

function fileNameOf(url: string): string {
  try {
    const path = new URL(url).pathname;
    return decodeURIComponent(path.split('/').pop() || url);
  } catch {
    return url;
  }
}

/** Make a filename safe for chrome.downloads (no path separators or reserved
 *  characters) and ensure it ends in .pdf. Falls back to "document.pdf" when the
 *  URL has no usable filename. */
function safePdfName(name: string): string {
  // A name still containing "://" means fileNameOf fell back to the whole URL.
  let base = name.includes('://') ? '' : name;
  base = base.replace(/[\\/:*?"<>|]+/g, '_').trim();
  if (!base || /^_+$/.test(base)) base = 'document.pdf';
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

export function PdfViewer() {
  const fileUrl = useMemo(
    () => new URLSearchParams(location.search).get('file') ?? '',
    [],
  );
  const fileName = useMemo(() => fileNameOf(fileUrl), [fileUrl]);
  // ?note=<id> — jump to that note's page and flash its highlight.
  const [targetNoteId, setTargetNoteId] = useState<string | null>(
    () => new URLSearchParams(location.search).get('note'),
  );

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scale, setScale] = useState(1.3);
  const [notes, setNotes] = useState<Note[]>([]);
  const [pending, setPending] = useState<Draft | null>(null); // "Add note" button
  const [draft, setDraft] = useState<Draft | null>(null); // open composer
  const [insight, setInsight] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** Bytes supplied by the user via the file picker, when the URL can't be read. */
  const [localData, setLocalData] = useState<Uint8Array | null>(null);
  /** The file we can overwrite in place, once the user has pointed at it. */
  const fileHandleRef = useRef<FileSystemFileHandle | null>(null);
  const [saveTarget, setSaveTarget] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const [tool, setTool] = useState<AnnotationTool>('select');
  const [color, setColor] = useState('#DC2626');
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const filePickerRef = useRef<HTMLInputElement>(null);

  const isLocalFile = fileUrl.startsWith('file:');

  // Load the document — either from its URL, or from bytes the user picked.
  useEffect(() => {
    if (!fileUrl) {
      setError('No PDF specified.');
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        setError(null);
        const task = localData
          ? getDocument({ data: localData, ...PDFJS_ASSET_OPTIONS })
          : getDocument({ url: fileUrl, ...PDFJS_ASSET_OPTIONS });
        const loaded = await task.promise;
        if (cancelled) return;
        setDoc(loaded);
        document.title = `${fileName} — Jot`;
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fileUrl, fileName, localData]);

  /** Load a PDF the user picked from disk. Works with no permissions at all —
   *  the browser hands us the bytes directly, so it's the reliable way to open
   *  a local file when "Allow access to file URLs" is off. Notes still key off
   *  the original file:// URL, so anything saved earlier still lines up. */
  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      // A plain <input> gives us bytes but no way back to the file, so Save
      // has to ask where to put it.
      fileHandleRef.current = null;
      setSaveTarget(null);
      setDoc(null);
      setLocalData(new Uint8Array(buf));
    } catch (err) {
      console.error('[Jot] Could not read the chosen file:', err);
      setError('Could not read that file.');
    }
  }

  /** Open a PDF through the File System Access picker, which — unlike a plain
   *  file input — hands back a handle we can later save straight back to. */
  async function pickLocalFile() {
    if (!supportsFilePicker()) {
      filePickerRef.current?.click();
      return;
    }
    try {
      const handle = await pickPdfToOpen();
      if (!handle) return;
      const buf = await (await handle.getFile()).arrayBuffer();
      fileHandleRef.current = handle;
      setSaveTarget(handle.name);
      setDoc(null);
      setLocalData(new Uint8Array(buf));
    } catch (err) {
      if (isAbort(err)) return;
      console.error('[Jot] Could not read the chosen file:', err);
      setError('Could not read that file.');
    }
  }

  // Track this file's drawn annotations.
  useEffect(() => {
    getAnnotations(fileUrl).then(setAnnotations);
    return subscribeAnnotations(fileUrl, setAnnotations);
  }, [fileUrl]);

  // Delete / Backspace removes the selected shape; Escape drops the selection.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = e.target as HTMLElement | null;
      if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
      if (e.key === 'Escape') {
        setSelectedAnnotationId(null);
        setTool('select');
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedAnnotationId) {
        e.preventDefault();
        void deleteAnnotation(selectedAnnotationId);
        setSelectedAnnotationId(null);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedAnnotationId]);

  const annotationsByPage = useMemo(() => {
    const map = new Map<number, PdfAnnotation[]>();
    for (const a of annotations) {
      const list = map.get(a.page);
      if (list) list.push(a);
      else map.set(a.page, [a]);
    }
    return map;
  }, [annotations]);

  const onCreateAnnotation = useCallback(
    (a: Omit<PdfAnnotation, 'id' | 'fileUrl' | 'createdAt' | 'updatedAt'>) => {
      void addAnnotation({ ...a, fileUrl }).then((created) => {
        setSelectedAnnotationId(created.id);
        // One shape per click; drop back to the cursor so the page stays usable.
        setTool('select');
      });
    },
    [fileUrl],
  );

  const onMoveAnnotation = useCallback((id: string, x: number, y: number) => {
    void updateAnnotation(id, { x, y });
  }, []);

  const onEditAnnotationText = useCallback((id: string, text: string) => {
    void updateAnnotation(id, { text });
  }, []);

  // Track this file's notes (local storage; no network).
  useEffect(() => {
    const forThisFile = (all: Note[]) => all.filter((n) => n.source.url === fileUrl);
    getNotes().then((all) => setNotes(forThisFile(all)));
    return subscribeNotes((all) => setNotes(forThisFile(all)));
  }, [fileUrl]);

  useEffect(() => {
    if (draft) textareaRef.current?.focus();
  }, [draft]);

  // Jump to the note requested via ?note=<id> once the document and notes load.
  useEffect(() => {
    if (!targetNoteId || !doc) return;
    const note = notes.find((n) => n.id === targetNoteId);
    const page = note?.source.pdfPage;
    if (!page) return;

    let attempts = 0;
    const tryScroll = () => {
      const el = document.querySelector<HTMLElement>(`[data-page-number="${page}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      if (attempts++ < 20) window.setTimeout(tryScroll, 150);
    };
    tryScroll();

    // Keep the flash on long enough to be seen after the page renders.
    const clear = window.setTimeout(() => setTargetNoteId(null), 6000);
    return () => window.clearTimeout(clear);
  }, [targetNoteId, doc, notes]);

  useEffect(() => {
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, []);

  function flashToast(msg: string) {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 1800);
  }

  // Offer an "Add note" button when text is selected in the text layer.
  useEffect(() => {
    function onMouseUp(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.pdf-composer, .pdf-add-btn, .pdf-toolbar')) return;

      window.setTimeout(() => {
        const selection = window.getSelection();
        const text = selection?.toString().trim() ?? '';
        if (!selection || selection.rangeCount === 0 || text.length < 2) {
          setPending(null);
          return;
        }
        const range = selection.getRangeAt(0);
        const page = pageNumberOf(range.startContainer);
        if (page == null) {
          setPending(null);
          return;
        }
        const rect = range.getBoundingClientRect();
        setPending({ quote: text, page, x: rect.left, y: rect.bottom });
        setDraft(null);
      }, 0);
    }
    document.addEventListener('mouseup', onMouseUp);
    return () => document.removeEventListener('mouseup', onMouseUp);
  }, []);

  const openComposer = useCallback(() => {
    if (!pending) return;
    setDraft(pending);
    setInsight('');
    setPending(null);
  }, [pending]);

  async function saveDraft() {
    if (!draft) return;
    await addNote({
      quote: draft.quote,
      insight,
      source: { url: fileUrl, title: fileName, pdfPage: draft.page },
    });
    setDraft(null);
    setInsight('');
    window.getSelection()?.removeAllRanges();
    flashToast('✓ Note saved');
  }

  /**
   * The bytes to write out: what PDF.js already holds, rather than re-fetching
   * the URL (no second download, works for local file:// PDFs, and can't be
   * intercepted by our own PDF redirect), with any drawings burned in so
   * they're visible in every PDF reader, not just Jot.
   */
  async function currentBytes(source: PDFDocumentProxy): Promise<Uint8Array> {
    const original = await source.getData();
    return annotations.length ? await buildAnnotatedPdf(original, annotations) : original;
  }

  /** Hand the bytes to Chrome's downloader — the only route available when
   *  there's no file on disk to write back to. */
  async function downloadCopy(bytes: Uint8Array) {
    const objectUrl = URL.createObjectURL(
      new Blob([bytes as BlobPart], { type: 'application/pdf' }),
    );
    try {
      // `saveAs` is intentionally omitted so Chrome follows the user's own
      // "Ask where to save each file" preference, like the built-in viewer.
      await chrome.downloads.download({
        url: objectUrl,
        filename: safePdfName(fileName),
      });
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    }
  }

  /**
   * Save the PDF.
   *
   * "Save" overwrites the file we already have a handle for, falling back to
   * asking once where it lives. "Save as…" always asks. A PDF served from the
   * web has no file on disk behind it, so there both options do the same
   * thing: save a copy the way Chrome normally downloads one.
   */
  async function savePdf(mode: SaveMode) {
    if (!doc || saving) return;
    setSaving(true);
    try {
      const bytes = await currentBytes(doc);
      const extra = annotations.length
        ? ` with ${annotations.length} annotation${annotations.length === 1 ? '' : 's'}`
        : '';

      const route = chooseSaveRoute({
        mode,
        hasHandle: !!fileHandleRef.current,
        isLocalFile,
        canPick: supportsFilePicker(),
      });

      if (route === 'download') {
        await downloadCopy(bytes);
        flashToast(`✓ Saved to your downloads${extra}`);
        return;
      }

      let handle = route === 'reuse' ? fileHandleRef.current : null;
      if (!handle) {
        handle = await pickPdfToSave(safePdfName(fileName));
        if (!handle) {
          // No picker available after all — don't lose the user's work.
          await downloadCopy(bytes);
          flashToast(`✓ Saved to your downloads${extra}`);
          return;
        }
      }

      await writeToHandle(handle, bytes);
      fileHandleRef.current = handle;
      setSaveTarget(handle.name);
      flashToast(`✓ Saved to ${handle.name}${extra}`);
    } catch (err) {
      if (isAbort(err)) return; // the user closed the dialog
      console.error('[Jot] Saving the PDF failed:', err);
      flashToast('Save failed — see console for details.');
    } finally {
      setSaving(false);
    }
  }

  /**
   * Hand this PDF back to Chrome's built-in viewer. Goes through the background
   * worker, which arms a one-shot bypass first — otherwise our own PDF redirect
   * would catch the navigation and bounce straight back here.
   */
  const openInNativeViewer = useCallback(() => {
    void sendMessage({ type: 'OPEN_NATIVE_PDF', payload: { url: fileUrl } });
  }, [fileUrl]);

  const onHighlightClick = useCallback((note: Note) => {
    void sendMessage({
      type: 'FOCUS_NOTE',
      payload: { noteId: note.id, sourceKey: note.source.url || note.source.title },
    });
  }, []);

  const notesByPage = useMemo(() => {
    const map = new Map<number, Note[]>();
    for (const n of notes) {
      const p = n.source.pdfPage;
      if (!p) continue;
      const list = map.get(p);
      if (list) list.push(n);
      else map.set(p, [n]);
    }
    return map;
  }, [notes]);

  if (error) {
    return (
      <>
        <Toolbar
          fileName={fileName}
          fileUrl={fileUrl}
          scale={scale}
          setScale={setScale}
          noteCount={notes.length}
          onOpenNative={openInNativeViewer}
        />
        <div className="pdf-status">
          <p>
            <strong>Couldn’t open this PDF.</strong>
          </p>

          {isLocalFile ? (
            <>
              <p>
                Chrome blocks extensions from reading files on your computer unless you
                allow it. Either way works:
              </p>
              <p>
                <button className="pdf-cta" onClick={() => void pickLocalFile()}>
                  📂 Open this PDF from your computer
                </button>
              </p>
              <p className="pdf-status-sub">
                Nothing to enable — pick the file and Jot opens it right away. Your
                existing notes for this file still apply, and Save can write your
                notes and drawings straight back to it.
              </p>
              <p className="pdf-status-sub">
                To skip this step in future, turn on <em>“Allow access to file URLs”</em>{' '}
                on the Jot card in <code>chrome://extensions</code>, then reload this page.
              </p>
            </>
          ) : (
            <p>{error}</p>
          )}

          <input
            ref={filePickerRef}
            type="file"
            accept="application/pdf,.pdf"
            onChange={onPickFile}
            style={{ display: 'none' }}
          />

          <p className="pdf-status-sub">
            {/* Routed through the background worker, which disarms our PDF
                redirect for one navigation — a plain link would be caught by
                it and bounce straight back here. */}
            <button className="pdf-linkbtn" onClick={openInNativeViewer}>
              Open in Chrome’s built-in PDF viewer instead
            </button>{' '}
            (no highlighting)
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      <Toolbar
        fileName={fileName}
        fileUrl={fileUrl}
        scale={scale}
        setScale={setScale}
        noteCount={notes.length}
        onSave={(mode) => void savePdf(mode)}
        saving={saving}
        canSave={!!doc}
        saveTarget={saveTarget}
        isLocalFile={isLocalFile}
        onOpenNative={openInNativeViewer}
      />

      <div className="pdf-tools">
        {(
          [
            ['select', '🖱', 'Select / move'],
            ['text', 'T', 'Text box — click or drag, then double-click to type'],
            ['rect', '▭', 'Rectangle — drag to draw'],
            ['ellipse', '◯', 'Ellipse — drag to draw'],
            ['arrow', '↗', 'Arrow — drag from tail to head'],
            ['tick', '✓', 'Tick — click to drop one, or drag to size it'],
          ] as [AnnotationTool, string, string][]
        ).map(([t, glyph, title]) => (
          <button
            key={t}
            className={`pdf-tool${tool === t ? ' on' : ''}`}
            title={title}
            onClick={() => setTool(t)}
          >
            {glyph}
          </button>
        ))}

        <span className="pdf-tool-sep" />

        {['#DC2626', '#2B6FCF', '#16A34A', '#F59E0B', '#111827'].map((c) => (
          <button
            key={c}
            className={`pdf-swatch${color === c ? ' on' : ''}`}
            style={{ background: c }}
            title={`Use this colour`}
            onClick={() => setColor(c)}
          />
        ))}

        <span className="pdf-tool-sep" />

        <button
          className="pdf-tool wide"
          disabled={!selectedAnnotationId}
          title="Delete the selected shape (or press Delete)"
          onClick={() => {
            if (!selectedAnnotationId) return;
            void deleteAnnotation(selectedAnnotationId);
            setSelectedAnnotationId(null);
          }}
        >
          🗑 Delete
        </button>

        <span className="pdf-tool-hint">
          {tool === 'select'
            ? annotations.length
              ? `${annotations.length} drawing${annotations.length === 1 ? '' : 's'} · included when you save`
              : 'Pick a tool to draw on the PDF'
            : 'Drag on the page to draw · Esc to cancel'}
        </span>
      </div>

      {!doc ? (
        <div className="pdf-status">Loading PDF…</div>
      ) : (
        <div className="pdf-pages">
          {Array.from({ length: doc.numPages }, (_, i) => i + 1).map((n) => (
            <PdfPage
              key={n}
              doc={doc}
              pageNumber={n}
              scale={scale}
              notes={notesByPage.get(n) ?? []}
              flashNoteId={targetNoteId}
              onHighlightClick={onHighlightClick}
              annotations={annotationsByPage.get(n) ?? []}
              tool={tool}
              color={color}
              selectedAnnotationId={selectedAnnotationId}
              onSelectAnnotation={setSelectedAnnotationId}
              onCreateAnnotation={onCreateAnnotation}
              onMoveAnnotation={onMoveAnnotation}
              onEditAnnotationText={onEditAnnotationText}
            />
          ))}
        </div>
      )}

      {pending && (
        <button
          className="pdf-add-btn"
          style={{
            left: Math.min(pending.x, window.innerWidth - 140),
            top: Math.min(pending.y + 8, window.innerHeight - 48),
          }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={openComposer}
        >
          ✎ Add note
        </button>
      )}

      {draft && (
        <div
          className="pdf-composer"
          style={{
            left: Math.min(draft.x, window.innerWidth - 356),
            top: Math.min(draft.y + 8, window.innerHeight - 300),
          }}
        >
          <div className="pdf-composer-body">
            <div className="pdf-composer-label">Selected text · page {draft.page}</div>
            <blockquote>{draft.quote}</blockquote>
            <textarea
              ref={textareaRef}
              rows={4}
              value={insight}
              onChange={(e) => setInsight(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void saveDraft();
                if (e.key === 'Escape') setDraft(null);
              }}
              placeholder="Your insight… (⌘/Ctrl + Enter to save)"
            />
          </div>
          <div className="pdf-composer-actions">
            <button className="btn" onClick={() => setDraft(null)}>
              Cancel
            </button>
            <button className="btn primary" onClick={() => void saveDraft()}>
              Save note
            </button>
          </div>
        </div>
      )}

      {/* The corner badge normally comes from the content script, which can't
          run on extension pages — so the viewer provides its own. */}
      {notes.length > 0 && (
        <button
          className="pdf-note-flag"
          title={`${notes.length} note${notes.length === 1 ? '' : 's'} in this PDF — open Jot`}
          onClick={() =>
            void sendMessage({
              type: 'FOCUS_NOTE',
              payload: { noteId: '', sourceKey: fileUrl },
            })
          }
        >
          <span aria-hidden>📖</span>
          {notes.length} {notes.length === 1 ? 'note' : 'notes'}
        </button>
      )}

      {toast && <div className="pdf-toast">{toast}</div>}
    </>
  );
}

/**
 * The 💾 Save control: a button that drops down Save / Save as…
 *
 * Both items are always offered, even for a PDF served from the web where
 * there's no file on disk to write back to — the subtitles say what each one
 * will actually do rather than hiding an option the user went looking for.
 */
function SaveMenu({
  onSave,
  saving,
  disabled,
  saveTarget,
  isLocalFile,
}: {
  onSave?: (mode: SaveMode) => void;
  saving?: boolean;
  disabled?: boolean;
  saveTarget?: string | null;
  isLocalFile?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function choose(mode: SaveMode) {
    setOpen(false);
    onSave?.(mode);
  }

  return (
    <div className="pdf-save" ref={ref}>
      <button
        className="pdf-btn"
        onClick={() => setOpen((o) => !o)}
        disabled={disabled || saving}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Save this PDF, with your drawings included"
      >
        {saving ? '💾 Saving…' : '💾 Save'}{' '}
        <span className="pdf-save-caret" aria-hidden>
          ▾
        </span>
      </button>

      {open && (
        <div className="pdf-save-menu" role="menu">
          <button className="pdf-save-item" role="menuitem" onClick={() => choose('save')}>
            <span>Save</span>
            <span className="pdf-save-sub">
              {saveTarget
                ? `Overwrite ${saveTarget}`
                : isLocalFile
                  ? 'Write back to the file on your computer'
                  : 'Save a copy to your downloads'}
            </span>
          </button>
          <button
            className="pdf-save-item"
            role="menuitem"
            onClick={() => choose('saveAs')}
          >
            <span>Save as…</span>
            <span className="pdf-save-sub">
              {isLocalFile
                ? 'Choose a different name or folder'
                : 'Not a local file — saves the same as Save'}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function Toolbar({
  fileName,
  fileUrl,
  scale,
  setScale,
  noteCount,
  onSave,
  saving,
  canSave,
  saveTarget,
  isLocalFile,
  onOpenNative,
}: {
  fileName: string;
  fileUrl: string;
  scale: number;
  setScale: (s: number) => void;
  noteCount: number;
  onSave?: (mode: SaveMode) => void;
  saving?: boolean;
  canSave?: boolean;
  saveTarget?: string | null;
  isLocalFile?: boolean;
  onOpenNative?: () => void;
}) {
  return (
    <div className="pdf-toolbar">
      <span aria-hidden>📖</span>
      <span className="pdf-title" title={fileUrl}>
        {fileName}
      </span>
      <span className="pdf-hint">
        {noteCount} note{noteCount === 1 ? '' : 's'}
      </span>
      <span className="spacer" />
      <span className="pdf-hint">Select text to add a note</span>
      <button
        className="pdf-btn"
        onClick={() => setScale(Math.max(MIN_SCALE, Math.round((scale - 0.2) * 10) / 10))}
        title="Zoom out"
      >
        −
      </button>
      <span className="pdf-hint">{Math.round(scale * 100)}%</span>
      <button
        className="pdf-btn"
        onClick={() => setScale(Math.min(MAX_SCALE, Math.round((scale + 0.2) * 10) / 10))}
        title="Zoom in"
      >
        +
      </button>
      <SaveMenu
        onSave={onSave}
        saving={saving}
        disabled={!canSave}
        saveTarget={saveTarget}
        isLocalFile={isLocalFile}
      />
      <button
        className="pdf-btn"
        onClick={onOpenNative}
        title="Reopen this PDF in Chrome's built-in viewer (no notes or drawing)"
      >
        ⧉ Chrome viewer
      </button>
      <button
        className="pdf-btn"
        onClick={() => void sendMessage({ type: 'OPEN_SIDE_PANEL' })}
        title="Open the Jot side panel"
      >
        Notes
      </button>
    </div>
  );
}
