"use client";
import type { ReactNode, RefObject } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AppDialog, AppDialogContent, AppDialogHeading, AppDialogTitle, AppDialogDescription, AppDialogBody, AppDialogFooter,
  AppDialogDangerButton, AppDialogCancelButton, AppDialogActionButton } from "@/shared/ui/app-dialog";
import { AppTabs } from "@/shared/ui/app-tabs";

export type RegistrationCategory = "generation" | "tool";
export function registrationTabs(ko: boolean) {
  return [{ value: "generation", label: ko ? "생성 모델" : "Generation models" }, { value: "tool", label: ko ? "편집 도구" : "Editing tools" }];
}
/** One modal surface owns both registration forms, their category tabs and actions. */
export function ModelRegistrationDialog({ open, onClose, mode, category, onCategoryChange, title, modelKey, children, busy = false, saving = false, deleting = false, onDelete, onSave, returnFocus }: {
  open: boolean; onClose(): void; mode: "create" | "edit"; category: RegistrationCategory;
  onCategoryChange(category: RegistrationCategory): void; title: string; modelKey: string; children: ReactNode;
  busy?: boolean; saving?: boolean; deleting?: boolean; onDelete?: () => void; onSave(): void;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const t = useTranslations("model.admin"), ko = useLocale() === "ko";
  return <AppDialog open={open} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <AppDialogContent stableHeight showCloseButton={false} data-model-registration="" finalFocus={returnFocus}>
      <AppDialogHeading>
        <AppDialogDescription>{t(mode === "create" ? "dialog.createTitle" : "dialog.editTitle")}</AppDialogDescription>
        <AppDialogTitle className="truncate">{title || modelKey || t("dialog.untitled")}</AppDialogTitle>
        <p className="mt-1 text-xs font-sans text-gray-500">{modelKey ? `#${modelKey}` : t("dialog.helper")}</p>
      </AppDialogHeading>
      <AppDialogBody className="space-y-6">
        {mode === "create" ? <AppTabs ariaLabel={ko ? "추가할 모델 구분" : "Registration category"} value={category}
          onValueChange={value => onCategoryChange(value as RegistrationCategory)} listClassName="sticky top-0 z-20 w-full" panelClassName="space-y-6 pt-4"
          items={registrationTabs(ko).map(tab => ({ ...tab, disabled: busy, content: tab.value === category ? children : null }))} /> : children}
      </AppDialogBody>
      <AppDialogFooter>
        {mode === "edit" && onDelete && <AppDialogDangerButton type="button" size="sm" disabled={busy} className="sm:mr-auto"
          isLoading={deleting} loadingText={t("dialog.deleting")} onClick={onDelete}>{t("dialog.delete")}</AppDialogDangerButton>}
        <AppDialogCancelButton type="button" size="sm" disabled={busy} onClick={onClose}>{t("dialog.cancel")}</AppDialogCancelButton>
        <AppDialogActionButton type="button" size="sm" isLoading={saving} loadingText={t("dialog.saving")} disabled={busy} onClick={onSave}>{t("dialog.save")}</AppDialogActionButton>
      </AppDialogFooter>
    </AppDialogContent>
  </AppDialog>;
}
