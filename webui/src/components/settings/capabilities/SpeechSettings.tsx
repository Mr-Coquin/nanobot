import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Check, PlayCircle } from "@/icons";
import { useTranslation } from "react-i18next";

import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import {
  NumberInput,
  RestartSettingsFooter,
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsSectionTitle,
  StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { ControlChevron } from "@/components/ui/control-chevron";
import { ComboboxOption, useComboboxNavigation } from "@/components/ui/combobox";
import { SearchInput } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { fetchSpeechPreview, fetchSpeechVoices } from "@/lib/api";
import type {
  SettingsPayload,
  SpeechFallback,
  SpeechFormat,
  SpeechMode,
  SpeechSettingsUpdate,
  SpeechVoice,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export const DEFAULT_SPEECH_FORM: SpeechSettingsUpdate = {
  enabled: false,
  mode: "voice-in",
  provider: "openai",
  model: "",
  voice: "",
  format: "opus",
  maxChars: 1500,
  sendText: true,
  fallback: "audio",
  speed: 1.0,
};

export const DEFAULT_SPEECH_SETTINGS: NonNullable<SettingsPayload["speech"]> = {
  enabled: false,
  mode: "voice-in",
  provider: "openai",
  provider_configured: false,
  model: null,
  voice: null,
  format: "opus",
  max_chars: 1500,
  send_text: true,
  fallback: "audio",
  speed: 1.0,
  default_model: "gpt-4o-mini-tts",
  default_voice: "alloy",
  providers: [],
};

export function speechFormFromPayload(payload: SettingsPayload): SpeechSettingsUpdate {
  const speech = payload.speech ?? DEFAULT_SPEECH_SETTINGS;
  return {
    enabled: speech.enabled,
    mode: speech.mode,
    provider: speech.provider,
    model: speech.model ?? "",
    voice: speech.voice ?? "",
    format: speech.format,
    maxChars: speech.max_chars,
    sendText: speech.send_text,
    fallback: speech.fallback,
    speed: speech.speed,
  };
}

const SPEECH_MODES: SpeechMode[] = ["off", "voice-in", "always"];
const SPEECH_FORMATS: SpeechFormat[] = ["opus", "mp3", "wav", "aac", "flac", "pcm"];
const SPEECH_FALLBACKS: SpeechFallback[] = ["audio", "text"];

function LanguageChip({ active, onClick, children }: {
  active: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors settings-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "bg-foreground text-background" : "bg-muted/60 text-muted-foreground",
      )}
    >
      {children}
    </button>
  );
}

function VoicePicker({ value, defaultVoice, selectedModel, onChange, voices, loading, emptyLabel, searchPlaceholder, typeVoiceHint }: {
  value: string;
  defaultVoice: string;
  selectedModel: string;
  onChange: (voice: string, model?: string) => void;
  voices: SpeechVoice[];
  loading: boolean;
  emptyLabel: string;
  searchPlaceholder: string;
  typeVoiceHint: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [language, setLanguage] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const popoverContentRef = useRef<HTMLDivElement>(null);
  const restoreInputOnClose = useRef(false);
  const discardOnClose = useRef(false);
  const lastCommitted = useRef<string | null>(null);
  const displayValue = value || defaultVoice;

  const languages = useMemo(() => {
    const set = new Set<string>();
    for (const voice of voices) if (voice.language) set.add(voice.language);
    return [...set].sort();
  }, [voices]);
  const showLanguageFilter = languages.length > 1;
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => voices.filter((voice) =>
    (!language || voice.language === language)
    && (!normalizedQuery || [voice.id, voice.name, voice.language ?? "", voice.description ?? "", voice.model ?? ""]
      .some((field) => field.toLowerCase().includes(normalizedQuery))),
  ).slice(0, 80), [voices, language, normalizedQuery]);
  // The same voice ID can belong to several models, so options are keyed by both.
  const options = useMemo(() => filtered.map((voice) => ({
    key: voice.model ? `${voice.model}:${voice.id}` : voice.id,
    voice,
  })), [filtered]);
  // The selected model picks which duplicate-ID option is marked; typed or
  // model-less voices fall back to the first ID match.
  const selectedOption = useMemo(() => {
    const matches = options.filter((option) => option.voice.id === displayValue);
    const owned = matches.find((option) => (option.voice.model ?? "") === selectedModel);
    return (owned ?? matches[0])?.key ?? displayValue;
  }, [options, displayValue, selectedModel]);
  const customCandidate = query.trim();
  const exactMatch = voices.some((voice) => voice.id === customCandidate);
  const showCustom = Boolean(customCandidate && !exactMatch && customCandidate !== value);

  useEffect(() => {
    if (open) searchInputRef.current?.focus();
  }, [open]);

  const openPicker = (nextQuery?: string) => {
    if (nextQuery !== undefined || !open) setQuery(nextQuery ?? value);
    restoreInputOnClose.current = false;
    discardOnClose.current = false;
    lastCommitted.current = null;
    setOpen(true);
  };
  const closePicker = (restoreFocus = false) => {
    restoreInputOnClose.current = restoreFocus;
    setOpen(false);
  };
  const cancelPicker = (restoreFocus = false) => {
    discardOnClose.current = true;
    closePicker(restoreFocus);
  };
  const commitPendingQuery = () => {
    if (discardOnClose.current) return;
    const candidate = query.trim();
    if (!candidate || candidate === value || lastCommitted.current === candidate) return;
    lastCommitted.current = candidate;
    onChange(candidate);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      commitPendingQuery();
      discardOnClose.current = false;
      setOpen(false);
      return;
    }
    discardOnClose.current = false;
    lastCommitted.current = null;
    setOpen(true);
  };
  const selectVoice = (optionKey: string) => {
    const voice = options.find((option) => option.key === optionKey)?.voice;
    const voiceId = voice?.id ?? optionKey;
    discardOnClose.current = true;
    lastCommitted.current = voiceId;
    onChange(voiceId, voice?.model);
    closePicker(true);
  };
  const navigationValues = useMemo(
    () => [...options.map((option) => option.key), ...(showCustom ? [customCandidate] : [])],
    [options, showCustom, customCandidate],
  );
  const navigation = useComboboxNavigation({
    open,
    values: navigationValues,
    selectedValue: selectedOption,
    onSelect: selectVoice,
    onClose: () => cancelPicker(true),
  });

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverAnchor asChild>
        <div className="group relative w-full">
          <SearchInput
            ref={searchInputRef}
            type="search"
            name="voice-search"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={open ? query : displayValue}
            onClick={() => openPicker()}
            onChange={(event) => openPicker(event.target.value)}
            onBlur={(event) => {
              if (!open) return;
              const nextFocus = event.relatedTarget as Node | null;
              if (nextFocus && popoverContentRef.current?.contains(nextFocus)) return;
              commitPendingQuery();
              closePicker(false);
            }}
            {...navigation.inputProps}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (!open && ["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
                event.preventDefault();
                openPicker();
                return;
              }
              navigation.inputProps.onKeyDown(event);
            }}
            placeholder={open ? searchPlaceholder : emptyLabel}
            aria-label={emptyLabel}
            aria-expanded={open}
            className="h-9 appearance-none pe-9 text-[13px] font-medium [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
          />
          <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2">
            <ControlChevron className={cn("transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} />
          </span>
        </div>
      </PopoverAnchor>
      <PopoverContent
        ref={popoverContentRef}
        align="end"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreInputOnClose.current) {
            restoreInputOnClose.current = false;
            searchInputRef.current?.focus({ preventScroll: true });
          }
        }}
        onEscapeKeyDown={() => {
          discardOnClose.current = true;
          restoreInputOnClose.current = true;
        }}
        onInteractOutside={(event) => {
          if (event.target === searchInputRef.current) event.preventDefault();
          else restoreInputOnClose.current = false;
        }}
        className="w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] p-1.5"
      >
        {showLanguageFilter ? (
          <div className="mb-1.5 flex flex-wrap gap-1 px-1">
            <LanguageChip active={language === ""} onClick={() => setLanguage("")}>
              {t("settings.speech.allLanguages", { defaultValue: "All languages" })}
            </LanguageChip>
            {languages.map((lang) => (
              <LanguageChip key={lang} active={language === lang} onClick={() => setLanguage(lang)}>
                {lang}
              </LanguageChip>
            ))}
          </div>
        ) : null}
        {loading ? (
          <div className="px-2 py-1.5 text-[11px] text-muted-foreground">
            {t("settings.speech.loadingVoices", { defaultValue: "Loading voices..." })}
          </div>
        ) : filtered.length === 0 && !showCustom ? (
          <div className="px-2 py-1.5 text-[11px] leading-4 text-muted-foreground">{typeVoiceHint}</div>
        ) : (
          <div {...navigation.listProps} className="max-h-64 overflow-y-auto">
            {options.map(({ key, voice }) => (
              <ComboboxOption
                key={key}
                {...navigation.getOptionProps(key)}
                className="flex cursor-default items-center justify-between gap-2 rounded-control px-2 py-1.5 text-[12px]"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium text-foreground">{voice.name || voice.id}</span>
                  {voice.name && voice.name !== voice.id ? (
                    <span className="block truncate font-mono text-ui-label text-muted-foreground">{voice.id}</span>
                  ) : null}
                  {voice.description ? (
                    <span className="block truncate text-ui-label text-muted-foreground">{voice.description}</span>
                  ) : null}
                </span>
                <span className="ml-2 flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                  {voice.language ? <span>{voice.language}</span> : null}
                  {key === selectedOption ? <Check className="h-3.5 w-3.5 text-foreground" aria-hidden /> : null}
                </span>
              </ComboboxOption>
            ))}
            {showCustom ? (
              <ComboboxOption
                {...navigation.getOptionProps(customCandidate)}
                className="flex cursor-default items-center justify-between gap-2 rounded-control px-2 py-1.5 text-[12px]"
              >
                <span className="min-w-0 truncate font-mono text-foreground">{customCandidate}</span>
                <span className="ml-2 shrink-0 text-[11px] text-muted-foreground">
                  {t("settings.speech.useTypedId", { defaultValue: "Use typed ID" })}
                </span>
              </ComboboxOption>
            ) : null}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function SpeechSettings({
  embedded = false,
  editCompletion,
  error,
  token,
  settings,
  form,
  dirty,
  saving,
  onChangeForm,
  onSave,
  onOpenProviders,
  showBrandLogos,
  onRestart,
  isRestarting,
  requiresRestartPending,
}: {
  embedded?: boolean;
  editCompletion?: EditCompletion;
  error?: string;
  token: string;
  settings: SettingsPayload;
  form: SpeechSettingsUpdate;
  dirty: boolean;
  saving: boolean;
  onChangeForm: Dispatch<SetStateAction<SpeechSettingsUpdate>>;
  onSave: () => void;
  onOpenProviders: () => void;
  showBrandLogos: boolean;
  onRestart?: () => void;
  isRestarting?: boolean;
  requiresRestartPending: boolean;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const localEdits = useEditCompletion(form, dirty, onSave, !editCompletion);
  const edits = editCompletion ?? localEdits;
  const speech = settings.speech ?? DEFAULT_SPEECH_SETTINGS;
  const selectedProvider =
    speech.providers.find((provider) => provider.name === form.provider) ?? speech.providers[0];
  const providerConfigured = !!selectedProvider?.configured;
  const defaultModel = selectedProvider?.default_model ?? speech.default_model ?? "";
  const defaultVoice = selectedProvider?.default_voice ?? speech.default_voice ?? "";

  const [voices, setVoices] = useState<SpeechVoice[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);
  useEffect(() => {
    if (!form.enabled) {
      setVoices([]);
      return;
    }
    let cancelled = false;
    setVoicesLoading(true);
    fetchSpeechVoices(token, form.provider)
      .then((payload) => { if (!cancelled) setVoices(payload.voices ?? []); })
      .catch(() => { if (!cancelled) setVoices([]); })
      .finally(() => { if (!cancelled) setVoicesLoading(false); });
    return () => { cancelled = true; };
  }, [token, form.provider, form.enabled]);

  const [previewing, setPreviewing] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const beginPreviewError = useToastAttempt(form.provider);
  useEffect(() => () => { audioRef.current?.pause(); }, []);
  const preview = async () => {
    if (previewing || !providerConfigured) return;
    setPreviewing(true);
    const attempt = beginPreviewError();
    try {
      const blob = await fetchSpeechPreview(token, {
        text: tx("settings.speech.previewSample", "Hello! This is a preview of the selected voice."),
        voice: form.voice || defaultVoice,
        provider: form.provider,
        model: form.model,
      });
      const url = URL.createObjectURL(blob);
      audioRef.current?.pause();
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch (err) {
      attempt.show?.({
        tone: "error",
        message: tx("settings.speech.previewFailed", "Could not play the voice preview."),
        detail: (err as Error).message,
      });
    } finally {
      setPreviewing(false);
    }
  };

  const modeLabel = (mode: SpeechMode) =>
    mode === "off" ? tx("settings.speech.mode.off", "Off")
      : mode === "voice-in" ? tx("settings.speech.mode.voiceIn", "Reply to voice")
        : tx("settings.speech.mode.always", "Always");
  const fallbackLabel = (fallback: SpeechFallback) =>
    fallback === "audio" ? tx("settings.speech.fallback.audio", "Send as audio")
      : tx("settings.speech.fallback.text", "Text only");

  return (
    <section onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
      {!embedded ? <SettingsSectionTitle>{tx("settings.sections.voiceReplies", "Voice replies")}</SettingsSectionTitle> : null}
      <SettingsGroup>
        {!embedded ? (
          <SettingsRow
            title={tx("settings.rows.speech", "Voice replies")}
            description={tx("settings.help.speech", "Speak the agent's reply as a voice note. Telegram voice messages are supported first.")}
          >
            <ToggleButton
              checked={form.enabled}
              onChange={(enabled) => { edits.complete(); onChangeForm((prev) => ({ ...prev, enabled })); }}
              ariaLabel={tx("settings.rows.speech", "Voice replies")}
              label={form.enabled ? tx("settings.values.on", "On") : tx("settings.values.off", "Off")}
            />
          </SettingsRow>
        ) : null}
        <AnimatedPresencePanel open={embedded || form.enabled}>
          <SettingsRow
            title={tx("settings.rows.speechMode", "Reply mode")}
            description={tx("settings.help.speechMode", "Reply to voice only speaks when the incoming message was a voice note. Always speaks for every reply.")}
          >
            <Select value={form.mode} onValueChange={(mode) => { edits.complete(); onChangeForm((prev) => ({ ...prev, mode: mode as SpeechMode })); }}>
              <SelectTrigger aria-label={tx("settings.rows.speechMode", "Reply mode")} className="w-full justify-between rounded-full border-input bg-background text-[13px] font-normal shadow-none settings-hover">
                <SelectValue>{modeLabel(form.mode)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {SPEECH_MODES.map((mode) => <SelectItem key={mode} value={mode}>{modeLabel(mode)}</SelectItem>)}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow title={tx("settings.rows.speechProvider", "Provider")}>
            <ProviderPicker
              providers={speech.providers}
              value={form.provider}
              emptyLabel={tx("settings.speech.selectProvider", "Select provider")}
              showProviderLogos={showBrandLogos}
              onChange={(provider) => {
                edits.complete();
                onChangeForm((prev) => ({ ...prev, provider, model: "", voice: "" }));
              }}
            />
          </SettingsRow>
          <SettingsRow
            title={tx("settings.rows.speechProviderStatus", "Provider status")}
            description={tx("settings.help.speechProviderStatus", "API keys stay under providers, not in speech settings.")}
          >
            <div className="flex flex-wrap items-center justify-end gap-2">
              <StatusPill tone={providerConfigured ? "success" : "neutral"}>
                {providerConfigured
                  ? tx("settings.values.configured", "Configured")
                  : tx("settings.values.notConfigured", "Not configured")}
              </StatusPill>
              {!providerConfigured ? (
                <Button size="sm" variant="outline" onClick={onOpenProviders} className="rounded-full">
                  {tx("settings.speech.configureProvider", "Configure provider")}
                </Button>
              ) : null}
            </div>
          </SettingsRow>
          <SettingsRow
            title={tx("settings.rows.speechModel", "Model")}
            description={tx("settings.help.speechModel", "Keep the default model unless your provider requires a specific model ID.")}
          >
            <SettingsInput
              value={form.model}
              onChange={(event) => onChangeForm((prev) => ({ ...prev, model: event.target.value }))}
              placeholder={defaultModel}
              className="h-9 w-full rounded-full text-end text-[13px]"
            />
          </SettingsRow>
          <SettingsRow
            title={tx("settings.rows.speechVoice", "Voice")}
            description={tx("settings.help.speechVoice", "Pick a voice from the list, or type a voice ID your provider supports.")}
          >
            <div className="flex w-full items-center gap-2">
              <div className="min-w-0 flex-1">
                <VoicePicker
                  value={form.voice}
                  defaultVoice={defaultVoice}
                  selectedModel={form.model}
                  voices={voices}
                  loading={voicesLoading}
                  emptyLabel={tx("settings.speech.selectVoice", "Select voice")}
                  searchPlaceholder={tx("settings.speech.searchVoices", "Search or type voice ID")}
                  typeVoiceHint={tx("settings.speech.typeVoiceId", "Type the voice ID supported by this provider.")}
                  onChange={(voice, model) => {
                    edits.complete();
                    onChangeForm((prev) => ({ ...prev, voice, model: model ?? prev.model }));
                  }}
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void preview()}
                disabled={previewing || !providerConfigured}
                className="shrink-0 rounded-full"
              >
                {previewing ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : <PlayCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden />}
                {previewing ? tx("settings.speech.previewing", "Previewing...") : tx("settings.speech.preview", "Preview")}
              </Button>
            </div>
          </SettingsRow>
          <SettingsAdvancedOptions>
            <SettingsRow title={tx("settings.rows.speechFormat", "Audio format")}>
              <Select value={form.format} onValueChange={(format) => { edits.complete(); onChangeForm((prev) => ({ ...prev, format: format as SpeechFormat })); }}>
                <SelectTrigger aria-label={tx("settings.rows.speechFormat", "Audio format")} className="w-full justify-between rounded-full border-input bg-background text-[13px] font-normal shadow-none settings-hover">
                  <SelectValue>{form.format}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {SPEECH_FORMATS.map((format) => <SelectItem key={format} value={format}>{format}</SelectItem>)}
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow title={tx("settings.rows.speechMaxChars", "Maximum characters")}>
              <NumberInput
                value={form.maxChars}
                min={100}
                max={4000}
                onChange={(maxChars) => onChangeForm((prev) => ({ ...prev, maxChars }))}
              />
            </SettingsRow>
            <SettingsRow
              title={tx("settings.rows.speechSendText", "Also send text")}
              description={tx("settings.help.speechSendText", "When off, only the voice note is sent. With streaming on, the text reply is still delivered.")}
            >
              <ToggleButton
                checked={form.sendText}
                onChange={(sendText) => { edits.complete(); onChangeForm((prev) => ({ ...prev, sendText })); }}
                ariaLabel={tx("settings.rows.speechSendText", "Also send text")}
                label={form.sendText ? tx("settings.values.on", "On") : tx("settings.values.off", "Off")}
              />
            </SettingsRow>
            <SettingsRow
              title={tx("settings.rows.speechFallback", "If voice unavailable")}
              description={tx("settings.help.speechFallback", "When a voice note cannot be produced, send the audio as a file or fall back to text only.")}
            >
              <Select value={form.fallback} onValueChange={(fallback) => { edits.complete(); onChangeForm((prev) => ({ ...prev, fallback: fallback as SpeechFallback })); }}>
                <SelectTrigger aria-label={tx("settings.rows.speechFallback", "If voice unavailable")} className="w-full justify-between rounded-full border-input bg-background text-[13px] font-normal shadow-none settings-hover">
                  <SelectValue>{fallbackLabel(form.fallback)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {SPEECH_FALLBACKS.map((fallback) => <SelectItem key={fallback} value={fallback}>{fallbackLabel(fallback)}</SelectItem>)}
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow title={tx("settings.rows.speechSpeed", "Speed")}>
              <NumberInput
                value={form.speed}
                min={0.5}
                max={2.0}
                onChange={(speed) => onChangeForm((prev) => ({ ...prev, speed }))}
              />
            </SettingsRow>
          </SettingsAdvancedOptions>
        </AnimatedPresencePanel>
        <RestartSettingsFooter
          error={Boolean(error)}
          message={error}
          autoSave
          dirty={dirty}
          saving={saving}
          pendingRestart={!embedded && requiresRestartPending}
          onSave={onSave}
          onRestart={onRestart}
          isRestarting={isRestarting}
        />
      </SettingsGroup>
    </section>
  );
}
