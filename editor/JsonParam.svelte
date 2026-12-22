<script lang="ts">
  /**
   * Widget for a json param: the value as text, applied by hand. Nothing is
   * written until the text parses and the graph takes it, so the graph keeps
   * the last good value while the box holds a half-finished edit, and the
   * parser's or the graph's message is shown under it. Whether the node can
   * use the value is the node's to say, when it cooks.
   */
  import type { ParamView } from "./controller.js";
  import { formatJson } from "./jsonText.js";

  let {
    view,
    onPlain,
  }: {
    view: ParamView;
    /** Returns what the graph refused, or null. */
    onPlain: (value: unknown) => string | null;
  } = $props();

  const held = $derived(formatJson(view.value === undefined ? view.schema.default : view.value));
  // svelte-ignore state_referenced_locally -- seeds from the initial view; the effect below follows it
  let text = $state(held);
  // svelte-ignore state_referenced_locally
  let shown = held;
  let error = $state<string | null>(null);
  const edited = $derived(text !== held);
  // An error is about the edit: typed back to what the graph holds, it is over.
  const refused = $derived(edited ? error : null);

  // The value moved outside this box (another node the same graph param
  // drives, a reset): follow it, unless an edit is in hand.
  $effect(() => {
    if (held === shown) return;
    if (text === shown) text = held;
    shown = held;
  });

  function apply(): void {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return;
    }
    error = onPlain(value);
    if (error === null) text = formatJson(value);
  }

  function revert(): void {
    text = held;
    error = null;
  }
</script>

<div class="jsonparam">
  <textarea
    rows={Math.min(14, Math.max(2, held.split("\n").length))}
    spellcheck="false"
    aria-label={view.key}
    bind:value={text}
  ></textarea>
  <div class="apply-row">
    <button class="revert" disabled={!edited} onclick={revert}>Revert</button>
    <button class="apply" disabled={!edited} onclick={apply}>Apply JSON</button>
  </div>
  {#if refused !== null}
    <div class="error" role="alert">{refused}</div>
  {/if}
</div>

<style>
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    padding: 6px;
    background: #0a0e14;
    color: var(--ed-action);
    border: 1px solid var(--ed-rule);
    border-radius: var(--ed-radius);
    font: var(--ed-t-meta) / 1.5 var(--ed-mono);
    white-space: pre;
    overflow: auto;
  }
  .apply-row {
    margin-top: 4px;
    text-align: right;
  }
  /* FieldParam's pair: the outlined button leaves the graph alone, the
     white one changes it. */
  .revert,
  .apply {
    padding: var(--ed-btn-pad);
    border-radius: var(--ed-radius);
    font: var(--ed-t-meta) var(--ed-sans);
    cursor: pointer;
  }
  .revert {
    margin-right: 4px;
    background: #101010;
    color: var(--ed-ink-dim);
    border: 1px solid var(--ed-rule);
  }
  .apply {
    background: #ffffff;
    color: #000000;
    border: 1px solid #ffffff;
  }
  .revert:disabled {
    color: var(--ed-ink-ghost);
    cursor: default;
  }
  .apply:disabled {
    background: #101010;
    color: var(--ed-ink-ghost);
    border-color: var(--ed-rule);
    cursor: default;
  }
  .error {
    margin-top: 4px;
    padding: 5px 7px;
    background: var(--ed-alert-bg);
    border: 1px solid var(--ed-edge-err);
    border-radius: var(--ed-radius);
    color: #ffffff;
    font: 10px/1.5 var(--ed-mono);
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
