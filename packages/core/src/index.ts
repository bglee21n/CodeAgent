export { VERSION } from "./version.js";
export {
  APP_DIR_NAME,
  HOME_ENV,
  agentDirs,
  currentPathEnv,
  projectDirs,
  projectId,
  settingsFile,
  type AgentDirs,
  type PathEnv,
  type ProjectDirs,
} from "./paths.js";

export {
  REASONING_LEVELS,
  SettingsSchema,
  type LanguageProfile,
  type ModelConnection,
  type ModelProfile,
  type ReasoningLevel,
  type Settings,
} from "./config/schema.js";
export { DEFAULT_SETTINGS } from "./config/defaults.js";
export { SettingsError, loadSettings, mergeSettings, parseSettings, resolveModel, type LoadedSettings, type ResolvedModel } from "./config/load.js";

export { ModelError, type ModelErrorCode } from "./model/errors.js";
export { OpenAICompatibleProvider, createProvider, type ProviderConfig, type ProviderDeps } from "./model/openai.js";
export {
  callWithTools,
  jsonTextInstruction,
  parseJsonTurn,
  toJsonTextMessages,
  toToolDefinition,
  type ModelTurn,
  type ToolSpec,
  type TurnRequest,
  type ValidatedCall,
} from "./model/tools.js";
export type {
  ChatMessage,
  ChatOptions,
  ChatRequest,
  ChatResponse,
  ModelEvent,
  ModelProvider,
  ToolCall,
  ToolDefinition,
  Usage,
} from "./model/types.js";
