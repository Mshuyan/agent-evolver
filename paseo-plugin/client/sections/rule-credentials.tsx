import { useRpc } from "@getpaseo/plugin/client";
import { SettingsRow } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Linking, Text } from "react-native";
import { evolverConfigSaveRpc, evolverCredentialsRpc, evolverHttpsCredentialWriteRpc, type EvolverConfig } from "../../shared/contracts.ts";
import { ActionRow, Confirm, InputRow, queryRoot, Result, SelectRow, useAction, type Theme } from "./common.tsx";

const transportNotice = "经 Paseo 中继或 VPN 连接时传输是加密的；未加密的直连局域网请勿在此录入令牌，可改在本机终端配置或使用 SSH";
const accessHints: Record<string, string> = {
  ready: "仓库分支可读取", empty: "连接成功，仓库尚未初始化", "missing-branch": "仓库可连接，但配置的分支不存在",
  auth: "请核对仓库权限或本机凭据", unreachable: "请核对网络和仓库地址", "host-key": "请先校验 SSH 主机指纹",
};

function HttpsCredentials({ host, source, disabled, theme }: { host: string; source: string; disabled: boolean; theme: Theme }) {
  const [open, setOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [hasToken, setHasToken] = useState(false);
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const token = useRef("");
  const writeLock = useRef(false);
  const rpc = useRpc(evolverCredentialsRpc);
  const write = useRpc(evolverHttpsCredentialWriteRpc);
  const cache = useQueryClient();
  const key = [...queryRoot(host), "credentials", "https", source];
  const status = useQuery({ queryKey: key, queryFn: () => rpc({ action: "https-status", source }) });
  const clear = useAction(rpc, { host, success: "已清除凭据", after: (value) => { if (value.ok) setClearOpen(false); } });
  const close = () => { token.current = ""; setHasToken(false); setUsername(""); setOpen(false); };
  const submit = async () => {
    if (writeLock.current || disabled || !username.trim() || !token.current) return;
    writeLock.current = true;
    const secret = token.current;
    // Clear and unmount the uncontrolled native field before making the request. Do not put the secret in a mutation cache.
    close();
    setWriteError(null);
    setWriting(true);
    try {
      const result = await write({ source, username: username.trim(), token: secret });
      if (!result.ok) setWriteError(result.error ?? "核心未确认凭据已保存。");
      else void cache.invalidateQueries({ queryKey: key });
    } catch { setWriteError("凭据写入未确认，请先查看当前凭据状态。"); }
    finally { writeLock.current = false; setWriting(false); }
  };
  const current = status.data?.status;
  return <>
    <SettingsRow label="HTTPS 凭据" hint={status.isFetching ? "正在读取…" : current?.configured ? "已配置 · " + (current.username ?? "") : "未配置"}
      error={status.data?.error ?? (status.error ? "无法读取凭据状态" : undefined)} />
    <ActionRow label="录入访问令牌" hint={transportNotice} actionLabel={writing ? "正在保存…" : "录入"}
      onPress={() => { setWriteError(null); setUsername(current?.username ?? ""); setOpen(true); }} disabled={disabled || writing || clear.isPending} theme={theme} />
    {current?.configured && <ActionRow label="移除已有 HTTPS 凭据" actionLabel="清除" onPress={() => setClearOpen(true)}
      disabled={disabled || writing || clear.isPending} theme={theme} />}
    {writeError && <Result label="凭据未保存" error={writeError} />}
    {open && <Confirm title="录入 HTTPS 凭据" note={transportNotice} theme={theme} confirmLabel="保存凭据"
      disabled={disabled || !username.trim() || !hasToken} onClose={close} onConfirm={() => { void submit(); }}>
      <InputRow label="用户名" initialValue={username} onChangeText={setUsername} theme={theme} stacked />
      <InputRow label="访问令牌" secure onChangeText={(value) => { token.current = value; setHasToken(Boolean(value)); }} theme={theme} stacked />
    </Confirm>}
    {clearOpen && <Confirm title="清除仓库凭据" note="只会清除 Core 主机为当前 HTTPS 仓库管理的凭据。" theme={theme} danger
      busy={clear.isPending} disabled={disabled} confirmLabel="清除凭据" onClose={() => setClearOpen(false)} onConfirm={() => clear.mutate({ action: "https-clear", source })} />}
  </>;
}

function SshCredentials({ host, source, disabled, theme }: { host: string; source: string; disabled: boolean; theme: Theme }) {
  const [selectOpen, setSelectOpen] = useState(false);
  const [selectedPath, setPath] = useState("");
  const [selectedFingerprint, setFingerprint] = useState("");
  const [trustedFingerprint, setTrustedFingerprint] = useState<string>();
  const rpc = useRpc(evolverCredentialsRpc);
  const status = useQuery({ queryKey: [...queryRoot(host), "credentials", "ssh"], queryFn: () => rpc({ action: "ssh-status" }) });
  const keyAction = useAction(rpc, { host, success: "已配置 SSH 公钥", after: (value) => { if (value.ok) setSelectOpen(false); } });
  const test = useAction(rpc, { success: "仓库检测通过" });
  const trust = useAction(rpc, { host, success: "SSH 主机指纹已校验", after: (value) => {
    if (value.ok) { inspect.reset(); setTrustedFingerprint(value.status?.fingerprint); test.mutate({ action: "test", source }); }
  } });
  const inspect = useAction(rpc, { after: (value) => {
    if (value.ok && value.host?.port === 22 && ["github.com", "gitlab.com"].includes(value.host.host)) {
      trust.mutate({ action: "ssh-trust-host", source });
    }
  } });
  const observed = inspect.data?.host;
  const official = observed?.port === 22 && ["github.com", "gitlab.com"].includes(observed.host);
  const own = status.data?.status;
  const busy = disabled || keyAction.isPending || test.isPending || inspect.isPending || trust.isPending;
  return <>
    <SettingsRow label="SSH 密钥" hint={own?.configured ? "已配置" : "未配置"} error={status.data?.error} />
    {own?.publicKey && <>
      <SettingsRow label="本机公钥" hint="只复制公钥。请将它添加到账户的 SSH Keys，不要上传私钥。" />
      <Text selectable style={{ color: theme.colors.foreground, paddingHorizontal: 16, paddingVertical: 6 }}>{own.publicKey}</Text>
      <SettingsRow label="本机公钥指纹" hint={own.fingerprint} />
      <ActionRow label="GitHub 账户 SSH Keys" actionLabel="打开" theme={theme} onPress={() => { void Linking.openURL("https://github.com/settings/keys").catch(() => {}); }} />
      <ActionRow label="GitLab 账户 SSH Keys" actionLabel="打开" theme={theme} onPress={() => { void Linking.openURL("https://gitlab.com/-/user_settings/ssh_keys").catch(() => {}); }} />
    </>}
    <ActionRow label="生成本机专用密钥" hint="生成用于无人值守同步的 ed25519 密钥，不修改现有 SSH 设置"
      actionLabel="生成" theme={theme} disabled={busy} onPress={() => keyAction.mutate({ action: "ssh-generate" })} />
    <ActionRow label="使用已有公钥" actionLabel="选择" theme={theme} disabled={busy} onPress={() => { setPath(""); setSelectOpen(true); }} />
    <ActionRow label="仓库访问" hint="先核对 SSH 服务器指纹，再检测仓库访问。已知 GitHub、GitLab 官方地址会自动核对。"
      actionLabel={inspect.isPending || trust.isPending || test.isPending ? "检测中…" : "检测"} theme={theme}
      disabled={busy || !own?.configured} onPress={() => { setFingerprint(""); test.reset(); trust.reset(); inspect.mutate({ action: "ssh-inspect-host", source }); }} />
    {trustedFingerprint && <SettingsRow label="已验证的服务器指纹" hint={trustedFingerprint} />}
    {test.data && <Result label={test.data.ok ? "仓库检测通过" : "仓库检测未通过"}
      hint={test.data.pushCheck?.guidance ?? (test.data.testStatus ? accessHints[test.data.testStatus] : undefined)} error={test.data.error} />}
    {(inspect.data?.error || trust.data?.error || keyAction.data?.error) && <Result label="SSH 设置未完成"
      error={inspect.data?.error ?? trust.data?.error ?? keyAction.data?.error} />}
    {selectOpen && <Confirm title="选择 Core 主机上的公钥" note="输入现有 .pub 文件的路径。私钥保留在 Core 主机上。"
      confirmLabel="使用公钥" theme={theme} busy={keyAction.isPending} disabled={disabled || !selectedPath.trim()}
      onClose={() => setSelectOpen(false)} onConfirm={() => keyAction.mutate({ action: "ssh-select", publicKeyPath: selectedPath.trim() })}>
      <InputRow label="公钥路径" onChangeText={setPath} disabled={keyAction.isPending} theme={theme} stacked />
    </Confirm>}
    {observed && !official && <Confirm title="核对自建 SSH 主机指纹"
      note="仅在通过独立渠道向仓库管理员核对后选择同一个指纹。Core 不会跳过 SSH 主机校验。"
      confirmLabel="确认已核对" theme={theme} busy={trust.isPending} disabled={disabled || !selectedFingerprint}
      onClose={inspect.reset} onConfirm={() => trust.mutate({ action: "ssh-trust-host", source, fingerprint: selectedFingerprint })}>
      <SettingsRow label="检测到的主机" hint={observed.host + ":" + observed.port} />
      <SelectRow label="已核对的服务器指纹" value={selectedFingerprint} options={[{ value: "", label: "请选择" },
        ...observed.fingerprints.map((value) => ({ value, label: value }))]} onValueChange={setFingerprint} disabled={trust.isPending} theme={theme} />
      {trust.data?.error && <Result label="指纹校验失败" error={trust.data.error} />}
    </Confirm>}
  </>;
}

export function RepositoryCredentials({ config, host, disabled, theme }: { config: EvolverConfig; host: string; disabled: boolean; theme: Theme }) {
  const rpc = useRpc(evolverCredentialsRpc);
  const test = useAction(rpc, { success: "仓库检测通过" });
  const update = useAction(useRpc(evolverConfigSaveRpc), { host, success: "认证模式已保存" });
  const source = config.pack.remoteUrl;
  const transport = source && /^https:\/\//i.test(source) ? "https" : source && (/^ssh:\/\//i.test(source) ||
    (!/^[a-z]:/i.test(source) && /^(?:[^@/\\\s:]+@)?[^/\\\s:]+:(?![/\\])/.test(source))) ? "ssh" : undefined;
  const modes = config.pack.credentials;
  if (!source) return null;
  const mode = transport && modes?.[transport].mode;
  const busy = disabled || update.isPending;
  const managedSsh = transport === "ssh" && mode === "managed";
  return <>
    {transport && mode && <SelectRow<"system" | "managed"> label={transport === "ssh" ? "SSH 认证" : "HTTPS 认证"} value={mode}
        options={[{ value: "system", label: "沿用本机设置" }, { value: "managed", label: "由 Core 管理" }]}
        onValueChange={(next) => { if (next !== mode) update.mutate({ patch: { pack: { credentials: { [transport]: { mode: next } } } } }); }}
        disabled={busy || test.isPending} theme={theme} />}
    {mode === "system" && <SettingsRow label="凭据" hint="沿用 Core 主机现有的凭据设置" />}
    {managedSsh ? <SshCredentials host={host} source={source} disabled={busy} theme={theme} /> : <>
      {mode === "managed" && transport === "https" && <HttpsCredentials host={host} source={source} disabled={busy} theme={theme} />}
      <ActionRow label="仓库访问" actionLabel={test.isPending ? "检测中…" : "检测"} theme={theme}
        hint={config.syncModel?.push.enabled ? "检测已保存分支的推送权限，不修改远端" : "检测能否读取已保存的仓库与分支，不修改远端"}
        disabled={busy || test.isPending} onPress={() => test.mutate({ action: "test", source })} />
      {test.data && <Result label={test.data.ok ? "仓库检测通过" : "仓库检测未通过"}
        hint={test.data.pushCheck?.guidance ?? (test.data.testStatus ? accessHints[test.data.testStatus] : undefined)} error={test.data.error} />}
    </>}
    {update.data?.error && <Result label="认证模式未保存" error={update.data.error} />}
  </>;
}
