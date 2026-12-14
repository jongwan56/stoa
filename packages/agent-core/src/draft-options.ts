/**
 * A new agent's provider options while its draft is open: the options the draft started with, the
 * ones the person changed, and what the Host last said the provider's controls and values are.
 */
import type {
  AgentOptionControl,
  AgentSessionConfig,
  ProviderOptions,
} from "@stoa/agent-protocol/agent-types";
import { type Accessor, signal } from "@stoa/view/reactive";

/** The Host's answer for one request: the provider's controls and their current values. */
export type HostOptionsAnswer = {
  provider: string;
  requestKey: string;
  controls: AgentOptionControl[];
  options: ProviderOptions;
};

export type DraftOptionsSnapshot = {
  provider: string | null;
  /** Options the draft opened with. */
  opened: ProviderOptions;
  /** Options the person changed since. */
  changed: ProviderOptions;
  answer: HostOptionsAnswer | null;
  /** Controls the Host has shown for this provider so far. */
  shown: ReadonlySet<string>;
};

const fresh = (provider: string | null, opened: ProviderOptions = {}): DraftOptionsSnapshot => ({
  provider,
  opened,
  changed: {},
  answer: null,
  shown: new Set(),
});

/** Another provider starts over; the first provider named keeps what the draft opened with. */
function withProvider(state: DraftOptionsSnapshot, provider: string | null): DraftOptionsSnapshot {
  if (state.provider === provider) return state;
  if (state.provider === null) return { ...state, provider };
  return fresh(provider);
}

export interface DraftOptions {
  state: Accessor<DraftOptionsSnapshot>;
  observeProvider(provider: string | null): void;
  setOption(key: string, value: unknown): void;
  applyAnswer(answer: HostOptionsAnswer): void;
}

export function createDraftOptions(input: {
  provider: string | null;
  opened?: ProviderOptions;
  /** The provider selected right now, read when an option changes. */
  currentProvider?: () => string | null;
}): DraftOptions {
  const state = signal(fresh(input.provider, input.opened));
  return {
    state,
    observeProvider: (provider) => state.update((current) => withProvider(current, provider)),
    setOption(key, value) {
      state.update((current) => {
        const base = input.currentProvider
          ? withProvider(current, input.currentProvider())
          : current;
        if (Object.is(base.changed[key], value)) return base;
        return { ...base, changed: { ...base.changed, [key]: value } };
      });
    },
    applyAnswer(answer) {
      state.update((current) => {
        // An answer for another provider, or one already applied, changes nothing.
        if (answer.provider !== current.provider || answer === current.answer) return current;
        const shown = new Set(current.shown);
        for (const { key } of answer.controls) shown.add(key);
        return { ...current, answer, shown };
      });
    },
  };
}

/** `base` with `changes` on top; a change to `null` removes the option. */
function overlay(base: ProviderOptions, changes: ProviderOptions): ProviderOptions {
  const merged: ProviderOptions = { ...base, ...changes };
  for (const [key, value] of Object.entries(merged)) if (value === null) delete merged[key];
  return merged;
}

/** `changes` without those to controls in `shown` that `available` no longer has. */
function forAvailable(
  changes: ProviderOptions,
  shown: ReadonlySet<string>,
  available: ReadonlySet<string>,
): ProviderOptions {
  const gone = [...shown].filter((key) => !available.has(key) && Object.hasOwn(changes, key));
  if (gone.length === 0) return changes;
  const kept = { ...changes };
  for (const key of gone) delete kept[key];
  return kept;
}

const chosen = new WeakMap<DraftOptionsSnapshot, ProviderOptions | undefined>();

/**
 * The options the new agent is created with: what the draft opened with and what the person
 * changed, leaving out changes to controls the provider showed before and no longer has.
 */
export function chosenDraftOptions(state: DraftOptionsSnapshot): ProviderOptions | undefined {
  if (chosen.has(state)) return chosen.get(state);
  const available = new Set(state.answer?.controls.map((control) => control.key));
  const options = overlay(state.opened, forAvailable(state.changed, state.shown, available));
  const result = Object.keys(options).length > 0 ? options : undefined;
  chosen.set(state, result);
  return result;
}

export type ControlsRequest = Pick<
  AgentSessionConfig,
  "provider" | "cwd" | "modeId" | "model" | "thinkingOptionId" | "providerOptions"
>;
export type ControlsSelection = {
  provider: string | null;
  cwd: string;
  modeId?: string | null;
  modelId?: string | null;
  thinkingOptionId?: string | null;
};

/** What to ask the Host for the provider's controls, or null until the draft can ask. */
export function controlsRequest(
  state: DraftOptionsSnapshot,
  form: ControlsSelection,
): ControlsRequest | null {
  const { provider, cwd } = form;
  if (!provider || !cwd || provider !== state.provider) return null;
  const request: ControlsRequest = { provider, cwd };
  if (form.modeId) request.modeId = form.modeId;
  if (form.modelId) request.model = form.modelId;
  if (form.thinkingOptionId) request.thinkingOptionId = form.thinkingOptionId;
  const providerOptions = chosenDraftOptions(state);
  if (providerOptions) request.providerOptions = providerOptions;
  return request;
}

/**
 * The controls to draw and their values. The Host's answer to the current request is shown as is;
 * an answer to an older request shows the person's changes over it until the new one arrives.
 */
export function shownDraftOptions(
  state: DraftOptionsSnapshot,
  selection: { provider: string | null; requestKey: string },
) {
  const { answer } = state;
  if (!answer || answer.provider !== selection.provider) return undefined;
  const current = answer.requestKey === selection.requestKey;
  return {
    controls: answer.controls,
    options: current ? answer.options : overlay(answer.options, state.changed),
  };
}
