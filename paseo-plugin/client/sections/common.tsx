import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text, View } from "react-native";

export type Theme = PluginSurfaceProps["theme"];
export const queryRoot = (host: string) => ["agent-evolver", host] as const;
export const choice = <Value extends string>(values: readonly Value[]) => values.map((value) => ({ label: value, value }));

export function formatTime(date?: string | null) {
  return !date ? "从未" : Number.isFinite(Date.parse(date)) ? new Date(date).toLocaleString() : date;
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type Outcome = { ok: boolean; error: string | null };

export function useAction<Input, Output extends Outcome>(
  action: (input: Input) => Promise<Output>,
  options: { host?: string; success?: string | ((result: Output) => string); after?: (result: Output) => void } = {},
) {
  const toast = useToast();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: (data) => {
      if (options.host) void cache.invalidateQueries({ queryKey: queryRoot(options.host) });
      options.after?.(data);
      if (!data.ok) toast.error(data.error ?? "操作未完成");
      else if (options.success) {
        toast.show(typeof options.success === "function" ? options.success(data) : options.success, { variant: "success" });
      }
    },
    onError: (error) => toast.error(message(error)),
  });
}

export function Confirm({
  title, note, onClose, onConfirm, busy, disabled, children,
}: {
  title: string; note: string; onClose(): void; onConfirm(): void;
  busy?: boolean; disabled?: boolean; children?: ReactNode;
}) {
  return (
    <Modal title={title} open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <SettingsCard>
          <SettingsRow label={title} hint={note} />
          {children}
          <SettingsAction label="执行此操作" actionLabel={busy ? "处理中…" : "确认"} onPress={onConfirm} disabled={busy || disabled} />
          <SettingsAction label="保留现状" actionLabel="取消" onPress={onClose} disabled={busy} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

export function JsonText({ value, theme }: { value: unknown; theme: Theme }) {
  return <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 20 }}>{JSON.stringify(value, null, 2)}</Text>;
}

export function Result({ label, hint, error }: { label: string; hint?: string; error?: string | null }) {
  return <View accessibilityLiveRegion="polite"><SettingsRow label={label} hint={hint} error={error} /></View>;
}
