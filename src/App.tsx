import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Button, Dialog, Panel, TextField } from '@sheol/ui';
import { flushWorkspace, useQuiltStore } from './state/useQuiltStore';
import { GenerationRunner, type PanelCheckpoint } from './generation/GenerationRunner';
import {
  isPrintStyle,
  localStyleDeck,
  printStyles,
  type LocalStyle,
  type PrintStyle,
} from './domain/printStyle';
import { randomRecipe } from './generation/randomRecipe';
import { TextQuiltSurface } from './rendering/text/TextQuiltSurface';
import { documentToSvg, documentToText } from './rendering/svg/exportSvg';
import { documentToPng } from './export/png';
import { quiltDocumentToPrompt } from './export/quiltPrompt';
import { ensureTextFilename, extractTextArtifact } from './export/textArtifact';

import {
  drawingModels,
  estimate,
  isMultiPanel,
  panelSize,
  type DrawingMode,
  type PanelCount,
} from './domain/drawing';

function download(filename: string, content: string | Blob, mime?: string): void {
  const url = URL.createObjectURL(
    typeof content === 'string' ? new Blob([content], { type: mime }) : content,
  );
  const anchor = window.document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function App() {
  const state = useQuiltStore();
  const active = state.document;
  const runner = useRef<GenerationRunner>(null);
  const actionSequence = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const llmInput = useRef<HTMLTextAreaElement>(null);
  const [prompts, setPrompts] = useState(['', '', '', '']);
  const [count, setCount] = useState<PanelCount>(1);
  const [combine, setCombine] = useState(false);
  const unified = count > 1 && combine;
  const [pendingPanels, setPendingPanels] = useState<PanelCheckpoint>();
  const reusable = pendingPanels?.document ?? active;
  const panelModel = reusable?.generationManifest?.model;
  const currentPrompts = panelModel?.prompts;
  const canReuse =
    Array.isArray(currentPrompts) &&
    isMultiPanel(currentPrompts.length) &&
    currentPrompts.every((p) => typeof p === 'string' && p.trim() && p.length <= 240) &&
    !panelModel?.unified &&
    reusable?.text.width === panelSize(1).width &&
    reusable.text.height === panelSize(1).height;
  const [reference, setReference] = useState('');
  const [mode, setMode] = useState<DrawingMode>('motifs');
  const subjects = prompts.slice(0, count).map((p) => p.trim());
  const ready = subjects.every(Boolean);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState('');
  const [openai, setOpenai] = useState(false);
  const [style, setStyle] = useState<PrintStyle>();
  const [localStyle, setLocalStyle] = useState<LocalStyle>();
  const deck = useRef<PrintStyle[]>([]);
  const layered = openai && mode !== 'direct';
  const calls = count * (layered ? 2 : 1) + Number(unified);
  const selected = drawingModels.find((m) => m.id === model);
  useEffect(() => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;
    const controller = new AbortController();
    fetch('/api/loom', { signal: controller.signal })
      .then((response) => response.json())
      .then((data) => {
        if (
          Array.isArray(data.models) &&
          data.models.length &&
          data.models.every((m: unknown) => typeof m === 'string')
        ) {
          const available = drawingModels.map((m) => m.id).filter((id) => data.models.includes(id));
          setModels(available);
          setModel(available[0] ?? '');
        }
      })
      .catch(() => {
        /* Static builds work offline. */
      });
    return () => controller.abort();
  }, []);
  const [busy, setBusy] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [showLlmSaver, setShowLlmSaver] = useState(false);
  const [llmOutput, setLlmOutput] = useState('');
  const [llmFilename, setLlmFilename] = useState('quilt-continuation.txt');
  const [llmError, setLlmError] = useState('');
  useEffect(() => {
    if (showLlmSaver) llmInput.current?.focus();
  }, [showLlmSaver]);
  const collection = useMemo(
    () =>
      [...state.saved, ...state.favorites]
        .flatMap((value) => {
          try {
            const { id, metadata } = JSON.parse(value);
            return typeof id === 'string' && typeof metadata?.title === 'string'
              ? [{ id, title: metadata.title, value }]
              : [];
          } catch {
            return [];
          }
        })
        .filter((entry, index, entries) => entries.findIndex((other) => other.id === entry.id) === index),
    [state.saved, state.favorites],
  );

  const source = collection.find((entry) => entry.id === reference);

  useEffect(() => {
    const instance = new GenerationRunner(
      () => new Worker(new URL('./generation/generation.worker.ts', import.meta.url), { type: 'module' }),
      (result) => {
        useQuiltStore.getState().acceptDocument(result.document, result.serialized);
        setPendingPanels(undefined);
        setBusy(false);
        setError('');
        const recovered = result.document.generationManifest?.model?.recoveredPanels;
        setFeedback(
          Array.isArray(recovered) && recovered.length && recovered.every(Number.isInteger)
            ? 'Layout recovered locally · ' +
                (recovered.length === 1 ? 'panel ' : 'panels ') +
                recovered.join(', ')
            : '',
        );
      },
      (message) => {
        setBusy(false);
        setError(message);
        setFeedback('');
      },
    );
    runner.current = instance;
    window.addEventListener('pagehide', flushWorkspace);
    if (!useQuiltStore.getState().document) {
      setBusy(true);
      setFeedback('Generating…');
      instance.generate(randomRecipe());
    }
    return () => {
      instance.cancel();
      runner.current = null;
      window.removeEventListener('pagehide', flushWorkspace);
    };
  }, []);

  function generate(reuse = false) {
    if (openai && (busy || (reuse ? !canReuse : !ready))) return;
    actionSequence.current++;
    setError('');
    setBusy(true);
    setFeedback(
      reuse
        ? 'Unifying scene…'
        : openai
          ? count === 1
            ? 'Drawing…'
            : `Drawing ${count} panels…`
          : 'Generating…',
    );
    const recipe = randomRecipe();
    if (!openai && !localStyle && !deck.current.length)
      deck.current = localStyleDeck(recipe.seed, active?.generationManifest?.localStyle);
    const retryStyle =
      reuse && pendingPanels && isPrintStyle(panelModel?.style) ? panelModel.style : undefined;
    runner.current?.generate(
      openai
        ? {
            openai: true,
            model,
            mode,
            style: layered || unified || reuse ? (style ?? retryStyle) : undefined,
            prompts: reuse && canReuse ? currentPrompts : subjects,
            unified: reuse || unified,
            currentPanels: reuse ? reusable?.text.lines : undefined,
            seed: recipe.seed,
            wordless: !!recipe.controls?.wordlessMode,
          }
        : { recipe, reference: source?.value, style: localStyle ?? deck.current.shift()! },
      setFeedback,
      setPendingPanels,
    );
  }
  function cancel() {
    actionSequence.current++;
    runner.current?.cancel();
    setBusy(false);
    setFeedback('Cancelled.');
  }
  function restore(serialized: string) {
    actionSequence.current++;
    setBusy(true);
    setError('');
    setFeedback('Opening…');
    runner.current?.generate({ serialized });
  }
  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) {
      setError('Maximum file size is 20 MB.');
      event.target.value = '';
      return;
    }
    // Import is an explicit interruption, so pending generation cannot overwrite it.
    runner.current?.cancel();
    setBusy(false);
    setFeedback('');
    const sequence = ++actionSequence.current;
    try {
      const serialized = await file.text();
      if (sequence === actionSequence.current) restore(serialized);
    } catch {
      if (sequence === actionSequence.current) setError('Could not read file.');
    }
    event.target.value = '';
  }
  async function exportFile(kind: 'text' | 'prompt' | 'json' | 'svg' | 'png') {
    if (!active) return;
    try {
      if (kind === 'png') {
        setExportingPng(true);
        download(`${active.id}.png`, await documentToPng(active, state.inverted));
      }
      if (kind === 'text') download(`${active.id}.txt`, documentToText(active), 'text/plain;charset=utf-8');
      if (kind === 'prompt')
        download(`${active.id}.prompt.txt`, quiltDocumentToPrompt(active), 'text/plain;charset=utf-8');
      if (kind === 'json') download(`${active.id}.json`, state.serialized, 'application/json');
      if (kind === 'svg')
        download(`${active.id}.svg`, documentToSvg(active, state.inverted), 'image/svg+xml');
      setError('');
      setFeedback('Downloaded.');
    } catch {
      setFeedback('');
      setError('Export failed.');
    } finally {
      if (kind === 'png') setExportingPng(false);
    }
  }
  async function copyText() {
    if (!active) return;
    try {
      await navigator.clipboard.writeText(documentToText(active));
      setError('');
      setFeedback('Copied.');
    } catch {
      setError('Clipboard unavailable. Use TXT.');
    }
  }
  function saveLlmOutput() {
    const artifact = extractTextArtifact(llmOutput);
    if (!artifact.trim()) {
      setLlmError('Paste a response before saving.');
      return;
    }
    download(ensureTextFilename(llmFilename, 'quilt-continuation.txt'), artifact, 'text/plain;charset=utf-8');
    setShowLlmSaver(false);
    setFeedback('Downloaded.');
  }

  return (
    <main className="workspace">
      <section className="artboard" aria-label="Quilt artwork" aria-busy={busy}>
        {active && <TextQuiltSurface document={active} inverted={state.inverted} />}
      </section>
      <aside className="actions" aria-label="Quilt actions">
        <header>
          <h1>Loom</h1>
          {active && (
            <span>
              {active.generationManifest?.localStyle && active.generationManifest.localStyle + ' · '}
              {active.text.width} × {active.text.height}
            </span>
          )}
        </header>
        <form
          className="generator"
          onSubmit={(event) => {
            event.preventDefault();
            generate();
          }}
        >
          {model && (
            <fieldset className="source" disabled={busy}>
              <legend className="sh-sr-only">Generator</legend>
              <label>
                <input type="radio" name="source" checked={!openai} onChange={() => setOpenai(false)} />
                Local
              </label>
              <label>
                <input type="radio" name="source" checked={openai} onChange={() => setOpenai(true)} />
                OpenAI · paid
              </label>
            </fieldset>
          )}
          {!openai && collection.length > 0 && (
            <div className="sh-field">
              <label className="sh-label" htmlFor="reference">
                Reference
              </label>
              <select
                className="sh-select"
                id="reference"
                disabled={busy}
                value={source?.id ?? ''}
                onChange={(e) => setReference(e.target.value)}
              >
                <option value="">None</option>
                {collection.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.id.slice(-5)} · {entry.title.slice(0, 60)}
                  </option>
                ))}
              </select>
            </div>
          )}
          {!openai && (
            <div className="sh-field">
              <label className="sh-label" htmlFor="local-composition">
                Composition
              </label>
              <select
                id="local-composition"
                className="sh-select"
                value={localStyle ?? ''}
                disabled={busy}
                onChange={({ target }) =>
                  setLocalStyle(
                    target.value === 'Original' || isPrintStyle(target.value) ? target.value : undefined,
                  )
                }
              >
                <option value="">Varied</option>
                <option>Original</option>
                {printStyles.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </div>
          )}
          {openai && selected && (
            <>
              <div className="sh-field">
                <label className="sh-label" htmlFor="model">
                  Model
                </label>
                <select
                  id="model"
                  className="sh-select"
                  value={model}
                  disabled={busy}
                  onChange={(e) => setModel(e.target.value)}
                >
                  {drawingModels
                    .filter((m) => models.includes(m.id))
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · {m.input / drawingModels[0].input}×
                      </option>
                    ))}
                </select>
              </div>
              <div className="sh-field">
                <label className="sh-label" htmlFor="method">
                  Method
                </label>
                <select
                  className="sh-select"
                  id="method"
                  value={mode}
                  disabled={busy}
                  onChange={(e) => setMode(e.target.value as DrawingMode)}
                >
                  <option value="motifs">Details first · 2 passes</option>
                  <option value="layers">Layered · 2 passes</option>
                  <option value="direct">Direct · 1 pass</option>
                </select>
              </div>
              <div className="pair">
                <div className="sh-field">
                  <label className="sh-label" htmlFor="panels">
                    Panels
                  </label>
                  <select
                    className="sh-select"
                    id="panels"
                    value={count}
                    disabled={busy}
                    onChange={(e) => setCount(Number(e.target.value) as PanelCount)}
                  >
                    <option value="1">1</option>
                    <option value="2">2 · side by side</option>
                    <option value="3">3 · triptych</option>
                    <option value="4">4 · grid</option>
                  </select>
                </div>
                {(layered || unified) && (
                  <div className="sh-field">
                    <label className="sh-label" htmlFor="composition">
                      Composition
                    </label>
                    <select
                      id="composition"
                      className="sh-select"
                      value={style ?? ''}
                      disabled={busy}
                      onChange={({ target }) =>
                        setStyle(isPrintStyle(target.value) ? target.value : undefined)
                      }
                    >
                      <option value="">Varied</option>
                      {printStyles.map((name) => (
                        <option key={name}>{name}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
              {count > 1 && (
                <label className="scene-option">
                  <input
                    type="checkbox"
                    className="sh-switch"
                    checked={combine}
                    disabled={busy}
                    onChange={(e) => setCombine(e.target.checked)}
                  />
                  Unified scene · +1 call
                </label>
              )}
              {subjects.map((_, i) => (
                <TextField
                  key={i}
                  label={
                    count === 1
                      ? 'Prompt'
                      : unified
                        ? `Prompt ${i + 1}`
                        : count === 3
                          ? ['Left', 'Center', 'Right'][i]
                          : count === 2
                            ? ['Left', 'Right'][i]
                            : ['Top left', 'Top right', 'Bottom left', 'Bottom right'][i]
                  }
                  name={'prompt' + i}
                  required
                  maxLength={240}
                  disabled={busy}
                  value={prompts[i]}
                  onChange={(e) => setPrompts(prompts.map((p, j) => (j === i ? e.target.value : p)))}
                />
              ))}
              <div className="cost" aria-live="polite">
                <span>
                  {calls} {calls === 1 ? 'call' : 'calls'}
                </span>
                <span>Est. {estimate(selected, mode, count, unified)} / quilt</span>
              </div>
            </>
          )}
          <div className="primary">
            <Button type="submit" size="lg" disabled={openai && (busy || !ready)}>
              <strong>Generate quilt</strong>
              <svg width="21" height="21" viewBox="0 0 20 20" fill="none"
                stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
                <path d="M5 15L15 5M5 5H15V15" />
              </svg>
            </Button>
          </div>
          {pendingPanels && !busy && (
            <Button type="button" size="sm" onClick={() => restore(pendingPanels.serialized)}>
              Open panels
            </Button>
          )}
          {openai && selected && canReuse && !busy && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => generate(true)}
              title="Send the completed panels and their original prompts to the selected model"
            >
              {pendingPanels ? 'Retry scene' : 'Unify current panels'} · 1 call · ~
              {estimate(selected, mode, 0, true)}
            </Button>
          )}
        </form>
        <div className="pair">
          <Button aria-pressed={state.inverted} onClick={state.invert}>
            Invert <span aria-hidden="true">{state.inverted ? '◑' : '◐'}</span>
          </Button>
          <Button disabled={!active} onClick={copyText}>
            Copy text
          </Button>
        </div>
        <div className="messages">
          {busy && (
            <Button size="sm" onClick={cancel}>
              Cancel
            </Button>
          )}
          <span role="status">
            {feedback || (active && <span className="sh-sr-only">{active.metadata.title}</span>)}
          </span>
          {error && <div role="alert">{error}</div>}
          {state.storageWarning && <div role="status">{state.storageWarning}</div>}
        </div>
        <Panel className="files">
          <h2>Export</h2>
          <div className="pair">
            <Button disabled={!active || exportingPng} onClick={() => exportFile('png')}>
              PNG
            </Button>
            <Button disabled={!active} onClick={() => exportFile('svg')}>
              SVG
            </Button>
            <Button disabled={!active} onClick={() => exportFile('text')}>
              TXT
            </Button>
            <Button disabled={!active} onClick={() => exportFile('json')}>
              JSON
            </Button>
          </div>
          <div className="pair">
            <Button
              disabled={!active}
              onClick={() => {
                state.saveCurrent();
                setFeedback('Saved.');
              }}
            >
              Save quilt
            </Button>
            <Button onClick={() => fileInput.current?.click()}>Open JSON</Button>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            aria-label="Open Quilt JSON"
            hidden
            onChange={importFile}
          />
        </Panel>
        {collection.length > 0 && (
          <details>
            <summary>Saved quilts ({collection.length})</summary>
            <div className="saved">
              {collection.map((entry) => (
                <Button key={entry.id} onClick={() => restore(entry.value)}>
                  {entry.title}
                </Button>
              ))}
            </div>
          </details>
        )}
        <details>
          <summary>LLM tools</summary>
          <div className="saved">
            <Button disabled={!active} onClick={() => exportFile('prompt')}>
              Download prompt
            </Button>
            <Button
              onClick={() => {
                setLlmError('');
                setLlmFilename(`${active?.id ?? 'quilt'}-continuation.txt`);
                setShowLlmSaver(true);
              }}
            >
              Save LLM response
            </Button>
          </div>
        </details>
      </aside>
      <Dialog
        open={showLlmSaver}
        onOpenChange={setShowLlmSaver}
        title="Save LLM response"
        footer={
          <>
            <Button onClick={() => setShowLlmSaver(false)}>Cancel</Button>
            <Button onClick={saveLlmOutput}>Download .txt</Button>
          </>
        }
      >
        <div className="bridge-fields">
          <TextField
            label="Filename"
            value={llmFilename}
            onChange={(event) => setLlmFilename(event.target.value)}
          />
          <label className="response-label" htmlFor="llm-response">
            LLM response
          </label>
          <textarea
            ref={llmInput}
            id="llm-response"
            rows={10}
            value={llmOutput}
            onChange={(event) => {
              setLlmOutput(event.target.value);
              setLlmError('');
            }}
            aria-invalid={Boolean(llmError)}
            aria-describedby={llmError ? 'llm-error' : undefined}
          />
          {llmError && (
            <p id="llm-error" role="alert">
              {llmError}
            </p>
          )}
        </div>
      </Dialog>
    </main>
  );
}
