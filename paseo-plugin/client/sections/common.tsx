import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SettingsCard, SettingsRow, SettingsSection, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Children, Fragment, isValidElement, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

export type Theme = PluginSurfaceProps["theme"];
export type TopTab = "overview" | "generation" | "subscription" | "maintenance";

export const checkStatusLabels = { ok: "通过", warn: "警告", fail: "失败", info: "信息" } as const;
export const queryRoot = (host: string) => ["agent-evolver", host] as const;
export const configQueryKey = (host: string) => [...queryRoot(host), "config"] as const;
export const choice = <Value extends string>(values: readonly Value[]) => values.map((value) => ({ label: value, value }));

export function formatTime(date?: string | null) {
  return !date ? "从未" : Number.isFinite(Date.parse(date)) ? new Date(date).toLocaleString() : date;
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const pad = (value: string) => value.padStart(2, "0");

/** Plain-language reading of the common cron shapes; anything else is shown verbatim. */
export function describeCron(expr: string) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return "格式需为 5 段 cron";
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  const fixedTime = /^\d+$/.test(min) && /^\d+$/.test(hour) && Number(min) < 60 && Number(hour) < 24;
  if (fixedTime && dom === "*" && mon === "*") {
    const time = pad(hour) + ":" + pad(min);
    if (dow === "*") return "每天 " + time;
    if (/^[0-7]$/.test(dow)) return "每" + weekdays[Number(dow)]! + " " + time;
  }
  const step = /^\*\/(\d+)$/.exec(hour);
  if (step && /^\d+$/.test(min) && dom === "*" && mon === "*" && dow === "*") return "每 " + step[1] + " 小时";
  return "自定义：" + expr.trim();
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

/** Pill button matching Paseo's native page actions. */
export function ActionButton({
  label, onPress, theme, variant = "secondary", size = "md", disabled, flex,
}: {
  label: string; onPress(): void; theme: Theme;
  variant?: "primary" | "secondary" | "danger"; size?: "md" | "sm"; disabled?: boolean; flex?: boolean;
}) {
  const colors = theme.colors;
  const primary = variant === "primary";
  const small = size === "sm";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        borderRadius: 999,
        minHeight: small ? 28 : 34,
        paddingHorizontal: small ? 12 : 16,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: primary ? colors.accent : colors.surface2,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        ...(flex ? { flexGrow: 1, flexBasis: 0, minWidth: 0 } : {}),
      })}>
      <Text numberOfLines={1} style={{
        color: primary ? colors.accentForeground : variant === "danger" ? colors.statusDanger : colors.foreground,
        fontSize: small ? 13 : 14,
        fontWeight: "600",
      }}>
        {label}
      </Text>
    </Pressable>
  );
}

/** A single row of buttons inside a card; `fill` makes every button share the width equally. */
export function ButtonRow({ children, fill = true }: { children: ReactNode; fill?: boolean }) {
  return (
    <View style={{
      flexDirection: "row",
      gap: 8,
      paddingHorizontal: 14,
      paddingVertical: 12,
      justifyContent: fill ? "flex-start" : "flex-end",
    }}>
      {children}
    </View>
  );
}

/** Section header save button: appears only when the section has unsaved edits. */
export function SaveButton({ dirty, busy, disabled, theme, onSave }: {
  dirty: boolean; busy: boolean; disabled?: boolean; theme: Theme; onSave(): void;
}) {
  if (!dirty && !busy) return null;
  return <ActionButton size="sm" variant="primary" label={busy ? "保存中…" : "保存"}
    disabled={busy || disabled} onPress={onSave} theme={theme} />;
}

// Visible rows of a settings group: fragments are flattened, empty slots are dropped.
function settingRows(children: ReactNode): { key: string; node: ReactNode }[] {
  const rows: { key: string; node: ReactNode }[] = [];
  function flatten(nodes: ReactNode, prefix: string): void {
    Children.toArray(nodes).forEach((node, index) => {
      if (node === "") return;
      const key = prefix + "/" + (isValidElement(node) && node.key !== null ? node.key : index);
      if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
        flatten(node.props.children, key);
      } else {
        rows.push({ key, node });
      }
    });
  }
  flatten(children, "");
  return rows;
}

/** Separates visible rows even when callers group them in fragments or arrays. */
export function Divided({ children, theme }: { children: ReactNode; theme: Theme }) {
  const rows = settingRows(children);
  return <View>{rows.map(({ key, node }, index) =>
    <View key={key} style={index > 0 ? { borderTopWidth: 1, borderTopColor: theme.colors.border } : undefined}>
      {node}
    </View>)}</View>;
}

type FieldRowProps = {
  label: string; hint?: string; error?: string | null; stacked?: boolean; theme: Theme; children?: ReactNode;
};

export function FieldRow({ label, hint, error, stacked, theme, children }: FieldRowProps) {
  const colors = theme.colors;
  return <View style={stacked ? { paddingHorizontal: 16, paddingVertical: 14, gap: 10 } : {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12,
    paddingHorizontal: 16, paddingVertical: 14, minHeight: 54,
  }}>
    <View style={stacked ? undefined : { flex: 1, minWidth: 0 }}>
      <Text style={{ color: colors.foreground, fontSize: 15 }}>{label}</Text>
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 18, marginTop: 2 }}>{hint}</Text> : null}
      {error ? <Text accessibilityRole="alert" style={{
        color: colors.statusDanger, fontSize: 13, lineHeight: 18, marginTop: 2,
      }}>{error}</Text> : null}
    </View>
    {children}
  </View>;
}

type RowLabel = Pick<FieldRowProps, "label" | "hint" | "error" | "theme">;

export function SelectRow<Value extends string = string>({
  label, hint, error, value, options, onValueChange, disabled, theme,
}: RowLabel & {
  value: Value; options: readonly { label: string; value: Value }[]; onValueChange(value: Value): void; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const colors = theme.colors;
  const expanded = open && !disabled;
  const selectedLabel = options.find((option) => option.value === value)?.label ?? value;
  const choices = expanded ? options.map((option) => {
    const selected = option.value === value;
    return <Pressable key={option.value} accessibilityRole="radio" accessibilityState={{ checked: selected }}
      onPress={() => { setOpen(false); onValueChange(option.value); }}
      style={({ pressed }) => ({
        minHeight: 40, paddingHorizontal: 16, paddingVertical: 8, flexDirection: "row",
        alignItems: "center", justifyContent: "space-between", gap: 8,
        backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : "transparent",
      })}>
      <Text style={{ flex: 1, fontSize: 14, color: colors.foreground, fontWeight: selected ? "600" : "400" }}>
        {option.label}
      </Text>
      {selected && <Icon name="Check" size={16} color={colors.accent} />}
    </Pressable>;
  }) : null;
  return <View>
    <FieldRow label={label} hint={hint} error={error} theme={theme}>
      <Pressable accessibilityRole="button" accessibilityLabel={label + ": " + selectedLabel}
        accessibilityState={{ disabled: Boolean(disabled), expanded }} disabled={disabled} onPress={() => setOpen((old) => !old)}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, maxWidth: "56%",
          minHeight: 34, paddingHorizontal: 12, borderRadius: 999, borderWidth: 1,
          borderColor: expanded ? colors.accent : colors.border,
          backgroundColor: pressed ? colors.surface2 : "transparent", opacity: disabled ? 0.45 : 1,
        })}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: colors.foreground, fontSize: 14, flexShrink: 1 }}>
          {selectedLabel}
        </Text>
        <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
      </Pressable>
    </FieldRow>
    {open && !disabled && <View style={{
      backgroundColor: colors.surface0, borderTopWidth: 1, borderTopColor: colors.border, paddingVertical: 4,
    }}>
      {options.length > 6 ? <ScrollView nestedScrollEnabled style={{ maxHeight: 260 }}>{choices}</ScrollView> : choices}
    </View>}
  </View>;
}

export function InputRow({
  label, hint, error, initialValue, onChangeText, placeholder, disabled, stacked, inputWidth, secure, theme,
}: RowLabel & {
  initialValue?: string; onChangeText(text: string): void; placeholder?: string; disabled?: boolean;
  stacked?: boolean; inputWidth?: number; secure?: boolean;
}) {
  const colors = theme.colors;
  return <FieldRow label={label} hint={hint} error={error} stacked={stacked} theme={theme}>
    <TextInput defaultValue={initialValue ?? ""} onChangeText={onChangeText} placeholder={placeholder}
      placeholderTextColor={colors.foregroundMuted} editable={!disabled} autoCapitalize="none" autoCorrect={false}
      secureTextEntry={secure} autoComplete={secure ? "off" : undefined}
      accessibilityLabel={label} style={[{
        borderWidth: 1, borderColor: error ? colors.statusDanger : colors.border,
        backgroundColor: colors.surface2, color: colors.foreground, fontSize: 14, opacity: disabled ? 0.5 : 1,
      }, stacked ? {
        width: "100%", minHeight: 38, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10,
      } : {
        width: inputWidth ?? 136, minHeight: 34, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, flexShrink: 0,
      }]} />
  </FieldRow>;
}

export function ActionRow({ label, hint, error, actionLabel, onPress, disabled, theme }: RowLabel & {
  actionLabel: string; onPress(): void; disabled?: boolean;
}) {
  const colors = theme.colors;
  return <FieldRow label={label} hint={hint} error={error} theme={theme}>
    <Pressable accessibilityRole="button" accessibilityLabel={label + ": " + actionLabel}
      accessibilityState={{ disabled: Boolean(disabled) }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 34, paddingHorizontal: 14, borderRadius: 999, borderWidth: 1, borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : "transparent", alignItems: "center", justifyContent: "center",
        flexShrink: 0, opacity: disabled ? 0.45 : 1,
      })}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>{actionLabel}</Text>
    </Pressable>
  </FieldRow>;
}

/** Collapsible group of rows inside a card, drawn like any other settings row. */
export function MoreOptions({ title = "高级选项", summary, defaultOpen = false, theme, children }: {
  title?: string; summary?: string; defaultOpen?: boolean; theme: Theme; children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // Folding a single setting only adds a click; show it in place instead.
  if (settingRows(children).length <= 1) return <>{children}</>;
  return <Divided theme={theme}>
    <ActionRow label={title} hint={open ? undefined : summary} actionLabel={open ? "收起" : "展开"}
      theme={theme} onPress={() => setOpen((old) => !old)} />
    {open && children}
  </Divided>;
}

export function Pill({ label, tone, theme }: { label: string; tone: "success" | "warning" | "danger" | "muted"; theme: Theme }) {
  const colors = theme.colors;
  const color = tone === "success" ? colors.statusSuccess : tone === "warning" ? colors.statusWarning
    : tone === "danger" ? colors.statusDanger : colors.foregroundMuted;
  return <View style={{ borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, backgroundColor: colors.surface2 }}>
    <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
  </View>;
}

export function Confirm({
  title, note, theme, onClose, onConfirm, busy, disabled, confirmLabel = "确认", danger, children,
}: {
  title: string; note?: string; theme: Theme; onClose(): void; onConfirm(): void;
  busy?: boolean; disabled?: boolean; confirmLabel?: string; danger?: boolean; children?: ReactNode;
}) {
  return (
    <Modal title={title} open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        {note ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 21 }}>{note}</Text> : null}
        {children && <SettingsCard><Divided theme={theme}>{children}</Divided></SettingsCard>}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <ActionButton label="取消" onPress={onClose} disabled={busy} theme={theme} />
          <ActionButton variant={danger ? "danger" : "primary"} label={busy ? "处理中…" : confirmLabel}
            onPress={onConfirm} disabled={busy || disabled} theme={theme} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Segmented control for the top-level stages. */
export function TabBar<Id extends string>({ items, value, onChange, theme, compact }: {
  items: readonly { id: Id; title: string }[];
  value: NoInfer<Id>;
  onChange(value: NoInfer<Id>): void;
  theme: Theme;
  compact?: boolean;
}) {
  const colors = theme.colors;
  return (
    <View accessibilityRole="tablist" style={{
      flexDirection: "row",
      padding: 3,
      gap: 2,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      alignSelf: compact ? "stretch" : "flex-start",
    }}>
      {items.map(({ id, title }) => {
        const active = value === id;
        return (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(id)}
            style={({ pressed }) => ({
              paddingHorizontal: compact ? 4 : 16,
              minHeight: 32,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: active ? colors.surface2 : pressed ? colors.surface0 : "transparent",
              ...(compact ? { flexGrow: 1, flexBasis: 0, minWidth: 0 } : {}),
            })}>
            <Text numberOfLines={1} style={{
              color: active ? colors.foreground : colors.foregroundMuted,
              fontSize: compact ? 13 : 14,
              minWidth: 0,
              fontWeight: active ? "600" : "500",
            }}>
              {title}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Shared placeholder for pages that need the core before they can show anything. */
export function NeedsCore({ title, theme, onOpenMaintenance }: { title: string; theme: Theme; onOpenMaintenance?: () => void }) {
  return <SettingsSection title={title}>
    <SettingsCard>
      <SettingsRow label="尚未安装核心" hint="安装后即可使用此页功能。" />
      {onOpenMaintenance && <ActionRow label="安装核心或指定路径" actionLabel="前往" theme={theme} onPress={onOpenMaintenance} />}
    </SettingsCard>
  </SettingsSection>;
}

export function JsonText({ value, theme }: { value: unknown; theme: Theme }) {
  return <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 20, padding: 14 }}>
    {JSON.stringify(value, null, 2)}
  </Text>;
}

export function Result({ label, hint, error }: { label: string; hint?: string; error?: string | null }) {
  return <View accessibilityLiveRegion="polite"><SettingsRow label={label} hint={hint} error={error} /></View>;
}
