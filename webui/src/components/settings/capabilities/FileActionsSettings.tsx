import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { useId, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import {
  RestartSettingsFooter,
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
} from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { FileActionsSettingsUpdate, SettingsPayload } from "@/lib/types";
import { MAX_EDIT_BYTES, formatFileSize } from "@/lib/workspace-files";

export const DEFAULT_FILE_ACTIONS_FORM: FileActionsSettingsUpdate = {
  createFolders: false,
  renameMove: false,
  editText: false,
  overwriteUploads: false,
  delete: false,
};

export function fileActionsFormFromPayload(payload: SettingsPayload): FileActionsSettingsUpdate {
  const actions = payload.file_actions;
  return {
    createFolders: actions?.createFolders === true,
    renameMove: actions?.renameMove === true,
    editText: actions?.editText === true,
    overwriteUploads: actions?.overwriteUploads === true,
    delete: actions?.delete === true,
  };
}

/** One switch with its visible description and, where it applies, a warning. */
function FileActionRow({
  targetId,
  title,
  help,
  warning,
  checked,
  onChange,
}: {
  targetId: string;
  title: string;
  help: string;
  warning?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const helpId = useId();
  const warningId = useId();
  return (
    <SettingsRow
      targetId={targetId}
      title={
        <div className="min-w-0">
          <span className="block">{title}</span>
          <span id={helpId} className="mt-1 block text-[12.5px] font-normal leading-5 text-muted-foreground">
            {help}
          </span>
          {warning ? (
            <span id={warningId} className="mt-1 block text-[12.5px] font-normal leading-5 text-amber-700 dark:text-amber-300">
              {warning}
            </span>
          ) : null}
        </div>
      }
    >
      <ToggleButton
        checked={checked}
        onChange={onChange}
        ariaLabel={title}
        aria-describedby={warning ? `${helpId} ${warningId}` : helpId}
        label={checked ? t("settings.values.on") : t("settings.values.off")}
      />
    </SettingsRow>
  );
}

export function FileActionsSettings({
  editCompletion,
  error,
  form,
  dirty,
  saving,
  onChangeForm,
  onSave,
}: {
  editCompletion?: EditCompletion;
  error?: string;
  form: FileActionsSettingsUpdate;
  dirty: boolean;
  saving: boolean;
  onChangeForm: Dispatch<SetStateAction<FileActionsSettingsUpdate>>;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  const localEdits = useEditCompletion(form, dirty, onSave, !editCompletion);
  const edits = editCompletion ?? localEdits;
  const change = (name: keyof FileActionsSettingsUpdate) => (checked: boolean) =>
    onChangeForm((prev) => ({ ...prev, [name]: checked }));
  return (
    <section
      onChangeCapture={edits.onChangeCapture}
      onFocusCapture={edits.onFocusCapture}
      onBlurCapture={edits.onBlurCapture}
    >
      <SettingsSectionTitle>{t("settings.fileActions.title")}</SettingsSectionTitle>
      <p className="mb-3 mt-1 text-[13px] leading-5 text-muted-foreground">
        {t("settings.fileActions.description")}
      </p>
      <SettingsGroup>
        <FileActionRow
          targetId="capabilities:files-create-folders"
          title={t("settings.fileActions.createFolders")}
          help={t("settings.fileActions.createFoldersHelp")}
          checked={form.createFolders}
          onChange={change("createFolders")}
        />
        <FileActionRow
          targetId="capabilities:files-rename-move"
          title={t("settings.fileActions.renameMove")}
          help={t("settings.fileActions.renameMoveHelp")}
          checked={form.renameMove}
          onChange={change("renameMove")}
        />
        <FileActionRow
          targetId="capabilities:files-edit-text"
          title={t("settings.fileActions.editText")}
          help={t("settings.fileActions.editTextHelp", { limit: formatFileSize(MAX_EDIT_BYTES) })}
          checked={form.editText}
          onChange={change("editText")}
        />
        <FileActionRow
          targetId="capabilities:files-overwrite-uploads"
          title={t("settings.fileActions.overwriteUploads")}
          help={t("settings.fileActions.overwriteUploadsHelp")}
          warning={t("settings.fileActions.overwriteUploadsWarning")}
          checked={form.overwriteUploads}
          onChange={change("overwriteUploads")}
        />
        <FileActionRow
          targetId="capabilities:files-delete"
          title={t("settings.fileActions.delete")}
          help={t("settings.fileActions.deleteHelp")}
          warning={t("settings.fileActions.deleteWarning")}
          checked={form.delete}
          onChange={change("delete")}
        />
        <RestartSettingsFooter
          autoSave
          error={Boolean(error)}
          message={error}
          dirty={dirty}
          saving={saving}
          pendingRestart={false}
          onSave={onSave}
        />
      </SettingsGroup>
    </section>
  );
}
