import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { searchKeymap } from "@codemirror/search";
import {
  EditorState,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import * as React from "react";
import type { Files, LearnerPath } from "@/tutorial/protocol";

/** The site's palette: ink, muted text and the accent, as CSS variables, so the editor follows the theme. */
const theme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--foreground)",
    backgroundColor: "var(--card)",
    fontSize: "13px",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.7",
    overflow: "auto",
  },
  ".cm-content": { caretColor: "var(--foreground)", padding: "12px 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    {
      backgroundColor: "color-mix(in oklch, var(--gopher) 28%, transparent)",
    },
  ".cm-gutters": {
    backgroundColor: "var(--card)",
    color: "var(--muted-foreground)",
    border: "none",
    paddingLeft: "6px",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in oklch, var(--foreground) 5%, transparent)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--foreground)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in oklch, var(--gopher) 22%, transparent)",
    outline: "none",
  },
  ".cm-error-line": {
    backgroundColor: "color-mix(in oklch, var(--worse) 16%, transparent)",
    boxShadow: "inset 2px 0 0 var(--worse)",
  },
  ".cm-tooltip": {
    border: "1px solid var(--border)",
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--accent)",
    color: "var(--accent-foreground)",
  },
  ".cm-panels": {
    backgroundColor: "var(--card)",
    color: "var(--foreground)",
    borderColor: "var(--border)",
  },
});

const highlight = HighlightStyle.define([
  {
    tag: [tags.comment, tags.docComment],
    color: "var(--muted-foreground)",
    fontStyle: "italic",
  },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.modifier,
      tags.operatorKeyword,
      tags.moduleKeyword,
      tags.number,
      tags.bool,
      tags.null,
      tags.atom,
    ],
    color: "var(--gopher-ink)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    color: "var(--muted-foreground)",
  },
]);

const setErrorLine = StateEffect.define<number | null>();
const errorLine = StateField.define({
  create: () => Decoration.none,
  update(decorations, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setErrorLine)) continue;
      const line = effect.value;
      if (line === null || line > transaction.state.doc.lines)
        return Decoration.none;
      const from = transaction.state.doc.line(line).from;
      return Decoration.set([
        Decoration.line({ class: "cm-error-line" }).range(from),
      ]);
    }
    return transaction.docChanged ? Decoration.none : decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export interface EditorError {
  readonly file?: LearnerPath;
  readonly line?: number;
}

interface Props {
  readonly files: Files;
  readonly active: LearnerPath;
  readonly onChange: (path: LearnerPath, text: string) => void;
  /** Run the app, from Ctrl/Cmd+Enter. */
  readonly onRun: () => void;
  readonly error?: EditorError;
}

/** One CodeMirror view for all files. Each file keeps its own undo history. */
export function Editor({ files, active, onChange, onRun, error }: Props) {
  const host = React.useRef<HTMLDivElement>(null);
  const view = React.useRef<EditorView | undefined>(undefined);
  const shown = React.useRef(active);
  const states = React.useRef(new Map<LearnerPath, EditorState>());
  const latest = React.useRef({ onChange, onRun });
  latest.current = { onChange, onRun };
  const [ready, setReady] = React.useState(false);

  const extensions = React.useMemo<Extension[]>(
    () => [
      lineNumbers(),
      highlightActiveLine(),
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      javascript({ typescript: true }),
      syntaxHighlighting(highlight),
      theme,
      errorLine,
      EditorState.tabSize.of(2),
      keymap.of([
        {
          key: "Mod-Enter",
          run: () => {
            latest.current.onRun();
            return true;
          },
        },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged)
          latest.current.onChange(shown.current, update.state.doc.toString());
      }),
      EditorView.contentAttributes.of({
        "aria-label": "Code editor",
        spellcheck: "false",
      }),
    ],
    [],
  );

  React.useEffect(() => {
    const created = new EditorView({
      parent: host.current!,
      state: EditorState.create({ doc: files[active] ?? "", extensions }),
    });
    view.current = created;
    shown.current = active;
    setReady(true);
    return () => {
      created.destroy();
      view.current = undefined;
    };
    // The view is made once; the effect below follows `files` and `active`.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    const current = view.current;
    if (!current) return;
    const text = files[active] ?? "";
    if (shown.current !== active) {
      states.current.set(shown.current, current.state);
      shown.current = active;
      const cached = states.current.get(active);
      current.setState(
        cached && cached.doc.toString() === text
          ? cached
          : EditorState.create({ doc: text, extensions }),
      );
    } else if (current.state.doc.toString() !== text) {
      // The files changed outside the editor: Reset or Show solution.
      current.dispatch({
        changes: { from: 0, to: current.state.doc.length, insert: text },
      });
    }
  }, [files, active, extensions]);

  React.useEffect(() => {
    const line =
      error?.file === active && error.line !== undefined ? error.line : null;
    view.current?.dispatch({ effects: setErrorLine.of(line) });
  }, [error, active, ready]);

  return (
    <div className="tutorial-editor" ref={host}>
      {ready ? null : (
        <pre className="font-mono text-[13px] leading-[1.7]">
          <code>{files[active]}</code>
        </pre>
      )}
    </div>
  );
}
