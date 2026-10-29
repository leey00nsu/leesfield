"use client";

import { createContext, useContext, type ComponentProps } from "react";
import { AppErrorToast } from "./app-error-toast";

const PromptMessagePresentation = createContext<"inline" | "toast">("inline");
export const AppPromptMessagePolicy = PromptMessagePresentation.Provider;
export function usePromptMessagePresentation() { return useContext(PromptMessagePresentation); }
import { cn } from "@/shared/lib/utils";
import { AppFormMessage } from "./app-form";

const messageClassName = "text-xs text-destructive";

/** Prompt guidance and validation share a plain text presentation. */
export function AppPromptMessage({ className, ...props }: ComponentProps<"p">) {
  const presentation = usePromptMessagePresentation();
  if (presentation === "toast") return <AppErrorToast message={props.children} />;
  return <p role="alert" data-slot="prompt-message" className={cn(messageClassName, className)} {...props} />;
}

/** Keep the form error ID and message supplied by React Hook Form. */
export function AppPromptFormMessage({ className, ...props }: ComponentProps<typeof AppFormMessage>) {
  return <AppFormMessage role="alert" className={cn(messageClassName, className)} {...props} />;
}
