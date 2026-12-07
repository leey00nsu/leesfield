"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { AppInput } from "@/shared/ui/app-input";
import { AppButton } from "@/shared/ui/app-button";

export function GenerationBatchFilter({ initialId, onApply }: { initialId?: string; onApply: (id: string | undefined) => void }) {
  const t = useTranslations("history.batch");
  const [value, setValue] = useState(initialId ?? "");
  const [invalid, setInvalid] = useState(false);
  const apply = () => {
    const id = value.trim().toLowerCase();
    if (id && !z.uuid().safeParse(id).success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onApply(id || undefined);
  };
  return <>
    <div className="flex gap-2">
      <AppInput value={value} aria-label={t("id")} placeholder={t("id")}
        aria-invalid={invalid || undefined} maxLength={36}
        onChange={event => { setValue(event.target.value); setInvalid(false); }}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); apply(); } }}/>
      <AppButton type="button" size="sm" variant="surface" onClick={apply}>{t("apply")}</AppButton>
    </div>
    {invalid && <p role="alert" className="text-xs text-destructive">{t("invalidId")}</p>}
  </>;
}
