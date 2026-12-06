import Editor, { loader, type Monaco, type OnMount, useMonaco } from '@monaco-editor/react';
import { Loader2 } from 'lucide-react';
import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useClipboardBackend } from '@/application/state/useClipboardBackend';
import {
  buildMonacoPasteEdits,
  pasteForMonacoEditorCommand,
  readClipboardTextWithFallbacks,
} from '@/infrastructure/monaco/monacoClipboardPaste';
import { registerSqlMonacoCompletionProvider, type SqlCompletionSource } from '@/infrastructure/monaco/sqlMonacoCompletion';
import { useNetcattyMonacoTheme } from '@/infrastructure/monaco/useNetcattyMonacoTheme';
import { registerNctMonacoCompletionProvider } from '@/infrastructure/scripts/nctMonacoCompletion.ts';

const viteEnv = import.meta.env ?? { BASE_URL: '/' };
const monacoBasePath = viteEnv.DEV
  ? './node_modules/monaco-editor/min/vs'
  : `${viteEnv.BASE_URL}monaco/vs`;
loader.config({ paths: { vs: monacoBasePath } });

export interface ScriptCodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  language: 'javascript' | 'python' | 'shell' | 'sql';
  /** Fill parent flex container (modal). Parent must have explicit height. */
  fill?: boolean;
  /** Fixed pixel height (sidebar). Ignored when fill is true. */
  height?: number;
  minimap?: boolean;
  /** Re-layout when container becomes visible (e.g. dialog open). */
  active?: boolean;
  /** Move keyboard focus into the editor after it mounts. */
  autoFocus?: boolean;
  /** Accessible name announced by screen readers. */
  ariaLabel?: string;
  /** Hint shown while the editor is empty. */
  placeholder?: string;
  /** Monaco model URI. Give each tab its own path so switching tabs keeps the
   * model, undo history and scroll position instead of replacing the text. */
  modelPath?: string;
  /** Let Tab move to the next control instead of inserting indentation. */
  tabFocusMode?: boolean;
  /** Run the surrounding form's submit action for Cmd/Ctrl+Enter. */
  onSubmitShortcut?: () => void;
  /** Schema-aware suggestions for the `sql` language (tables, columns, keywords). */
  sqlCompletion?: SqlCompletionSource;
}

export interface ScriptCodeEditorHandle {
  focus: () => void;
  /** Return the selected text, or an empty string when nothing is selected. */
  getSelectionText: () => string;
  /** Full document text, used to resolve the statement around the caret. */
  getValue: () => string;
  /** 1-based line the caret sits on; 1 when the editor is not ready. */
  getCursorLine: () => number;
  /** Text of the caret line, used as a fallback when splitting finds nothing. */
  getCursorLineText: () => string;
  /**
   * Highlight a 1-based, inclusive line range (the statement being executed).
   * Pass null to clear the highlight. `variant` picks the running or failed style.
   */
  highlightLines: (fromLine: number | null, toLine?: number, variant?: 'running' | 'failed') => void;
}

export interface ScriptEditorActionConfig {
  id: string;
  label: string;
  keybinding: number;
  run: () => void;
}

type ScriptEditorActionHost = Pick<Parameters<OnMount>[0], 'addAction' | 'onDidDispose'>;

/**
 * Register disposable Monaco editor actions for ScriptCodeEditor instead of
 * `editor.addCommand` (which leaks keybindings in Monaco's global registry).
 * `addAction` auto-scopes to `editorId == editor.getId()`, and omitting
 * `contextMenuGroupId` keeps the context menu clean.
 */
export function bindScriptEditorActions(
  editor: ScriptEditorActionHost,
  actions: readonly ScriptEditorActionConfig[],
  onCleanup?: () => void,
): { dispose: () => void } {
  const disposables: Array<{ dispose: () => void }> = [];
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const handle of disposables.splice(0)) {
      try {
        handle.dispose();
      } catch {
        // Best-effort cleanup during editor teardown.
      }
    }
    onCleanup?.();
  };

  try {
    for (const { id, label, keybinding, run } of actions) {
      disposables.push(editor.addAction({
        id,
        label,
        keybindings: [keybinding],
        run: () => {
          run();
        },
      }));
    }
    disposables.push(editor.onDidDispose(dispose));
  } catch (error) {
    dispose();
    throw error;
  }

  return { dispose };
}

export const ScriptCodeEditor = React.forwardRef<ScriptCodeEditorHandle, ScriptCodeEditorProps>(({
  value,
  onChange,
  language,
  fill = false,
  height = 240,
  minimap = false,
  active = true,
  autoFocus = false,
  ariaLabel,
  placeholder,
  modelPath,
  tabFocusMode = false,
  onSubmitShortcut,
  sqlCompletion,
}, forwardedRef) => {
  const monaco = useMonaco();
  const themeName = useNetcattyMonacoTheme(monaco ?? undefined);
  const { readClipboardText: readClipboardTextFromBridge } = useClipboardBackend();
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const actionBindingRef = useRef<{ dispose: () => void } | null>(null);
  const completionDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const layoutDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const decorationIdsRef = useRef<string[]>([]);
  /** X offset where Monaco renders text (gutter width + padding). */
  const [contentLeft, setContentLeft] = useState<number | null>(null);
  const onSubmitShortcutRef = useRef(onSubmitShortcut);
  onSubmitShortcutRef.current = onSubmitShortcut;
  const sqlCompletionRef = useRef(sqlCompletion);
  sqlCompletionRef.current = sqlCompletion;
  const handlePasteRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const readClipboardTextRef = useRef<() => Promise<string | null>>(() => Promise.resolve(null));
  // `@monaco-editor/react` re-subscribes its change listener when this prop
  // changes identity; parent re-renders on every keystroke, so keep it stable.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const handleEditorChange = useCallback((next: string | undefined) => {
    onChangeRef.current(next ?? '');
  }, []);

  useImperativeHandle(forwardedRef, () => ({
    focus: () => editorRef.current?.focus(),
    getSelectionText: () => {
      const editor = editorRef.current;
      const selection = editor?.getSelection();
      const model = editor?.getModel();
      if (!editor || !selection || !model || selection.isEmpty()) return '';
      return model.getValueInRange(selection);
    },
    getValue: () => editorRef.current?.getModel()?.getValue() ?? '',
    getCursorLine: () => {
      const position = editorRef.current?.getPosition();
      return position?.lineNumber ?? 1;
    },
    getCursorLineText: () => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      const line = editor?.getPosition()?.lineNumber;
      if (!model || !line) return '';
      return model.getLineContent(line);
    },
    highlightLines: (fromLine: number | null, toLine?: number, variant: 'running' | 'failed' = 'running') => {
      const editor = editorRef.current;
      if (!editor) return;
      if (fromLine === null) {
        decorationIdsRef.current = editor.deltaDecorations(decorationIdsRef.current, []);
        return;
      }
      const failed = variant === 'failed';
      const last = Math.max(fromLine, toLine ?? fromLine);
      decorationIdsRef.current = editor.deltaDecorations(decorationIdsRef.current, [
        {
          range: { startLineNumber: fromLine, startColumn: 1, endLineNumber: last, endColumn: 1 },
          options: {
            isWholeLine: true,
            className: failed ? 'sql-failed-line' : 'sql-running-line',
            linesDecorationsClassName: failed ? 'sql-failed-line-gutter' : 'sql-running-line-gutter',
          },
        },
      ]);
      const visible = editor.getVisibleRanges();
      const inView = visible.some((range) => fromLine <= range.endLineNumber && last >= range.startLineNumber);
      if (!inView) editor.revealLineInCenter(fromLine);
    },
  }), []);

  useEffect(() => () => {
    actionBindingRef.current?.dispose();
    actionBindingRef.current = null;
    completionDisposableRef.current?.dispose();
    completionDisposableRef.current = null;
    layoutDisposableRef.current?.dispose();
    layoutDisposableRef.current = null;
    editorRef.current = null;
  }, []);

  useEffect(() => {
    if (!active || !editorRef.current) return;
    const frame = requestAnimationFrame(() => {
      editorRef.current?.layout();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, fill, height]);

  const readClipboardText = useCallback(async (): Promise<string | null> => (
    readClipboardTextWithFallbacks({
      readNavigator: navigator.clipboard?.readText
        ? () => navigator.clipboard.readText()
        : undefined,
      readBridge: readClipboardTextFromBridge,
    })
  ), [readClipboardTextFromBridge]);

  useEffect(() => {
    readClipboardTextRef.current = readClipboardText;
  }, [readClipboardText]);

  const handlePaste = useCallback(async () => {
    const editor = editorRef.current;
    if (!editor) return;

    const text = await readClipboardText();

    if (text === null) {
      // Clipboard read unavailable; fall back to Monaco's native paste.
      editor.trigger('keyboard', 'editor.action.clipboardPasteAction', null);
      return;
    }
    if (!text) return;

    const selections = editor.getSelections();
    if (!selections || selections.length === 0) return;

    editor.executeEdits('netcatty-paste', buildMonacoPasteEdits(text, selections));
    editor.focus();
  }, [readClipboardText]);

  useEffect(() => {
    handlePasteRef.current = handlePaste;
  }, [handlePaste]);

  const handleMount: OnMount = useCallback((editor, monacoInstance) => {
    actionBindingRef.current?.dispose();
    actionBindingRef.current = null;
    editorRef.current = editor;
    completionDisposableRef.current?.dispose();
    completionDisposableRef.current = language === 'javascript'
      ? registerNctMonacoCompletionProvider(monacoInstance)
      : language === 'sql'
        ? registerSqlMonacoCompletionProvider(monacoInstance, () => sqlCompletionRef.current?.() ?? [])
        : null;

    // Always registered: the callback is read through a ref, so changing the
    // parent's handler does not need a new onMount (and a new editor action).
    const actions: ScriptEditorActionConfig[] = [{
      id: 'netcatty.scriptEditor.submit',
      label: 'Submit Script',
      keybinding: monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.Enter,
      run: () => {
        onSubmitShortcutRef.current?.();
      },
    }];
    // Fallback paste path for Electron where Monaco clipboardPasteAction can fail.
    // When focus is in the find/replace widget, paste into that input instead of the body.
    actions.push({
      id: 'netcatty.scriptEditor.paste',
      label: 'Paste',
      keybinding: monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyV,
      run: () => {
        void pasteForMonacoEditorCommand({
          activeElement: document.activeElement,
          readClipboardText: () => readClipboardTextRef.current(),
          pasteIntoEditor: () => handlePasteRef.current(),
        });
      },
    });

    let binding: { dispose: () => void } | null = null;
    binding = bindScriptEditorActions(editor, actions, () => {
      if (actionBindingRef.current === binding) {
        actionBindingRef.current = null;
      }
      if (editorRef.current === editor) {
        editorRef.current = null;
      }
    });
    actionBindingRef.current = binding;

    // Track the content origin so the placeholder sits exactly where text starts,
    // whatever the line-number gutter width turns out to be.
    const syncContentLeft = () => setContentLeft(editor.getLayoutInfo().contentLeft);
    syncContentLeft();
    layoutDisposableRef.current?.dispose();
    layoutDisposableRef.current = editor.onDidLayoutChange(syncContentLeft);
    requestAnimationFrame(() => {
      editor.layout();
      syncContentLeft();
    });
    if (autoFocus) editor.focus();
  }, [autoFocus, language]);

  const editorHeight = fill ? '100%' : `${height}px`;

  // Stable identity: @monaco-editor/react re-applies `options` whenever the
  // object changes, so an inline literal made every keystroke call
  // updateOptions() on the editor.
  const editorOptions = useMemo(() => ({
    // Prefer native context menu in Electron so right-click Paste uses OS clipboard path.
    contextmenu: false,
    minimap: { enabled: minimap },
    fontSize: 13,
    lineNumbers: 'on' as const,
    wordWrap: 'on' as const,
    scrollBeyondLastLine: false,
    automaticLayout: true,
    tabSize: 2,
    insertSpaces: true,
    folding: true,
    renderLineHighlight: 'line' as const,
    padding: { top: 8, bottom: 8 },
    bracketPairColorization: { enabled: true },
    ariaLabel,
    tabFocusMode,
  }), [ariaLabel, minimap, tabFocusMode]);

  return (
    <div className={fill ? 'h-full min-h-0 relative' : 'relative'} style={fill ? undefined : { height }}>
      <Editor
        height={editorHeight}
        language={language}
        value={value}
        path={modelPath}
        onChange={handleEditorChange}
        onMount={handleMount}
        theme={themeName}
        loading={(
          <div className="absolute inset-0 flex items-center justify-center bg-background">
            <Loader2 size={24} className="animate-spin text-muted-foreground" />
          </div>
        )}
        options={editorOptions}
      />
      {placeholder && !value ? (
        <span
          aria-hidden
          className="pointer-events-none absolute z-10 font-mono text-[13px] leading-[19px] text-muted-foreground"
          style={{ left: contentLeft ?? 52, top: 8 }}
        >
          {placeholder}
        </span>
      ) : null}
    </div>
  );
});

ScriptCodeEditor.displayName = 'ScriptCodeEditor';
