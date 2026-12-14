import type { FeatureControls } from "@stoa/agent-core/agent-controls/option-controls";
import type { ProviderChoice } from "@stoa/agent-core/provider-picker";
import type { ProviderPresentation } from "@stoa/agent-core/provider-presentation";
import type {
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
} from "@stoa/agent-protocol/agent-types";

/**
 * What a new agent's draft gives its Composer controls: the choices the first send will create
 * with, what the Host offers to choose from, and how to change them.
 */
export interface DraftControls {
  /** The Host the draft creates on, whose provider marks the pickers draw. */
  serverId: string | null;
  provider: AgentProvider | null;
  /** Every provider the model list offers, with its models. */
  providers: ProviderChoice[];
  providerDefinitions: ProviderPresentation[];
  providersLoading: boolean;
  model: string;
  modes: AgentMode[];
  mode: string;
  efforts: NonNullable<AgentModelDefinition["thinkingOptions"]>;
  effort: string;
  /** The provider options the Host described for the draft; absent until it answers. */
  optionControls?: FeatureControls;
  /** Which of mode, model and effort the user chose; the rest show as the agent's defaults. */
  chosen?: { modeId: boolean; model: boolean; thinkingOptionId: boolean };
  /** Whether the selected provider saves defaults into its own settings; omitted means unknown. */
  supportsNativeSettings?: boolean;
  chooseModel(modelId: string): void;
  /** `false` when the provider is unknown or not ready. */
  chooseProviderModel(provider: AgentProvider, modelId: string): boolean;
  chooseMode(modeId: string): void;
  chooseEffort(effortId: string): void;
  /** The model list opened: a stale catalog loads again. */
  modelsOpened?(): void;
  /** Asks the Host to look for `provider`'s models again. */
  refreshProvider?(provider: AgentProvider): void;
  refreshingProvider?: boolean;
  /** A list or sheet closed: the Composer takes the cursor back. */
  onDropdownClose?(): void;
  disabled?: boolean;
  /** The Composer folds its controls whatever the toolbar's width. */
  compactLayout?: boolean;
}
