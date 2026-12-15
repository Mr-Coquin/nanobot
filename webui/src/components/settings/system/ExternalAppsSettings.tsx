import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "@/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { RemoveActionButton } from "@/components/settings/shared/RemoveActionButton";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
} from "@/components/settings/shared/SettingsControls";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { updateExternalApps } from "@/lib/api";
import type { ApplySettingsPayload } from "@/components/settings/contracts";
import {
  EXTERNAL_APP_MAX_COUNT,
  EXTERNAL_APP_NAME_MAX_LENGTH,
  externalAppNameError,
  externalAppUrlError,
  nextExternalAppId,
} from "@/lib/external-apps";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ExternalAppConfig, SettingsPayload } from "@/lib/types";

interface ExternalAppsSettingsProps {
  settings: SettingsPayload;
  client: NanobotClient;
  applyPayload: ApplySettingsPayload;
}

interface AppDraft {
  editingId: string | null;
  name: string;
  url: string;
}

const EMPTY_DRAFT: AppDraft = { editingId: null, name: "", url: "" };

/** Settings section for the web apps embedded alongside the chat. */
export function ExternalAppsSettings({ settings, client, applyPayload }: ExternalAppsSettingsProps) {
  const { t } = useTranslation();
  const apps = settings.external_apps ?? [];
  const [draft, setDraft] = useState<AppDraft | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; url?: string }>({});
  const [saving, setSaving] = useState(false);
  const beginSave = useToastAttempt(client);

  const startAdd = () => {
    setFieldErrors({});
    setDraft({ ...EMPTY_DRAFT });
  };

  const startEdit = (app: ExternalAppConfig) => {
    setFieldErrors({});
    setDraft({ editingId: app.id, name: app.name, url: app.url });
  };

  const showLimitNotice = () => {
    const attempt = beginSave();
    attempt.show?.({
      tone: "error",
      message: t("settings.externalApps.limitReached", {
        defaultValue: "Up to 20 apps are supported.",
      }),
      dedupeKey: "settings:external-apps:limit",
    });
  };

  const persist = async (nextApps: ExternalAppConfig[]) => {
    const attempt = beginSave();
    setSaving(true);
    try {
      const payload = await updateExternalApps(client, nextApps);
      applyPayload(payload, { preserveAgentForm: true, preserveCapabilityForms: true });
      setDraft(null);
      setFieldErrors({});
    } catch (err) {
      attempt.show?.({
        tone: "error",
        message: (err as Error).message,
        dedupeKey: "settings:external-apps:save",
      });
    } finally {
      setSaving(false);
    }
  };

  const submitDraft = () => {
    if (!draft || saving) return;
    const name = draft.name.trim();
    const url = draft.url.trim();
    const nameError = externalAppNameError(name);
    const urlError = externalAppUrlError(url);
    if (nameError || urlError) {
      setFieldErrors({ name: nameError ?? undefined, url: urlError ?? undefined });
      return;
    }
    setFieldErrors({});
    let nextApps: ExternalAppConfig[];
    if (draft.editingId) {
      nextApps = apps.map((app) => (
        app.id === draft.editingId ? { id: app.id, name, url } : app
      ));
    } else {
      if (apps.length >= EXTERNAL_APP_MAX_COUNT) {
        showLimitNotice();
        return;
      }
      nextApps = [...apps, { id: nextExternalAppId(name, apps.map((app) => app.id)), name, url }];
    }
    void persist(nextApps);
  };

  const removeApp = (app: ExternalAppConfig) => {
    if (saving) return;
    void persist(apps.filter((item) => item.id !== app.id));
  };

  const nameErrorMessage = fieldErrors.name
    ? fieldErrors.name === "required"
      ? t("settings.externalApps.nameRequired", { defaultValue: "Enter a name." })
      : t("settings.externalApps.nameTooLong", {
        defaultValue: "Name must be at most 80 characters.",
      })
    : null;
  const urlErrorMessage = fieldErrors.url
    ? fieldErrors.url === "required"
      ? t("settings.externalApps.urlRequired", { defaultValue: "Enter a URL." })
      : t("settings.externalApps.urlInvalid", {
        defaultValue: "Enter a valid http:// or https:// URL.",
      })
    : null;

  return (
    <section className="settings-stack">
      <div className="settings-section-heading">
        <SettingsSectionTitle>{t("settings.nav.externalApps")}</SettingsSectionTitle>
      </div>
      <p className="settings-list-inset text-[13px] leading-5 text-muted-foreground">
        {t("settings.externalApps.help", {
          defaultValue: "Pin up to 20 web apps here to open them next to your chat.",
        })}
      </p>
      <SettingsGroup>
        {apps.length === 0 && !draft ? (
          <SettingsRow title={t("settings.externalApps.empty", { defaultValue: "No external apps yet." })} />
        ) : null}
        {apps.map((app) => (
          <SettingsRow
            key={app.id}
            title={app.name}
          >
            <span className="max-w-64 truncate text-[12px] text-muted-foreground" title={app.url}>
              {app.url}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => startEdit(app)}
              disabled={saving}
              className="rounded-full text-muted-foreground hover:text-foreground"
            >
              {t("settings.actions.edit", { defaultValue: "Edit" })}
            </Button>
            <RemoveActionButton
              aria-label={t("settings.externalApps.delete", {
                defaultValue: "Delete {{name}}",
                name: app.name,
              })}
              disabled={saving}
              onClick={() => removeApp(app)}
            >
              {t("settings.actions.delete", { defaultValue: "Delete" })}
            </RemoveActionButton>
          </SettingsRow>
        ))}
      </SettingsGroup>
      {draft ? (
        <form
          className="settings-group flex flex-col gap-2.5 rounded-panel border border-border/45 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            submitDraft();
          }}
          noValidate
        >
          <div className="flex flex-col gap-1.5">
            <label className="text-[12.5px] font-medium text-foreground" htmlFor="external-app-name">
              {t("settings.externalApps.name", { defaultValue: "Name" })}
            </label>
            <Input
              id="external-app-name"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              placeholder={t("settings.externalApps.namePlaceholder", { defaultValue: "App name" })}
              disabled={saving}
              autoComplete="off"
              maxLength={EXTERNAL_APP_NAME_MAX_LENGTH * 2}
              aria-invalid={Boolean(nameErrorMessage) || undefined}
            />
            {nameErrorMessage ? (
              <p role="alert" className="text-[12px] leading-4 text-destructive">{nameErrorMessage}</p>
            ) : null}
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-[12.5px] font-medium text-foreground" htmlFor="external-app-url">
              {t("settings.externalApps.url", { defaultValue: "URL" })}
            </label>
            <Input
              id="external-app-url"
              value={draft.url}
              onChange={(event) => setDraft({ ...draft, url: event.target.value })}
              placeholder={t("settings.externalApps.urlPlaceholder", { defaultValue: "https://example.com" })}
              disabled={saving}
              autoComplete="off"
              inputMode="url"
              aria-invalid={Boolean(urlErrorMessage) || undefined}
            />
            {urlErrorMessage ? (
              <p role="alert" className="text-[12px] leading-4 text-destructive">{urlErrorMessage}</p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" disabled={saving} className="rounded-full">
              {saving ? <LoadingRing className="mr-1.5 h-4 w-4" /> : null}
              {draft.editingId
                ? saving
                  ? t("settings.actions.saving", { defaultValue: "Saving..." })
                  : t("settings.actions.save", { defaultValue: "Save" })
                : t("settings.externalApps.addApp", { defaultValue: "Add app" })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setDraft(null);
                setFieldErrors({});
              }}
              className="rounded-full"
            >
              {t("settings.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </form>
      ) : (
        <Button type="button" size="sm" variant="outline" onClick={startAdd} className="w-fit rounded-full">
          <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          {t("settings.externalApps.addApp", { defaultValue: "Add app" })}
        </Button>
      )}
    </section>
  );
}
