import React, { useEffect, useRef } from "react";
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { oneDark } from "@codemirror/theme-one-dark";
import { yaml } from "@codemirror/lang-yaml";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import { getTheme } from "../../shell/theme";

function languageForPath(path: string) {
  const lower = path.toLowerCase();
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return yaml();
  if (lower.endsWith(".md")) return markdown();
  if (lower.endsWith(".json") || lower.endsWith(".sc")) return json();
  if (lower.endsWith(".py")) return python();
  if (lower.endsWith(".js") || lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".jsx")) {
    return javascript({
      typescript: lower.endsWith(".ts") || lower.endsWith(".tsx"),
      jsx: lower.endsWith("x"),
    });
  }
  return [];
}

export interface LineRange {
  start: number; // 1-indexed inclusive
  end: number;   // 1-indexed inclusive
}

const setHighlightRange = StateEffect.define<LineRange | null>();

const themeCompartment = new Compartment();

const highlightedLineDeco = Decoration.line({ class: "cm-item-highlight-line" });

function buildLineHighlightDecos(doc: EditorState["doc"], range: LineRange | null): DecorationSet {
  if (!range || range.start < 1) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  const start = Math.min(Math.max(1, range.start), doc.lines);
  const end = Math.min(Math.max(start, range.end), doc.lines);
  for (let ln = start; ln <= end; ln++) {
    const line = doc.line(ln);
    builder.add(line.from, line.from, highlightedLineDeco);
  }
  return builder.finish();
}

const highlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const eff of tr.effects) {
      if (eff.is(setHighlightRange)) {
        next = buildLineHighlightDecos(tr.state.doc, eff.value);
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

interface CodeEditorProps {
  filePath: string;
  docKey: string;
  initialContent: string;
  highlightRange?: LineRange | null;
  onChange: (value: string) => void;
  onSave: () => void;
}

export const CodeEditor: React.FC<CodeEditorProps> = ({
  filePath,
  docKey,
  initialContent,
  highlightRange,
  onChange,
  onSave,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    viewRef.current?.destroy();
    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        highlightField,
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
        ]),
        themeCompartment.of(getTheme() === "dark" ? oneDark : []),
        languageForPath(filePath),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    if (highlightRange && highlightRange.start >= 1 && highlightRange.start <= view.state.doc.lines) {
      const targetLine = view.state.doc.line(highlightRange.start);
      view.dispatch({
        effects: setHighlightRange.of(highlightRange),
        selection: { anchor: targetLine.from },
        scrollIntoView: false,
      });
      requestAnimationFrame(() => {
        if (viewRef.current === view) {
          view.dispatch({
            effects: EditorView.scrollIntoView(targetLine.from, { y: "start", yMargin: 28 }),
          });
        }
      });
    }

    return () => {
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, filePath]);

  // Follow the app light/dark theme
  useEffect(() => {
    const onThemeChange = () => {
      viewRef.current?.dispatch({
        effects: themeCompartment.reconfigure(getTheme() === "dark" ? oneDark : []),
      });
    };
    window.addEventListener("workshop-theme-change", onThemeChange);
    return () => window.removeEventListener("workshop-theme-change", onThemeChange);
  }, []);

  // Update highlight / scroll when switching between sub-items in the same YAML file
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setHighlightRange.of(highlightRange ?? null),
    });
    if (highlightRange && highlightRange.start >= 1 && highlightRange.start <= view.state.doc.lines) {
      const targetLine = view.state.doc.line(highlightRange.start);
      view.dispatch({
        selection: { anchor: targetLine.from },
        effects: EditorView.scrollIntoView(targetLine.from, { y: "start", yMargin: 28 }),
      });
    }
  }, [highlightRange?.start, highlightRange?.end]);

  return <div ref={hostRef} className="cm-container" />;
};
