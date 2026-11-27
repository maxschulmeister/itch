import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { loadAiSetup, resolveProvider, type AiProvider } from "../../services/inlineAi";
import type { Settings } from "../../types/note";
import {
  modelThinkingLevels,
  resolveAiDefaults,
  useAiModels,
  type AiModelsState,
} from "../ai/AiModelOptions";

export interface ChatModel {
  /** False until the settings and the installed tools are known. */
  ready: boolean;
  installed: AiProvider[];
  provider: AiProvider | null;
  models: AiModelsState;
  /** The model id; empty for the tool default. */
  model: string;
  /** The thinking level; empty for the tool default. */
  thinking: string;
  thinkingLevels: string[];
  setProvider: (provider: AiProvider) => void;
  setModel: (model: string) => void;
  setThinking: (thinking: string) => void;
}

/**
 * The AI tool, model and thinking level of the chat panel. They start from
 * the AI settings. A change in the panel does not change the settings, like
 * in the inline AI menu.
 */
export function useChatModel(): ChatModel {
  const [ready, setReady] = useState(false);
  const [installed, setInstalled] = useState<AiProvider[]>([]);
  const [provider, setProviderState] = useState<AiProvider | null>(null);
  const [model, setModel] = useState("");
  const [thinking, setThinking] = useState("");
  const settingsRef = useRef<Settings>({} as Settings);
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const [models] = useAiModels(provider);

  // Loads the settings and the installed tools, and again when the settings
  // change (for example the pi path). A choice in the panel stays while its
  // tool is still installed.
  useEffect(() => {
    let current = true;
    const load = () =>
      loadAiSetup().then(([settings, tools]) => {
        if (!current) return;
        settingsRef.current = settings;
        setInstalled(tools);
        const chosen = providerRef.current;
        if (!chosen || !tools.includes(chosen)) {
          const start = resolveProvider(settings.aiProvider, tools);
          setProviderState(start);
          setModel((start && settings.aiModels?.[start]) || "");
          setThinking((start && settings.aiThinking?.[start]) || "");
        }
        setReady(true);
      });
    load();
    const unlisten = listen("settings-changed", load);
    return () => {
      current = false;
      unlisten.then((stop) => stop());
    };
  }, []);

  const setProvider = useCallback((next: AiProvider) => {
    const settings = settingsRef.current;
    setProviderState(next);
    setModel(settings.aiModels?.[next] || "");
    setThinking(settings.aiThinking?.[next] || "");
  }, []);

  // A model that the tool no longer offers falls back to the default. Without
  // the model list (loading, error) the tool fits the thinking level.
  const { model: activeModel, thinking: activeThinking } = resolveAiDefaults(models, {
    model,
    thinking,
  });
  const thinkingLevels = useMemo(
    () => modelThinkingLevels(models, activeModel),
    [models, activeModel],
  );

  return useMemo(
    () => ({
      ready,
      installed,
      provider,
      models,
      model: activeModel,
      thinking: activeThinking,
      thinkingLevels,
      setProvider,
      setModel,
      setThinking,
    }),
    [ready, installed, provider, models, activeModel, activeThinking, thinkingLevels, setProvider],
  );
}
